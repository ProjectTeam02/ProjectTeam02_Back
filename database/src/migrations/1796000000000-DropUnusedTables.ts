import { MigrationInterface, QueryRunner } from 'typeorm';

// 사용하지 않는 테이블 6개와 장기 메모리 전용 Enum 2개 삭제 (2026-12-13 운영 RDS 사용 통계·코드 참조 확인)
// - character.legacy_equipped_costumes: #139 OUTFIT 전환 때 두 번째 장착 행 보관용. 운영 0행, 이전 마이그레이션은 되돌리기 불가
// - content.glossary_terms, content.concept_terms: 개념별 용어(rev.8). API 구현 없음, 운영 0행
// - reward.badges, reward.user_badges: 배지(rev.8). API 구현 없음, 운영 0행
// - tutor.ai_user_memories (+ Enum ai_memory_type, ai_memory_status): 튜터 장기 메모리(rev.7). Node 구현 없음, 운영 0행
// 데이터가 한 건이라도 있으면 아무것도 지우지 않고 실패 → 배포가 멈추고 기존 서버는 그대로 동작
const TABLES = [
  'character.legacy_equipped_costumes',
  'content.concept_terms',
  'content.glossary_terms',
  'reward.user_badges',
  'reward.badges',
  'tutor.ai_user_memories',
];

