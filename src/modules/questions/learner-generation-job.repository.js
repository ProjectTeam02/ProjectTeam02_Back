const { AiRequest, Question } = require('@leren/database');
const { In } = require('typeorm');
const { randomUUID } = require('node:crypto');

const marker = 'learnerReview';
const scope = job => job?.knowledgeScope?.[marker];
const jobs = manager => manager.getRepository(AiRequest);

async function lockScope(manager, userId, conceptId) {
  await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`review-generation:${userId}:${conceptId}`]);
}

function scoped(manager, userId, conceptId) {
  return jobs(manager).createQueryBuilder('job')
    .where("job.userId = :userId AND job.requestType = 'QUESTION_GEN'", { userId })
    .andWhere("job.knowledgeScope -> 'learnerReview' ->> 'conceptId' = :conceptId", { conceptId });
}

function latest(manager, userId, conceptId) {
  return scoped(manager, userId, conceptId).orderBy('job.reservedAt', 'DESC')
    .addOrderBy('job.requestId', 'DESC').getOne();
}

function replay(manager, userId, conceptId, key) {
  return scoped(manager, userId, conceptId)
    .andWhere("(job.idempotencyKey = :key OR (job.knowledgeScope -> 'learnerReview' -> 'aliases') ? :key)", { key })
    .getOne();
}

async function recordAlias(manager, job, key) {
  if (job.idempotencyKey === key || scope(job).aliases.includes(key)) return;
  await manager.query(`
    UPDATE tutor.ai_requests
    SET knowledge_scope = jsonb_set(knowledge_scope, '{learnerReview,aliases}',
      (knowledge_scope #> '{learnerReview,aliases}') || jsonb_build_array($2::text))
    WHERE request_id = $1
  `, [job.requestId, key]);
}

async function reserve(manager, { userId, conceptId, originalQuestionId, key, timeoutMs, reuseCount, generateCount, wrongChoiceKey }) {
  // 부분 배정은 기존 앱에서 먼저 전달된 문항과 후속 승인분을 구별할 고유 ID를 유지한다.
  const assignmentBatchId = reuseCount && generateCount ? randomUUID() : undefined;
  const [row] = await manager.query(`
    INSERT INTO tutor.ai_requests (user_id, request_type, status, model_tier, idempotency_key, knowledge_scope)
    VALUES ($1, 'QUESTION_GEN', 'RESERVED', 'BASIC', $2,
      jsonb_build_object('learnerReview', $3::jsonb || jsonb_build_object(
        'expiresAt', clock_timestamp() + ($4::integer * interval '1 millisecond'))))
    RETURNING request_id
  `, [userId, key, JSON.stringify({ conceptId, originalQuestionId, aliases: [], reuseCount, generateCount,
    wrongChoiceKey, assignmentBatchId }), timeoutMs]);
  return jobs(manager).findOneByOrFail({ requestId: row.request_id });
}

async function expire(manager, userId, conceptId) {
  await manager.query(`
    UPDATE tutor.ai_requests
    SET status = 'FAILED', completed_at = clock_timestamp(),
        error_code = CASE WHEN knowledge_scope #> '{learnerReview,dispatchedAt}' IS NULL
          THEN 'DISPATCH_EXPIRED' ELSE 'GENERATOR_OUTCOME_UNKNOWN' END
    WHERE user_id = $1 AND request_type = 'QUESTION_GEN' AND status = 'RESERVED'
      AND knowledge_scope #>> '{learnerReview,conceptId}' = $2
      AND (knowledge_scope #>> '{learnerReview,expiresAt}')::timestamptz <= clock_timestamp()
  `, [userId, conceptId]);
}

function claim(manager, jobId) {
  return manager.query(`
    WITH claimed AS (
      UPDATE tutor.ai_requests
      SET knowledge_scope = jsonb_set(knowledge_scope, '{learnerReview,dispatchedAt}', to_jsonb(clock_timestamp()))
      WHERE request_id = $1 AND request_type = 'QUESTION_GEN' AND status = 'RESERVED'
        AND knowledge_scope ? 'learnerReview'
        AND knowledge_scope #> '{learnerReview,dispatchedAt}' IS NULL
        AND (knowledge_scope #>> '{learnerReview,expiresAt}')::timestamptz > clock_timestamp()
      RETURNING request_id
    ) SELECT request_id FROM claimed
  `, [jobId]);
}

async function lockJob(manager, jobId) {
  const job = await jobs(manager).findOne({
    where: { requestId: jobId, requestType: 'QUESTION_GEN' }, lock: { mode: 'pessimistic_write' },
  });
  return scope(job) ? job : null;
}

async function withinLease(manager, jobId) {
  const [row] = await manager.query(`
    SELECT (knowledge_scope #>> '{learnerReview,expiresAt}')::timestamptz > clock_timestamp() AS active
    FROM tutor.ai_requests WHERE request_id = $1
  `, [jobId]);
  return row?.active === true;
}

function fail(manager, requestId, errorCode) {
  return jobs(manager).update({ requestId, requestType: 'QUESTION_GEN', status: 'RESERVED' }, {
    status: 'FAILED', completedAt: () => 'clock_timestamp()', errorCode,
  });
}

function complete(manager, job, questionSources) {
  return jobs(manager).update({ requestId: job.requestId, status: 'RESERVED' }, {
    status: 'SUCCEEDED', completedAt: () => 'clock_timestamp()',
    ...(scope(job).generateCount === 0 && { inputTokens: 0, outputTokens: 0, estimatedCost: '0' }),
    knowledgeScope: { ...job.knowledgeScope, [marker]: { ...scope(job), questionSources } },
  });
}

function linkedQuestions(manager, requestId) {
  return manager.getRepository(Question).findBy({ generationRequestId: requestId });
}

async function findPrivateJobs(manager, requestIds) {
  if (!requestIds.length) return new Map();
  const rows = await jobs(manager).findBy({ requestId: In(requestIds), requestType: 'QUESTION_GEN' });
  return new Map(rows.filter(scope).map(job => [job.requestId, job]));
}

module.exports = { scope, lockScope, latest, replay, recordAlias, reserve, expire, claim, lockJob,
  withinLease, fail, complete, linkedQuestions, findPrivateJobs };
