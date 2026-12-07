#!/usr/bin/env bash
# Isolated deployment test. AWS and Docker are replaced with local stubs.
set -Eeuo pipefail
script=$(cd "$(dirname "$0")/.." && pwd)/deploy.sh
suite=$(mktemp -d)
trap 'rm -rf -- "$suite"' EXIT
mkdir "$suite/bin"
cat > "$suite/bin/mock" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "${0##*/}" in
  id) echo 0 ;;
  flock) ;;
  curl)
    case "${*: -1}" in
      */api/v1/health/ready)
        phase=$(awk 'END {print $3}' "$BASEDIR/events")
        if [ "$CASE" = rollback_readiness_failure ] ||
          { [ "$CASE" = candidate_readiness_failure ] && [ "$phase" = candidate ]; }; then
          printf 503
        else
          printf 200
        fi
        ;;
      */health) echo '{"status":"UP"}' ;;
      *) exit 1 ;;
    esac
    ;;
  aws)
    if [ "$1" = ecr ]; then echo fixture; exit 0; fi
    if [ "$1" = s3 ] && [[ "$3" == s3://*/deploy/review-generator/approved/* ]]; then
      echo '{"documents":[]}' > "$4"
      exit 0
    fi
    if [ "$1" = s3 ]; then echo "$*" >> "$BASEDIR/s3.log"; exit 0; fi
    while [ "$1" != --path ]; do shift; done
    case "$2" in
      */backend/)
        for key in KAKAO_REST_API_KEY KAKAO_CLIENT_SECRET KAKAO_ALLOWED_REDIRECT_URIS KAKAO_OAUTH_CALLBACK_URL \
          KAKAO_APP_DEEP_LINK KAKAO_ALLOWED_APP_DEEP_LINKS KAKAO_WEB_RETURN_URL FASTAPI_INTERNAL_TOKEN; do
          printf '%s%s\t%s\n' "$2" "$key" candidate
        done
        printf '%sKAKAO_OAUTH_STORE_MODE\tpostgres\n' "$2"
        if [[ "$CASE" == review_* ]]; then
          printf '%sREVIEW_GENERATOR_TAG\t0123456789ab\n' "$2"
          printf '%sREVIEW_GENERATOR_URL\thttp://review-generator:8000\n' "$2"
          printf '%sREVIEW_GENERATOR_API_KEY\tcandidate\n' "$2"
        fi
        ;;
      */review-generator/)
        value=candidate
        if [ "$CASE" = review_bad_key ]; then value=wrong; fi
        printf '%sLEREN_INTERNAL_API_KEY\t%s\n' "$2" "$value"
        printf '%sREVIEW_SOURCE_MANIFEST_KEY\tdeploy/review-generator/approved/test.json\n' "$2"
        ;;
      */ai/)
        printf '%sENVIRONMENT\tproduction\n%sVECTOR_STORE_SCHEMA\tai\n' "$2" "$2"
        for key in INTERNAL_API_TOKEN OPENROUTER_API_KEY DATABASE_URL TUTOR_LLM_MODEL QUESTION_GENERATION_LLM_MODEL; do
          if [ "$CASE" = invalid ] && [ "$key" = INTERNAL_API_TOKEN ]; then value=wrong; else value=candidate; fi
          printf '%s%s\t%s\n' "$2" "$key" "$value"
        done
        ;;
      */migrate/) printf '%sMIGRATOR_FIXTURE\tcandidate\n' "$2" ;;
    esac
    ;;
  docker)
    case "$1" in
      login) cat >/dev/null ;;
      pull)
        if [[ "$*" == *'/leren-review-generator:'* ]]; then echo "$*" >> "$BASEDIR/review-pull"; fi
        [ "$CASE" != pull_failure ]
        ;;
      compose)
        case "$*" in
          *'version --short'*) echo 2.30.0 ;;
          *'rm --stop --force review-generator'*) touch "$BASEDIR/review-removed" ;;
          *'run --rm migrate'*)
            echo migrate >> "$BASEDIR/events"
            [ "$CASE" != migration_failure ]
            ;;
          *'up -d'*)
            if grep -qx 'PREVIOUS=backend' "$BASEDIR/env/backend.env" &&
              grep -qx 'PREVIOUS=migrate' "$BASEDIR/env/migrate.env" &&
              grep -qx 'PREVIOUS=ai' "$BASEDIR/env/ai.env"; then phase=previous; else phase=candidate; fi
            printf '%s %s %s\n' "$BACKEND_TAG" "$AI_TAG" "$phase" >> "$BASEDIR/events"
            if [[ "$*" == *'--profile review-generator '*'up -d'* ]]; then
              [ -s "$BASEDIR/env/review-sources.json" ]
              [ "$REVIEW_GENERATOR_TAG" = '0123456789ab' ]
              echo active > "$BASEDIR/review-profile"
            fi
            case "$CASE" in
              unhealthy|unhealthy_tags|review_unhealthy) [ "$phase" = previous ] ;;
              unhealthy_ai_only)
                [ "$phase" = previous ] && [[ " $* " == *' --force-recreate '* ]]
                ;;
            esac
            ;;
        esac
        ;;
    esac
    ;;
esac
MOCK
chmod +x "$suite/bin/mock"
for cmd in id flock curl aws docker; do ln -s mock "$suite/bin/$cmd"; done
export PATH="$suite/bin:$PATH"

