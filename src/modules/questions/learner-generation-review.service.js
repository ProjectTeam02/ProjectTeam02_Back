const { Question, QuestionChoice, User } = require('@leren/database');
const { createHash } = require('node:crypto');
const { In } = require('typeorm');
const AppError = require('../../common/errors/AppError');
const fields = require('../../common/dto/fields');
const jobs = require('./learner-generation-job.repository');
const content = require('./learner-generation-content');
const { hasAnswerKey } = require('../quizzes/question-pool-policy');

function shapeOk(question, choices) {
  return Boolean(question.questionText?.trim() && question.explanation?.trim()
    && hasAnswerKey(choices.length, choices.filter(choice => choice.isCorrect).length)
    && choices.every(choice => choice.choiceText?.trim() && (choice.isCorrect || choice.feedbackText?.trim())));
}

const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

// reviewer는 Access 서명과 허용 명단을 검증한 미들웨어에서만 넘긴다. 요청 본문은 사용하지 않는다.
async function resolveWebReviewer(manager, reviewer, lock = false) {
  const { email, identityHash, userIdHash, auditUserHash } = reviewer || {};
  if (typeof email !== 'string' || !email.trim() || !isHash(identityHash)
    || (userIdHash !== undefined && !isHash(userIdHash))
    || (auditUserHash !== undefined && !isHash(auditUserHash))
    || (userIdHash && auditUserHash)) throw AppError.forbidden();
  const rows = await manager.query(`
    SELECT user_id, account_status FROM account.users WHERE lower(email) = $1
    LIMIT 2 ${lock ? 'FOR SHARE' : ''}
  `, [email.trim().toLowerCase()]);
  let user = rows[0];
  // 앱 계정이 없는 팀 검수자만 사전에 지정한 감사 FK를 쓴다. 정지·탈퇴 또는 ID 불일치 시 우회하지 않는다.
  if (!user && auditUserHash) {
    [user] = await manager.query(`
      SELECT user_id, account_status FROM account.users
      WHERE encode(sha256(convert_to(user_id::text, 'UTF8')), 'hex') = $1
      ${lock ? 'FOR SHARE' : ''}
    `, [auditUserHash]);
  }
  if (rows.length > 1 || user?.account_status !== 'ACTIVE'
    || (userIdHash && createHash('sha256').update(user.user_id).digest('hex') !== userIdHash)) {
    throw AppError.forbidden('활성 검수 계정을 확인할 수 없습니다.');
  }
  return { reviewerId: user.user_id, role: 'CLOUDFLARE_ACCESS',
    audit: { identityHash, mapping: rows.length ? 'MEMBER' : 'AUDIT_FK' } };
}

async function reviewAsWeb(dataSource, reviewer, input, snapshot) {
  if (!isHash(input.version)) throw AppError.validation('검수 화면의 버전이 필요합니다.');
  return dataSource.transaction(async manager => {
    const actor = await resolveWebReviewer(manager, reviewer, true);
    actor.audit.version = input.version;
    return applyDecision(manager, input, actor, async batch => {
      const current = await snapshot(manager, batch);
      if (current.version !== input.version) {
        throw AppError.conflict('검수 내용이 변경되었습니다. 새로고침 후 다시 확인해 주세요.');
      }
    });
  });
}

// 입력 본문으로 검수 경로를 전환하지 않는다. CLI는 항상 DB 소유자 검사를 거친다.
async function reviewGeneratedQuestions(dataSource, input) {
  const reviewerId = fields.uuid(input.reviewerId, 'reviewerId');
  return dataSource.transaction(async manager => {
    const [{ authorized, role }] = await manager.query(`
      SELECT pg_has_role(current_user, relowner, 'USAGE') AS authorized, current_user AS role
      FROM pg_class WHERE oid = 'content.questions'::regclass
    `);
    if (!authorized) throw AppError.forbidden('문항 검수 작업자 DB 권한이 필요합니다.');
    if (!(await manager.getRepository(User).existsBy({ userId: reviewerId }))) {
      throw AppError.notFound('검수자 기록에 사용할 사용자 ID를 찾을 수 없습니다.');
    }
    return applyDecision(manager, input, { reviewerId, role });
  });
}

