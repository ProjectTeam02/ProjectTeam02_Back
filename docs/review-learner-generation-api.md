# Issue #215 학습자 추가 문항 요청과 검수

## 프론트·백엔드 계약

경로는 `/api/v1/reviews/items/{questionId}/reserve/generation`입니다. `questionId`에는 오답 목록에서 얻은 **실제 오답 원문 버전** `originalQuestionId`를 사용합니다. POST와 GET 모두 본인 Bearer 토큰이 필요하고 쿼리와 본문을 생략합니다.

| 요청 | 응답 |
| --- | --- |
| POST + `Idempotency-Key` | 생성 예약이 있으면 202, 전량 재사용 또는 기존 작업 재조회는 200입니다. 키는 공백 없는 ASCII 1~100자이며 같은 버튼 요청을 재전송할 때 유지합니다. 사용자가 소진 화면에서 명시적으로 요청할 때 호출합니다. |
| GET | `data.job`에 본인·개념의 최신 작업을 반환합니다. 이력이 없거나 재요청이 가능하면 null입니다. 재요청 가능 시에만 `data.retryableJob`으로 실패 작업을 제공합니다. 화면 진입·재접속 시에는 GET을 사용합니다. |
| 기존 예비 GET·POST | READY 후 예비 조회·시작 경로를 다시 호출합니다. 서버가 승인된 본인 문항을 예비 풀에 추가하고, 기존 응시·제출·결과로 처리합니다. |

작업 DTO는 `requestId`, `conceptId`, `status`, `questionCount`, `failureCode`, `canRetry`, `requestedAt`, `generationCompletedAt`을 반환합니다. `questionCount`는 저장된 문항 수입니다. 문항 내용, 보기, 정답, 출처 상세는 작업 DTO에 포함되지 않습니다.

| 상태 | 서버 판정 |
| --- | --- |
| `ACCEPTED` | DB 예약 커밋 완료. 아직 전송권 획득 전입니다. |
| `GENERATING` | 조건부 UPDATE로 전송권을 획득했습니다. |
| `PENDING_REVIEW` | 생성기 결과를 검사해 문항·보기를 저장했습니다. 사람 승인 대기 중입니다. |
| `READY` | 승인과 출처가 유효한 본인 또는 배정 문항을 조회할 수 있습니다. 남은 문제는 예비 GET의 진행률로 확인합니다. |
| `FAILED` | 생성·저장·검수 실패, 승인 효력 상실 또는 전송 유효 시간 만료입니다. 원인은 정규화된 `failureCode`로 구분합니다. |

### 생성 실패 후 다시 요청

생성기가 활성화되어 있고 예비 문항을 전부 푼 경우, 최신 작업이 다음 사유로 실패했으며 해당 작업에 저장된 생성 문항이 없으면 `canRetry: true`입니다. 배포 전 실패한 작업도 같은 기준으로 판정합니다.

- `GENERATOR_REPORTED_FAILURE`는 생성기가 해당 요청의 실패를 명시한 경우입니다.
- `DUPLICATE_GENERATED_QUESTION`은 새 문항이 중복으로 판정된 경우입니다.
- `DISPATCH_EXPIRED`는 전송 전에 예약이 만료된 경우입니다.

GET에서는 기존 앱이 새 요청 버튼을 표시할 수 있게 `job: null`과 `retryableJob`을 함께 반환합니다. 새 앱은 `retryableJob`으로 실패 사유를 안내할 수 있습니다. 사용자가 다시 요청할 때만 **새 키로 POST**합니다. GET이나 같은 키의 POST는 생성을 시작하지 않습니다. POST 응답은 항상 `data.job`에 해당 키의 작업을 반환합니다.

전송 결과가 불명확한 경우, 검수 반려, 승인 취소, 저장 오류 등은 기존 실패를 유지합니다. 이전 요청의 키를 재전송해도 원래 작업을 반환하며, 뒤이어 접수된 최신 작업의 상태는 GET으로 확인합니다.

