// 키를 보내지 않은 앱의 기존 일정은 두 열 모두 NULL로 유지한다. 소프트 삭제 후에도 키는 재사용하지 않는다.
import { MigrationInterface, QueryRunner } from "typeorm";

export class StudyPlanCreateKey1796200000000 implements MigrationInterface {
    name = 'StudyPlanCreateKey1796200000000'

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "review"."study_plans" ADD "create_key" uuid`);
        await queryRunner.query(`ALTER TABLE "review"."study_plans" ADD "create_hash" character varying(64)`);
        await queryRunner.query(`CREATE UNIQUE INDEX "uq_study_plans_user_create_key" ON "review"."study_plans" ("user_id", "create_key") WHERE "create_key" IS NOT NULL`);
        await queryRunner.query(`ALTER TABLE "review"."study_plans" ADD CONSTRAINT "chk_study_plans_create_key_hash" CHECK ((create_key IS NULL) = (create_hash IS NULL))`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE "review"."study_plans" DROP CONSTRAINT "chk_study_plans_create_key_hash"`);
        await queryRunner.query(`DROP INDEX "review"."uq_study_plans_user_create_key"`);
        await queryRunner.query(`ALTER TABLE "review"."study_plans" DROP COLUMN "create_hash"`);
        await queryRunner.query(`ALTER TABLE "review"."study_plans" DROP COLUMN "create_key"`);
    }

}
