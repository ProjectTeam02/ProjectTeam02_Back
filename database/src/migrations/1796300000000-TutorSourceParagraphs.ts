import { MigrationInterface, QueryRunner } from 'typeorm';

// 인용 문서의 그 버전에서 선택한 문장 번호만 저장한다. 기존 대화는 위치를 모르는 상태로 둔다.
export class TutorSourceParagraphs1796300000000 implements MigrationInterface {
  name = 'TutorSourceParagraphs1796300000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE tutor.ai_message_sources ADD COLUMN paragraph_ids text[]');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE tutor.ai_message_sources DROP COLUMN paragraph_ids');
  }
}