// CLI·웹이 각자의 인증을 마친 뒤 동일 트랜잭션 안에서만 호출한다.
async function applyDecision(manager, { requestId, decision, comment, reusable = false }, actor, checkVersion) {
  const { reviewerId, role, audit } = actor;
  requestId = fields.uuid(requestId, 'requestId');
  decision = fields.oneOf(decision, ['APPROVE', 'REJECT'], 'decision');
  // 기존 검수 도구와 과거 승인은 요청자 전용이다. 공유는 검수자가 명시한 경우에만 허용한다.
  if (typeof reusable !== 'boolean' || (reusable && decision !== 'APPROVE')) {
    throw new AppError('승인할 때만 문항 재사용을 허용할 수 있습니다.', 422, 'VALIDATION_ERROR');
  }
  comment = fields.string(comment, 'comment', 1000);
  const job = await jobs.lockJob(manager, requestId);
  if (!job) throw AppError.notFound('학습자 추가 문항 작업을 찾을 수 없습니다.');
  const scope = jobs.scope(job);
  const questionRepo = manager.getRepository(Question);
  const questions = await questionRepo.find({
    where: { generationRequestId: requestId }, order: { questionId: 'ASC' }, lock: { mode: 'pessimistic_write' },
  });
  if (job.status !== 'SUCCEEDED' || !questions.length
    || questions.some(question => question.status !== 'REVIEW_PENDING' || !question.isReviewReserve
      || question.conceptId !== scope.conceptId)) {
    throw AppError.conflict('검수 대기 중인 복습 전용 문항만 일괄 처리할 수 있습니다.');
  }
  const choices = await manager.getRepository(QuestionChoice).find({
    where: { questionId: In(questions.map(question => question.questionId)) },
    order: { questionId: 'ASC', baseOrder: 'ASC' }, lock: { mode: 'pessimistic_read' },
  });
  if (checkVersion) await checkVersion({ job, questions, choices });
  if (decision === 'APPROVE') {
    await content.lockAndRejectDuplicates(manager, scope.conceptId, questions, { reusable });
    const sources = await content.currentSources(manager, scope.conceptId);
    for (const question of questions) {
      const options = choices.filter(choice => choice.questionId === question.questionId);
      if (!content.verifiedQuestionSources(question, job, sources) || !shapeOk(question, options)) {
        throw AppError.conflict('문항 검수 조건 또는 승인 근거 버전이 유효하지 않습니다.');
      }
    }
  }
  const status = decision === 'APPROVE' ? 'APPROVED' : 'REJECTED';
  const [{ reviewedAt }] = await manager.query('SELECT clock_timestamp() AS "reviewedAt"');
  await questionRepo.update(questions.map(question => question.questionId), {
    status, reviewedBy: reviewerId, reviewedAt, reviewComment: comment,
  });
  await manager.query(`
    UPDATE tutor.ai_requests
    SET knowledge_scope = jsonb_set(knowledge_scope, '{learnerReview,reviewDecision}', $2::jsonb)
    WHERE request_id = $1
  `, [requestId, JSON.stringify({ decision, reviewerId, reviewedAt, role, reusable, audit })]);
  // 승인과 함께 발송 대기만 기록합니다. 커밋 후 스케줄러가 수신 동의와 문항 공개 상태를 다시 확인합니다.
  if (decision === 'APPROVE') {
    await manager.query(`
      UPDATE tutor.ai_requests j
      SET knowledge_scope = jsonb_set(j.knowledge_scope, '{learnerReview,notificationStatus}', '"PENDING"'::jsonb)
      FROM account.user_settings s
      WHERE j.request_id = $1 AND j.user_id = s.user_id AND s.review_ready_enabled
    `, [requestId]);
  }
  return { requestId, status, questionCount: questions.length };
}

module.exports = reviewGeneratedQuestions;
module.exports.reviewAsWeb = reviewAsWeb;
module.exports.resolveWebReviewer = resolveWebReviewer;
module.exports.shapeOk = shapeOk;
