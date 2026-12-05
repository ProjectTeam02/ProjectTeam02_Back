
const { Concept, Question, ReviewItem } = require('@leren/database');
const AppError = require('../../common/errors/AppError');
const { createReviewMission } = require('./autoReview.repository');

async function findLocked(manager, userId, questionCode) {
  // Reuse the bookmark lock even if no review item exists.
  await manager.query(
    'SELECT pg_advisory_xact_lock(hashtext($1))',
    [`bookmark:${userId}:${questionCode}`]
  );

  return manager.getRepository(ReviewItem).findOneBy({
    userId,
    questionCode,
  });
}

async function submissionHistory(manager, userId, questionIds) {
  if (!questionIds.length) return new Map();
  const rows = await manager.query(`
    SELECT question_id AS "questionId", EXTRACT(EPOCH FROM MAX(reviewed_at)) AS "lastReviewedAt"
    FROM (
      SELECT s.question_id, NULL::timestamptz AS reviewed_at
      FROM learning.question_submissions s
      JOIN learning.learning_attempts a ON a.attempt_id = s.attempt_id
      WHERE a.user_id = $1 AND s.question_id = ANY($2::uuid[]) AND s.submitted_at IS NOT NULL
      UNION ALL
      SELECT s.question_id, s.submitted_at
      FROM review.review_submissions s
      JOIN review.review_attempts a ON a.review_attempt_id = s.review_attempt_id
      WHERE a.user_id = $1 AND s.question_id = ANY($2::uuid[]) AND s.submitted_at IS NOT NULL
    ) submissions
    GROUP BY question_id
  `, [userId, [...new Set(questionIds)]]);
  return new Map(rows.map(({ questionId, lastReviewedAt }) => [
    questionId, lastReviewedAt === null ? Number.NEGATIVE_INFINITY : Number(lastReviewedAt),
  ]));
}

// review_items is grouped by code; a newer bookmark may point at a version the learner got right.
async function wrongOriginals(manager, userId, { questionId = null, questionCodes = null, includeWithdrawn = false }) {
  if (questionCodes?.length === 0) return new Map();
  const rows = await manager.query(`
    SELECT DISTINCT ON (q.question_code) q.question_code AS "questionCode", q.question_id AS "questionId"
    FROM content.questions q
    JOIN LATERAL (
      SELECT max(wrong.submitted_at) AS submitted_at
      FROM (
        SELECT s.submitted_at
        FROM learning.question_submissions s
        JOIN learning.learning_attempts a ON a.attempt_id = s.attempt_id
        WHERE a.user_id = $1 AND s.question_id = q.question_id AND s.is_correct = false
        UNION ALL
        SELECT s.submitted_at
        FROM review.review_submissions s
        JOIN review.review_attempts a ON a.review_attempt_id = s.review_attempt_id
        WHERE a.user_id = $1 AND s.question_id = q.question_id
          AND s.is_correct = false AND s.choice_id IS NOT NULL
      ) wrong
    ) evidence ON evidence.submitted_at IS NOT NULL
    WHERE (q.status = 'PUBLISHED' OR $4::boolean) AND NOT q.is_review_reserve
      AND ($2::uuid IS NULL OR q.question_id = $2)
      AND ($3::varchar[] IS NULL OR q.question_code = ANY($3))
    ORDER BY q.question_code, evidence.submitted_at DESC, q.version DESC, q.question_id
  `, [userId, questionId, questionCodes, includeWithdrawn]);
  return new Map(rows.map(row => [row.questionCode, row.questionId]));
}

function originalNotFound() {
  return AppError.notFound('본인이 확정 오답으로 제출한 공개 문항을 찾을 수 없습니다.');
}

async function requireWrongOriginal(manager, userId, questionId, includeWithdrawn = false) {
  const evidence = await wrongOriginals(manager, userId, { questionId, includeWithdrawn });
  if (evidence.size) {
    const original = await manager.getRepository(Question).findOne({
      where: { questionId, isReviewReserve: false }, relations: { concept: true },
    });
    if (original && (includeWithdrawn || original.status === 'PUBLISHED')) return original;
  }
  throw originalNotFound();
}

async function wrongChoice(manager, userId, questionId) {
  const [row] = await manager.query(`
    SELECT c.choice_text AS text, c.feedback_text AS "feedbackText"
    FROM (
      SELECT s.submission_id, s.choice_id, s.submitted_at
      FROM learning.question_submissions s
      JOIN learning.learning_attempts a ON a.attempt_id = s.attempt_id
      WHERE a.user_id = $1 AND s.question_id = $2 AND s.is_correct = false
      UNION ALL
      SELECT s.submission_id, s.choice_id, s.submitted_at
      FROM review.review_submissions s
      JOIN review.review_attempts a ON a.review_attempt_id = s.review_attempt_id
      WHERE a.user_id = $1 AND s.question_id = $2 AND s.is_correct = false
    ) wrong
    JOIN content.question_choices c ON c.choice_id = wrong.choice_id AND c.question_id = $2
    WHERE wrong.submitted_at IS NOT NULL
    ORDER BY wrong.submitted_at DESC, wrong.submission_id DESC LIMIT 1
  `, [userId, questionId]);
  if (!row) throw originalNotFound();
  return row;
}

function recordAnswer(item, isCorrect) {
  item.lastAnswerResult = isCorrect ? 'CORRECT' : 'WRONG';
  item.lastAnsweredAt = new Date();

  if (!isCorrect) {
    item.wrongCount += 1;
  }
}

async function collectWrongAnswer(manager, {
  userId,
  question,
  stageId,
}) {
  const items = manager.getRepository(ReviewItem);

  let item = await findLocked(
    manager,
    userId,
    question.questionCode
  );

  const latest = item && item.latestQuestionId !== question.questionId
    ? await manager.getRepository(Question).findOneBy({
        questionId: item.latestQuestionId,
      })
    : question;

  if (!item) {
    item = items.create({
      userId,
      questionCode: question.questionCode,
      firstReason: 'WRONG',
      wrongCount: 0,
    });
  }

  if (
    !item.latestQuestionId ||
    !latest ||
    latest.version < question.version
  ) {
    const concept = await manager
      .getRepository(Concept)
      .findOneBy({
        conceptId: question.conceptId,
      });

    if (!concept) {
      throw AppError.unavailable(
        '문항의 개념 정보가 없습니다.'
      );
    }

    item.latestQuestionId = question.questionId;
    item.conceptCode = concept.conceptCode;
  }

  item.sourceStageId ??= stageId;

  recordAnswer(item, false);

  await items.save(item);

  // 오답 저장과 같은 트랜잭션에서 복습 미션 발급.
  await createReviewMission(manager, {
    userId,
    conceptCode: item.conceptCode,
    firstRegisteredAt: item.lastAnsweredAt,
  });

  return item;
}

module.exports = {
  findLocked,
  submissionHistory,
  wrongOriginals,
  requireWrongOriginal,
  originalNotFound,
  wrongChoice,
  recordAnswer,
  collectWrongAnswer,
};
