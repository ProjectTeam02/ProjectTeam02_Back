import { MigrationInterface, QueryRunner } from 'typeorm';

export class ReviewReserveQuestions1795900000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE content.questions ADD COLUMN is_review_reserve boolean NOT NULL DEFAULT false`);
    await queryRunner.query(`ALTER TYPE review.review_attempt_type ADD VALUE 'RESERVE'`);
    await queryRunner.query(`ALTER TABLE review.review_submissions ALTER COLUMN review_item_id DROP NOT NULL`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM review.review_attempts WHERE review_type = 'RESERVE')
          OR EXISTS (SELECT 1 FROM content.questions WHERE is_review_reserve) THEN
          RAISE EXCEPTION 'Cannot revert while reserve content or review history exists';
        END IF;
      END $$`);
    await queryRunner.query(`ALTER TABLE review.review_submissions ALTER COLUMN review_item_id SET NOT NULL`);
    await queryRunner.query(`ALTER TYPE review.review_attempt_type RENAME TO review_attempt_type_with_reserve`);
    await queryRunner.query(`CREATE TYPE review.review_attempt_type AS ENUM ('AUTO', 'RECOMMENDED', 'SINGLE')`);
    await queryRunner.query(`
      ALTER TABLE review.review_attempts ALTER COLUMN review_type
        TYPE review.review_attempt_type USING review_type::text::review.review_attempt_type`);
    await queryRunner.query(`DROP TYPE review.review_attempt_type_with_reserve`);
    await queryRunner.query(`ALTER TABLE content.questions DROP COLUMN is_review_reserve`);
  }
}
