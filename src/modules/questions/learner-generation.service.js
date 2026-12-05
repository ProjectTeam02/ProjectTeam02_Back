const { learnerQuestionKey } = require('../../common/utils/ai-idempotency.util');
const AppError = require('../../common/errors/AppError');
const { requireWrongOriginal } = require('../reviews/reviewItem.repository');
const reservePool = require('../reviews/reviewReserve.repository');
const jobs = require('./learner-generation-job.repository');
const content = require('./learner-generation-content');
const { saveDraft } = require('./question.repository');

async function jobStatus(manager, job) {
  if (!job) return null;
  const details = jobs.scope(job);
  let status, failureCode = null, questionCount = 0;
  if (job.status === 'RESERVED') status = details.dispatchedAt ? 'GENERATING' : 'ACCEPTED';
  else if (job.status === 'FAILED') {
    status = 'FAILED';
    failureCode = job.errorCode;
  } else {
    const questions = await jobs.linkedQuestions(manager, job.requestId);
    questionCount = questions.length;
    if (questions.some(question => question.status === 'REVIEW_PENDING')) status = 'PENDING_REVIEW';
    else if (questions.some(question => question.status === 'APPROVED')) {
      const sources = await content.currentSources(manager, details.conceptId);
      const available = questions.some(question => question.status === 'APPROVED' && question.isReviewReserve
        && question.reviewedBy && question.reviewedAt && question.conceptId === details.conceptId
        && content.verifiedQuestionSources(question, job, sources));
      status = available ? 'READY' : 'FAILED';
      if (!available) failureCode = 'APPROVAL_UNAVAILABLE';
    } else {
      status = 'FAILED';
      failureCode = questions.some(question => question.status === 'REJECTED') ? 'REVIEW_REJECTED' : 'APPROVAL_UNAVAILABLE';
    }
  }
  return { requestId: job.requestId, conceptId: details.conceptId, status, questionCount, failureCode,
    requestedAt: job.reservedAt, generationCompletedAt: job.completedAt };
}

function availablePolicy(generator, policy) {
  return policy?.enabled === true && typeof generator?.generate === 'function' && Number.isInteger(policy.questionCount)
    && policy.questionCount > 0 && policy.questionCount <= 100
    && Number.isInteger(policy.timeoutMs) && policy.timeoutMs > 0 && policy.timeoutMs <= 2147483647;
}

module.exports = function learnerGeneration(dataSource, { generator, policy } = {}) {
  async function request(userId, questionId, suppliedKey) {
    return dataSource.transaction(async manager => {
      // Obtain the user lock before the ownership and exhaustion reads.
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`review-attempt:${userId}`]);
      const original = await requireWrongOriginal(manager, userId, questionId);
      const conceptId = original.conceptId;
      await jobs.lockScope(manager, userId, conceptId);
      const key = learnerQuestionKey(userId, conceptId, suppliedKey);
      await jobs.expire(manager, userId, conceptId);
      const replay = await jobs.replay(manager, userId, conceptId, key);
      if (replay) return { status: await jobStatus(manager, replay) };
      const latest = await jobs.latest(manager, userId, conceptId);
      const current = await jobStatus(manager, latest);
      if (current && current.status !== 'READY') {
        await jobs.recordAlias(manager, latest, key);
        return { status: current };
      }

      const pool = await reservePool.findPool(manager, userId, original);
      if (!pool.length || pool.some(row => !row.completed)) {
        if (current) {
          await jobs.recordAlias(manager, latest, key);
          return { status: current };
        }
        const error = AppError.conflict('예비 문항 전체를 완료한 개념에서만 추가 문항을 요청할 수 있습니다.');
        error.details = { state: pool.length ? 'AVAILABLE' : await reservePool.hasUnavailableReserve(manager, original, userId)
          ? 'UNAVAILABLE' : 'EMPTY' };
        throw error;
      }
      if (!availablePolicy(generator, policy)) {
        throw new AppError('추가 문항 생성기가 연결되어 있지 않습니다.', 503, 'REVIEW_GENERATOR_NOT_CONFIGURED');
      }
      const input = await content.inputFor(manager, userId, original, policy.questionCount);
      const job = await jobs.reserve(manager, { userId, conceptId, originalQuestionId: original.questionId,
        key, timeoutMs: policy.timeoutMs });
      return { status: await jobStatus(manager, job), dispatch: { requestId: job.requestId, input } };
    });
  }

  async function get(userId, questionId) {
    return dataSource.transaction(async manager => {
      const original = await requireWrongOriginal(manager, userId, questionId);
      await jobs.expire(manager, userId, original.conceptId);
      return jobStatus(manager, await jobs.latest(manager, userId, original.conceptId));
    });
  }

  async function dispatch({ requestId, input }) {
    // This UPDATE commits before the adapter receives anything. Only the claim winner calls it.
    if (!(await jobs.claim(dataSource.manager, requestId)).length) return;
    let failureCode = 'GENERATOR_OUTCOME_UNKNOWN';
    try {
      const signal = AbortSignal.timeout(policy.timeoutMs);
      const output = await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        Promise.resolve().then(() => generator.generate({ requestId, ...input }, { signal })).then(resolve, reject);
      });
      if (output?.status === 'FAILED' && output.requestId === requestId && output.conceptId === input.concept.conceptId) {
        await jobs.fail(dataSource.manager, requestId, 'GENERATOR_REPORTED_FAILURE');
        return;
      }
      failureCode = 'INVALID_GENERATOR_OUTPUT';
      const drafts = content.validatedOutput(output, input, requestId);
      failureCode = 'GENERATED_QUESTIONS_SAVE_FAILED';
      await dataSource.transaction(async manager => {
        const job = await jobs.lockJob(manager, requestId);
        if (job?.status !== 'RESERVED' || !(await jobs.withinLease(manager, requestId))) return;
        const current = await content.currentSources(manager, input.concept.conceptId);
        if (!drafts.every(({ sources }) => content.sourcesMatch(sources, current))) {
          failureCode = 'REVIEW_SOURCES_CHANGED';
          throw AppError.conflict('생성 도중 승인 근거가 변경되었습니다.');
        }
        await content.lockAndRejectDuplicates(manager, input.concept.conceptId, drafts.map(row => row.draft));
        const questionSources = {};
        for (const { draft, sources } of drafts) {
          const question = await saveDraft(manager, draft, { status: 'REVIEW_PENDING', generationRequestId: requestId });
          questionSources[question.questionId] = sources;
        }
        if (!(await jobs.withinLease(manager, requestId))) {
          failureCode = 'GENERATOR_OUTCOME_UNKNOWN';
          throw AppError.conflict('생성 작업의 유효 시간이 지났습니다.');
        }
        if ((await jobs.complete(manager, job, questionSources)).affected !== 1) {
          throw AppError.conflict('생성 작업 상태가 변경되어 문항 저장을 취소했습니다.');
        }
      });
    } catch (error) {
      if (error.code === 'DUPLICATE_GENERATED_QUESTION') failureCode = error.code;
      await jobs.fail(dataSource.manager, requestId, failureCode);
    }
  }

  return { request, get, dispatch };
};
