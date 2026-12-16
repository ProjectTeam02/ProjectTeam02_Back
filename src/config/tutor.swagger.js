/**
 * AI 튜터 Swagger 정의
 * 기준: src/modules/tutor/dto/*.dto.js (요청 검사·응답 필드가 바뀌면 같이 고친다)
 */
const { MISCONCEPTIONS, ACTIONS, PRIORITIES, MAX_EVIDENCE } = require('../modules/tutor/dto/tutorMetadata.dto');
const { LIMITS } = require('../modules/tutor/dto/tutorRequest.dto');
const uuid = { type: 'string', format: 'uuid' };
const nullableUuid = { ...uuid, nullable: true };
const dateTime = { type: 'string', format: 'date-time' };
const ref = name => ({ $ref: `#/components/schemas/${name}` });
const entryPoint = { type: 'string', enum: ['NAV', 'CONCEPT', 'QUIZ', 'RESULT', 'REVIEW'] };
const bearer = [{ bearerAuth: [] }];
const error = { description: '오류', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const ok = (description, schema) => ({ description, content: { 'application/json': { schema: {
  type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', example: true }, data: schema },
} } } });
const page = { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } };
const pageSize = { name: 'pageSize', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 } };
const pageFields = { total: { type: 'integer' }, page: { type: 'integer' }, pageSize: { type: 'integer' } };
const conceptCode = { type: 'string', minLength: 1, maxLength: 30, nullable: true };