### 승인 문항 우선 배정

기존 오답 증거와 예비 문항 소진을 확인한 후 `REVIEW_GENERATOR_QUESTION_COUNT` 안에서 다음 순서로 처리합니다.

1. 검수자가 재사용을 허용한 묶음에서 동일한 개념·학습 목표·난이도·유형의 유효한 문항을 찾습니다. 같은 원문에서 같은 오답을 선택한 경우 우선합니다. 학습 목표가 없으면 재사용하지 않습니다.
2. 이미 접하거나 배정받은 문항 코드와 숫자·공백만 바뀐 형태를 제외합니다. `review.reserve_assignments`의 `request_id`는 수신자 요청입니다. 원래 생성 요청과 풀이 이력은 서로 섞지 않습니다.
3. 모두 배정되면 AI 호출 없이 200과 `READY`를 반환합니다. 재사용만 한 요청은 실제 생성 비용 집계에서 제외합니다. `learnerReview.reuseCount`와 `generateCount`는 배정 수와 생성 요청 수입니다.
4. 예를 들어 목표 3개 중 2개만 배정되면 202와 `READY`로 2개를 즉시 제공하고 1개만 생성합니다. 재사용분을 다 풀면 새 문항의 생성·검수 상태가 표시됩니다. 승인 후 다시 `READY`가 되면 예비 조회를 갱신합니다. 반려·실패해도 먼저 배정된 문항은 유지됩니다. 준비 알림은 새로 검수 승인한 묶음에 한해 수신 동의한 요청자에게만 보냅니다.
5. 배정 이후에도 목록·시작·제출·조회에서 원본 승인, 배정 대상, 문서 버전과 라이선스를 확인합니다. 응답에 원래 요청자나 오답 정보를 포함하지 않습니다.

POST의 `requestId`는 항상 수신자 본인의 작업 ID입니다. 혼합 배정에서 먼저 받은 문항만 준비된 동안에는 GET의 `requestId`로 고정된 배정 묶음 ID를, `generationRequestId`로 해당 사용자의 생성 작업 ID를 반환합니다. 검수 대기 및 신규 승인 후에는 원래 작업 ID를 사용합니다. 이 구분으로 같은 준비 ID를 한 번만 갱신하는 앱에서도 두 차례 모두 목록을 다시 읽습니다. 전량 재사용 뒤 모든 배정이 철회되면 기존 요청은 `READY` 0건으로 조회되고 새 키로 요청할 수 있습니다.

오답 증거가 없으면 404, 미인증이면 401입니다. 시작 가능한 작업이 없고 현재 풀이 상태가 `AVAILABLE`, `EMPTY`, `UNAVAILABLE`이면 409입니다. `details.state`로 사유를 구분합니다. 예비가 소진됐어도 어댑터와 정책이 없으면 503 `REVIEW_GENERATOR_NOT_CONFIGURED`입니다. 진행·검수 대기 중에는 다른 키를 보내도 기존 작업을 반환하며, 그 키를 나중에 재전송해도 같은 작업을 반환합니다. 성공한 배치까지 푼 다음 명시적으로 요청하면 새 키로 별도 작업을 예약할 수 있습니다.

### 요청 예시

```http
POST /api/v1/reviews/items/{originalQuestionId}/reserve/generation
Authorization: Bearer <accessToken>
Idempotency-Key: user-action-unique-key
```

격리 통합 테스트에서 새 명시 요청은 202, 동시 재전송은 200과 같은 작업 ID를 반환했습니다. GET에서 `GENERATING → PENDING_REVIEW → READY` 전이를 확인했습니다. 이때 생성 대기에는 저장 문항 0개, 검수 대기에는 테스트용 배치 2개가 집계됐습니다. 모의 전송 실패는 GET 200의 `FAILED`와 `GENERATOR_OUTCOME_UNKNOWN`을 반환했습니다. 전체 관측 응답은 통합 테스트에 `LEREN_GENERATION_EVIDENCE_PATH`를 지정해 JSON으로 기록할 수 있습니다.

