# API 연동 가이드

## 로컬 주소

- Backend: `http://localhost:3000`
- Swagger: `http://localhost:3000/api-docs`
- OpenAPI JSON: `http://localhost:3000/api-docs.json`
- FastAPI: `http://localhost:8000`
- Readiness: `GET /api/v1/health/ready`

## 환경변수

백엔드 `.env`는 로컬에서만 만들고 Git에 커밋하지 않는다.

```dotenv
DB_HOST=127.0.0.1
DB_PORT=5432
DB_NAME=leren
DB_USER=app_user
DB_PASSWORD=<local-password>
FASTAPI_BASE_URL=http://127.0.0.1:8000
FASTAPI_INTERNAL_TOKEN=<AI .env의 INTERNAL_API_TOKEN과 동일한 값>
JWT_ACCESS_SECRET=<로컬 랜덤 값>
JWT_REFRESH_SECRET=<로컬 랜덤 값>
```

AI 서버의 `OPENROUTER_API_KEY`는 AI 저장소 `.env`에서만 관리한다.

## 인증 흐름

1. `POST /api/v1/auth/signup` 또는 `/login`
2. 응답 `data.accessToken`을 보관
3. 보호 API 호출 시 `Authorization: Bearer <accessToken>` 전송
4. 로그아웃하면 해당 세션의 Access Token도 즉시 거부된다.

## 테스트 알림

사용자가 학습 알림 화면에서 테스트를 눌렀을 때만 호출한다. 먼저 `PUT /api/v1/users/me/devices`로 이 앱 설치의 `deviceUuid`, 권한과 Expo 토큰을 등록한다. 테스트 요청에는 같은 식별자와 앱에서 새로 생성한 UUID v4만 넣는다.

```http
POST /api/v1/users/me/devices/test-push
Authorization: Bearer <accessToken>
Content-Type: application/json

{"deviceUuid":"install-example","testId":"310bfde9-d5ed-47ab-a014-46a899581a4f"}
```

- 로그인한 사용자의 활성 기기 중 식별자가 일치하고 권한과 토큰이 있는 한 대에만 발송한다. 발송 문구는 서버에서 정한다. 추가 요청 필드나 쿼리는 422로 거절한다.
- HTTP 200과 `data.accepted=true`는 Expo가 요청을 접수했다는 뜻이다. 응답과 알림 데이터에 같은 `testId`가 담긴다. 앱은 `type=TEST_PUSH`와 해당 ID가 일치하는 알림을 사용자가 누르거나 직접 도착을 확인할 때 수신 완료를 표시한다. [Expo 재전송 유효 시간](https://docs.expo.dev/push-notifications/sending-notifications/#message-request-format)은 60초로 설정했다.
- 409 `PUSH_DEVICE_NOT_READY`이면 권한과 기기 등록을 다시 확인한다. Expo가 `DeviceNotRegistered`를 반환하면 발송에 사용한 토큰이 그대로 남아 있는 기기만 비활성화한다.
- 서버 프로세스마다 인증과 입력 검사를 통과한 요청부터 같은 계정의 다음 요청까지 15초 간격을 둔다. IP를 공유해도 계정별로 계산한다. 429 `RATE_LIMITED`이면 응답의 `Retry-After` 초가 지난 후 다시 시도할 수 있다.
- 503 `PUSH_SEND_FAILED`는 Expo 거절이나 연결 오류, 시간 초과 등으로 접수를 확인할 수 없다는 뜻이다. 자동으로 재전송하지 않는다. DB 연결 장애는 503 `SERVICE_UNAVAILABLE`로 구분한다.

테스트는 예약 알림 스케줄러를 거치지 않는다. 학습 일정, 알림 설정, 일일 발송 횟수와 발송 이력을 변경하지 않는다. 실제 예약 알림은 별도로 설정한 시간에 확인한다.

## Tutor 흐름

```http
POST /api/v1/tutor/conversations
Authorization: Bearer <accessToken>
Content-Type: application/json
```

생성된 `data.conversationId`를 이후 메시지 요청의 `conversationId`로 사용한다.

```http
POST /api/v1/tutor/messages
Authorization: Bearer <accessToken>
Idempotency-Key: <unique-request-key>
Content-Type: application/json
```

FastAPI 호출 계약은 `src/clients/fastapi.client.js`와 `docs/api-contract.md`를 기준으로 한다. FastAPI timeout 또는 연결 실패는 Backend에서 503으로 변환한다.

### 대화 제목

`GET /api/v1/tutor/conversations`의 `data.items[].title`에는 사용자가 정한 제목이 담긴다. 지정한 제목이 없는 기존 대화도 첫 사용자 질문을 한 줄로 정리해 반환한다. 100자를 넘으면 앞 99자에 말줄임표를 붙인다. 질문도 없는 대화는 `null`이다.

```http
PATCH /api/v1/tutor/conversations/{id}
Authorization: Bearer <accessToken>
Content-Type: application/json

{"title":"화폐의 세 가지 기능"}
```

경로의 `{id}`는 목록의 `conversationId`다. 제목만 한 줄로 전달하며 양쪽 공백 제거 후 1~100자여야 한다. 성공하면 HTTP 200과 함께 변경한 대화 객체를 `data`로 반환한다. 제목 변경은 마지막 대화 시각, 질문 횟수, 메시지에 영향을 주지 않는다. 다른 계정의 대화와 없는 대화는 동일하게 404를 반환한다. 잘못된 UUID, 빈 제목, 제어 문자, 줄바꿈, 추가 필드는 422로 거절한다.

## 퀴즈 제출

`POST /api/v1/quizzes/{id}/submit`에서 `id`는 TypeORM `questions.question_id`(API quizId)다. ERD의 `learning_attempts`와 연결하기 위해 `attemptId`가 필요하다. 재시도 가능한 제출에는 동일한 `Idempotency-Key`를 사용한다. 같은 키를 다른 답안에 사용하면 409를 반환한다.

현재 보상 지급은 EXP/Gold ledger의 최종 ERD 합의 전까지 연결하지 않는다.

## 오류 처리

- `401`: 인증 실패 또는 폐기된 세션
- `403`: 다른 사용자 리소스 접근
- `404`: 리소스 없음 또는 승인 문제 없음
- `409` 멱등성 키/중복 제출 충돌 또는 테스트 기기 등록 확인 필요
- `422`: 요청 형식 및 UUID 검증 실패
- `429` 일일 Tutor quota 또는 요청 횟수 초과
- `503` FastAPI/DB 사용 불가, Expo 접수 실패 또는 시간 초과

## 실행 순서

```bash
# PostgreSQL에서 leren DB와 app 스키마 준비
npm install
npm run db:migrate
npm run dev

# AI 저장소
cd ../ProjectTeam02_AI
.venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000
```

두 서버 실행 후 `/api/v1/health/ready`가 `READY`인지 확인한다. 실제 OpenRouter 호출은 비용과 API key 상태를 확인한 뒤 별도 통합 테스트로 수행한다.
