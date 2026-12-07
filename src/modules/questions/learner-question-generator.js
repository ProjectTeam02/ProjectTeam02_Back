/** 예비문항 소진 요청을 별도 문제 생성기 계약으로 전달합니다. */
function configuredIntegration(env = process.env) {
  const origin = env.REVIEW_GENERATOR_URL;
  const key = env.REVIEW_GENERATOR_API_KEY;
  if (!origin || !key) return { generator: null, policy: null };
  const upstream = new URL(origin);
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password
    || upstream.pathname !== '/' || upstream.search || upstream.hash) {
    throw new Error('REVIEW_GENERATOR_URL must be an HTTP(S) service origin');
  }
  const url = new URL('/internal/v1/review-reserve-generation', upstream);
  const questionCount = Number(env.REVIEW_GENERATOR_QUESTION_COUNT);
  const timeoutMs = Number(env.REVIEW_GENERATOR_TIMEOUT_MS);
  if (!Number.isInteger(questionCount) || questionCount < 1 || questionCount > 10
    || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300000) {
    throw new Error('Invalid review generator question count or timeout');
  }

  return {
    policy: { enabled: true, questionCount, timeoutMs },
    generator: {
      async generate(input, { signal }) {
        // 백엔드의 작업 획득 한 건만 전송하며, 실패한 POST를 이곳에서 재시도하지 않습니다.
        const response = await fetch(url, { method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json', 'X-Internal-API-Key': key },
          body: JSON.stringify(input) });
        if (!response.ok) throw new Error(`Review generator returned HTTP ${response.status}`);
        return response.json();
      },
    },
  };
}

module.exports = configuredIntegration();
