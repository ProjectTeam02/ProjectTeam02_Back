const { learnerQuestionKey } = require('../../common/utils/ai-idempotency.util');
const AppError = require('../../common/errors/AppError');
const { requireWrongOriginal, wrongChoice } = require('../reviews/reviewItem.repository');
const reservePool = require('../reviews/reviewReserve.repository');
const jobs = require('./learner-generation-job.repository');
const content = require('./learner-generation-content');
const sharing = require('./reserve-sharing');
const { saveDraft } = require('./question.repository');

// 전송 결과를 모르는 오류, 저장 오류, 검수 반려는 새 요청으로 우회하지 않는다.
const retryableFailures = new Set(['GENERATOR_REPORTED_FAILURE', 'DUPLICATE_GENERATED_QUESTION', 'DISPATCH_EXPIRED']);
const exhausted = pool => pool.length > 0 && pool.every(row => row.completed);

async function jobStatus(manager, job, original, pool) {
  if (!job) return null;
  const details = jobs.scope(job);
  // 재사용 배정과 생성 작업은 서로 독립적이다. 아직 풀 수 있는 배정분은 검수 중에도 표시한다.
  const assigned = details.reuseCount > 0
    ? (pool ?? await reservePool.findPool(manager, job.userId, original)).filter(row => row.assignmentRequestId === job.requestId)
    : [];
  let status, failureCode = null, questionCount = 0;
  if (job.status === 'RESERVED') status = details.dispatchedAt ? 'GENERATING' : 'ACCEPTED';
  else if (job.status === 'FAILED') {
    status = 'FAILED';
    failureCode = job.errorCode;
  } else {
    const questions = await jobs.linkedQuestions(manager, job.requestId);
    questionCount = questions.length;
    // 배정만 한 요청은 회수로 0개가 되더라도 끝난 요청이다. 새 키로 다시 요청할 수 있게 한다.
    if (details.generateCount === 0 && details.reuseCount > 0) status = 'READY';
    else if (questions.some(question => question.status === 'REVIEW_PENDING')) status = 'PENDING_REVIEW';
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
  if (assigned.some(row => !row.completed) && status !== 'READY') {
    status = 'READY';
    failureCode = null;
    questionCount = 0;
  }
  if (status === 'READY') questionCount += assigned.length;
  return { requestId: job.requestId, conceptId: details.conceptId, status, questionCount, failureCode, canRetry: false,
    requestedAt: job.reservedAt, generationCompletedAt: job.completedAt };
}

function availablePolicy(generator, policy) {
  return policy?.enabled === true && typeof generator?.generate === 'function' && Number.isInteger(policy.questionCount)
    && policy.questionCount > 0 && policy.questionCount <= 100
    && Number.isInteger(policy.timeoutMs) && policy.timeoutMs > 0 && policy.timeoutMs <= 2147483647;
}

module.exports = function learnerGeneration(dataSource, { generator, policy } = {}) {
  async function latestStatus(manager, job, original) {
    const candidate = job?.status === 'FAILED' && retryableFailures.has(job.errorCode) && availablePolicy(generator, policy);
    const pool = candidate ? await reservePool.findPool(manager, job.userId, original) : null;
    const view = await jobStatus(manager, job, original, pool);
    // 실패 DTO의 questionCount는 0이므로 실제 저장 여부는 DB에서 별도로 확인한다.
    if (candidate && view.status === 'FAILED' && exhausted(pool)) {
      view.canRetry = (await jobs.linkedQuestions(manager, job.requestId)).length === 0;
    }
    return { view, pool };
  }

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
      const latest = await jobs.latest(manager, userId, conceptId);
      if (replay && replay.requestId !== latest?.requestId) return { status: await jobStatus(manager, replay, original) };
      const { view: current, pool: retryPool } = await latestStatus(manager, latest, original);
      if (replay) return { status: current };
      if (current && current.status !== 'READY' && !current.canRetry) {
        await jobs.recordAlias(manager, latest, key);
        return { status: current };
      }

      const pool = retryPool ?? await reservePool.findPool(manager, userId, original);
      if (!exhausted(pool)) {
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
      // 후보 조회부터 배정까지 기존 사용자 잠금 안에서 처리하므로 동시 요청도 한 번만 반영된다.
      const sources = await content.currentSources(manager, conceptId);
      const choice = await wrongChoice(manager, userId, original.questionId);
      const wrongChoiceKey = sharing.wrongKey(original, choice);
      const selected = await sharing.selectReusable(manager, userId, original, policy.questionCount, sources, wrongChoiceKey);
      const generateCount = policy.questionCount - selected.length;
      const job = await jobs.reserve(manager, { userId, conceptId, originalQuestionId: original.questionId,
        key, timeoutMs: policy.timeoutMs, wrongChoiceKey, reuseCount: selected.length, generateCount });
      await sharing.assign(manager, userId, job.requestId, selected);
      if (generateCount === 0) {
        // 전량 재사용은 사용자별 요청 기록만 남긴다. 생성기 전송이나 검수 작업은 만들지 않는다.
        await jobs.complete(manager, job, {});
        return { status: await jobStatus(manager, await jobs.lockJob(manager, job.requestId), original) };
      }
      const assignedIds = [...selected, ...pool.filter(q => q.assignmentRequestId).map(q => q.questionId)];
      const input = await content.inputFor(manager, userId, original, generateCount, { sources, choice, assignedIds });
      return { status: await jobStatus(manager, job, original), dispatch: { requestId: job.requestId, input } };
    });
  }

  async function get(userId, questionId) {
    return dataSource.transaction(async manager => {
      const original = await requireWrongOriginal(manager, userId, questionId);
      await jobs.expire(manager, userId, original.conceptId);
      const job = await jobs.latest(manager, userId, original.conceptId);
      const { view } = await latestStatus(manager, job, original);
      const batchId = jobs.scope(job)?.assignmentBatchId;
      // 빌드 6은 같은 READY ID를 두 번 새로고침하지 않는다. 배정분만 먼저 보이는
      // GET에서는 배정 묶음 ID를 사용하고, 검수 대기·승인 후에는 실제 생성 ID를 쓴다.
      if (batchId && view.status === 'READY' && jobs.scope(job).reviewDecision?.decision !== 'APPROVE') {
        return { ...view, requestId: batchId, generationRequestId: job.requestId };
      }
      return view;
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
