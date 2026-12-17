# 학습자 추가 문항 관리

관리자 사이트의 이메일 인증을 통과한 검수자는 전체 학습자의 추가 문항 검수 묶음을 조회하고 결정할 수 있습니다. 학습자 정보와 AI 요청 원본은 응답에서 제외합니다. 학습자 앱의 로그인 토큰으로 이 API를 사용할 수 없습니다.

## 요청과 권한

- 관리 페이지에서 동일 출처로 요청합니다. Pages는 검수 경로와 메서드만 허용하며 Access 앱 토큰을 Authorization Bearer로 전달합니다. 요청에는 X-Leren-Review 헤더 값 1이 필요합니다.
- 서버는 고정 발급자의 JWKS를 사용해 RS256 서명, 대상 앱, 유효 기간, 사용자 토큰 유형을 확인합니다. JWKS 갱신에는 해당 Cloudflare Access 팀 도메인으로 나가는 HTTPS 통신이 필요합니다.
- 허용 정책은 src/modules/questions/review-access.js에서 관리합니다. 이메일을 소문자로 정규화한 SHA-256은 인증된 사용자를 찾는 식별자입니다. 시연 계정은 기존 앱 회원 UUID의 SHA-256까지 일치해야 합니다. 해당 계정이 비활성화되거나 같은 주소로 재가입해도 권한이 이어지지 않습니다.
- 팀 검수자는 일치하는 활성 회원이 있으면 해당 회원을 사용합니다. 앱 계정이 없는 팀 검수자에 한해 지정한 활성 시연 계정이 reviewed_by 외래 키를 채웁니다. 실제 행위자는 요청의 learnerReview.reviewDecision.audit.identityHash로 구분하며 mapping과 검수한 version도 기록합니다. 감사 시 reviewed_by만으로 실제 검수자를 판단하지 않습니다.
- 권한을 회수할 때는 Access 정책에서 이메일을 제거하고 해당 세션을 폐기한 후 서버 허용 목록에서도 제거합니다. 시연 계정을 비활성화하기 전에 팀 회원 연결이나 별도 감사용 계정 매핑을 확인합니다. 검수 이력과 연결된 계정은 물리 삭제를 피합니다.
- 서버 DB는 기존 app_user 권한과 스키마를 사용합니다. 기존 검수 CLI의 DB 소유자 확인은 유지합니다.

## 검수 절차

1. GET /api/v1/admin/reviews에서 상태별 목록을 불러옵니다. status는 ALL, REVIEW_PENDING, APPROVED, REJECTED 중 하나이며 limit은 1~100, offset은 0부터 시작합니다.
2. GET /api/v1/admin/reviews/{requestId}에서 원문, 모든 문항, 선택지, 정답, 해설과 출처 판본을 검토합니다.
3. POST /api/v1/admin/reviews/{requestId}/decision에 검토한 version, decision(APPROVE 또는 REJECT), comment(1~1000자), reusable을 JSON으로 보냅니다. 재사용은 승인 시에만 명시적으로 허용하며 기본값은 false입니다.
4. 같은 묶음에 대한 중복 결정, 변경된 문항, 승인 근거가 맞지 않는 경우 등은 409로 차단합니다. 응답이 끊긴 경우 현재 상태를 다시 조회합니다.
5. 승인 뒤 앱의 복습 노트에서 유사 문항 상태를 새로 조회합니다. 알림은 수신 동의와 기존 발송 조건을 따릅니다.

## 격리 검증

일반 테스트는 npm test로 실행합니다. PostgreSQL 격리 환경에서 test/integration/learner-generation-postgres.test.js를 실행하면 동시 승인, 반려, 권한 회수, 내용 변경과 승인 후 실제 복습 문항 조회를 검증합니다. 운영 DB에 테스트 설정을 연결하지 않습니다.