run_case() {
  export CASE="$1" BASEDIR="$suite/$1"
  local expected="$2" tag=newbe aitag=newai status=0
  mkdir -p "$BASEDIR/"{env,certs,deploy}
  touch "$BASEDIR/deploy/docker-compose.prod.yml"
  printf 'fixture\n' > "$BASEDIR/certs/rds-ca.pem"
  printf 'BACKEND_TAG=oldbe\nAI_TAG=oldai\n' > "$BASEDIR/current.env"
  for kind in backend migrate ai; do printf 'PREVIOUS=%s\n' "$kind" > "$BASEDIR/env/$kind.env"; done
  if [ "$CASE" = unhealthy ]; then tag=current; aitag=current; fi
  case "$CASE" in
    unhealthy_ai_only|candidate_readiness_failure|rollback_readiness_failure) tag=current ;;
  esac
  # Redirect paths and shorten readiness retries only in the temporary fixture copy.
  sed -e "s|^BASE=/opt/leren$|BASE='$BASEDIR'|" \
      -e "s|/var/lock/leren-deploy.lock|$BASEDIR/deploy.lock|" \
      -e 's/SECONDS + 60/SECONDS + 1/' -e 's/^    sleep 2$/    sleep 0.1/' \
      "$script" > "$BASEDIR/deploy/deploy.sh"
  local skip_migrate=0
  if [ "$CASE" = unhealthy_tags ]; then skip_migrate=1; fi
  SKIP_MIGRATE="$skip_migrate" bash "$BASEDIR/deploy/deploy.sh" "$tag" "$aitag" > "$BASEDIR/test.log" 2>&1 || status=$?
  [ "$status" -eq "$expected" ] || { cat "$BASEDIR/test.log"; return 1; }
  if [ "$expected" -ne 0 ]; then
    [ ! -e "$BASEDIR/s3.log" ]
    grep -qx 'BACKEND_TAG=oldbe' "$BASEDIR/current.env"
    grep -qx 'AI_TAG=oldai' "$BASEDIR/current.env"
    for kind in backend migrate ai; do grep -qx "PREVIOUS=$kind" "$BASEDIR/env/$kind.env"; done
  else
    grep -qx 'BACKEND_TAG=newbe' "$BASEDIR/current.env"
    grep -qx 'AI_TAG=newai' "$BASEDIR/current.env"
    grep -qx 'FASTAPI_INTERNAL_TOKEN=candidate' "$BASEDIR/env/backend.env"
    grep -qx 'MIGRATOR_FIXTURE=candidate' "$BASEDIR/env/migrate.env"
    grep -qx 'INTERNAL_API_TOKEN=candidate' "$BASEDIR/env/ai.env"
    grep -q "s3 cp $BASEDIR/current.env s3://leren-ops-955094290134/deploy/current/current.env" "$BASEDIR/s3.log"
    grep -q 'deploy/current/docker-compose.prod.yml' "$BASEDIR/s3.log"
    grep -q 'deploy/current/deploy.sh' "$BASEDIR/s3.log"
    grep -q 'RECORDED s3://leren-ops-955094290134/deploy/current backend=newbe ai=newai' "$BASEDIR/test.log"
  fi
  case "$CASE" in
    invalid|pull_failure|review_bad_key) [ ! -e "$BASEDIR/events" ] ;;
    migration_failure) [ "$(cat "$BASEDIR/events")" = migrate ] ;;
    unhealthy)
      printf 'oldbe oldai candidate\noldbe oldai previous\n' | diff -u - "$BASEDIR/events"
      ;;
    unhealthy_tags)
      printf 'newbe newai candidate\noldbe oldai previous\n' | diff -u - "$BASEDIR/events"
      ;;
    unhealthy_ai_only|candidate_readiness_failure|rollback_readiness_failure)
      printf 'oldbe newai candidate\noldbe oldai previous\n' | diff -u - "$BASEDIR/events"
      case "$CASE" in
        unhealthy_ai_only)
          grep -q 'UNHEALTHY backend=oldbe ai=newai' "$BASEDIR/test.log"
          grep -q 'ROLLBACK to backend=oldbe ai=oldai' "$BASEDIR/test.log"
          ;;
        candidate_readiness_failure)
          grep -q 'NOT READY phase=candidate (last HTTP status: 503)' "$BASEDIR/test.log"
          grep -q 'READY phase=rollback (database and FastAPI connected)' "$BASEDIR/test.log"
          grep -q 'ROLLBACK to backend=oldbe ai=oldai' "$BASEDIR/test.log"
          ;;
        rollback_readiness_failure)
          grep -q 'ROLLBACK READINESS FAILED backend=oldbe ai=oldai' "$BASEDIR/test.log"
          ! grep -q 'ROLLBACK to' "$BASEDIR/test.log"
          ;;
      esac
      ! grep -q 'DONE backend=' "$BASEDIR/test.log"
      ;;
    success)
      printf 'migrate\nnewbe newai candidate\n' | diff -u - "$BASEDIR/events"
      grep -q 'READY phase=candidate (database and FastAPI connected)' "$BASEDIR/test.log"
      ;;
    review_success)
      grep -q 'REVIEW_GENERATOR_TAG=0123456789ab' "$BASEDIR/current.env"
      grep -qx active "$BASEDIR/review-profile"
      grep -q 'leren-review-generator:0123456789ab' "$BASEDIR/review-pull"
      ;;
    review_unhealthy)
      [ -e "$BASEDIR/review-removed" ] && [ ! -e "$BASEDIR/env/review-sources.json" ]
      grep -q 'ROLLBACK to backend=oldbe ai=oldai' "$BASEDIR/test.log"
      ;;
  esac
  ! compgen -G "$BASEDIR/.deploy-env.*" > /dev/null
  echo "PASS $CASE"
}

run_case invalid 1
run_case pull_failure 1
run_case migration_failure 1
run_case unhealthy 1
run_case unhealthy_tags 1
run_case unhealthy_ai_only 1
run_case candidate_readiness_failure 1
run_case rollback_readiness_failure 1
run_case success 0
run_case review_success 0
run_case review_bad_key 1
run_case review_unhealthy 1
