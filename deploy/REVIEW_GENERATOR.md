# 복습 추가 문제 생성기 2차 배포

1차 백엔드와 승인 콘텐츠를 배포하고 기존 복습을 확인한 뒤 진행합니다.

## 이미지와 승인 목록

1. 문제 생성기 저장소에서 ARM64 이미지 `leren-review-generator`를 ECR에 게시합니다. 생성기 GitHub OIDC 역할에는 해당 저장소에 대한 이미지 게시 권한이, EC2 역할에는 이미지 읽기 권한이 필요합니다.
2. 문제 생성기 저장소의 `artifacts/evidence-2026-12/rag-manifest-review.json`과 원문을 운영 개념의 승인 문서 ID·버전에 맞춰 확인합니다. 승인 대상을 `review_status: "approved"`로 담은 스냅샷을 운영 S3 버킷의 `deploy/review-generator/approved/<버전>.json`에 등록합니다. 이미지 안의 `rag-documents/`에 같은 상대 경로의 원문이 있어야 합니다. 승인 목록을 바꿀 때는 버전이 다른 S3 키를 사용합니다.

## Parameter Store 값

| 경로 | 키 | 값 |
| --- | --- | --- |
| `/leren/prod/backend/` | `REVIEW_GENERATOR_TAG` | 게시한 이미지의 커밋 12자리 태그 |
| 같은 경로 | `REVIEW_GENERATOR_URL` | `http://review-generator:8000` |
| 같은 경로 | `REVIEW_GENERATOR_API_KEY` | 생성기의 내부 키와 같은 SecureString |
| 같은 경로 | `REVIEW_GENERATOR_QUESTION_COUNT`, `REVIEW_GENERATOR_TIMEOUT_MS` | 최초 검증은 각각 `1`, `180000` |
| `/leren/prod/review-generator/` | `LEREN_INTERNAL_API_KEY`, `LLM_API_KEY` | 내부 API 키와 모델 공급자 키를 SecureString으로 저장 |
| 같은 경로 | `LLM_BASE_URL`, `QG_MODEL`, `QV1_MODEL`, `QV2_MODEL` | 팀의 공급자 URL과 검증한 생성·풀이·내용 검수 모델 |
| 같은 경로 | `LLM_USE_JSON_SCHEMA`, `JOB_TIMEOUT_SECONDS` | 스키마 출력 설정과 생성 제한 시간. 백엔드 타임아웃 이내로 설정 |
| 같은 경로 | `REVIEW_SOURCE_MANIFEST_KEY` | 2단계에서 등록한 운영 승인 스냅샷의 S3 키 |

EC2 역할은 두 Parameter Store 경로의 읽기·복호화와 승인 스냅샷 읽기를 허용해야 합니다.

## 실행과 확인

- 백엔드 Actions의 `deploy`를 새 백엔드 태그와 함께 실행합니다. 태그를 포함한 설정을 읽으면 내부 생성기 프로필을 활성화합니다. 승인 목록과 생성기 환경 파일도 기존 서비스와 함께 배포하고, 생성기의 `/ready`가 실패하면 이전 배포 파일로 복구합니다.
- 운영 검증 계정에서 기회비용 예비문항을 다 푼 뒤 추가 생성을 요청합니다. `PENDING_REVIEW`를 확인한 후 운영 검수 계정으로 승인하고, 요청 계정에서 복습 호출·채점을 확인합니다.
- 기능 설정을 다시 내릴 때는 백엔드의 태그·URL·키를 함께 제거한 뒤 같은 배포 작업을 실행합니다.
