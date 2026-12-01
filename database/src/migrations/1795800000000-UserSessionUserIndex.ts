import { MigrationInterface, QueryRunner } from 'typeorm';

export class UserSessionUserIndex1795800000000 implements MigrationInterface {
  name = 'UserSessionUserIndex1795800000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE INDEX "user_sessions_user_id_idx" ON "account"."user_sessions" ("user_id")');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP INDEX "account"."user_sessions_user_id_idx"');
  }
}
