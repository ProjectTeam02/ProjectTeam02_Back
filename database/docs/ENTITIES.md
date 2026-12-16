# 엔티티 목록 (v3 rev.8 + #97·#98 + E-1 + 미사용 테이블 삭제)

`src/entities` 아래 46개 엔티티와 테이블·관계 대응표입니다. 모두 `leren_erd.dbml` 1~8절과 같은 DB를 만듭니다. #98부터 엔티티 폴더 = 영역 = DB 스키마입니다 (`progress/` → `learning`, `ai/` → `tutor`, 나머지는 폴더 이름과 같음). app 스키마에는 TypeORM 관리용(migrations, typeorm_metadata)만 남습니다. ai 스키마(9절)는 엔티티 없이 `sql/init/03_ai_tables.sql`·`04_ai_vector_table.sql`로 만듭니다.

- 클래스·파일 이름: 테이블 이름의 단수형 PascalCase / kebab-case (`user_costumes` → `UserCostume`, `user-costumes.entity.ts`)
- 속성 이름: 컬럼 이름의 camelCase = API 필드 이름 (`item_id` → `itemId`, `submission_id` → `submissionId`)
- FK마다 `xxxId` 컬럼 속성과 `xxx` 관계 속성을 함께 둡니다. 관계는 소유 쪽(ManyToOne·OneToOne)만 정의했습니다.
- Enum은 `common/enums.ts` 한 파일 (55개 TS enum = DB 타입 57개, 값이 같은 2쌍은 공유). DB 타입은 그 Enum을 쓰는 테이블과 같은 스키마에 있습니다

## 계정·인증·약관 (`account/` → 스키마 `account`)

| 테이블 | 엔티티 | 관계 속성 → 대상 |
| --- | --- | --- |
| `users` | `User` | — |
| `terms` | `Terms` | — |
| `user_terms_agreements` | `UserTermsAgreement` | `user` → User<br>`terms` → Terms |
| `social_accounts` | `SocialAccount` | `user` → User |
| `account_tokens` | `AccountToken` | `user` → User |
| `user_devices` | `UserDevice` | `user` → User |
| `user_sessions` | `UserSession` | `user` → User<br>`device` → UserDevice |
| `user_settings` | `UserSetting` | `user` → User (1:1) |
| `notification_logs` | `NotificationLog` | `user` → User (E-1 알림 발송 기록, 사용자·종류·날짜 UNIQUE) |

## 캐릭터·상점 (`character/` → 스키마 `character`)

| 테이블 | 엔티티 | 관계 속성 → 대상 |
| --- | --- | --- |
| `character_classes` | `CharacterClass` | `defaultCostume` → Costume (직업 기본 한벌옷) |
| `costumes` | `Costume` | — |
| `user_characters` | `UserCharacter` | `user` → User (1:1)<br>`characterClass` → CharacterClass |
| `user_costumes` | `UserCostume` | `user` → User<br>`costume` → Costume<br>`coinLedger` → CoinLedger |
| `user_equipped_costumes` | `UserEquippedCostume` | `costume` → Costume (복합 FK)<br>`ownedCostume` → UserCostume (복합 FK) |

현재 장착은 `user_equipped_costumes`에 사용자당 한 건만 저장합니다. OUTFIT 전환 때 만든 보관 테이블 `character.legacy_equipped_costumes`는 `DropUnusedTables`에서 삭제했습니다.

## 학습 콘텐츠 (`content/` → 스키마 `content`)

