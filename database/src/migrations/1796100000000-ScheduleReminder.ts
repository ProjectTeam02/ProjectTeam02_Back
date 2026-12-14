import { MigrationInterface, QueryRunner } from 'typeorm';

// 오늘의 학습 일정 안내 알림 (PR #226)
// - account.user_settings.schedule_reminder_enabled: 오전 9시 일정 안내 사용 여부. 기존 사용자는 false(꺼짐)로 채워짐
// - account.notification_type에 SCHEDULE_REMINDER 추가: 발송 기록 UNIQUE(사용자·종류·날짜)를 그대로 써서 중복 발송 방지
// - 컬럼 추가(기본값 상수)와 Enum 값 추가만 하므로 기존 데이터·기존 서버 영향 없음
export class ScheduleReminder1796100000000 implements MigrationInterface {
  name = 'ScheduleReminder1796100000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "account"."notification_type" ADD VALUE IF NOT EXISTS 'SCHEDULE_REMINDER'`);
    await queryRunner.query(`ALTER TABLE "account"."user_settings" ADD "schedule_reminder_enabled" boolean NOT NULL DEFAULT false`);
  }

  // 되돌리기: Enum 값은 바로 지울 수 없어 타입을 다시 만든다. 일정 안내 발송 기록은 함께 삭제됨
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "account"."user_settings" DROP COLUMN "schedule_reminder_enabled"`);
    await queryRunner.query(`DELETE FROM "account"."notification_logs" WHERE "notification_type" = 'SCHEDULE_REMINDER'`);
    await queryRunner.query(`ALTER TYPE "account"."notification_type" RENAME TO "notification_type_old"`);
    await queryRunner.query(`CREATE TYPE "account"."notification_type" AS ENUM('LEARNING_REMINDER')`);
    await queryRunner.query(`ALTER TABLE "account"."notification_logs" ALTER COLUMN "notification_type" TYPE "account"."notification_type" USING "notification_type"::text::"account"."notification_type"`);
    await queryRunner.query(`DROP TYPE "account"."notification_type_old"`);
  }
}