## 새 문제 준비 알림

기존 `GET/PATCH /api/v1/users/me/notification-settings`의 선택 필드 `reviewReadyEnabled`로 신청합니다. 기본값은 꺼짐입니다. 구버전 서버에서 필드가 생략되면 앱은 스위치를 숨기고 저장 요청에서도 제외합니다. 기존 계정의 학습 알림과 시각은 유지합니다.

1. DB 마이그레이션 `ReviewReadyNotification1796400000000` 적용 후 API 서버와 검수 도구를 함께 업데이트합니다. 검수 도구에서 승인할 때 수신에 동의한 요청자만 `learnerReview.notificationStatus`가 `PENDING`이 됩니다. 이전 승인 이력은 발송하지 않습니다.
2. `PUSH_SCHEDULER_ENABLED=true`이면 1분마다 서버별 최대 20건을 처리합니다. 처리 직전에 신청 상태, 원문 오답, 공개된 출처와 남은 문항, 기기 권한과 토큰을 다시 확인합니다. 승인 후 24시간이 지났거나 더 이상 풀 문제가 없으면 건너뜁니다.
3. 푸시 `data`에는 `type=REVIEW_READY`와 `originalQuestionId`만 담습니다. 앱이 로그인한 회원의 복습 노트에서 일치하는 원문을 찾아 유사 문항을 엽니다.

한 요청으로 여러 문제가 승인돼도 활성 기기당 한 번만 발송을 시도합니다. 여러 서버가 동작할 때 `FOR UPDATE SKIP LOCKED`로 한 서버만 선점합니다. 상태는 `CLAIMED`에서 `SENT`, `FAILED`, `SKIPPED` 중 하나로 바뀝니다. `SENT`는 Expo가 한 기기 이상을 접수했다는 의미입니다. 발송 중 서버가 중단돼 `CLAIMED`에 남은 경우와 전송 결과가 불명확한 경우는 중복 방지를 위해 자동 재발송하지 않습니다.

## 저장·동시성·복구

`tutor.ai_requests`의 `QUESTION_GEN`, `RESERVED/SUCCEEDED/FAILED`, `user_id`, 고유 멱등 키, `knowledge_scope`를 사용합니다. 학습자 작업은 `knowledge_scope.learnerReview`로 구분해 기존 내부 생성 작업과 공존합니다. 요청은 사용자 잠금과 사용자·개념 잠금 순으로 검사합니다. 복습 시작·제출과 같은 사용자 잠금을 사용해 소진 판정과 예약을 직렬화합니다. 다른 요청 키는 기존 작업에 중복 키로 기록합니다.

예약 트랜잭션 종료 후 단 한 프로세스가 조건부 UPDATE로 전송권을 획득합니다. 생성기 호출 동안 DB 트랜잭션을 열지 않습니다. 문항·보기를 저장할 때 작업 행을 다시 잠그고 유효 시간을 확인한 뒤 작업 상태를 같은 트랜잭션에서 갱신합니다. PostgreSQL 시각 기준 유효 시간이 넘으면 GET이나 POST에서 만료 처리합니다. 전송 전 만료는 `DISPATCH_EXPIRED`, 전송 이후 결과 불확실은 `GENERATOR_OUTCOME_UNKNOWN`입니다. 뒤늦은 결과는 저장할 수 없습니다. 장기 큐나 자동 재시도 대신 다음 조회·요청에서 만료를 확정하는 방식입니다.

중복 문항은 같은 개념의 기존 문항과 새 배치 내 본문을 유니코드 정규화, 공백 정리, 대소문자 통일 후 비교합니다. 동일 개념 저장·승인에 DB 잠금을 사용합니다. 재사용 승인과 배정 시에는 숫자와 일부 문장 부호를 정규화한 본문도 비교합니다. 다른 표현으로 바꾼 의미상 중복은 사람이 검수합니다.

