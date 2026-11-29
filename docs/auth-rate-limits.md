# 인증 요청 제한

`AUTH_RATE_LIMIT_ENABLED=true`로 활성화합니다. 기본값은 비활성입니다. 테스트 시작값은 `AUTH_RATE_LIMIT_WINDOW_SECONDS=300`, 경로별 `AUTH_RATE_LIMIT_<ACTION>_IP=60`, 이메일을 받는 경로의 `AUTH_RATE_LIMIT_<ACTION>_ACCOUNT=12`입니다. 팀 승인 후 공유 IP 사용량, 가입·재설정 빈도, 오류율을 기준으로 경로별 값을 조정하세요.

| ACTION | IP | 계정 키 |
| --- | --- | --- |
| `SIGNUP`, `LOGIN`, `RESET_REQUEST` | 적용 | 정규화한 요청 이메일 |
| `RESET_CONFIRM`, `REFRESH`, `KAKAO_START`, `KAKAO_CALLBACK`, `KAKAO_EXCHANGE`, `KAKAO_LEGACY` | 적용 | 해당 없음 |

제한 응답은 `429 RATE_LIMITED`와 초 단위 `Retry-After`를 사용합니다. 요청 제한은 DB 계정 조회 전에 적용됩니다. 비밀번호 재설정의 기존 계정별 발송 제한과 동일한 접수 응답은 유지됩니다.

기본 IP 키는 직접 연결한 피어입니다. ALB를 사용하는 경우 관리되는 프록시의 주소나 CIDR만 `AUTH_RATE_LIMIT_TRUSTED_PROXIES`에 지정하고, 헤더 append 방식과 대상 서버의 접근 경계를 확인하세요. 허용된 직접 피어에 대해서만 `X-Forwarded-For`의 마지막 항목을 유효한 IP일 때 사용합니다. ALB의 클라이언트 포트 추가는 꺼진 상태를 전제로 합니다. [AWS ALB 헤더 처리](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/x-forwarded-headers.html)

카운터는 인스턴스와 경로별이며 해당 구간이 끝나면 다음 요청에서 초기화됩니다. 경로마다 최대 10,000개 키를 보관하며 가득 차면 추가 키를 구간 종료까지 제한합니다. 여러 인스턴스에서 공통 제한이 필요한 경우 공유 저장소나 엣지 정책을 팀에서 정해야 합니다. 계정별 한도는 제3자가 한 계정의 한도를 일시적으로 소진할 가능성도 고려해야 합니다.
