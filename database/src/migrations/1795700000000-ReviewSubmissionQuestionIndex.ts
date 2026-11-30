import { MigrationInterface, QueryRunner } from 'typeorm';

// review.review_submissions.question_id 조회용 인덱스 (FK이지만 인덱스가 없었음)
// - 튜터 재평가 후보(personalization/repository.js REASSESSMENT_CANDIDATES_SQL)가 후보 문항마다
//   NOT EXISTS (rs.question_id = q.question_id ... ra.user_id = $1)로 본인 복습 제출을 찾는다.
//   학습 제출 쪽은 question_submissions_question_id_idx가 있지만 복습 쪽은 전체 스캔이었다.
// - (question_id, review_attempt_id): 문항으로 찾은 뒤 review_attempts(user_id) 조인 키까지 인덱스에서 읽는다.
// - 기존 행·제약은 바꾸지 않는다. 데이터가 적은 지금은 일반 CREATE INDEX로 충분하다
//   (TypeORM 마이그레이션은 트랜잭션 안에서 실행되어 CONCURRENTLY를 쓸 수 없음).
export class ReviewSubmissionQuestionIndex1795700000000 implements MigrationInterface {
  name = 'ReviewSubmissionQuestionIndex1795700000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX "review_submissions_question_id_review_attempt_id_idx" ON "review"."review_submissions" ("question_id", "review_attempt_id") `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "review"."review_submissions_question_id_review_attempt_id_idx"`);
  }
}