## DB·검수 담당자

승인 상태, 검수자 UUID, 검수 시각, 의견은 기존 문항 컬럼에 기록합니다. `generationRequestId`로 예약에 연결합니다. 개인 생성 문항은 복습 전용이고 배치가 완성되면 `REVIEW_PENDING`으로 저장됩니다. 초안 수신 키와 학습자 인증에는 승인 권한이 없습니다. 앱 서버의 DB 역할도 검수 명령에서 거부됩니다.

팀이 승인한 문항 DB 작업자가 검수 후 다음 명령을 실행할 수 있습니다. 배치 승인과 반려는 각각 원자적으로 처리됩니다.

```text
node scripts/review-learner-generated-questions.js <requestId> <reviewerUserId> <APPROVE|REJECT> "<검수 의견>"
node scripts/review-learner-generated-questions.js <requestId> <reviewerUserId> APPROVE "<검수 의견>" --reusable
```

기본 승인과 이전 승인 이력은 계속 개인 전용입니다. 묶음 전체에 개인을 식별할 수 있는 내용이나 특정인의 오답·학습 이력을 전제로 한 문구가 없고 다른 학습자에게도 유효한 경우에만 `--reusable`로 승인합니다. 이후 부합하는 요청에는 다시 승인하지 않습니다. 반려에는 이 옵션을 사용할 수 없습니다.

기존 migration DB 연결 설정을 사용하며 실제 DB 세션은 문항 테이블 소유 역할의 권한을 보유해야 합니다. 승인 시 검수 작업자 연결에도 `ai.rag_documents` 메타데이터 읽기 권한이 필요합니다. 문항에 검수자를 저장하고, 작업에는 실제 DB 역할과 검수 결정을 함께 기록합니다. 승인 시 개념, 복습 용도, 보기·설명·피드백, 문서 버전과 현행 승인·라이선스를 다시 검사합니다. 풀이 시에도 근거를 확인하므로 승인 후 철회 또는 버전 교체가 있으면 접근이 차단됩니다. 일반 Stage·Boss 은행에는 배정하지 않습니다. 서버 교체 전 알림 및 `ReserveAssignments1796500000000` 마이그레이션을 적용합니다. 문제가 생기면 이전 앱 서버 이미지로 복귀하고 사용 이력이 있는 배정 테이블은 보존합니다.

## 생성기 담당자 인계

실제 네트워크 주소·인증·운영 정책이 확정되면 `src/modules/questions/learner-question-generator.js`에서 구현체와 정책을 연결합니다. 현재 이 파일은 생성기와 정책을 제공하지 않습니다. 이전 내부 FastAPI 생성 서비스는 별도 요청 구조를 사용하므로 동작을 유지합니다. 이번 경로는 기존 초안 검증, 문항·보기 저장 및 출처 승인 확인을 공유합니다.

