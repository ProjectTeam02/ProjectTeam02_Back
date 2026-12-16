import { MigrationInterface, QueryRunner } from 'typeorm';

export class ReserveAssignments1796500000000 implements MigrationInterface {
  name = 'ReserveAssignments1796500000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // 기존 승인 문항을 일괄 공유하지 않는다. 새 요청에서 배정한 버전만 기록한다.
    await queryRunner.query(`
      CREATE TABLE review.reserve_assignments (
        user_id uuid NOT NULL,
        question_id uuid NOT NULL,
        request_id uuid NOT NULL,
        assigned_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT reserve_assignments_pkey PRIMARY KEY (user_id, question_id),
        CONSTRAINT reserve_assignments_user_id_fkey FOREIGN KEY (user_id)
          REFERENCES account.users (user_id),
        CONSTRAINT reserve_assignments_question_id_fkey FOREIGN KEY (question_id)
          REFERENCES content.questions (question_id),
        CONSTRAINT reserve_assignments_request_id_fkey FOREIGN KEY (request_id)
          REFERENCES tutor.ai_requests (request_id)
      )
    `);
    await queryRunner.query('CREATE INDEX reserve_assignments_request_id_idx ON review.reserve_assignments (request_id)');
    await queryRunner.query('CREATE INDEX reserve_assignments_question_id_idx ON review.reserve_assignments (question_id)');

    // migrator의 기본 권한에 포함된 수정·삭제를 제외하고 배정 이력의 조회와 추가만 허용한다.
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
          REVOKE ALL ON review.reserve_assignments FROM app_user;
          GRANT SELECT, INSERT ON review.reserve_assignments TO app_user;
        END IF;
      END $$
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // 확인과 삭제 사이에 새 배정이 들어오지 않도록 먼저 잠근다.
    await queryRunner.query('LOCK TABLE review.reserve_assignments IN ACCESS EXCLUSIVE MODE');
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT FROM review.reserve_assignments) THEN
          RAISE EXCEPTION 'Cannot revert ReserveAssignments while assignment history exists';
        END IF;
      END $$
    `);
    await queryRunner.query('DROP TABLE review.reserve_assignments');
  }
}