| 테이블 | 엔티티 | 관계 속성 → 대상 |
| --- | --- | --- |
| `topics` | `Topic` | — |
| `topic_prerequisites` | `TopicPrerequisite` | `topic` → Topic<br>`prerequisiteTopic` → Topic |
| `stages` | `Stage` | `topic` → Topic |
| `concepts` | `Concept` | `topic` → Topic<br>`supersedesConcept` → Concept<br>`reviewer` → User |
| `concept_prerequisites` | `ConceptPrerequisite` | — |
| `concept_sections` | `ConceptSection` | `concept` → Concept |
| `stage_concepts` | `StageConcept` | `stage` → Stage<br>`concept` → Concept |
| `questions` | `Question` | `supersedesQuestion` → Question<br>`concept` → Concept<br>`generationRequest` → AiRequest<br>`reviewer` → User |
| `question_choices` | `QuestionChoice` | `question` → Question |
| `stage_questions` | `StageQuestion` | `stage` → Stage<br>`question` → Question |

## 진행도·퀴즈 (`progress/` → 스키마 `learning`)

| 테이블 | 엔티티 | 관계 속성 → 대상 |
| --- | --- | --- |
| `user_stage_progress` | `UserStageProgress` | `user` → User<br>`stage` → Stage<br>`firstPassAttempt` → LearningAttempt |
| `learning_attempts` | `LearningAttempt` | `user` → User<br>`stage` → Stage |
| `boss_attempt_questions` | `BossAttemptQuestion` | `attempt` → LearningAttempt (응시 삭제 시 함께 삭제)<br>`question` → Question (선정 문항 ID 보호) |
| `question_submissions` | `QuestionSubmission` | `attempt` → LearningAttempt<br>`question` → Question<br>`choice` → QuestionChoice (복합 FK) |

## 보상·성장 (`reward/` → 스키마 `reward`)

| 테이블 | 엔티티 | 관계 속성 → 대상 |
| --- | --- | --- |
| `user_growth` | `UserGrowth` | `user` → User (1:1) |
| `user_wallets` | `UserWallet` | `user` → User (1:1) |
| `exp_ledger` | `ExpLedger` | `user` → User<br>`sourceStage` → Stage<br>`attempt` → LearningAttempt |
| `coin_ledger` | `CoinLedger` | `user` → User<br>`attempt` → LearningAttempt |
| `level_thresholds` | `LevelThreshold` | — |

## 오답·복습·일정 (`review/` → 스키마 `review`)

| 테이블 | 엔티티 | 관계 속성 → 대상 |
| --- | --- | --- |
| `review_items` | `ReviewItem` | `user` → User<br>`latestQuestion` → Question<br>`sourceStage` → Stage |
| `review_missions` | `ReviewMission` | `user` → User |
| `review_attempts` | `ReviewAttempt` | `user` → User<br>`mission` → ReviewMission |
| `review_submissions` | `ReviewSubmission` | `reviewAttempt` → ReviewAttempt<br>`reviewItem` → ReviewItem<br>`question` → Question<br>`choice` → QuestionChoice (복합 FK) |
| `reserve_assignments` | `ReserveAssignment` | `user` → User<br>`question` → Question<br>`request` → AiRequest (배정받는 사용자의 요청) |
| `study_plans` | `StudyPlan` | `user` → User<br>`stage` → Stage<br>`concept` → Concept |

## AI Tutor (멀티턴 RAG) (`ai/` → 스키마 `tutor`)

| 테이블 | 엔티티 | 관계 속성 → 대상 |
| --- | --- | --- |
| `ai_conversations` | `AiConversation` | `user` → User<br>`contextTopic` → Topic<br>`contextStage` → Stage<br>`contextConcept` → Concept<br>`contextQuestion` → Question<br>`contextAttempt` → LearningAttempt |
| `ai_conversation_summaries` | `AiConversationSummary` | `conversation` → AiConversation<br>`request` → AiRequest |
| `ai_messages` | `AiMessage` | `conversation` → AiConversation<br>`parentMessage` → AiMessage<br>`contextStage` → Stage<br>`contextConcept` → Concept<br>`request` → AiRequest<br>`summary` → AiConversationSummary |
| `ai_message_sources` | `AiMessageSource` | `message` → AiMessage |
| `ai_requests` | `AiRequest` | `user` → User<br>`conversation` → AiConversation |