const schemas = {
  TutorConversationRequest: {
    type: 'object', additionalProperties: false,
    properties: { entryPoint, contextTopicId: uuid, contextStageId: uuid, contextConceptId: uuid },
  },
  TutorConversationTitleRequest: {
    type: 'object', required: ['title'], additionalProperties: false,
    properties: { title: { type: 'string', minLength: 1, maxLength: LIMITS.title,
      description: '앞뒤 공백을 제외한 한 줄 제목. 줄바꿈과 제어 문자는 사용할 수 없습니다.', example: '화폐의 세 가지 기능' } },
  },
  TutorConversation: {
    type: 'object', required: ['conversationId', 'status', 'createdAt', 'updatedAt'],
    properties: {
      conversationId: uuid, entryPoint: { ...entryPoint, nullable: true },
      contextTopicId: nullableUuid, contextStageId: nullableUuid, contextConceptId: nullableUuid,
      title: { type: 'string', maxLength: LIMITS.title, nullable: true,
        description: '지정한 제목. 목록에서는 제목이 없으면 첫 질문을 한 줄로 표시하고, 질문도 없으면 null입니다.' },
      status: { type: 'string', enum: ['ACTIVE', 'ARCHIVED'] },
      createdAt: dateTime, updatedAt: dateTime,
    },
  },
  TutorMessageRequest: {
    type: 'object', required: ['conversationId', 'question'], additionalProperties: false,
    properties: {
      conversationId: uuid,
      question: { type: 'string', minLength: 1, maxLength: 4000 },
      modelTier: { type: 'string', enum: ['BASIC', 'ADVANCED'], default: 'BASIC' },
      clientMessageId: { type: 'string', minLength: 1, maxLength: 100, description: '앱이 만든 중복 방지 ID (UUID 권장)' },
      context: {
        type: 'object', nullable: true, additionalProperties: false,
        properties: {
          entryPoint, topicId: uuid, stageId: uuid, conceptId: uuid,
          conceptCode: { type: 'string', maxLength: 30 }, questionId: uuid, attemptId: uuid,
        },
      },
      knowledgeScope: {
        type: 'object', nullable: true, additionalProperties: false,
        properties: { conceptCodes: { type: 'array', maxItems: 100, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 30 } } },
      },
    },
  },
  TutorSource: {
    type: 'object', required: ['rank', 'documentId'],
    properties: {
      rank: { type: 'integer', minimum: 1 }, documentId: { type: 'string' },
      documentVersion: { type: 'string', description: '승인된 현재 버전과 인용 시점의 버전이 일치하는 경우만 제공. GROUNDED 답변에만 열람 안내' },
      paragraphIds: { type: 'array', minItems: 1, maxItems: 32, uniqueItems: true,
        items: { type: 'string', pattern: '^p[1-9][0-9]{0,3}$' }, example: ['p3', 'p4'],
        description: '완료된 GROUNDED 답변에만 제공하는 해당 documentVersion의 문장 위치. 이전 대화나 위치 미확인 시 생략' },
      title: { type: 'string', nullable: true }, conceptCode: { type: 'string', nullable: true },
    },
  },
  TutorMetadata: {
    type: 'object', required: ['schemaVersion', 'conceptCode', 'diagnosis', 'strategy'],
    properties: {
      schemaVersion: { type: 'string', enum: ['1.0'] }, conceptCode,
      diagnosis: {
        type: 'object', required: ['misconceptionType', 'confidence', 'evidenceQuestionIds', 'needsFollowup', 'reasoningSummary'],
        properties: {
          misconceptionType: { type: 'string', enum: MISCONCEPTIONS, description: '현재 진단은 UNCERTAIN으로 유지' },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          evidenceQuestionIds: { type: 'array', maxItems: MAX_EVIDENCE, uniqueItems: true, items: uuid },
          needsFollowup: { type: 'boolean' }, reasoningSummary: { type: 'string', minLength: 1, maxLength: 500 },
        },
      },
      strategy: {
        type: 'object', required: ['strategyId', 'strategyVersion'], properties: {
          strategyId: { type: 'string', minLength: 1, maxLength: 100 },
          strategyVersion: { type: 'string', minLength: 1, maxLength: 50 },
        },
      },
    },
  },
  TutorProposedAction: {
    type: 'object', required: ['type', 'conceptCode', 'questionId', 'stageId', 'attemptId', 'reason', 'priority'],
    description: 'SOLVE_QUESTION은 백엔드가 검증한 기존 일반 Stage 응시의 현재 문항을 가리킵니다.',
    properties: {
      type: { type: 'string', enum: ACTIONS }, conceptCode, questionId: nullableUuid, stageId: nullableUuid, attemptId: nullableUuid,
      reason: { type: 'string', minLength: 1, maxLength: 500 }, priority: { type: 'string', enum: PRIORITIES },
    },
  },
  TutorMessage: {
    type: 'object', required: ['messageId', 'conversationId', 'sequenceNo', 'role', 'content', 'status', 'createdAt', 'sources'],
    properties: {
      messageId: uuid, conversationId: uuid, sequenceNo: { type: 'integer', minimum: 1 },
      role: { type: 'string', enum: ['USER', 'ASSISTANT'] }, content: { type: 'string' },
      clientMessageId: { type: 'string', nullable: true, description: 'USER 메시지만' },
      status: { type: 'string', enum: ['PENDING', 'COMPLETED', 'FAILED'] },
      groundingStatus: { type: 'string', enum: ['GROUNDED', 'INSUFFICIENT'], nullable: true, description: 'ASSISTANT 메시지만' },
      createdAt: dateTime, completedAt: { ...dateTime, nullable: true },
      sources: { type: 'array', items: ref('TutorSource'), description: 'ASSISTANT 메시지만, rank 순' },
      tutoringMeta: { allOf: [ref('TutorMetadata')], description: '기능 활성화 및 저장값이 있는 ASSISTANT 메시지에 포함' },
      proposedAction: { allOf: [ref('TutorProposedAction')], description: '기능 활성화 및 저장값이 있는 ASSISTANT 메시지에 포함' },
    },
  },
  TutorUsage: {
    type: 'object', required: ['dailyLimit', 'used', 'remaining'],
    properties: { dailyLimit: { type: 'integer' }, used: { type: 'integer' }, remaining: { type: 'integer' } },
  },
  TutorPersonalization: {
    type: 'object',
    properties: {
      verificationStatus: { type: 'string', nullable: true },
      personalizedContext: { type: 'object', nullable: true, description: 'Backend가 계산한 취약도·오개념 가설·교수 전략' },
      recommendation: {
        type: 'object', nullable: true,
        properties: {
          conceptCode: { type: 'string' }, weaknessScore: { type: 'number', minimum: 0, maximum: 1 },
          reason: { type: 'string' }, action: { type: 'string' },
        },
      },
      reassessmentQuestions: { type: 'array', items: { type: 'object' } },
    },
  },
  TutorSendResult: {
    type: 'object', required: ['userMessage', 'assistantMessage', 'quota'],
    properties: {
      userMessage: ref('TutorMessage'), assistantMessage: ref('TutorMessage'),
      quota: { allOf: [ref('TutorUsage')], nullable: true, description: '이번 질문을 포함한 오늘 사용량. 중복 요청이면 null' },
      duplicate: { type: 'boolean', description: '같은 clientMessageId(Idempotency-Key) 재요청이면 true' },
    },
  },
};

