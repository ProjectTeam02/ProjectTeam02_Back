# Issue #215 1차 오답 원문·예비 문항 연동

학습자 API의 접두사는 `/api/v1`입니다. 요청에는 본인의 Bearer 토큰이 필요합니다. 새 GET과 POST에는 쿼리와 JSON 본문을 생략합니다. OpenAPI는 실행 중인 백엔드의 `/api-docs`에서 확인할 수 있습니다.

| 경로 | 요청과 응답 |
| --- | --- |
| 변경 `GET /reviews/items?source=WRONG` | 기존 `items[].questionId`를 유지하고 `items[].originalQuestionId`를 추가합니다. 값은 같은 코드에서 본인이 실제 틀렸고 현재 공개인 문항 버전 UUID입니다. 후보가 여러 개면 가장 최근 오답 제출을 사용하며 해당 버전이 없으면 `null`입니다. |
| 추가 `POST /reviews/items/{questionId}/attempts` | 경로에 `originalQuestionId`를 보냅니다. 응시 유형은 `SINGLE`이고 출제 문항은 한 개입니다. 신규 201, 진행 중 재개 200입니다. |
| 추가 `GET /reviews/items/{questionId}/reserve` | 같은 오답 원문 ID를 받아 개념의 예비 진행률과 공개용 다음 문항을 반환합니다. 정상 진행 중 응시가 있으면 `reviewAttemptId`와 그 슬롯을 반환합니다. |
| 추가 `POST /reviews/items/{questionId}/reserve/attempts` | 같은 개념의 진행 중 예비 응시를 재개하거나 서버가 선정한 한 문항으로 시작합니다. 응시 유형은 `RESERVE`입니다. 신규 201, 재개 200, 풀 수 있는 문항이 없으면 409입니다. 409의 `details`에 진행률을 반환합니다. |
| 재사용 `GET /review-attempts/{reviewAttemptId}` | 본인의 저장 슬롯·보기, 채점 결과와 완료 상태를 조회합니다. |
| 재사용 `POST /review-attempts/{reviewAttemptId}/answers` | 본문은 `{ "submissionId": "...", "questionId": "...", "choiceId": "..." }`입니다. 서버가 저장 슬롯을 채점하고 응시 전체와 `result`를 반환합니다. 같은 답안으로 재전송하면 `result.duplicate`가 true입니다. |
| 변경 `POST /internal/questions/drafts` | 기존 내부 인증과 초안 형식을 유지합니다. 선택 필드 `isReviewReserve: true`를 보내면 복습 전용 초안으로 저장합니다. |

본인의 확정 오답이 없는 버전, 타인의 오답, 미제출 또는 정답 제출만 있는 버전은 원문·예비 시작과 예비 조회에서 404입니다. 응시 조회와 채점은 응시 소유자를 확인합니다. 이미 제출한 슬롯에 다른 선택지를 다시 보내면 409입니다.

## 프론트 연동

오답 행의 `originalQuestionId`를 두 탭에서 공유합니다. 응시 POST의 경로 ID는 원문, 답안 POST의 `questionId`는 응시에서 받은 실제 슬롯 문항입니다. `nextQuestion`은 미리보기이며, 응시 시작 응답의 슬롯과 보기 순서로 풀이를 렌더링합니다. `originalQuestionId`가 null이면 해당 행에서 선택 시작을 제공할 수 없습니다.

앱을 다시 열면 예비 GET을 조회합니다. `reviewAttemptId`가 있으면 상세 GET 또는 같은 시작 POST로 복원할 수 있습니다. 이미 완료된 단건 결과는 저장했던 응시 ID의 상세 GET에서, 개념별 완료 상태는 예비 GET에서 복원합니다. 채점 후 예비 GET을 다시 호출하면 집계가 갱신됩니다. 201로 응시가 교체되면 기존 ID와 슬롯을 새 값으로 바꿉니다.

| 진행률 필드 | 의미 |
| --- | --- |
| `conceptId` | 원문 버전에 연결된 개념 UUID입니다. |
| `preparedCount`, `completedCount` | 현재 적격인 논리 문항 수와 그중 본인이 확정 제출한 수입니다. 정답·오답 모두 한 번 완료로 계산합니다. |
| `progressPercent` | 완료 수 / 준비 수를 0~100 정수로 내림 처리합니다. 준비 수 0이면 0입니다. |
| `isComplete` | 준비 수가 양수이고 모든 적격 문항을 확정 제출했을 때 true입니다. |
| `state` | `AVAILABLE`은 남은 문항 있음, `EMPTY`는 준비 문항 없음, `EXHAUSTED`는 현재 적격 문항 모두 완료, `UNAVAILABLE`은 승인·철회 문항이 있으나 현재 적격 문항 없음입니다. |
| `reviewAttemptId`, `nextQuestion` | 진행 응시가 없으면 ID는 null입니다. 제공할 문항이 없으면 다음 문항도 null입니다. |

