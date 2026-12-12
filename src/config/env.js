/**
 * 환경변수 기본값 설정
 * 백엔드 작업: 서버 실행에 필요한 환경변수의 기본값 관리
 * 주의: Secret과 토큰 값은 파일에 하드코딩하지 않는다.
 */
require('dotenv').config();

module.exports = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.PORT || 3000),
  corsOrigin: process.env.CORS_ORIGIN || '*',
  jwtAccessSecret: process.env.JWT_ACCESS_SECRET,
  jwtRefreshSecret: process.env.JWT_REFRESH_SECRET,
  accessTokenTtlSeconds: Number(process.env.ACCESS_TOKEN_TTL_SECONDS || 900),
  refreshTokenTtlSeconds: Number(process.env.REFRESH_TOKEN_TTL_SECONDS || 2592000),
  fastapiBaseUrl: process.env.FASTAPI_BASE_URL || 'http://127.0.0.1:8000',
  fastapiInternalToken: process.env.FASTAPI_INTERNAL_TOKEN,
  questionImportApiKey: process.env.QUESTION_IMPORT_API_KEY,
  questionGenerationEnabled: process.env.QUESTION_GENERATION_ENABLED === 'true',
  questionGenerationEvidencePath: process.env.QUESTION_GENERATION_EVIDENCE_PATH,
  questionGenerationTimeoutMs: Number(process.env.QUESTION_GENERATION_TIMEOUT_MS || 120000),
  // AI 서버 QUESTION_MAX_COUNT(기본 20)와 같은 값. 1~100 밖이거나 숫자가 아니면 20
  questionGenerationMaxCount: (value => (Number.isInteger(value) && value >= 1 && value <= 100 ? value : 20))(
    Number(process.env.QUESTION_GENERATION_MAX_COUNT || 20)),
  // AI 내부 요청 상한 45초(AI internal_request_timeout_seconds) + 네트워크·직렬화 여유. 5초면 정상 답변도 끊긴다
  fastapiTimeoutMs: Number(process.env.FASTAPI_TIMEOUT_MS || 50000),
  aiDailyLimit: Number(process.env.AI_DAILY_LIMIT || 20),
  // #171 개인화 튜터: true일 때만 personalizedContext를 AI 서버로 보낸다 (운영 AI 서버가 이 필드를 받는 버전인지 확인 후 켜기)
  tutorPersonalizationEnabled: process.env.TUTOR_PERSONALIZATION_ENABLED === 'true',
  tutorMetadataEnabled: process.env.TUTOR_METADATA_ENABLED === 'true',
  // #179 개념 지정 질문에 Backend 승인 근거 경계(verifiedContext)를 보낸다. AI 이미지 b7b9dfb 이상에서만 켠다
  tutorVerifiedContextEnabled: process.env.TUTOR_VERIFIED_CONTEXT_ENABLED === 'true',
  tutorVerifiedContextConceptCodes: (process.env.TUTOR_VERIFIED_CONTEXT_CONCEPT_CODES || '')
    .split(',').map(code => code.trim()).filter(Boolean),
  // P5 긴 대화 누적 요약 (AI 계약의 기존 summary·summaryUntilSeq만 사용 → 모든 AI 버전과 호환). false로 끌 수 있음
  tutorSummaryEnabled: process.env.TUTOR_SUMMARY_ENABLED !== 'false',
  kakaoRestApiKey: process.env.KAKAO_REST_API_KEY,
  kakaoClientSecret: process.env.KAKAO_CLIENT_SECRET,
  kakaoAllowedRedirectUris: (process.env.KAKAO_ALLOWED_REDIRECT_URIS || '')
    .split(',').map((uri) => uri.trim()).filter(Boolean),
  kakaoOauthCallbackUrl: process.env.KAKAO_OAUTH_CALLBACK_URL,
  kakaoAppDeepLink: process.env.KAKAO_APP_DEEP_LINK,
  kakaoWebReturnUrl: process.env.KAKAO_WEB_RETURN_URL,
  // 운영에서 PC 개발용 웹 복귀(http://localhost:<포트>/auth/callback)를 명시적으로 허용할 때만 true
  kakaoAllowLoopbackWebReturn: process.env.KAKAO_ALLOW_LOOPBACK_WEB_RETURN === 'true',
  kakaoAllowedAppDeepLinks: (process.env.KAKAO_ALLOWED_APP_DEEP_LINKS || '')
    .split(',').map((uri) => uri.trim()).filter(Boolean),
  kakaoOauthStoreMode: process.env.KAKAO_OAUTH_STORE_MODE,
  kakaoOauthStateTtlSeconds: Number(process.env.KAKAO_OAUTH_STATE_TTL_SECONDS || 300),
  kakaoOauthExchangeTtlSeconds: Number(process.env.KAKAO_OAUTH_EXCHANGE_TTL_SECONDS || 60),
  kakaoLegacyDirectLoginEnabled: process.env.KAKAO_LEGACY_DIRECT_LOGIN_ENABLED === 'true',
  // 학습 알림 스케줄러: 'true'일 때만 1분마다 발송 (기본 꺼짐, Android 연동 E-3 완료 후 켬)
  pushSchedulerEnabled: process.env.PUSH_SCHEDULER_ENABLED === 'true',
  // Expo 푸시: Access Token은 선택 (Expo 계정에서 푸시 보안 설정을 켠 경우 필요)
  expoAccessToken: process.env.EXPO_ACCESS_TOKEN || null,
  expoPushUrl: process.env.EXPO_PUSH_URL || 'https://exp.host/--/api/v2/push/send',
  expoPushTimeoutMs: Number(process.env.EXPO_PUSH_TIMEOUT_MS || 10000),
};
