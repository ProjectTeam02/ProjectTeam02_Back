/**
 * AI Tutor 비즈니스 로직
 * 백엔드 작업: 유스케이스 흐름과 기존 정책을 유지
 * 주의: DB는 Repository, 외부 통신은 Client를 사용한다.
 */
const crypto = require('node:crypto');
const { In, Raw } = require('typeorm');
const { AiConversation, AiMessage, AiMessageSource, AiRequest, Concept, LearningAttempt, Stage, Topic } = require('@leren/database');
const { AppDataSource } = require('../../config/database');
const AppError = require('../../common/errors/AppError');
const FastApiClient = require('../../clients/fastapi.client');
const env = require('../../config/env');
const quotaService = require('./quota.service');
const conversationDto = require('./dto/conversationResponse.dto');
const conversationRepo = require('./repositories/conversation.repository');
const messageDto = require('./dto/tutorResponse.dto');
const aiRequestDto = require('./dto/aiInternalRequest.dto');
const aiResponseDto = require('./dto/aiInternalResponse.dto');
const { assertApprovedTutorSources } = require('./approvedSources');
const { materialCatalog, tutorSources } = require('../learning/material-sources');
const personalizedDto = require('./dto/aiPersonalizedContext.dto');
const { assertKnownConcepts } = require('./conceptScope');
const { personalizationProvider } = require('./personalization');
const recommendation = require('./recommendation');
const verifiedContextRepository = require('./verified-context.repository');
const personalizationSignals = require('./personalization/service');
const personalizationRepository = require('./personalization/repository');
const conversationSummary = require('./conversationSummary');

// #99 같은 대화방·같은 사용자 요청을 트랜잭션 안에서 순서대로 처리 (트랜잭션이 끝나면 자동 해제)
async function advisoryLock(manager, key) {
  if (typeof manager.query === 'function') await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
}

// #99 ai_requests.idempotency_key는 전체 유니크라, 튜터 키는 대화방 단위로 구분한 해시로 저장 (6 + 64 = 70자)
//   clientMessageId는 대화방 안에서만 유니크하므로, 다른 대화방에서 같은 값을 써도 충돌하지 않게 한다
function tutorKey(conversationId, clientMessageId) {
  return `TUTOR:${crypto.createHash('sha256').update(`${conversationId}:${clientMessageId}`).digest('hex')}`;
}

// 동시 요청에서 나는 유니크 위반 → 409
const CONCURRENT_CONSTRAINTS = new Set(['uq_ai_messages_one_pending_answer', 'ai_messages_conversation_id_sequence_no_idx',
  'ai_messages_conversation_id_client_message_id_idx', 'ai_requests_idempotency_key_key']);
function uniqueViolation(error) {
  const code = error?.driverError?.code ?? error?.code;
  return code === '23505' ? (error?.driverError?.constraint ?? error?.constraint ?? null) : null;
}

// Cover both timeout defaults during a rolling deploy and allow time to settle the DB transaction.
const ROLLING_FASTAPI_TIMEOUT_MS = 50_000;
const SETTLEMENT_GRACE_MS = 30_000;