export class DropUnusedTables1796000000000 implements MigrationInterface {
  name = 'DropUnusedTables1796000000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const table of TABLES) {
      const [{ exists }] = await queryRunner.query(`SELECT EXISTS (SELECT 1 FROM ${table}) AS exists`);
      if (exists) {
        throw new Error(`${table}에 데이터가 있어 삭제를 중단합니다. 데이터를 확인한 뒤 다시 배포하세요.`);
      }
    }

    // 참조하는 쪽(자식) 테이블부터 삭제
    for (const table of TABLES) {
      await queryRunner.query(`DROP TABLE ${table}`);
    }
    await queryRunner.query(`DROP TYPE "tutor"."ai_memory_status"`);
    await queryRunner.query(`DROP TYPE "tutor"."ai_memory_type"`);
  }

  // 되돌리기: 삭제 직전과 같은 구조의 빈 테이블을 다시 만듦 (데이터는 원래 0행)
  async down(queryRunner: QueryRunner): Promise<void> {
    // 튜터 장기 메모리 (rev.7)
    await queryRunner.query(`CREATE TYPE "tutor"."ai_memory_type" AS ENUM('PREFERENCE', 'MISCONCEPTION', 'GOAL', 'INTEREST')`);
    await queryRunner.query(`CREATE TYPE "tutor"."ai_memory_status" AS ENUM('ACTIVE', 'ARCHIVED')`);
    await queryRunner.query(`
      CREATE TABLE "tutor"."ai_user_memories" (
        "memory_id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "user_id" uuid NOT NULL,
        "memory_type" "tutor"."ai_memory_type" NOT NULL,
        "memory_key" character varying(100),
        "content" character varying(500) NOT NULL,
        "concept_code" character varying(30),
        "confidence" numeric(3,2),
        "source_message_id" uuid,
        "status" "tutor"."ai_memory_status" NOT NULL DEFAULT 'ACTIVE',
        "archived_at" TIMESTAMP WITH TIME ZONE,
        "last_used_at" TIMESTAMP WITH TIME ZONE,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "ai_user_memories_user_id_memory_type_memory_key_key" UNIQUE ("user_id", "memory_type", "memory_key"),
        CONSTRAINT "chk_ai_memories_archived" CHECK ((status = 'ARCHIVED'::"tutor"."ai_memory_status") = (archived_at IS NOT NULL)),
        CONSTRAINT "chk_ai_memories_confidence" CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
        CONSTRAINT "chk_ai_memories_content" CHECK ((char_length((content)::text) >= 1) AND (char_length((content)::text) <= 500)),
        CONSTRAINT "ai_user_memories_pkey" PRIMARY KEY ("memory_id")
      )`);
    await queryRunner.query(`CREATE INDEX "ai_user_memories_user_id_status_updated_at_idx" ON "tutor"."ai_user_memories" ("user_id", "status", "updated_at")`);
    await queryRunner.query(`ALTER TABLE "tutor"."ai_user_memories" ADD CONSTRAINT "ai_user_memories_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "account"."users"("user_id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    await queryRunner.query(`ALTER TABLE "tutor"."ai_user_memories" ADD CONSTRAINT "ai_user_memories_source_message_id_fkey" FOREIGN KEY ("source_message_id") REFERENCES "tutor"."ai_messages"("message_id") ON DELETE NO ACTION ON UPDATE NO ACTION`);

    // 배지 (rev.8)
    await queryRunner.query(`
      CREATE TABLE "reward"."badges" (
        "badge_id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "badge_code" character varying(50) NOT NULL,
        "name" character varying(50) NOT NULL,
        "description" character varying(255),
        "icon_key" character varying(255),
        "condition_type" character varying(50),
        "condition_value" integer,
        "sort_order" integer NOT NULL DEFAULT '0',
        "is_active" boolean NOT NULL DEFAULT true,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "badges_badge_code_key" UNIQUE ("badge_code"),
        CONSTRAINT "chk_badges_condition_value" CHECK ((condition_value IS NULL) OR (condition_value > 0)),
        CONSTRAINT "badges_pkey" PRIMARY KEY ("badge_id")
      )`);
    await queryRunner.query(`
      CREATE TABLE "reward"."user_badges" (
        "user_id" uuid NOT NULL,
        "badge_id" uuid NOT NULL,
        "earned_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "user_badges_pkey" PRIMARY KEY ("user_id", "badge_id")
      )`);
    await queryRunner.query(`CREATE INDEX "user_badges_user_id_earned_at_idx" ON "reward"."user_badges" ("user_id", "earned_at")`);
    await queryRunner.query(`ALTER TABLE "reward"."user_badges" ADD CONSTRAINT "user_badges_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "account"."users"("user_id") ON DELETE NO ACTION ON UPDATE NO ACTION`);
    await queryRunner.query(`ALTER TABLE "reward"."user_badges" ADD CONSTRAINT "user_badges_badge_id_fkey" FOREIGN KEY ("badge_id") REFERENCES "reward"."badges"("badge_id") ON DELETE NO ACTION ON UPDATE NO ACTION`);

    // 개념별 용어 (rev.8)
    await queryRunner.query(`
      CREATE TABLE "content"."glossary_terms" (
        "term_id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "term_code" character varying(30) NOT NULL,
        "term" character varying(50) NOT NULL,
        "definition" character varying(255) NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "glossary_terms_term_code_key" UNIQUE ("term_code"),
        CONSTRAINT "chk_glossary_terms_term" CHECK (char_length((term)::text) >= 1),
        CONSTRAINT "chk_glossary_terms_definition" CHECK (char_length((definition)::text) >= 1),
        CONSTRAINT "glossary_terms_pkey" PRIMARY KEY ("term_id")
      )`);
    await queryRunner.query(`
      CREATE TABLE "content"."concept_terms" (
        "concept_code" character varying(30) NOT NULL,
        "term_id" uuid NOT NULL,
        "display_order" smallint NOT NULL DEFAULT '0',
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        CONSTRAINT "concept_terms_pkey" PRIMARY KEY ("concept_code", "term_id")
      )`);
    await queryRunner.query(`CREATE INDEX "concept_terms_term_id_idx" ON "content"."concept_terms" ("term_id")`);
    await queryRunner.query(`ALTER TABLE "content"."concept_terms" ADD CONSTRAINT "concept_terms_term_id_fkey" FOREIGN KEY ("term_id") REFERENCES "content"."glossary_terms"("term_id") ON DELETE NO ACTION ON UPDATE NO ACTION`);

    // OUTFIT 전환 보관함 (#139). 서버 계정(app_user)은 접근 불가
    await queryRunner.query(`
      CREATE TABLE "character"."legacy_equipped_costumes" (
        user_id uuid NOT NULL,
        item_id uuid NOT NULL,
        category text NOT NULL CHECK (category IN ('TOP', 'BOTTOM')),
        equipped_at timestamptz NOT NULL,
        PRIMARY KEY (user_id, item_id),
        FOREIGN KEY (user_id, item_id) REFERENCES "character".user_costumes(user_id, item_id) ON DELETE CASCADE
      )`);
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN
          REVOKE ALL ON "character".legacy_equipped_costumes FROM app_user;
        END IF;
      END $$`);
  }
}