| 계약 | 구현 기준 |
| --- | --- |
| 확정 · 백엔드 내부 호출 | `generator.generate(input, { signal })`을 호출합니다. 서버에서 조립한 맥락과 UUID `requestId`만 전달하며 사용자 ID, 이메일, 세션을 전달하지 않습니다. |
| 확정 · 결과 저장 | 응답의 작업 UUID·개념 UUID가 입력과 일치해야 합니다. 보기 4개·정답 1개, 공통 해설, 오답별 피드백과 요청 학습 목표, 승인된 근거의 정확한 버전을 검사합니다. 유효한 배치도 사람 검수 전까지 풀이할 수 없습니다. |
| 임시 · 아래 JSON | 모의 어댑터와 백엔드의 경계에서 사용하는 구조입니다. 네트워크 전송 형태, 실제 엔드포인트, 인증은 AI 담당자와 합의합니다. |
| 임시 · 멱등성·타임아웃 | 실제 어댑터는 `requestId`를 상관관계·중복 방지 키로 사용하는 방안을 합의해야 합니다. 확정 실패는 모의 계약의 `{requestId, conceptId, status: "FAILED"}`로 표현하며 `GENERATOR_REPORTED_FAILURE`가 됩니다. 전송 실패·타임아웃은 adapter reject로 전달하며 `GENERATOR_OUTCOME_UNKNOWN`으로 기록합니다. 타임아웃 후 백엔드가 같은 작업을 다시 호출하지 않습니다. |
| 운영 미확정 | 생성 개수·사용자별 이용량·타임아웃 예산·실패 재시도 정책에 운영 기본값을 부여하지 않았습니다. 연결 시 구현체와 명시적인 `policy.enabled: true`, 생성 개수 및 타임아웃 값이 함께 필요합니다. |

모의 어댑터 입력 예시입니다. 원문의 학습 목표가 없으면 같은 개념의 적격 기존 문항에서 저장된 학습 목표를 모읍니다. 승인된 명시 목표가 없거나 문서 버전·라이선스를 확인할 수 없으면 예약을 차단합니다.

```json
{
  "requestId": "5b513377-db31-4c07-86f3-3e38f664ab51",
  "concept": {
    "conceptId": "fca95c82-40e4-4827-a08a-5b40344a4eae",
    "conceptCode": "ECON-COST",
    "title": "기회비용"
  },
  "learningObjectives": ["선택 상황에서 기회비용을 설명한다"],
  "sources": [{"documentId": "approved-economy", "documentVersion": "v1"}],
  "original": {
    "questionId": "b726b8a8-5241-4374-b3a5-2c1b50fa8971",
    "questionCode": "ECON-COST-01",
    "version": 2,
    "questionText": "포기한 대안 중 어떤 가치를 비교해야 할까요?",
    "explanation": "차선 대안의 가치를 비교합니다.",
    "selectedWrongChoice": {"text": "모든 대안의 가치를 더한다", "feedbackText": "차선 대안 하나와 비교합니다."}
  },
  "existingQuestions": [{
    "questionCode": "ECON-COST-02",
    "version": 1,
    "questionText": "아르바이트와 수업 중 하나를 고를 때의 기회비용은?",
    "difficulty": "BEGINNER",
    "questionCategory": "SCENARIO"
  }],
  "requested": {"questionCount": 1, "questionCategory": "SCENARIO", "difficulty": "BEGINNER"}
}
```

모의 어댑터 성공 출력 예시입니다. `questionCount`가 1인 테스트 계약을 사용한 예입니다.

```json
{
  "requestId": "5b513377-db31-4c07-86f3-3e38f664ab51",
  "conceptId": "fca95c82-40e4-4827-a08a-5b40344a4eae",
  "questions": [{
    "questionText": "토요일에 여행 대신 5만 원을 벌 수 있는 일을 택했다면 비교해야 하는 대안은?",
    "questionCategory": "SCENARIO",
    "difficulty": "BEGINNER",
    "learningObjective": "선택 상황에서 기회비용을 설명한다",
    "explanation": "포기한 대안인 여행의 가치를 비교합니다.",
    "sources": [{"documentId": "approved-economy", "documentVersion": "v1"}],
    "choices": [
      {"text": "포기한 여행의 가치", "isCorrect": true},
      {"text": "벌어들인 5만 원", "isCorrect": false, "feedbackText": "이는 선택한 대안의 수입입니다."},
      {"text": "여행 가치와 벌어들인 돈의 합", "isCorrect": false, "feedbackText": "포기한 대안의 가치에 집중합니다."},
      {"text": "선택과 관계없는 지출", "isCorrect": false, "feedbackText": "선택 때문에 포기한 대안을 찾습니다."}
    ]
  }]
}
```