// options.personalization: { build(userId, input, manager) → PersonalizedTutorContext | null }
//   기본값은 학습 기록 기반 provider (personalization/index.js). null을 넘기면 개인화 정보를 만들지 않는다
// options.personalizationEnabled: 기본값은 환경변수 TUTOR_PERSONALIZATION_ENABLED (꺼져 있으면 개인화 정보를 만들지도 보내지도 않음)
function tutorService(dataSource = AppDataSource, aiClient = new FastApiClient(), options = {}) {
  const quota = quotaService(dataSource);
  const repoFor = (entity, manager = dataSource.manager) => manager.getRepository(entity);
  const personalization = options.personalization === undefined ? personalizationProvider() : options.personalization;
  const personalizationEnabled = options.personalizationEnabled ?? env.tutorPersonalizationEnabled;
  const metadataEnabled = options.metadataEnabled ?? env.tutorMetadataEnabled;
  const verifiedContextEnabled = options.verifiedContextEnabled ?? env.tutorVerifiedContextEnabled;
  const verifiedContextConceptCodes = new Set(options.verifiedContextConceptCodes ?? env.tutorVerifiedContextConceptCodes);
  const summaryEnabled = options.summaryEnabled ?? env.tutorSummaryEnabled;

  async function promptSummaryId(conversation) {
    if (!summaryEnabled) return null;
    try {
      return await conversationSummary.summaryIdFor(dataSource.manager, conversation);
    } catch (error) {
      console.warn(`[tutor] 요약 ID 조회 생략 (${error.code || error.name})`);
      return null;
    }
  }

  // P5 긴 대화 누적 요약: 답변 저장 뒤 별도 트랜잭션. 실패해도 답변은 성공 (다음 요청에서 다시 시도)
  async function refreshSummary(conversationId, requestId) {
    if (!summaryEnabled) return;
    try {
      await dataSource.transaction(async (manager) => {
        await advisoryLock(manager, `tutor:conversation:${conversationId}`);
        await conversationSummary.refresh(manager, conversationId, { requestId });
      });
    } catch (error) {
      console.warn(`[tutor] 대화 요약 생략 (${error.code || error.name})`);
    }
  }

  // #171 개인화 정보는 선택 사항: 못 만들거나 계약에 맞지 않으면 개인화 없이 기본 튜터 흐름으로 보낸다
  async function personalizedContextFor(userId, input) {
    if (!personalizationEnabled || !personalization) return null;
    try {
      return personalizedDto.normalize(await personalization.build(userId, input, dataSource.manager));
    } catch (error) {
      console.warn(`[tutor] personalizedContext 생략 (${error.code || error.name}): ${error.message}`);
      return null;
    }
  }

  // #179 개념이 지정된 질문은 Backend가 승인 근거 경계(verifiedContext)를 만들어 보낸다.
  // 승인되지 않은 개념·출처·라이선스는 BLOCKED로 보내고 AI가 Fail-Closed 한다. 조회 실패 시에도 BLOCKED로 보낸다.
  async function verifiedContextFor(context, conceptCode) {
    if (!conceptCode || (!verifiedContextEnabled && !verifiedContextConceptCodes.has(conceptCode))) return null;
    try {
      return await verifiedContextRepository.verifiedContext(dataSource.manager, { conceptId: context.conceptId, conceptCode });
    } catch (error) {
      console.warn(`[tutor] verifiedContext 조회 실패 (${error.code || error.name})`);
      return { verificationStatus: 'BLOCKED', conceptCode, blockingReasons: ['VERIFIED_CONTEXT_UNAVAILABLE'] };
    }
  }

  async function ownedConversation(userId, conversationId, manager = dataSource.manager) {
    const conversation = await repoFor(AiConversation, manager).findOneBy({ conversationId, userId });
    if (!conversation) throw AppError.notFound('대화방을 찾을 수 없습니다.');
    return conversation;
  }

  async function sourcesFor(messages, manager) {
    const byMessage = new Map();
    if (!messages.length) return byMessage;
    const sources = await repoFor(AiMessageSource, manager).findBy({ messageId: In(messages.map((item) => item.messageId)) });
    const catalog = await materialCatalog(manager, sources.map(source => source.documentId));
    for (const source of tutorSources(sources, catalog)) {
      byMessage.set(source.messageId, [...(byMessage.get(source.messageId) || []), source]);
    }
    return byMessage;
  }

  async function failReservation(manager, reservation, errorCode) {
    const result = await repoFor(AiRequest, manager).update(reservation,
      { status: 'FAILED', errorCode, completedAt: new Date() });
    if (result.affected !== 1) return;
    await repoFor(AiMessage, manager).update({
      conversationId: reservation.conversationId, requestId: reservation.requestId, status: 'PENDING',
    }, { status: 'FAILED', errorCode });
  }

  async function recoverStaleReservation(manager, userId, conversationId) {
    const pending = await repoFor(AiMessage, manager).findOneBy({ conversationId, role: 'ASSISTANT', status: 'PENDING' });
    if (!pending?.requestId) return;
    const staleAfterMs = Math.max(ROLLING_FASTAPI_TIMEOUT_MS, env.fastapiTimeoutMs || 0) + SETTLEMENT_GRACE_MS;
    await failReservation(manager, {
      requestId: pending.requestId, userId, conversationId, requestType: 'TUTOR', status: 'RESERVED',
      reservedAt: Raw(column => `${column} < clock_timestamp() - CAST(:staleAfterMs AS double precision) * INTERVAL '1 millisecond'`, { staleAfterMs }),
    }, 'TUTOR_REQUEST_STALE');
  }

  return {
    async createConversation(userId, input) {
      const published = { status: 'PUBLISHED' };
      const references = [
        ['contextTopicId', Topic, { topicId: input.contextTopicId, ...published }],
        ['contextStageId', Stage, { stageId: input.contextStageId, ...published, topic: published }],
        ['contextConceptId', Concept, { conceptId: input.contextConceptId, ...published, topic: published }],
      ];
      for (const [field, entity, where] of references) {
        if (input[field] && !await repoFor(entity).existsBy(where)) {
          throw AppError.validation(`${field}에 해당하는 학습 콘텐츠를 찾을 수 없습니다.`);
        }
      }
      const repo = repoFor(AiConversation);
      const conversation = repo.create({ userId, entryPoint: input.entryPoint || null, contextTopicId: input.contextTopicId || null, contextStageId: input.contextStageId || null, contextConceptId: input.contextConceptId || null });
      try {
        return conversationDto.conversation(await repo.save(conversation));
      } catch (error) {
        const contextByConstraint = {
          ai_conversations_context_topic_id_fkey: 'contextTopicId',
          ai_conversations_context_stage_id_fkey: 'contextStageId',
          ai_conversations_context_concept_id_fkey: 'contextConceptId',
        };
        const field = Object.hasOwn(contextByConstraint, error.driverError?.constraint) && contextByConstraint[error.driverError.constraint];
        if (error.driverError?.code === '23503' && field) {
          throw AppError.validation(`${field}에 해당하는 학습 콘텐츠를 찾을 수 없습니다.`);
        }
        throw error;
      }
    },
    async listConversations(userId, { skip, take, page, pageSize }) {
      const repo = repoFor(AiConversation);
      const [items, total] = await repo.findAndCount({ where: { userId }, order: { updatedAt: 'DESC' }, skip, take });
      const firstQuestions = await conversationRepo.firstQuestions(dataSource.manager, userId, items);
      return conversationDto.list({ items, total, firstQuestions }, { page, pageSize });
    },
    async renameConversation(userId, conversationId, { title }) {
      return dataSource.transaction(async manager => {
        // 수정 조건에 소유자를 포함한다. 없는 방과 타인 방은 같은 404로 처리한다.
        // 제목 변경만으로 목록 위치가 바뀌지 않도록 마지막 대화 시각을 그대로 유지한다.
        const result = await repoFor(AiConversation, manager).update(
          { userId, conversationId }, { title, updatedAt: () => '"updated_at"' },
        );
        if (!result.affected) throw AppError.notFound('대화방을 찾을 수 없습니다.');
        return conversationDto.conversation(await ownedConversation(userId, conversationId, manager));
      });
    },
    async messages(userId, conversationId, { skip, take, page, pageSize }) {
      await ownedConversation(userId, conversationId);
      const repo = repoFor(AiMessage);
      const [items, total] = await repo.findAndCount({ where: { conversationId }, order: { sequenceNo: 'ASC' }, skip, take });
      return messageDto.list({ items, total }, await sourcesFor(items, dataSource.manager), { page, pageSize }, metadataEnabled);
    },
    async sendMessage(userId, input, idempotencyKey) {
      const conversation = await ownedConversation(userId, input.conversationId);
      // #171 개념 코드·ID가 공개된 개념인지 먼저 확인 (사용량 차감·AI 호출 전에 422)
      const conceptCode = await assertKnownConcepts(dataSource.manager, input);
      const attemptId = input.context?.attemptId;
      if (attemptId && !(await repoFor(LearningAttempt).existsBy({ attemptId, userId }))) {
        throw AppError.notFound('학습 응시를 찾을 수 없습니다.');
      }
      const questionId = input.context?.questionId;
      if (questionId && attemptId) {
        await require('./attemptQuestion').assertOwnedTutorAttemptQuestion(
          dataSource.manager, userId, attemptId, questionId
        );
      } else if (questionId) {
        await require('./eligibleQuestion').assertEligibleTutorQuestion(
          dataSource.manager, questionId
        );
      }
      const clientMessageId = input.clientMessageId || idempotencyKey || null;
      const conversationId = conversation.conversationId;
      const lockKey = `tutor:conversation:${conversationId}`;
      // Commit recovery before rejecting a duplicate or opening a new quota transaction.
      const replay = await dataSource.transaction(async (manager) => {
        await advisoryLock(manager, lockKey);
        await recoverStaleReservation(manager, userId, conversationId);
        if (!clientMessageId) return null;
        const messages = repoFor(AiMessage, manager);
        const previous = await messages.findOneBy({ conversationId, clientMessageId });
        if (!previous) return null;
        const assistant = await messages.findOneBy({ conversationId, parentMessageId: previous.messageId, role: 'ASSISTANT' });
        return { previous, assistant };
      });
      if (replay) {
        const { previous, assistant } = replay;
        if (previous.content !== input.question) throw AppError.conflict('Idempotency-Key가 다른 질문에 이미 사용되었습니다.');
        if (assistant?.status === 'COMPLETED') {
          const sources = await sourcesFor([assistant], dataSource.manager);
          return messageDto.sendResult({ userMessage: previous, assistantMessage: assistant, assistantSources: sources.get(assistant.messageId) || [], duplicate: true, metadataEnabled });
        }
        if (previous.status === 'FAILED' || assistant?.status === 'FAILED') {
          throw AppError.conflict('이전 요청이 실패했습니다. 새 clientMessageId로 다시 요청해 주세요.');
        }
        throw AppError.conflict('동일한 요청이 이미 처리 중입니다.');
      }

      // #99 (1) 한 트랜잭션: 한도 예약 + USER 메시지 + ASSISTANT PENDING 행
      //   같은 대화방 요청은 잠금으로 순서대로 처리하고, 이미 답변 생성 중이면 uq_ai_messages_one_pending_answer로 409
      const requestId = crypto.randomUUID();
      const reservation = { requestId, userId, conversationId, requestType: 'TUTOR', status: 'RESERVED' };
      const personalizedContext = await personalizedContextFor(userId, input);
      const verifiedContext = await verifiedContextFor(input.context, conceptCode);
      const recommendationContext = metadataEnabled
        ? await recommendation.prepare(dataSource.manager, userId, input.context, personalizedContext) : null;
      const aiInput = recommendationContext ? { ...input, context: recommendationContext.context } : input;
      let quotaResult, aiRequest, userMessage, assistantMessage;
      try {
        await dataSource.transaction(async (manager) => {
          await advisoryLock(manager, lockKey);
          quotaResult = await quota.reserve(userId, { ...reservation, modelTier: input.modelTier, idempotencyKey: clientMessageId ? tutorKey(conversationId, clientMessageId) : null }, manager);
          const messages = repoFor(AiMessage, manager);
          const [last] = await messages.find({ where: { conversationId: conversation.conversationId }, order: { sequenceNo: 'DESC' }, take: 1 });
          const sequenceNo = last ? last.sequenceNo + 1 : 1;
          // 이전 대화는 완료된 메시지만 보낸다 (실패·처리 중 메시지 제외). 최근 50개를 가져와 오래된 순으로 되돌린다
          const historyRows = (await messages.find({ where: { conversationId: conversation.conversationId, status: 'COMPLETED' }, order: { sequenceNo: 'DESC' }, take: aiRequestDto.MAX_HISTORY })).reverse();
          aiRequest = aiRequestDto.build({ requestId, conversation, userId, input: aiInput, historyRows,
            personalizedContext: recommendationContext ? recommendationContext.personalizedContext : personalizedContext,
            verifiedContext,
            eligibleQuestionCandidates: recommendationContext?.candidates });
          userMessage = await messages.save(messages.create({ conversationId: conversation.conversationId, sequenceNo, role: 'USER', content: input.question, clientMessageId, requestId, status: 'PENDING', contextStageId: aiInput.context?.stageId || null, contextConceptId: input.context?.conceptId || null }));
          assistantMessage = await messages.save(messages.create({ conversationId: conversation.conversationId, parentMessageId: userMessage.messageId, sequenceNo: sequenceNo + 1, role: 'ASSISTANT', content: '', requestId, status: 'PENDING' }));
        });
      } catch (error) {
        if (CONCURRENT_CONSTRAINTS.has(uniqueViolation(error))) throw AppError.conflict('같은 대화방에서 답변을 만드는 중입니다. 잠시 후 다시 시도해 주세요.');
        throw error;
      }

      // (2) AI 호출은 트랜잭션 밖에서
      try {
        const answer = aiResponseDto.parse(await aiClient.answer(aiRequest), requestId, metadataEnabled);
        const completedAt = new Date();
        // 프롬프트에 넣은 요약 ID는 답변 저장 트랜잭션 밖에서 미리 조회한다.
        // 트랜잭션 안에서 쿼리가 실패하면 PostgreSQL이 트랜잭션 전체를 중단해 답변까지 실패하므로, 실패 시 null로 기록한다.
        const summaryId = await promptSummaryId(conversation);
        let publicSources;
        // (3) 한 트랜잭션: 답변·근거·요청 기록·대화방 시각 저장
        await dataSource.transaction(async (manager) => {
          await advisoryLock(manager, lockKey);
          const { usage } = answer;
          const result = await repoFor(AiRequest, manager).update(reservation, { status: 'SUCCEEDED', modelId: usage.modelId, embeddingModelId: usage.embeddingModelId, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, latencyMs: usage.latencyMs, cacheHit: usage.cacheHit, retrievalStrategy: usage.retrievalStrategy, estimatedCost: usage.estimatedCost == null ? null : String(usage.estimatedCost), currency: usage.currency, completedAt });
          if (result.affected !== 1) throw AppError.unavailable('튜터 요청이 이미 종료되었습니다.');
          publicSources = await assertApprovedTutorSources(manager, answer.sources);
          if (metadataEnabled) await recommendation.validate(manager, userId, aiRequest, answer);
          const messages = repoFor(AiMessage, manager);
          const answerPatch = { summaryId, content: answer.answer, rewrittenQuery: answer.rewrittenQuery || null, historyFromSeq: answer.historyFromSeq || null, groundingStatus: answer.groundingStatus || null, status: 'COMPLETED', completedAt,
            ...(metadataEnabled ? { tutoringMeta: answer.tutoringMeta, proposedAction: answer.proposedAction } : {}) };
          await messages.update({ messageId: assistantMessage.messageId }, answerPatch);
          Object.assign(assistantMessage, answerPatch);
          const sourceRepo = repoFor(AiMessageSource, manager);
          for (const source of answer.sources) {
            await sourceRepo.save(sourceRepo.create({
              messageId: assistantMessage.messageId, documentId: source.documentId, documentVersion: source.documentVersion,
              paragraphIds: source.paragraphIds ?? null, chunkId: source.chunkId, titleSnapshot: source.titleSnapshot,
              conceptCode: source.conceptCode, rank: source.rank,
              relevanceScore: source.relevanceScore == null ? null : String(source.relevanceScore),
            }));
          }
          await messages.update({ messageId: userMessage.messageId }, { status: 'COMPLETED', completedAt });
          Object.assign(userMessage, { status: 'COMPLETED', completedAt });
          await repoFor(AiConversation, manager).update({ conversationId: conversation.conversationId }, { updatedAt: completedAt });
        });
        await refreshSummary(conversation.conversationId, requestId);
        return messageDto.sendResult({ userMessage, assistantMessage, assistantSources: publicSources, reserved: quotaResult, dailyLimit: env.aiDailyLimit, metadataEnabled });
      } catch (error) {
        // (4) 실패: 두 메시지 FAILED, 요청 기록 FAILED (실패 요청은 일일 한도에서 빠진다)
        const errorCode = error.code || 'AI_UNAVAILABLE';
        await dataSource.transaction(async (manager) => {
          await advisoryLock(manager, lockKey);
          await failReservation(manager, reservation, errorCode);
        }).catch(() => {});
        throw error;
      }
    },
    usage: async (userId) => messageDto.usage(await quota.usage(userId)),
    // #179 로그인한 본인의 개인화 Context·취약도 추천·승인 재평가 후보 조회 (다른 사용자 지정 불가)
    async personalization(userId, query = {}) {
      const manager = dataSource.manager;
      const input = { context: { conceptCode: query.conceptCode || null, conceptId: query.conceptId || null, stageId: query.stageId || null } };
      const contextConceptCode = await assertKnownConcepts(manager, input);
      const verifiedContext = await verifiedContextFor(input.context, contextConceptCode);
      const personalizedContext = personalization
        ? personalizedDto.normalize(await personalization.build(userId, input, manager)) : null;
      const conceptCode = personalizedContext?.learnerProfile?.conceptCode || verifiedContext?.conceptCode || query.conceptCode || null;
      const candidates = conceptCode && conceptCode !== 'UNKNOWN'
        ? await personalizationRepository.reassessmentCandidates(manager, userId, conceptCode) : [];
      const weakness = (await personalizationSignals.learnerWeakness(manager, userId)).get(conceptCode) || null;
      return {
        verificationStatus: verifiedContext?.verificationStatus || null,
        personalizedContext,
        recommendation: personalizationSignals.recommendationFor(conceptCode, weakness, candidates.length),
        reassessmentQuestions: personalizationSignals.reassessmentQuestions(candidates),
      };
    },
  };
}

module.exports = tutorService;
module.exports.tutorKey = tutorKey;
