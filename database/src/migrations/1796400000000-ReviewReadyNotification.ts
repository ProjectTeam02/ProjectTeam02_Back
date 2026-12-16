import { MigrationInterface, QueryRunner } from 'typeorm';

export class ReviewReadyNotification1796400000000 implements MigrationInterface {
  name = 'ReviewReadyNotification1796400000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE account.user_settings ADD COLUMN review_ready_enabled boolean NOT NULL DEFAULT false');
    // 검수 요청 한 건에 알림 하나를 연결합니다. 기존에 승인된 문항은 발송 대상에 넣지 않습니다.
    await queryRunner.query(`
      CREATE INDEX ai_requests_review_ready_pending_idx ON tutor.ai_requests (request_id)
      WHERE knowledge_scope #>> '{learnerReview,notificationStatus}' = 'PENDING'
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX tutor.ai_requests_review_ready_pending_idx');
    await queryRunner.query('ALTER TABLE account.user_settings DROP COLUMN review_ready_enabled');
  }
}
