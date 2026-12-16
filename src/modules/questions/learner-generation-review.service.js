const { Question, QuestionChoice, User } = require('@leren/database');
const { In } = require('typeorm');
const AppError = require('../../common/errors/AppError');
const fields = require('../../common/dto/fields');
const jobs = require('./learner-generation-job.repository');
const content = require('./learner-generation-content');
const { hasAnswerKey } = require('../quizzes/question-pool-policy');

async function reviewGeneratedQuestions(dataSource, { requestId, reviewerId, decision, comment, reusable = false }) {
  requestId = fields.uuid(requestId, 'requestId');
  reviewerId = fields.uuid(reviewerId, 'reviewerId');
  decision = fields.oneOf(decision, ['APPROVE', 'REJECT'], 'decision');
  // 기존 검수 도구와 과거 승인은 요청자 전용이다. 공유는 검수자가 명시한 경우에만 허용한다.
  if (typeof reusable !== 'boolean' || (reusable && decision !== 'APPROVE')) {
    throw new AppError('승인할 때만 문항 재사용을 허용할 수 있습니다.', 422, 'VALIDATION_ERROR');
  }
  comment = fields.string(comment, 'comment', 1000);
  return dataSource.transaction(async manager => {
    // Only the content owner role (or an authorized role member) may run this operator action.
    const [{ authorized, role }] = await manager.query(`
      SELECT pg_has_role(current_user, relowner, 'USAGE') AS authorized, current_user AS role
      FROM pg_class WHERE oid = 'content.questions'::regclass
    `);
    if (!authorized) throw AppError.forbidden('문항 검수 작업자 DB 권한이 필요합니다.');
    if (!(await manager.getRepository(User).existsBy({ userId: reviewerId }))) {
      throw AppError.notFound('검수자 기록에 사용할 사용자 ID를 찾을 수 없습니다.');
    }
    const job = await jobs.lockJob(manager, requestId);
    if (!job) throw AppError.notFound('학습자 추가 문항 작업을 찾을 수 없습니다.');
    const scope = jobs.scope(job);
    const questionRepo = manager.getRepository(Question);
    const questions = await questionRepo.find({
      where: { generationRequestId: requestId }, lock: { mode: 'pessimistic_write' },
    });
    if (job.status !== 'SUCCEEDED' || !questions.length
      || questions.some(question => question.status !== 'REVIEW_PENDING' || !question.isReviewReserve
        || question.conceptId !== scope.conceptId)) {
      throw AppError.conflict('검수 대기 중인 복습 전용 문항만 일괄 처리할 수 있습니다.');
    }
    if (decision === 'APPROVE') {
      const sources = await content.currentSources(manager, scope.conceptId);
      await content.lockAndRejectDuplicates(manager, scope.conceptId, questions, { reusable });
      const choices = await manager.getRepository(QuestionChoice).findBy({ questionId: In(questions.map(question => question.questionId)) });
      for (const question of questions) {
        const options = choices.filter(choice => choice.questionId === question.questionId);
        if (!content.verifiedQuestionSources(question, job, sources) || !question.explanation?.trim()
          || !hasAnswerKey(options.length, options.filter(choice => choice.isCorrect).length)
          || options.some(choice => !choice.isCorrect && !choice.feedbackText?.trim())) {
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
    `, [requestId, JSON.stringify({ decision, reviewerId, reviewedAt, role, reusable })]);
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
  });
}

module.exports = reviewGeneratedQuestions;
