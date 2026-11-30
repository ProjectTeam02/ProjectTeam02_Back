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
  curl) echo '{"status":"UP"}' ;;
  aws)
    if [ "$1" = ecr ]; then echo fixture; exit 0; fi
    while [ "$1" != --path ]; do shift; done
    case "$2" in
      */backend/)
        for key in KAKAO_REST_API_KEY KAKAO_CLIENT_SECRET KAKAO_ALLOWED_REDIRECT_URIS KAKAO_OAUTH_CALLBACK_URL \
          KAKAO_APP_DEEP_LINK KAKAO_ALLOWED_APP_DEEP_LINKS KAKAO_WEB_RETURN_URL FASTAPI_INTERNAL_TOKEN; do
          printf '%s%s\t%s\n' "$2" "$key" candidate
        done
        printf '%sKAKAO_OAUTH_STORE_MODE\tpostgres\n' "$2"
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
      pull) [ "$CASE" != pull_failure ] ;;
      compose)
        case "$*" in
          *'version --short'*) echo 2.30.0 ;;
          *'run --rm migrate'*)
            echo migrate >> "$BASEDIR/events"
            [ "$CASE" != migration_failure ]
            ;;
          *'up -d'*)
            if grep -qx 'PREVIOUS=backend' "$BASEDIR/env/backend.env" &&
              grep -qx 'PREVIOUS=migrate' "$BASEDIR/env/migrate.env" &&
              grep -qx 'PREVIOUS=ai' "$BASEDIR/env/ai.env"; then phase=previous; else phase=candidate; fi
            printf '%s %s %s\n' "$BACKEND_TAG" "$AI_TAG" "$phase" >> "$BASEDIR/events"
            case "$CASE" in
              unhealthy|unhealthy_tags) [ "$phase" = previous ] ;;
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
  # Redirect the script's hard-coded paths solely in the temporary fixture copy.
  sed -e "s|^BASE=/opt/leren$|BASE='$BASEDIR'|" \
      -e "s|/var/lock/leren-deploy.lock|$BASEDIR/deploy.lock|" "$script" > "$BASEDIR/deploy/deploy.sh"
  local skip_migrate=0
  if [ "$CASE" = unhealthy_tags ]; then skip_migrate=1; fi
  SKIP_MIGRATE="$skip_migrate" bash "$BASEDIR/deploy/deploy.sh" "$tag" "$aitag" > "$BASEDIR/test.log" 2>&1 || status=$?
  [ "$status" -eq "$expected" ] || { cat "$BASEDIR/test.log"; return 1; }
  if [ "$expected" -ne 0 ]; then
    grep -qx 'BACKEND_TAG=oldbe' "$BASEDIR/current.env"
    grep -qx 'AI_TAG=oldai' "$BASEDIR/current.env"
    for kind in backend migrate ai; do grep -qx "PREVIOUS=$kind" "$BASEDIR/env/$kind.env"; done
  else
    grep -qx 'BACKEND_TAG=newbe' "$BASEDIR/current.env"
    grep -qx 'AI_TAG=newai' "$BASEDIR/current.env"
    grep -qx 'FASTAPI_INTERNAL_TOKEN=candidate' "$BASEDIR/env/backend.env"
    grep -qx 'MIGRATOR_FIXTURE=candidate' "$BASEDIR/env/migrate.env"
    grep -qx 'INTERNAL_API_TOKEN=candidate' "$BASEDIR/env/ai.env"
  fi
  case "$CASE" in
    invalid|pull_failure) [ ! -e "$BASEDIR/events" ] ;;
    migration_failure) [ "$(cat "$BASEDIR/events")" = migrate ] ;;
    unhealthy)
      printf 'oldbe oldai candidate\noldbe oldai previous\n' | diff -u - "$BASEDIR/events"
      ;;
    unhealthy_tags)
      printf 'newbe newai candidate\noldbe oldai previous\n' | diff -u - "$BASEDIR/events"
      ;;
    success)
      printf 'migrate\nnewbe newai candidate\n' | diff -u - "$BASEDIR/events"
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
run_case success 0
