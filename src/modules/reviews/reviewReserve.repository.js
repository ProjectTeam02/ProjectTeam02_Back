const { Question, QuestionChoice } = require('@leren/database');

function isApprovedReserve(question) {
  return question?.isReviewReserve && question.status === 'APPROVED'
    && question.concept?.status === 'PUBLISHED' && question.concept.topic?.status === 'PUBLISHED';
}

async function findPool(manager, userId, original) {
  return manager.query(`
    WITH prepared AS (
      SELECT DISTINCT ON (q.question_code)
        q.question_id, q.question_code, q.question_category, q.difficulty
      FROM content.questions q
      JOIN content.concepts c ON c.concept_id = q.concept_id
      JOIN content.topics t ON t.topic_id = c.topic_id
      WHERE q.concept_id = $2 AND q.question_code <> $3
        AND q.is_review_reserve AND q.status = 'APPROVED'
        AND c.status = 'PUBLISHED' AND t.status = 'PUBLISHED'
        AND EXISTS (
          SELECT 1 FROM content.question_choices ch
          WHERE ch.question_id = q.question_id
          HAVING count(*) = 4 AND count(*) FILTER (WHERE ch.is_correct) = 1
        )
      ORDER BY q.question_code, q.version DESC, q.question_id
    ), versions AS (
      SELECT q.question_id, q.question_code FROM content.questions q
      JOIN prepared p ON p.question_code = q.question_code
      WHERE q.concept_id = $2
    ), completed AS (
      SELECT v.question_code
      FROM versions v
      JOIN learning.question_submissions s ON s.question_id = v.question_id AND s.submitted_at IS NOT NULL
      JOIN learning.learning_attempts a ON a.attempt_id = s.attempt_id AND a.user_id = $1
      UNION
      SELECT v.question_code
      FROM versions v
      JOIN review.review_submissions s ON s.question_id = v.question_id AND s.submitted_at IS NOT NULL
      JOIN review.review_attempts a ON a.review_attempt_id = s.review_attempt_id AND a.user_id = $1
    )
    SELECT p.question_id AS "questionId", completed.question_code IS NOT NULL AS completed
    FROM prepared p LEFT JOIN completed ON completed.question_code = p.question_code
    ORDER BY (p.question_category = $4) DESC NULLS LAST,
      (p.difficulty = $5) DESC NULLS LAST, p.question_code, p.question_id
  `, [userId, original.conceptId, original.questionCode, original.questionCategory, original.difficulty]);
}

async function findQuestion(manager, questionId) {
  const question = await manager.getRepository(Question).findOne({
    where: { questionId }, relations: { concept: { topic: true } },
  });
  if (!isApprovedReserve(question)) return null;
  const choices = await manager.getRepository(QuestionChoice).find({
    where: { questionId }, order: { baseOrder: 'ASC' },
  });
  return { question, choices };
}

async function hasUnavailableReserve(manager, original) {
  const [{ exists }] = await manager.query(`
    SELECT EXISTS (
      SELECT 1 FROM content.questions
      WHERE concept_id = $1 AND question_code <> $2 AND is_review_reserve
        AND status IN ('APPROVED', 'RETIRED')
    )
  `, [original.conceptId, original.questionCode]);
  return exists;
}

module.exports = { isApprovedReserve, findPool, findQuestion, hasUnavailableReserve };
