#!/usr/bin/env bash
# Leren 운영 배포 스크립트 (EC2에서 root로 실행)
#   사용법: sudo bash /opt/leren/deploy/deploy.sh <백엔드 태그|current> <AI 태그|current>
#   예시  : sudo bash /opt/leren/deploy/deploy.sh 1a2b3c4d5e6f current   # 백엔드만 새 버전, AI는 그대로
#   옵션  : SKIP_MIGRATE=1  마이그레이션 건너뛰기 / API_HOST_PORT=3000  ALB가 보는 호스트 포트
# 순서: Parameter Store → env 파일 → 필수 설정 검사(백엔드·AI) → ECR pull → 마이그레이션 → 컨테이너 교체·헬스체크
#       → 실패하면 이전 버전으로 자동 복귀 → 기록(/opt/leren/deploy.log, current.env, 적용 모델 MODELS 줄)
#       → 성공하면 현재 버전(current.env)과 배포 파일을 S3 deploy/current/에 복사 (새 서버가 부팅할 때 읽음)
#   옵션  : RECORD_CURRENT=0  S3 기록 건너뛰기
set -Eeuo pipefail
umask 077

REGION=ap-northeast-2
ECR_REGISTRY=955094290134.dkr.ecr.${REGION}.amazonaws.com
BASE=/opt/leren
DEPLOY_DIR=$(cd "$(dirname "$0")" && pwd)
COMPOSE_FILE=$DEPLOY_DIR/docker-compose.prod.yml
STATE=$BASE/current.env
LOG=$BASE/deploy.log
RDS_CA=$BASE/certs/rds-ca.pem
RDS_CA_URL=https://truststore.pki.rds.amazonaws.com/${REGION}/${REGION}-bundle.pem
OPS_BUCKET=${LEREN_OPS_BUCKET:-leren-ops-955094290134}
CURRENT_PREFIX=s3://$OPS_BUCKET/deploy/current

log() { echo "$(date '+%F %T') $*" | tee -a "$LOG"; }
get_state() { grep -m1 "^$1=" "$STATE" 2>/dev/null | cut -d= -f2- || true; }