const paths = {
  '/api/v1/tutor/conversations': {
    post: {
      tags: ['AI Tutor'], security: bearer, summary: '대화방 생성',
      requestBody: { content: { 'application/json': { schema: ref('TutorConversationRequest') } } },
      responses: { 201: ok('생성 성공', ref('TutorConversation')), 401: error,
        422: { ...error, description: '요청 형식 오류 또는 지정한 주제·Stage·개념이 존재하지 않음' },
        500: { ...error, description: '서버 내부 처리 오류' }, 503: error },
    },
    get: {
      tags: ['AI Tutor'], security: bearer, summary: '대화방 목록 (최근 대화 순)', parameters: [page, pageSize],
      responses: { 200: ok('목록 조회', { type: 'object', properties: { items: { type: 'array', items: ref('TutorConversation') }, ...pageFields } }), 401: error, 422: error },
    },
  },
  '/api/v1/tutor/conversations/{id}': {
    patch: {
      tags: ['AI Tutor'], security: bearer, summary: '내 대화 제목 변경',
      description: '마지막 대화 시각과 질문 한도를 유지하며 제목만 변경합니다.',
      parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }],
      requestBody: { required: true, content: { 'application/json': { schema: ref('TutorConversationTitleRequest') } } },
      responses: { 200: ok('제목 변경 성공', ref('TutorConversation')), 401: error,
        404: { ...error, description: '존재하지 않거나 본인 소유가 아닌 대화' }, 422: error, 503: error },
    },
  },
  '/api/v1/tutor/conversations/{id}/messages': {
    get: {
      tags: ['AI Tutor'], security: bearer, summary: '대화 메시지 목록 (sequenceNo 순)',
      parameters: [{ name: 'id', in: 'path', required: true, schema: uuid }, page, pageSize],
      responses: { 200: ok('목록 조회', { type: 'object', properties: { items: { type: 'array', items: ref('TutorMessage') }, ...pageFields } }), 401: error, 404: error, 422: error },
    },
  },
  '/api/v1/tutor/messages': {
    post: {
      tags: ['AI Tutor'], security: bearer, summary: 'AI 튜터 질문',
      description: 'context.conceptCode와 knowledgeScope.conceptCodes는 공개(PUBLISHED)된 개념 코드만 허용합니다. '
        + 'context.conceptId와 context.conceptCode를 함께 보내면 같은 개념이어야 합니다. '
        + 'context.attemptId를 보내면 로그인한 사용자의 학습 응시여야 하며, 찾을 수 없으면 404를 반환합니다. '
        + '서버 설정(TUTOR_PERSONALIZATION_ENABLED)이 켜져 있으면 학습 기록 기반 개인화 정보를 AI 서버에 함께 보냅니다. '
        + 'TUTOR_METADATA_ENABLED가 켜져 있으면 검증된 진단·추천을 응답에 포함할 수 있습니다. 앱 요청 형식은 같습니다.',
      parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string', minLength: 1, maxLength: 100 }, description: 'clientMessageId가 없을 때 중복 방지 키로 사용' }],
      requestBody: { required: true, content: { 'application/json': { schema: ref('TutorMessageRequest') } } },
      responses: {
        201: ok('답변 저장', ref('TutorSendResult')), 401: error, 404: error,
        409: { ...error, description: '같은 키로 다른 질문을 보냈거나 같은 요청이 처리 중' },
        422: { ...error, description: '요청 형식 오류, 공개되지 않은 개념 코드(details.unknownConceptCodes), conceptId·conceptCode 불일치' },
        429: { ...error, description: '오늘 사용량 초과' },
        503: { ...error, description: 'AI 서버 연결 실패·시간 초과 또는 잘못된 응답' },
      },
    },
  },
  '/api/v1/tutor/usage': {
    get: { tags: ['AI Tutor'], security: bearer, summary: '오늘 AI 사용량', responses: { 200: ok('사용량', ref('TutorUsage')), 401: error } },
  },
  '/api/v1/tutor/personalization': {
    get: {
      tags: ['AI Tutor'], security: bearer, summary: '취약도·오개념 가설·다음 복습 조회',
      parameters: [
        { name: 'conceptCode', in: 'query', schema: { type: 'string', maxLength: 30 } },
        { name: 'conceptId', in: 'query', schema: uuid },
        { name: 'stageId', in: 'query', schema: uuid },
      ],
      responses: { 200: ok('개인화 Context와 승인된 재평가 문항 후보', ref('TutorPersonalization')), 401: error, 422: error },
    },
  },
};

module.exports = { schemas, paths };