진행률은 현재 적격 풀을 기준으로 계산합니다. 원문과 같은 문항 코드를 제외하고, 같은 개념의 여러 승인 버전은 최신 적격 버전 한 개로 계산합니다. 같은 `conceptId`에서 이미 완료한 문항은 코드가 같은 개정판도 후보에서 제외합니다. 문항 종류는 비교 가능한 `questionCategory`, 난이도는 `difficulty`를 사용합니다. 유형 일치, 난이도 일치 순으로 우선하며 값이 비어 있거나 동점이면 문항 코드와 UUID 순서를 적용합니다. 진행 중 슬롯은 출제 당시 UUID와 보기 순서를 유지합니다. 철회된 예비 슬롯은 같은 시작 요청에서 종료하고 적격 대체 문항이 있으면 201로 교체합니다. 철회된 원문의 선택 시작은 404이며 진행 중이던 그 원문 응시는 종료합니다.

제출 전에는 문항과 보기만 표시합니다. 기존 복습 채점 계약의 정오와 공통 해설을 재사용합니다. 예비 풀이 제출을 별도 오답 노트 행이나 3일 임무로 등록하지 않습니다. 선택 원문이나 예비 복습으로 Stage 보상과 임무 완료를 처리하지 않습니다.

## 격리 Express·PostgreSQL에서 관측한 예시

원문 POST는 HTTP 201에 `data.reviewType: "SINGLE"`, `data.status: "IN_PROGRESS"`, `data.questionCount: 1`을 반환했습니다. 예비 POST는 같은 응답 구조로 `reviewType: "RESERVE"`를 반환했습니다. 두 첫 슬롯의 `isSubmitted`는 false이고 `choiceId`, `isCorrect`, `explanation`은 null이었습니다. 예비 조회의 공통 진행 필드 발췌는 다음과 같습니다.

| 실제 GET 시점 | 상태 | 준비 | 완료 | 진행률 | 완료 여부 |
| --- | --- | ---: | ---: | ---: | --- |
| 승인된 예비 문항 적재 전 | `EMPTY` | 0 | 0 | 0 | false |
| 적격 문항 두 개 승인 후 | `AVAILABLE` | 2 | 0 | 0 | false |
| 첫 문항 오답 제출 후 | `AVAILABLE` | 2 | 1 | 50 | false |
| 남은 문항 제출 후 | `EXHAUSTED` | 2 | 2 | 100 | true |
| 승인 풀 전량 철회 후 | `UNAVAILABLE` | 0 | 0 | 0 | false |

`EMPTY`와 `EXHAUSTED` 상태에서 시작은 모두 409였으며 `body.details.state`가 해당 상태를 구분했습니다. 원문·예비·채점의 슬롯과 보기를 계속 확인하려면 통합 테스트에 `LEREN_REVIEW_HTTP_EVIDENCE_PATH`를 지정해 응답을 JSON으로 기록할 수 있습니다.

## DB·문항 제작 담당자

- 기존 내부 초안 적재 또는 DB 담당자 검수 절차를 사용합니다. `isReviewReserve: true`는 `content.questions.is_review_reserve = true`로 저장되며 초기 상태는 `GENERATED`입니다. 검수 후 DB 담당자가 `APPROVED` 상태와 검수 정보를 기록합니다. 미승인 문항과 철회 문항은 노출되지 않습니다. 승인을 철회할 때는 행을 보존하고 `RETIRED`를 사용합니다.
- 개념은 원문에서 쓰는 실제 `conceptId`로 작성합니다. 학습자에게 지급할 때 개념과 상위 주제는 공개 상태여야 합니다. 문제 본문, 공통 해설, 중복 없는 보기 네 개·정답 한 개, 난이도·유형을 준비합니다. AI 제작 초안은 근거 문서 ID가 필요하며, 선택지별 `feedbackText`는 최대 255자로 저장할 수 있습니다.
- 일반 Stage는 기존 공개 슬롯을 사용하고 Boss는 같은 지역의 적격 공개 풀을 사용합니다. 예비 문항은 일반 슬롯에 배정하지 않고 `APPROVED`로 제공합니다. 복습 전용 표시가 있는 문항은 잘못 `PUBLISHED`로 전환되더라도 일반·Boss 출제, 레거시 조회 및 튜터 재평가 후보에서 제외됩니다.
- 평가 내용이나 보기를 바꿀 때는 작성 중인 응시가 참조하는 기존 버전과 보기 ID를 보존하고 새 문항 버전을 준비합니다. 개념이 달라지면 새 `conceptId`에 맞춰 예비 문항을 준비합니다. 개념 코드가 같더라도 새 UUID로 자동 재매핑하지 않습니다.

사전 예비 문항의 조회·시작·채점에는 모델 호출이 없습니다. 예비를 전부 푼 학습자의 명시적 [추가 문항 요청·검수 연동](review-learner-generation-api.md)은 별도 계약입니다.
