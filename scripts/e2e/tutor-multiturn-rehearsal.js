#!/usr/bin/env node
/**
 * AI 튜터 멀티턴 E2E 리허설 (P4)
 * 공개 Backend API만 사용한다: POST /tutor/conversations → POST /tutor/messages × N → GET 메시지 재조회.
 * 로컬·staging·운영 어디에나 같은 방식으로 실행할 수 있다. DB·내부 API·시크릿을 직접 읽지 않는다.
 *
 * 사용:
 *   node scripts/e2e/tutor-multiturn-rehearsal.js --base-url http://127.0.0.1:3000 --token <ACCESS_TOKEN> \
 *     --concept-code ECO_001 --turns 5,10,20 [--other-token <다른 사용자 토큰>] [--label 로컬검증] [--delay-ms 0]
 *   토큰은 환경변수 TUTOR_E2E_TOKEN / TUTOR_E2E_OTHER_TOKEN 으로도 줄 수 있다 (셸 기록에 남기지 않으려면 권장).
 * 출력: 시나리오별 JSON 요약(stdout). 답변 본문은 출력하지 않는다(길이만). 종료코드: 실패 턴이 있으면 1.
 * 주의: 일일 AI 사용 한도(AI_DAILY_LIMIT)를 턴 수만큼 소모한다.
 */
const QUESTIONS = [
  '{c}의 뜻을 쉽게 설명해 줘.',
  '방금 설명을 일상생활 예시로 다시 알려줘.',
  '그 예시에서 내가 포기한 것은 정확히 뭐야?',
  '헷갈리는 비슷한 개념이랑 어떻게 달라?',
  '시험에 나오면 어떤 함정이 있을까?',
  '처음에 내가 물어본 질문이 뭐였는지 기억해?',
  '지금까지 이야기한 내용을 한 줄로 정리해 줘.',
  '반대로 생각하면 어떤 결과가 나와?',
  '숫자를 넣은 간단한 계산 예시를 보여줘.',
  '내가 이해했는지 확인할 문제를 하나 내 줘.',
];

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const next = argv[i + 1];
    out[key] = next && !next.startsWith('--') ? (i += 1, next) : true;
  }
  return out;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.round((sorted.length - 1) * p)))];
}

async function call(baseUrl, token, method, path, body) {
  const started = performance.now();
  const response = await fetch(`${baseUrl}/api/v1/tutor${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await response.json(); } catch { json = null; }
  return { status: response.status, body: json, ms: Math.round(performance.now() - started) };
}

async function scenario({ baseUrl, token, otherToken, conceptCode, turns, delayMs }) {
  const created = await call(baseUrl, token, 'POST', '/conversations', { entryPoint: 'CONCEPT' });
  if (created.status !== 201) return { turns, ok: false, error: `create conversation HTTP ${created.status}`, detail: created.body?.code };
  const conversationId = created.body.data.conversationId;
  const rows = [];
  for (let n = 1; n <= turns; n += 1) {
    const question = QUESTIONS[(n - 1) % QUESTIONS.length].replace('{c}', conceptCode);
    const result = await call(baseUrl, token, 'POST', '/messages', {
      conversationId, question: `${question} (${n})`, modelTier: 'BASIC',
      clientMessageId: `e2e-${conversationId.slice(0, 8)}-${n}`, context: { conceptCode }, knowledgeScope: null,
    });
    const answer = result.body?.data?.assistantMessage;
    rows.push({
      turn: n, http: result.status, ms: result.ms,
      status: answer?.status ?? null, groundingStatus: answer?.groundingStatus ?? null,
      answerChars: answer?.content?.length ?? 0,
      // 공개 API는 문서 ID·제목·개념·순위만 노출한다 (버전·청크·검수상태 trace는 Backend DB ai_message_sources와 AI 로그에서 확인)
      sources: (answer?.sources || []).map(s => ({ documentId: s.documentId, title: s.title, conceptCode: s.conceptCode, rank: s.rank })),
      tutoringMeta: answer?.tutoringMeta ? { strategyId: answer.tutoringMeta.strategy?.strategyId, misconceptionType: answer.tutoringMeta.diagnosis?.misconceptionType } : null,
      proposedAction: answer?.proposedAction?.type ?? null,
      error: result.status >= 400 ? (result.body?.code || result.body?.error?.code || 'HTTP_ERROR') : null,
    });
    if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  const history = await call(baseUrl, token, 'GET', `/conversations/${conversationId}/messages?page=1&pageSize=100`);
  const isolation = otherToken ? await call(baseUrl, otherToken, 'GET', `/conversations/${conversationId}/messages`) : null;
  const latencies = rows.filter(r => r.http < 400).map(r => r.ms);
  const failed = rows.filter(r => r.http >= 400 || r.status !== 'COMPLETED');
  return {
    turns, conversationId, ok: failed.length === 0 && history.status === 200 && (!isolation || [403, 404].includes(isolation.status)),
    completed: rows.length - failed.length, failed: failed.map(r => ({ turn: r.turn, http: r.http, error: r.error })),
    grounding: rows.reduce((acc, r) => ({ ...acc, [r.groundingStatus || 'NONE']: (acc[r.groundingStatus || 'NONE'] || 0) + 1 }), {}),
    turnsWithSources: rows.filter(r => r.sources.length).length,
    documents: [...new Set(rows.flatMap(r => r.sources.map(s => s.documentId)))],
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), max: latencies.length ? Math.max(...latencies) : null },
    persistedMessages: history.body?.data?.items?.length ?? history.body?.data?.total ?? null,
    persistedHttp: history.status,
    otherUserAccessHttp: isolation ? isolation.status : null,
    rows,
  };
}

(async () => {
  const a = args(process.argv.slice(2));
  const baseUrl = String(a['base-url'] || process.env.TUTOR_E2E_BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
  const token = a.token || process.env.TUTOR_E2E_TOKEN;
  const otherToken = a['other-token'] || process.env.TUTOR_E2E_OTHER_TOKEN || null;
  const conceptCode = a['concept-code'];
  const turnsList = String(a.turns || '5').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0);
  if (!token || !conceptCode || !turnsList.length) {
    console.error('usage: --base-url URL --token TOKEN --concept-code CODE --turns 5,10,20 [--other-token TOKEN]');
    process.exit(2);
  }
  const results = [];
  for (const turns of turnsList) results.push(await scenario({ baseUrl, token, otherToken, conceptCode, turns, delayMs: Number(a['delay-ms'] || 0) }));
  const summary = { label: a.label || null, baseUrl, conceptCode, at: new Date().toISOString(), ok: results.every(r => r.ok), scenarios: results };
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
})().catch(error => { console.error(error); process.exit(1); });
