# Leren Backend API 계약

## 실행 및 문서화

- 서버: `npm run dev` (기본 포트 `3000`)
- Swagger UI: `http://localhost:3000/api-docs`
- OpenAPI JSON: `http://localhost:3000/api-docs.json`
- 인증이 필요한 API는 `Authorization: Bearer <access-token>`을 사용한다.

## 1차 Usecase 엔드포인트

| 영역 | 메서드 | 경로 |
| --- | --- | --- |
| Auth | POST | `/api/v1/auth/signup`, `/login`, `/refresh`, `/logout`, `/kakao` |
| Users | GET/PATCH | `/api/v1/users/me`, `/api/v1/users/me/notifications` |
| Notifications | GET/PATCH | `/api/v1/users/me/notification-settings` |
| Notifications | PUT, DELETE | `/api/v1/users/me/devices`, `/api/v1/users/me/devices/{deviceUuid}` |
| Notifications | POST | `/api/v1/users/me/devices/test-push` · [등록된 기기 한 대로 테스트 알림 발송](api-integration-guide.md#테스트-알림) |
| Tutor | GET/POST | `/api/v1/tutor/conversations`, `/api/v1/tutor/messages`, `/api/v1/tutor/usage`, `/api/v1/tutor/personalization` |
| Tutor | PATCH | `/api/v1/tutor/conversations/{id}` — [내 대화 제목 변경](api-integration-guide.md#대화-제목) |
| Quiz | GET/POST | `/api/v1/quizzes/generate`, `/api/v1/quizzes/{id}/submit` |
| Health | GET | `/health`, `/api/v1/health/ready`, `/api/v1/health/dependencies` |

상세 요청·응답 스키마와 오류 응답은 Swagger의 `Try it out`에서 확인한다. 비밀번호, JWT secret, 내부 토큰 등 민감한 값은 응답과 로그에 포함하지 않는다.

## Node.js → FastAPI 내부 호출

Tutor 메시지 요청은 백엔드가 인증·소유권·사용량·대화 저장을 담당한 뒤 FastAPI의 다음 계약으로 전달한다.

`POST {FASTAPI_BASE_URL}/internal/v1/tutor/answer`

요청 헤더:

```http
Content-Type: application/json
x-internal-api-key: <FASTAPI_INTERNAL_TOKEN>
```

요청 본문 핵심 필드:

```json
{
  "requestId": "uuid",
  "conversationId": "uuid",
  "userId": "uuid",
  "question": "사용자 질문",
  "modelTier": "BASIC",
  "history": [],
  "summary": null,
  "summaryUntilSeq": null,
  "context": {},
  "knowledgeScope": {},
  "personalizedContext": {},
  "verifiedContext": {}
}
```

`personalizedContext`는 Backend가 인증된 사용자의 학습·복습 제출 기록에서
계산한 신호다. 오개념 가설은 `learning.misconception_hypotheses`(#164)가 단일 출처이고,
#179가 `learnerProfile`에 취약도를 더한다.

- 취약도 = 오답률 0.40 + 반복 오답 0.25 + 재평가(복습) 실패 0.20 + 최근 취약도 0.15
  (`personalization/weakness.js`). `estimatedMastery = 1 - weaknessScore`.
- 제출 0건이면 점수를 보내지 않고 `uncertainty=1`, `dataSufficiency=NONE`만 보낸다.
  재평가 0건·마지막 학습 시각 결측은 해당 성분을 0.5로 두고 `uncertainty`를 높인다.
- `teachingStrategy`: 근거 제출 2건 미만 가설(단일 오답)·데이터 부족이면 `DIAGNOSTIC_CHECK_V1`.
- 선수 개념 `learnerConceptMastery`는 본인 기록이 있는 승인된 선수 개념에만 붙는다.
- 학습 신호가 전혀 없는 학습자는 기존처럼 `personalizedContext`를 보내지 않는다.

`verifiedContext`는 승인된 개념·출처·라이선스 경계이며, AI는 `VERIFIED` 상태의
source document ID만 검색하고 `BLOCKED`면 검색 없이 근거 부족으로 답한다(Fail-Closed).
미승인 선수 관계는 개념을 막지 않고 목록에서 제외한다. `TUTOR_VERIFIED_CONTEXT_ENABLED=true`일
때만 보낸다(기본 false).

**배포 순서**: `verifiedContext`, `learnerProfile.uncertainty/dataSufficiency/weaknessComponents`는
AI `b7b9dfb`(2026-11-24) 이상, `eligibleQuestionCandidates`는 AI `5b147e3`(2026-11-26) 이상만 받는다.
그 이전 AI 이미지는 모르는 키를 422로 거절 → 외부 503이 되므로 AI 이미지를 먼저(또는 같은
deploy 실행에서) 올린다.

`GET /api/v1/tutor/personalization`(로그인 필수, `conceptCode`·`conceptId`·`stageId`만 허용)에서
같은 Context, 취약도 기반 추천, 본인이 아직 풀지 않은 공개 재평가 문항 후보(최대 3개)를
조회할 수 있다. 복습 답안 저장 후 다음 요청에서 취약도가 다시 계산된다.

FastAPI 응답의 `answer`, `rewrittenQuery`, `groundingStatus`, `historyFromSeq`, `sources`, `usage`를 그대로 보존하여 Node.js 소유 AI 테이블에 저장한다. FastAPI가 응답하지 않거나 timeout(`FASTAPI_TIMEOUT_MS`, 기본 50초 — AI 내부 상한 45초보다 길게)이 발생하면 외부 API에는 HTTP 503과 `튜터가 바쁩니다`를 반환한다. 재시도는 하지 않는다(LLM 호출은 멱등하지 않으며 AI가 단계별 재시도·대체 모델을 이미 수행). 앱은 같은 `clientMessageId`로 재요청하면 완료된 답변을 그대로 받는다.

긴 대화는 Backend가 누적 요약을 만든다(`src/modules/tutor/conversationSummary.js`). 요약되지 않은 완료 메시지가 10개를 넘으면 최근 6개를 남기고 앞 턴을 결정적으로 축약(질문 앞부분 + 답변 첫 문장, 1500자 이하)해 `tutor.ai_conversation_summaries`에 추가하고 `ai_conversations.summary·summary_until_seq`를 갱신한다. 다음 요청부터 `summary·summaryUntilSeq`로 전달되며 답변의 `ai_messages.summary_id`에 사용한 요약을 기록한다. 요약 실패는 답변을 실패시키지 않는다. `TUTOR_SUMMARY_ENABLED=false`로 끌 수 있다.

## 오류 및 상태 코드

- `400/422`: 입력 검증 실패
- `401`: JWT 또는 내부 서비스 인증 실패
- `403`: 다른 사용자 리소스 접근
- `404`: 리소스 없음
- `409`: 중복 요청 또는 이미 처리된 상태
- `429`: 일일 AI 사용량 초과
- `503`: PostgreSQL/FastAPI 연결 불가 또는 timeout

## 현재 검증 범위

`npm test`는 외부 DB와 FastAPI 없이 실행되는 계약·검증 테스트다. TypeORM migration 적용, PostgreSQL 연결, FastAPI 모델 호출은 각 서비스를 실행한 통합 환경에서 별도로 검증해야 한다.
