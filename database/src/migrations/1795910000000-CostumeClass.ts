import { MigrationInterface, QueryRunner } from 'typeorm';

/** 등록된 판매 코스튬에 장착 시 적용할 직업을 연결합니다. */
export class CostumeClass1795910000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE character.costumes ADD COLUMN class_code "character"."class_code"`);
    await queryRunner.query(`
      UPDATE character.costumes c
      SET class_code = v.class_code::"character"."class_code"
      FROM (VALUES
        ('BLUE_DAWN_ROBE', 'MAGE'), ('STARLIGHT_ROBE', 'MAGE'),
        ('GOLDEN_GUARDIAN', 'WARRIOR'), ('JADE_FOREST_TRACKER', 'ARCHER')
      ) AS v(costume_code, class_code)
      WHERE c.costume_code = v.costume_code
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE character.costumes DROP COLUMN class_code`);
  }
}