[ "$(id -u)" -eq 0 ] || { echo "root 권한이 필요해요: sudo bash $0 <백엔드 태그|current> <AI 태그|current>"; exit 1; }
[ $# -eq 2 ] || { echo "사용법: $0 <백엔드 태그|current> <AI 태그|current>"; exit 1; }
[ -f "$COMPOSE_FILE" ] || { echo "Compose 파일이 없어요: $COMPOSE_FILE"; exit 1; }

mkdir -p "$BASE/env" "$BASE/certs" "$BASE/ai/data"
exec 9>/var/lock/leren-deploy.lock
flock -n 9 || { echo "다른 배포가 진행 중이에요"; exit 1; }

# Compose 2.30 이상 필요 (env_file의 format: raw — 비밀값의 $, 따옴표를 그대로 전달)
CV=$(docker compose version --short 2>/dev/null || echo 0)
[ "$(printf '%s\n' 2.30.0 "${CV#v}" | sort -V | head -1)" = 2.30.0 ] \
  || { echo "Docker Compose 2.30 이상이 필요해요 (현재 $CV)"; exit 1; }

# 0) 배포할 태그 정하기 (current = 지금 실행 중인 태그 유지)
PREV_BACKEND_TAG=$(get_state BACKEND_TAG)
PREV_AI_TAG=$(get_state AI_TAG)
BACKEND_TAG=$1; [ "$BACKEND_TAG" = current ] && BACKEND_TAG=$PREV_BACKEND_TAG
AI_TAG=$2;      [ "$AI_TAG" = current ] && AI_TAG=$PREV_AI_TAG
[ -n "$BACKEND_TAG" ] && [ -n "$AI_TAG" ] || { echo "첫 배포에서는 두 태그를 모두 지정해야 해요"; exit 1; }
export ECR_REGISTRY BACKEND_TAG AI_TAG

trap 'log "FAIL backend=$BACKEND_TAG ai=$AI_TAG (line $LINENO)"' ERR
log "START backend=$BACKEND_TAG ai=$AI_TAG prev=${PREV_BACKEND_TAG:-none}/${PREV_AI_TAG:-none}"

# 1) 후보 환경을 별도로 준비한다. 활성 환경은 검증과 이미지 pull 후에만 교체한다.
ENV_WORK=$(mktemp -d "$BASE/.deploy-env.XXXXXX")
ENV_FILES=(backend.env migrate.env ai.env review-generator.env review-sources.json)
env_pending=0
compose_attempted=0

env_value() { sed -n "s/^$2=//p" "$1" 2>/dev/null | head -n 1 || true; }
PREV_REVIEW_TAG=$(env_value "$BASE/env/backend.env" REVIEW_GENERATOR_TAG)

review_profile() {
  REVIEW_GENERATOR_TAG=$1
  export REVIEW_GENERATOR_TAG
  COMPOSE=(docker compose -f "$COMPOSE_FILE")
  if [ -n "$REVIEW_GENERATOR_TAG" ]; then COMPOSE+=(--profile review-generator); fi
}

remove_review_generator() {
  docker compose -f "$COMPOSE_FILE" --profile review-generator rm --stop --force review-generator
}

restore_env() {
  local file
  for file in "${ENV_FILES[@]}"; do
    if [ -f "$ENV_WORK/previous/$file" ]; then
      cp -p "$ENV_WORK/previous/$file" "$ENV_WORK/restore" &&
        mv -f "$ENV_WORK/restore" "$BASE/env/$file" || return 1
    else
      rm -f "$BASE/env/$file" || return 1
    fi
  done
}

wait_for_readiness() {
  local phase=$1 status deadline=$((SECONDS + 60))
  local url="http://127.0.0.1:${API_HOST_PORT:-3000}/api/v1/health/ready"
  while (( SECONDS < deadline )); do
    if status=$(curl --silent --noproxy '*' --output /dev/null --write-out '%{http_code}' --max-time 3 "$url") &&
      [ "$status" = 200 ]; then
      log "READY phase=$phase (database and FastAPI connected)"
      return 0
    fi
    sleep 2
  done
  log "NOT READY phase=$phase (last HTTP status: ${status:-none})"
  return 1
}

finish_deploy() {
  local status=$?
  trap - EXIT
  if [ "$env_pending" -eq 1 ]; then
    if ! restore_env; then
      log "ROLLBACK ENV FAILED. Deployment staging retained for operator recovery."
      exit 1
    fi
    if [ "$compose_attempted" -eq 1 ] && [ -n "$PREV_BACKEND_TAG" ] && [ -n "$PREV_AI_TAG" ]; then
      if [ -n "$REVIEW_GENERATOR_TAG" ] && [ -z "$PREV_REVIEW_TAG" ]; then
        remove_review_generator || log "ROLLBACK REVIEW GENERATOR CLEANUP FAILED"
      fi
      review_profile "$PREV_REVIEW_TAG"
      # A running but unhealthy container can be reused when its tag and config are unchanged.
      if BACKEND_TAG=$PREV_BACKEND_TAG AI_TAG=$PREV_AI_TAG \
        "${COMPOSE[@]}" up -d --remove-orphans --force-recreate --wait --wait-timeout 180; then
        if wait_for_readiness rollback; then
          log "ROLLBACK to backend=$PREV_BACKEND_TAG ai=$PREV_AI_TAG (previous env restored)"
        else
          log "ROLLBACK READINESS FAILED backend=$PREV_BACKEND_TAG ai=$PREV_AI_TAG"
        fi
      else
        log "ROLLBACK CONTAINERS FAILED backend=$PREV_BACKEND_TAG ai=$PREV_AI_TAG"
      fi
    fi
  fi
  rm -rf -- "$ENV_WORK"
  exit "$status"
}
trap finish_deploy EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
mkdir "$ENV_WORK/candidate" "$ENV_WORK/previous"

# Parameter Store → root만 읽을 수 있는 후보 파일
load_env() {
  local path=$1 out=$2
  aws ssm get-parameters-by-path --region "$REGION" --path "$path" --recursive --with-decryption \
    --query 'Parameters[*].[Name,Value]' --output text \
  | while IFS=$'\t' read -r name value; do printf '%s=%s\n' "${name##*/}" "$value"; done > "$out.tmp"
  [ -s "$out.tmp" ] || { rm -f "$out.tmp"; echo "$path 에서 값을 읽지 못했어요"; return 1; }
  chmod 600 "$out.tmp" && mv "$out.tmp" "$out"
}
load_env /leren/prod/backend/ "$ENV_WORK/candidate/backend.env"
load_env /leren/prod/migrate/ "$ENV_WORK/candidate/migrate.env"
load_env /leren/prod/ai/      "$ENV_WORK/candidate/ai.env"

# 1-1) 카카오 로그인 필수 설정 확인. 없거나 맞지 않으면 마이그레이션·컨테이너 교체 전에 중단 (기존 서버 유지)
check_backend_env() {
  local f=$ENV_WORK/candidate/backend.env key missing=()
  for key in KAKAO_REST_API_KEY KAKAO_CLIENT_SECRET KAKAO_ALLOWED_REDIRECT_URIS KAKAO_OAUTH_CALLBACK_URL \
             KAKAO_APP_DEEP_LINK KAKAO_ALLOWED_APP_DEEP_LINKS KAKAO_OAUTH_STORE_MODE KAKAO_WEB_RETURN_URL; do
    grep -q "^${key}=." "$f" || missing+=("$key")
  done
  [ ${#missing[@]} -eq 0 ] || { log "FAIL Parameter Store /leren/prod/backend/ 필수 값 없음: ${missing[*]}"; return 1; }
  grep -qx 'KAKAO_OAUTH_STORE_MODE=postgres' "$f" \
    || { log "FAIL KAKAO_OAUTH_STORE_MODE는 운영에서 postgres여야 해요"; return 1; }
  if grep -q '^KAKAO_WEB_RETURN_URL=http://' "$f" && ! grep -qx 'KAKAO_ALLOW_LOOPBACK_WEB_RETURN=true' "$f"; then
    log "FAIL KAKAO_WEB_RETURN_URL이 http://이면 KAKAO_ALLOW_LOOPBACK_WEB_RETURN=true가 필요해요"; return 1
  fi
}
check_backend_env || exit 1

# 1-2) AI 운영 필수 설정 확인. 튜터·문제 생성 모델은 공통 LLM_MODEL에 맡기지 않고 전용 값으로 명시해야 함
#      없거나 맞지 않으면 마이그레이션·컨테이너 교체 전에 중단 (기존 서버 유지)
check_ai_env() {
  local f=$ENV_WORK/candidate/ai.env key missing=()
  for key in ENVIRONMENT INTERNAL_API_TOKEN OPENROUTER_API_KEY DATABASE_URL VECTOR_STORE_SCHEMA \
             TUTOR_LLM_MODEL QUESTION_GENERATION_LLM_MODEL; do
    grep -q "^${key}=." "$f" || missing+=("$key")
  done
  [ ${#missing[@]} -eq 0 ] || { log "FAIL Parameter Store /leren/prod/ai/ 필수 값 없음: ${missing[*]}"; return 1; }
  grep -qx 'ENVIRONMENT=production' "$f" \
    || { log "FAIL /leren/prod/ai/ENVIRONMENT는 운영에서 production이어야 해요"; return 1; }
  grep -qx 'VECTOR_STORE_SCHEMA=ai' "$f" \
    || { log "FAIL /leren/prod/ai/VECTOR_STORE_SCHEMA는 ai여야 해요"; return 1; }
  # 내부 토큰은 값을 출력하지 않고 두 파일이 같은지만 비교
  [ "$(grep -m1 '^INTERNAL_API_TOKEN=' "$f" | cut -d= -f2-)" = \
    "$(grep -m1 '^FASTAPI_INTERNAL_TOKEN=' "$ENV_WORK/candidate/backend.env" | cut -d= -f2-)" ] \
    || { log "FAIL backend/FASTAPI_INTERNAL_TOKEN과 ai/INTERNAL_API_TOKEN이 달라요"; return 1; }
}
check_ai_env || exit 1

# 생성기 활성화는 태그로 명시합니다. 승인 스냅샷은 확정한 S3 키에서 가져와
# 다른 환경 파일과 함께 검증·교체·복구합니다.
stage_review_generator() {
  local backend="$ENV_WORK/candidate/backend.env" generator="$ENV_WORK/candidate/review-generator.env"
  local origin key manifest_key
  origin=$(env_value "$backend" REVIEW_GENERATOR_URL)
  key=$(env_value "$backend" REVIEW_GENERATOR_API_KEY)
  if [ -z "$REVIEW_GENERATOR_TAG" ]; then
    [ -z "$origin" ] && [ -z "$key" ] || { log "FAIL 생성기 URL·키에 대응하는 배포 태그가 필요해요"; return 1; }
    return 0
  fi
  [[ "$REVIEW_GENERATOR_TAG" =~ ^[0-9a-f]{12}$ ]] && [ "$origin" = 'http://review-generator:8000' ] && [ -n "$key" ] \
    || { log "FAIL 생성기 태그·내부 URL·키를 확인해 주세요"; return 1; }
  load_env /leren/prod/review-generator/ "$generator"
  [ "$key" = "$(env_value "$generator" LEREN_INTERNAL_API_KEY)" ] \
    || { log "FAIL 백엔드와 생성기의 내부 키가 달라요"; return 1; }
  manifest_key=$(env_value "$generator" REVIEW_SOURCE_MANIFEST_KEY)
  [[ "$manifest_key" =~ ^deploy/review-generator/approved/[A-Za-z0-9._-]+\.json$ ]] \
    || { log "FAIL 승인 목록의 S3 키가 올바르지 않아요"; return 1; }
  aws s3 cp "s3://$OPS_BUCKET/$manifest_key" "$ENV_WORK/candidate/review-sources.json" \
    --region "$REGION" --only-show-errors
  [ -s "$ENV_WORK/candidate/review-sources.json" ]
  # 읽기 전용으로 마운트하며 컨테이너의 비루트 사용자가 읽을 수 있게 합니다.
  chmod 644 "$ENV_WORK/candidate/review-sources.json"
}
review_profile "$(env_value "$ENV_WORK/candidate/backend.env" REVIEW_GENERATOR_TAG)"
stage_review_generator

# 2) RDS 인증서 (없을 때만 내려받기)
if [ ! -s "$RDS_CA" ]; then
  curl -fsSL "$RDS_CA_URL" -o "$RDS_CA.tmp" && mv "$RDS_CA.tmp" "$RDS_CA"
fi
chmod 644 "$RDS_CA"
[ -n "$(ls -A "$BASE/ai/data" 2>/dev/null)" ] || log "WARN $BASE/ai/data 가 비어 있어요 (AI 자료 파일 확인 필요)"

# 3) ECR에서 이미지 받기
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$ECR_REGISTRY" > /dev/null
docker pull -q "$ECR_REGISTRY/leren-backend:$BACKEND_TAG"
docker pull -q "$ECR_REGISTRY/leren-ai:$AI_TAG"
if [ -n "$REVIEW_GENERATOR_TAG" ]; then
  docker pull -q "$ECR_REGISTRY/leren-review-generator:$REVIEW_GENERATOR_TAG"
fi

for file in "${ENV_FILES[@]}"; do
  if [ -f "$BASE/env/$file" ]; then
    cp -p "$BASE/env/$file" "$ENV_WORK/previous/$file"
  fi
done
env_pending=1
for file in "${ENV_FILES[@]}"; do
  if [ -f "$ENV_WORK/candidate/$file" ]; then
    mv -f "$ENV_WORK/candidate/$file" "$BASE/env/$file"
  else
    rm -f "$BASE/env/$file"
  fi
done

# 4) DB 마이그레이션 (백엔드 버전이 바뀔 때만). 실패하면 여기서 멈추고 기존 컨테이너는 그대로
if [ "${SKIP_MIGRATE:-0}" != 1 ] && [ "$BACKEND_TAG" != "$PREV_BACKEND_TAG" ]; then
  log "MIGRATE backend=$BACKEND_TAG"
  "${COMPOSE[@]}" --profile tools run --rm migrate
fi

# 5) 컨테이너 교체 → 헬스체크 통과까지 대기. 실패하면 이전 버전으로 되돌림
compose_attempted=1
if [ -z "$REVIEW_GENERATOR_TAG" ] && [ -n "$PREV_REVIEW_TAG" ]; then
  remove_review_generator
fi
if ! "${COMPOSE[@]}" up -d --remove-orphans --wait --wait-timeout 180; then
  log "UNHEALTHY backend=$BACKEND_TAG ai=$AI_TAG"
  "${COMPOSE[@]}" ps || true
  exit 1
fi
if ! wait_for_readiness candidate; then
  exit 1
fi

# 6) 기록
printf 'BACKEND_TAG=%s\nAI_TAG=%s\n' "$BACKEND_TAG" "$AI_TAG" > "$ENV_WORK/state"
if [ -n "$REVIEW_GENERATOR_TAG" ]; then
  printf 'REVIEW_GENERATOR_TAG=%s\n' "$REVIEW_GENERATOR_TAG" >> "$ENV_WORK/state"
fi
chmod 644 "$ENV_WORK/state"
mv -f "$ENV_WORK/state" "$STATE"
env_pending=0

# 6-1) 실제 적용된 AI 모델 기록 (deploy.log에서 배포별 모델 추적용). 확인에 실패해도 배포 결과는 바꾸지 않음
MODELS=$("${COMPOSE[@]}" exec -T ai python -c "from app.core.config import get_settings as g; s=g(); t=s.for_tutor(); q=s.for_question_generation(); print(f'env={s.environment} tutor={t.llm_model} fallback={s.tutor_fallback_llm_model if s.tutor_fallback_enabled else None} qg={q.llm_model} embed={s.embedding_model}')" 2>/dev/null || echo "확인 실패")
log "MODELS ai=$AI_TAG $MODELS"

# 6-2) 현재 버전을 S3에 기록. Auto Scaling으로 새로 뜨는 서버가 이 값을 읽어 같은 버전으로 시작함
#      기록에 실패해도 배포 자체는 성공이므로 경고만 남김 (다음 배포에서 다시 기록)
if [ "${RECORD_CURRENT:-1}" = 1 ]; then
  if aws s3 cp "$STATE" "$CURRENT_PREFIX/current.env" --region "$REGION" --only-show-errors &&
    aws s3 cp "$COMPOSE_FILE" "$CURRENT_PREFIX/docker-compose.prod.yml" --region "$REGION" --only-show-errors &&
    aws s3 cp "$DEPLOY_DIR/deploy.sh" "$CURRENT_PREFIX/deploy.sh" --region "$REGION" --only-show-errors; then
    log "RECORDED $CURRENT_PREFIX backend=$BACKEND_TAG ai=$AI_TAG"
  else
    log "WARN S3 기록 실패 ($CURRENT_PREFIX). 새 서버가 이전 버전으로 시작할 수 있어요"
  fi
fi

# 7) 정리: 저장소별로 현재·직전 이미지만 남기기
for repo in leren-backend leren-ai; do
  if [ "$repo" = leren-backend ]; then keep=$BACKEND_TAG; prev=${PREV_BACKEND_TAG:-none}; else keep=$AI_TAG; prev=${PREV_AI_TAG:-none}; fi
  docker images "$ECR_REGISTRY/$repo" --format '{{.Tag}}' | grep -vxF -e "$keep" -e "$prev" \
    | xargs -r -I{} docker rmi "$ECR_REGISTRY/$repo:{}" > /dev/null 2>&1 || true
done
docker image prune -f > /dev/null 2>&1 || true

log "DONE backend=$BACKEND_TAG ai=$AI_TAG"
"${COMPOSE[@]}" ps
echo "== /health: $(curl -s "http://127.0.0.1:${API_HOST_PORT:-3000}/health" || echo 응답없음)"
