const { sources, referenceFields } = require('./learning-materials.swagger');
const auth = [{ bearerAuth: [] }];
const error = { description: '오류 응답', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } };
const uuid = name => ({ name, in: 'path', required: true, schema: { type: 'string', format: 'uuid' } });
const query = (name, schema = { type: 'string' }) => ({ name, in: 'query', schema });
const body = (properties, required = Object.keys(properties)) => ({ required: true, content: { 'application/json': { schema: { type: 'object', required, additionalProperties: false, properties } } } });
// /study-plans 요청: /calendar/plans와 같은 규칙이고 목표 필드 이름만 title (goal과 함께 보내면 422)
const studyPlanBody = required => ({ required: true, content: { 'application/json': { schema: {
  type: 'object', additionalProperties: false, required, ...(required.length ? {} : { minProperties: 1 }),
  properties: {
    scheduledDate: { type: 'string', format: 'date' },
    title: { type: 'string', minLength: 1, maxLength: 30, description: '일정 목표 (StudyPlan.title). /calendar/plans의 goal과 같음' },
    stageId: { type: 'string', format: 'uuid', nullable: true },
    conceptId: { type: 'string', format: 'uuid', nullable: true },
    topicId: { type: 'string', format: 'uuid', description: '선택. 보내면 Stage/Concept의 주제와 일치해야 함' },
    planType: { type: 'string', enum: ['NEW_LEARNING', 'REVIEW'], default: 'NEW_LEARNING' },
  },
  description: required.length ? 'Stage 또는 Concept 중 하나 이상 필요' : '보내지 않은 필드는 유지. 최종적으로 Stage 또는 Concept 하나 이상 남아야 함',
} } } });
const success = (description = '성공') => ({ description, content: { 'application/json': { schema: { $ref: '#/components/schemas/ExtendedSuccess' } } } });
const resetResponse = (description, flag) => ({ description, content: { 'application/json': { schema: {
  type: 'object', required: ['success', 'data'], properties: {
    success: { type: 'boolean', enum: [true] }, data: { type: 'object', required: [flag], properties: { [flag]: { type: 'boolean', enum: [true] } } },
  },
} } } });
const secure = (summary, parameters = [], requestBody, responses = {}) => ({ tags: ['Extended API'], security: auth, summary, parameters, ...(requestBody ? { requestBody } : {}), responses: { 200: success(), 201: success('생성 성공'), 401: error, 403: error, 404: error, 409: error, 422: error, 503: error, ...responses } });

const bossCombatProperties = {
  consecutiveCorrectCount: { type: 'integer', minimum: 0 },
  criticalUsed: { type: 'boolean' },
  defeatedAtQuestion: { type: 'integer', minimum: 1, maximum: 7, nullable: true },
  bonusQuestionCount: { type: 'integer', minimum: 0, description: '격파한 문항 뒤에 남았던 보너스 대상 문항 수' },
  bonusCorrectCount: { type: 'integer', minimum: 0 },
};
const bossCombatSchema = properties => ({ type: 'object', required: Object.keys(properties), properties });
const bossResponse = (description, schema) => ({ description, content: { 'application/json': { schema: {
  type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean' }, data: { $ref: `#/components/schemas/${schema}` } },
} } } });

const classCodeField = { type: 'string', enum: ['WARRIOR', 'MAGE', 'ARCHER'], description: '직업 코드 (GET /api/v1/character-classes의 classCode)' };
const costumeId = { type: 'string', format: 'uuid' };
const costumeCategory = { type: 'string', enum: ['OUTFIT'], description: '모든 직업에 공용인 한벌옷' };
const costumeText = { type: 'string', nullable: true };
const costumeItemRef = { $ref: '#/components/schemas/ShopCostumeItem' };
const equippedCostumeRef = { $ref: '#/components/schemas/EquippedCostume' };
const costumeObject = (properties, required = Object.keys(properties)) => ({ type: 'object', required, properties });
const costumeSuccess = (description, data) => ({ description, content: { 'application/json': { schema: costumeObject({
  success: { type: 'boolean' }, data,
}) } } });
const notificationSettingsResponse = { description: '알림 설정', content: { 'application/json': { schema: { type: 'object', required: ['success', 'data'], properties: {
  success: { type: 'boolean' },
  data: { type: 'object', required: ['reminderEnabled', 'reminderTime', 'timezone', 'updatedAt'], properties: {
    scheduleReminderEnabled: { type: 'boolean', default: false, description: '오늘의 학습 일정 안내. 미지원 버전에서는 생략' },
    reviewReadyEnabled: { type: 'boolean', default: false, description: '요청한 유사 문항 검수 승인 알림. 미지원 버전에서는 생략' },
    reminderEnabled: { type: 'boolean' },
    reminderTime: { type: 'string', nullable: true, example: '20:00:00' },
    timezone: { type: 'string', example: 'Asia/Seoul' },
    updatedAt: { type: 'string', format: 'date-time', nullable: true },
  } },
} } } } };
// 실제로 나오는 응답 코드만 남긴다 (secure()는 공통 코드를 모두 붙이므로)
const only = (operation, codes) => ({ ...operation, responses: Object.fromEntries(Object.entries(operation.responses).filter(([code]) => codes.includes(Number(code)))) });

const reviewObject = (properties, optional = {}) => ({
  type: 'object', required: Object.keys(properties), properties: { ...properties, ...optional },
});
const reviewRef = name => ({ $ref: `#/components/schemas/${name}` });
const reviewResponse = (description, data) => ({
  description,
  content: { 'application/json': { schema: reviewObject({ success: { type: 'boolean', enum: [true] }, data }) } },
});
const reviewId = { type: 'string', format: 'uuid' };
const reviewTimestamp = { type: 'string', format: 'date-time' };
const reviewCount = { type: 'integer', minimum: 0 };
const reserveProgressProperties = {
  conceptId: reviewId,
  preparedCount: reviewCount,
  completedCount: reviewCount,
  progressPercent: { ...reviewCount, maximum: 100 },
  isComplete: { type: 'boolean' },
  state: { type: 'string', enum: ['EMPTY', 'AVAILABLE', 'EXHAUSTED', 'UNAVAILABLE'] },
};
const originalNotFound = { ...error, description: '본인의 확정 오답으로 제출한 공개 원문을 찾을 수 없음' };
const reviewStartResponses = {
  200: reviewResponse('진행 중 응시 재개. 저장한 문항·보기 순서와 기존 답안 유지', reviewRef('ReviewAttempt')),
  201: reviewResponse('새 복습 응시 생성. 공개 철회 또는 저장된 보기 불일치로 기존 응시를 종료한 경우 새 reviewAttemptId와 슬롯을 반환', reviewRef('ReviewAttempt')),
  404: { ...error, description: '본인 임무를 찾을 수 없거나 응시 생성 중 선택된 문항의 공개가 철회됨' },
  503: { ...error, description: '새 문항의 보기 구성이 올바르지 않거나 DB 등 서비스를 사용할 수 없음' },
};

module.exports = {
  schemas: {
    ShopCostumeItem: costumeObject({
      itemId: costumeId, costumeCode: { type: 'string' }, name: { type: 'string' },
      description: costumeText, flavorText: costumeText, category: costumeCategory,
      classCode: { ...classCodeField, nullable: true, description: '장착 시 적용할 직업' },
      priceCoin: { type: 'integer', minimum: 0, nullable: true }, imageKey: costumeText, thumbnailKey: costumeText,
      isOnSale: { type: 'boolean' }, owned: { type: 'boolean' }, equipped: { type: 'boolean' },
    }),
    EquippedCostume: costumeObject({ category: costumeCategory, itemId: costumeId }),
    ConceptStatisticsResponse: {
      type: 'object', required: ['success', 'data'], properties: {
        success: { type: 'boolean', example: true },
        data: { type: 'object', required: ['items', 'sort'], properties: {
          items: { type: 'array', items: { type: 'object', required: ['conceptId', 'title', 'attempts', 'correct', 'accuracy'], properties: {
            conceptId: { type: 'string', format: 'uuid' }, title: { type: 'string' },
            attempts: { type: 'integer', minimum: 0, description: '실제 제출 문항 수. 0이면 미응시' },
            correct: { type: 'integer', minimum: 0 },
            accuracy: { type: 'number', minimum: 0, maximum: 1, description: '정답/제출 수. 미응시의 숫자 0은 호환용 값' },
          } } },
          sort: { type: 'string', enum: ['title', 'accuracy', 'attempts'] },
        } },
      },
    },
    ExtendedSuccess: { type: 'object', required: ['success', 'data'], properties: { success: { type: 'boolean', example: true }, data: { type: 'object', additionalProperties: true } } },
    ReviewMission: reviewObject({
      missionId: reviewId,
      conceptCode: { type: 'string' },
      firstRegisteredAt: reviewTimestamp,
      dueDate: { type: 'string', format: 'date' },
      status: { type: 'string', enum: ['SCHEDULED', 'AVAILABLE', 'IN_PROGRESS', 'COMPLETED'] },
      targetQuestionCount: reviewCount,
      notifiedAt: { ...reviewTimestamp, nullable: true },
      completedAt: { ...reviewTimestamp, nullable: true },
    }),
    ReviewAttempt: reviewObject({
      reviewAttemptId: reviewId,
      missionId: { ...reviewId, nullable: true },
      status: { type: 'string', enum: ['IN_PROGRESS', 'COMPLETED', 'ABANDONED'] },
      reviewType: { type: 'string', enum: ['AUTO', 'RECOMMENDED', 'SINGLE', 'RESERVE'] },
      entryPoint: { type: 'string', enum: ['HOME', 'REVIEW_NOTE', 'RESULT', 'CALENDAR'] },
      conceptCode: { type: 'string', nullable: true },
      questionCount: reviewCount,
      submittedCount: reviewCount,
      correctCount: reviewCount,
      startedAt: reviewTimestamp,
      completedAt: { ...reviewTimestamp, nullable: true },
      answers: { type: 'array', items: reviewRef('ReviewAttemptSlot'), description: 'sequenceNo 오름차순' },
    }),
    ReviewReserveProgress: reviewObject(reserveProgressProperties),
    LearnerGenerationJob: reviewObject({
      requestId: reviewId, conceptId: reviewId,
      status: { type: 'string', enum: ['ACCEPTED', 'GENERATING', 'PENDING_REVIEW', 'READY', 'FAILED'] },
      questionCount: reviewCount, failureCode: { type: 'string', nullable: true },
      canRetry: { type: 'boolean', description: '확정 실패 후 사용자가 새 키로 추가 문항을 다시 요청할 수 있는지 여부' },
      requestedAt: reviewTimestamp, generationCompletedAt: { ...reviewTimestamp, nullable: true },
    }, {
      generationRequestId: { ...reviewId, description: '부분 배정분만 준비된 GET 응답에서 사용자의 실제 생성 작업 ID. 이때 requestId는 배정 묶음 ID입니다.' },
    }),
    LearnerGenerationStatus: reviewObject({
      job: { type: 'object', nullable: true, allOf: [reviewRef('LearnerGenerationJob')] },
    }, {
      retryableJob: { allOf: [reviewRef('LearnerGenerationJob')], description: 'GET에서 재요청 가능한 실패 작업에만 포함합니다. 이때 job은 null입니다.' },
    }),
    ReviewReserveOverview: reviewObject({
      ...reserveProgressProperties,
      reviewAttemptId: { ...reviewId, nullable: true },
      nextQuestion: { type: 'object', nullable: true, allOf: [reviewRef('ReviewAttemptQuestion')] },
    }),
    ReviewNoteItem: reviewObject({
      reviewItemId: reviewId, questionId: reviewId, questionCode: { type: 'string' },
      originalQuestionId: { ...reviewId, nullable: true, description: '공개된 실제 오답 버전 ID. 선택 시작 및 예비 조회에 사용' },
      conceptCode: { type: 'string' }, sourceStageId: { ...reviewId, nullable: true },
      firstReason: { type: 'string', enum: ['WRONG', 'BOOKMARK'] },
      wrongCount: reviewCount, isBookmarked: { type: 'boolean' }, question: reviewRef('ReviewAttemptQuestion'),
    }),
    ReviewAttemptSlot: { type: 'object', required: ['submissionId', 'questionId', 'sequenceNo', 'question', 'isSubmitted', 'choiceId', 'isCorrect', 'explanation', 'sources'], properties: {
      submissionId: { ...reviewId, description: '서버 발급. 답안 제출 시 이 값을 재사용' },
      questionId: reviewId,
      sequenceNo: { type: 'integer', minimum: 1 },
      question: reviewRef('ReviewAttemptQuestion'),
      isSubmitted: { type: 'boolean' },
      choiceId: { ...reviewId, nullable: true },
      isCorrect: { type: 'boolean', nullable: true, description: '미제출이면 null' },
      explanation: { type: 'string', nullable: true, description: '미제출이면 null' },
      ...referenceFields,
    } },
    ReviewAttemptQuestion: reviewObject({
      questionId: reviewId,
      questionCode: { type: 'string' },
      question: { type: 'string' },
      difficulty: { type: 'string', nullable: true, enum: ['BEGINNER', 'INTERMEDIATE', 'ADVANCED', null] },
      conceptId: reviewId,
      choices: { type: 'array', description: '응시에 저장된 선택지 순서. 정답 플래그는 포함하지 않음',
        items: reviewObject({ choiceId: reviewId, label: { type: 'string' }, content: { type: 'string' } }) },
    }),
    ReviewAnswerResult: { allOf: [
      reviewRef('ReviewAttempt'),
      reviewObject({ result: { type: 'object', required: ['isCorrect', 'explanation'], properties: {
        isCorrect: { type: 'boolean' }, explanation: { type: 'string', nullable: true },
        sources,
        duplicate: { type: 'boolean', enum: [true], description: '동일 답안 재전송에만 포함' },
      } } }),
    ] },
    BossAttempt: { allOf: [{ $ref: '#/components/schemas/NormalStageAttempt' }, { type: 'object', properties: {
      bossCombat: bossCombatSchema(bossCombatProperties),
    } }] },
    BossAnswer: { allOf: [{ $ref: '#/components/schemas/QuizAnswer' }, { type: 'object', properties: {
      bossCombat: bossCombatSchema({ ...bossCombatProperties, isBonusQuestion: { type: 'boolean' }, criticalTriggered: { type: 'boolean' } }),
    } }] },
  },
  paths: {
    '/api/v1/topics/tree': { get: secure('공개 주제 트리') },
    '/api/v1/topics/{topicId}': { get: secure('주제 상세', [uuid('topicId')]) },
    '/api/v1/concepts/{conceptId}': { get: secure('개념 상세', [uuid('conceptId')]) },
    '/api/v1/stages/{stageId}/relearn': { post: secure('통과 Stage 재학습', [uuid('stageId')]) },
    '/api/v1/bosses/{bossId}': { get: { ...secure('Boss Stage 상세', [uuid('bossId')]),
      description: '신규 응시는 7문항과 HP 6으로 시작합니다. requiredCorrectCount는 크리티컬을 포함해 격파하는 데 필요한 최소 정답 수(5)이며 최종 결과는 7번째 제출 후 확정합니다. 이전 응시는 저장된 구성을 유지합니다.',
    } },
    '/api/v1/bosses/{bossId}/attempts': { post: { ...secure('Boss 응시 시작', [uuid('bossId')], body({ mode: { type: 'string', enum: ['START', 'RETRY'] } }, ['mode']), {
      200: bossResponse('진행 중 응시 복구', 'BossAttempt'), 201: bossResponse('랜덤 7문항을 저장한 신규 응시', 'BossAttempt'),
      503: { ...error, description: '적격 공개 문항 부족 또는 Boss 설정/서비스 사용 불가. 새 응시는 저장되지 않습니다.' },
    }), description: '동일 주제의 공개 문항 중 일반 Stage에 배정된 문항을 제외하고 7개를 선정합니다. 진행 중 응시는 기존 구성과 답안을 유지합니다. bossCombat 필드는 새 전투 규칙으로 시작한 응시에 제공됩니다.',
    } },
    '/api/v1/boss-attempts/{attemptId}': { get: only(secure('Boss 응시 조회', [uuid('attemptId')], undefined, {
      200: bossResponse('Boss 응시 상태와 현재 문항', 'BossAttempt'),
    }), [200, 401, 404, 422, 503]) },
    '/api/v1/boss-attempts/{attemptId}/answers': { post: only(secure('Boss 답안 제출', [uuid('attemptId')], {
      required: true,
      content: { 'application/json': { schema: { $ref: '#/components/schemas/NormalStageAnswerRequest' } } },
    }, {
      201: bossResponse('Boss 답안 채점 결과. 새 규칙에서는 HP가 0이어도 7번째 제출까지 진행합니다. 같은 답안 재전송에는 원래 채점 결과와 duplicate가 반환됩니다.', 'BossAnswer'),
    }), [201, 401, 404, 409, 422, 503]) },
    '/api/v1/attempts/{attemptId}/current-question': { get: secure('현재 문항', [uuid('attemptId')]) },
    '/api/v1/attempts/{attemptId}/answers': { post: secure('일반 Stage 답안 제출', [uuid('attemptId')], body({ questionId: { type: 'string', format: 'uuid' }, choiceId: { type: 'string', format: 'uuid' }, submissionId: { type: 'string', format: 'uuid' } })) },
    '/api/v1/attempts/{attemptId}': { get: secure('응시 결과 상세', [uuid('attemptId')]) },
    '/api/v1/reviews/due': { get: {
      ...only(secure('복습 예정 임무', [query('date', { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' })], undefined, {
        200: reviewResponse('지정일 이하의 본인 임무', reviewObject({
          date: { type: 'string', format: 'date' }, items: { type: 'array', items: reviewRef('ReviewMission') },
        })),
      }), [200, 401, 422, 503]),
      description: 'date 기본값은 서울의 오늘입니다. 미래 날짜까지 조회할 수 있으며 AVAILABLE 상태 전이는 서울의 오늘을 넘지 않습니다.',
    } },
    '/api/v1/reviews/items': { get: {
      ...secure('복습 문항 목록', [query('source', { type: 'string', enum: ['BOOKMARK', 'WRONG'] }), query('conceptId', { type: 'string', format: 'uuid' }), query('topicId', { type: 'string', format: 'uuid' }), query('page', { type: 'integer', minimum: 1 }), query('size', { type: 'integer', minimum: 1, maximum: 100 }), query('limit', { type: 'integer', minimum: 1, maximum: 100 })], undefined, {
        200: reviewResponse('복습 목록과 선택 가능한 실제 오답 버전', reviewObject({
          items: { type: 'array', items: reviewRef('ReviewNoteItem') }, page: reviewCount, size: reviewCount, total: reviewCount,
        })),
      }),
      description: '본인이 실제 답안을 제출한 PUBLISHED 문항의 오답 및 북마크를 조회합니다. originalQuestionId는 같은 문항 코드의 실제 오답 버전이며 복습 시작에 사용합니다.',
    } },
    '/api/v1/reviews/items/{questionId}/attempts': { post: {
      ...only(secure('선택한 오답 원문 복습 시작', [uuid('questionId')], undefined, {
        ...reviewStartResponses, 404: originalNotFound,
      }), [200, 201, 401, 404, 422, 503]),
      description: '목록의 originalQuestionId를 사용합니다. 해당 문항 버전에 본인의 확정 오답 제출이 있어야 합니다. 본문과 쿼리는 생략합니다.',
    } },
    '/api/v1/reviews/items/{questionId}/reserve': { get: {
      ...only(secure('동일 개념 예비 문항과 진행률 조회', [uuid('questionId')], undefined, {
        200: reviewResponse('예비 문항 진행률 및 공개 보기 미리보기', reviewRef('ReviewReserveOverview')), 404: originalNotFound,
      }), [200, 401, 404, 422, 503]),
      description: 'questionId는 본인의 오답 원문입니다. EMPTY는 준비 문항 없음, EXHAUSTED는 현재 풀 전부 제출 완료, UNAVAILABLE은 승인·철회 기록이 있으나 현재 풀 수 없는 상태입니다. 진행 중 응시가 있으면 reviewAttemptId를 반환합니다.',
    } },
    '/api/v1/reviews/items/{questionId}/reserve/attempts': { post: {
      ...only(secure('동일 개념 예비 문항 응시 시작', [uuid('questionId')], undefined, {
        ...reviewStartResponses, 404: originalNotFound,
        409: { description: '예비 문항 없음·소진 또는 제공 불가', content: { 'application/json': { schema: { allOf: [
          { $ref: '#/components/schemas/Error' }, { type: 'object', properties: { details: reviewRef('ReviewReserveProgress') } },
        ] } } } },
      }), [200, 201, 401, 404, 409, 422, 503]),
      description: '진행 중인 같은 개념의 응시를 재개하거나 서버가 선정한 승인 예비 문항 한 개로 시작합니다. questionId는 원문 ID이며 본문과 쿼리는 생략합니다.',
    } },
    '/api/v1/reviews/items/{questionId}/reserve/generation': {
      get: {
        ...only(secure('내 추가 문항 생성 상태 조회', [uuid('questionId')], undefined, {
          200: reviewResponse('요청 이력이 없거나 재요청 가능하면 job은 null. 후자는 retryableJob에 실패 이력 제공', reviewRef('LearnerGenerationStatus')),
          404: originalNotFound,
        }), [200, 401, 404, 422, 503]),
        description: '본인의 확정 오답 원문에 연결된 개념으로 조회합니다. 만료 작업을 실패로 정리하며 생성기는 호출하지 않습니다.',
      },
      post: {
        ...only(secure('예비 문항 소진 후 추가 생성 요청', [uuid('questionId'), {
          name: 'Idempotency-Key', in: 'header', required: true,
          schema: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[!-~]+$' },
        }], undefined, {
          200: reviewResponse('전량 재사용으로 즉시 준비되었거나 본인의 기존 작업을 반환', reviewRef('LearnerGenerationStatus')),
          202: reviewResponse('서버에 예약한 작업을 반환', reviewRef('LearnerGenerationStatus')),
          404: originalNotFound,
          409: { ...error, description: '예비 문항이 소진되지 않았거나 승인 근거·학습 목표가 없음' },
          503: { ...error, description: '생성기 또는 정책 미설정, 또는 서버가 일시적으로 처리할 수 없음' },
        }), [200, 202, 401, 404, 409, 422, 503]),
        description: '명시적 요청만 처리합니다. 재요청 가능한 실패는 새 키를 사용하고 같은 요청의 재전송은 기존 키를 유지합니다. 본문과 쿼리는 생략합니다. 재사용 승인 문항을 먼저 배정하고 부족분만 생성합니다. 202에서도 풀 수 있는 배정분이 있으면 READY입니다. 소진 후 나머지 검수 상태를 다시 조회하세요.',
      },
    },
    '/api/v1/reviews/attempts': {
      post: {
        ...only(secure('복습 노트에서 바로 복습 시작', [], undefined, {
          ...reviewStartResponses, 409: { ...error, description: '복습할 적격 문항이 없음. 종료한 기존 고착 응시는 ABANDONED로 유지' },
        }), [200, 201, 401, 404, 409, 422, 503]),
        description: '정상 진행 중인 직접 복습 응시는 200으로 재개합니다. 철회, 보기 불일치 또는 본인 제출 증거가 없는 미제출 슬롯의 응시는 ABANDONED로 종료합니다. 신규 응시는 본인이 제출한 PUBLISHED 오답·북마크 문항을 복습 답안 없음, 오래된 복습, 오답 수 내림차순, 항목 ID 순으로 최대 5개 선택합니다. 요청 본문과 query는 필요하지 않습니다.',
      },
    },
    '/api/v1/reviews/missions/{missionId}': { get: secure('복습 임무 상세', [uuid('missionId')]) },
    '/api/v1/reviews/missions/{missionId}/attempts': { post: {
      ...only(secure('복습 임무 응시 시작', [uuid('missionId')], undefined, {
        ...reviewStartResponses, 409: { ...error, description: '예정일 전, 완료된 임무 또는 복습할 적격 문항이 없음. 종료한 기존 고착 응시는 ABANDONED로 유지' },
      }), [200, 201, 401, 404, 409, 422, 503]),
      description: '서울 날짜로 예정일 당일부터 시작할 수 있습니다. 정상 응시는 200으로 재개합니다. 공개 철회나 보기 불일치로 고착된 응시는 ABANDONED로 종료하며, 새 응시에 기존 임무 ID·예정일·목표 문항 수를 사용합니다. 완료된 자동 복습 임무는 다시 시작할 수 없습니다.',
    } },
    '/api/v1/review-attempts/{reviewAttemptId}': { get: {
      ...only(secure('복습 응시 상세', [uuid('reviewAttemptId')], undefined, {
        200: reviewResponse('저장된 문항·보기 및 슬롯별 제출 상태', reviewRef('ReviewAttempt')),
      }), [200, 401, 404, 422, 503]),
      description: '본인의 응시만 조회됩니다. 공개가 철회된 문항이 있으면 404, 저장된 보기 구성이 유효하지 않으면 503입니다. 이 경우 같은 직접 복습 또는 임무 시작 경로를 다시 호출해 새 응시를 받을 수 있습니다.',
    } },
    '/api/v1/review-attempts/{reviewAttemptId}/answers': { post: {
      ...only(secure('복습 답안 제출', [uuid('reviewAttemptId')], body({
        questionId: reviewId, choiceId: { ...reviewId, description: '해당 슬롯에 저장된 보기 ID' },
        submissionId: { ...reviewId, description: '복습 응시에서 서버가 발급한 해당 슬롯의 ID' },
      }), { 200: reviewResponse('채점 결과와 갱신된 응시 상태', reviewRef('ReviewAnswerResult')) }), [200, 401, 404, 409, 422, 503]),
      description: '같은 submissionId와 같은 선택지의 재전송은 result.duplicate=true입니다. 다른 답으로 재전송하면 409, 저장된 슬롯에 없는 선택지는 422입니다. 미제출 슬롯은 정답과 해설을 반환하지 않습니다.',
    } },
    '/api/v1/questions/{questionId}/bookmark': {
      put: { ...secure('문항 북마크 등록', [uuid('questionId')], undefined, {
        403: { ...error, description: '본인이 이 문항의 답안을 실제 제출한 기록이 없음' },
      }), description: '본인이 일반 Stage, Boss 또는 복습에서 답안을 실제 제출한 PUBLISHED 문항만 정오답과 관계없이 등록할 수 있습니다.' },
      delete: { ...secure('문항 북마크 해제', [uuid('questionId')]), description: '북마크 표시를 해제하며 오답 이력은 보존합니다.' },
    },
    '/api/v1/statistics/overall': { get: secure('전체 학습 통계', [
      { ...query('from', { type: 'string', format: 'date' }), description: 'Asia/Seoul 기준 시작일 (포함)' },
      { ...query('to', { type: 'string', format: 'date' }), description: 'Asia/Seoul 기준 종료일 (포함)' },
    ]) },
    '/api/v1/statistics/concepts': { get: {
      ...secure('개념별 학습 통계', [query('sort', { type: 'string', enum: ['title', 'accuracy', 'attempts'] }), query('limit', { type: 'integer', minimum: 1, maximum: 100 }), query('topicId', { type: 'string', format: 'uuid' })],
        undefined, { 200: { description: '본인 개념별 통계', content: { 'application/json': { schema: { $ref: '#/components/schemas/ConceptStatisticsResponse' } } } } }),
      description: 'attempts는 본인이 실제로 제출한 문항 수이고 correct는 정답 제출 수입니다. attempts가 0이면 미응시로 표시하세요(accuracy는 호환을 위해 숫자 0). attempts가 1 이상이고 accuracy가 0이면 실제 정답률 0%입니다. sort=accuracy에서는 미응시 개념을 응시한 개념 뒤에 둡니다.',
    } },
    '/api/v1/home/summary': { get: secure('홈 요약') },
    '/api/v1/mypage/summary': { get: secure('마이페이지 요약') },
    '/api/v1/growth/me': { get: secure('성장 정보') },
    '/api/v1/users/me/reward-ledger': { get: secure('보상 원장', [query('page'), query('size')]) },
    '/api/v1/users/me/character/class': {
      put: { ...only(secure('직업 최초 선택 (호환 경로)', [], body({ classCode: classCodeField })), [200, 401, 404, 409, 422, 503]), deprecated: true, description: '공식 경로는 PATCH /api/v1/users/me/character-class이며 동작과 응답이 같습니다.' },
      patch: { ...only(secure('직업 변경', [], body({ classCode: classCodeField })), [200, 401, 404, 409, 422, 503]), description: '직업을 처음 선택한 뒤 활성 직업으로 변경할 수 있습니다. 선택한 직업의 기본 한벌옷은 지급과 동시에 장착됩니다. 같은 직업을 다시 선택할 때는 직업 변경 시각을 유지하며 해당 기본 한벌옷을 장착합니다. 응답 필드는 userId, classId, classCode입니다.' },
    },
    '/api/v1/users/me/notification-settings': {
      get: { ...only(secure('알림 설정 조회', [], undefined, { 200: notificationSettingsResponse }), [200, 401, 422, 503]),
        description: '저장된 설정이 없으면 기본값과 updatedAt: null을 반환합니다. 조회는 설정을 저장하지 않습니다.' },
      patch: { ...only(secure('알림 설정 변경', [], { required: true, content: { 'application/json': { schema: {
        type: 'object', additionalProperties: false, minProperties: 1,
        properties: {
          scheduleReminderEnabled: { type: 'boolean', description: '한국 시간 오전 9시 미완료 일정 안내. 시작 알림과 2시간 이내이면 시작 시각에 한 번만 발송' },
          reviewReadyEnabled: { type: 'boolean', description: '요청한 유사 문항 검수 승인 후 요청별 한 번 발송. 기본 꺼짐' },
          reminderEnabled: { type: 'boolean', description: '사용자가 정한 시각에 학습 시작 안내' },
          reminderTime: { type: 'string', nullable: true, pattern: '^([01]\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d)?$', description: 'HH:MM 또는 HH:MM:SS (사용자 시간대 기준). null이면 알림 시각 해제' },
          timezone: { type: 'string', minLength: 1, maxLength: 50, description: 'IANA 시간대 (예: Asia/Seoul)' },
        },
      } } } }, { 200: notificationSettingsResponse }), [200, 401, 422, 503]), description: '보낸 필드만 바꾸고 나머지는 유지합니다. 최소 1개 필드가 필요합니다. 조회 응답에 없는 scheduleReminderEnabled 또는 reviewReadyEnabled는 보내지 않습니다. 미지원 필드를 포함한 변경 요청은 503을 반환합니다.' },
    },
    '/api/v1/users/me': { patch: secure('사용자 프로필 변경', [], body({ nickname: { type: 'string', minLength: 1, maxLength: 30 } })) },
    '/api/v1/learning/progress/active': { get: secure('활성 학습 진행') },
    '/api/v1/learning/progress/{stageId}': { put: secure('학습 진행 위치 저장', [uuid('stageId')], body({ contentPosition: { type: 'integer', minimum: 1 } })) },
    '/api/v1/learning/history/{historyId}': { get: { ...only(secure('학습 이력 상세 (호환 경로)', [uuid('historyId')], undefined, { 200: { description: '응시 요약과 실제 답안', content: { 'application/json': { schema: { $ref: '#/components/schemas/LearningHistoryDetailResponse' } } } } }), [200, 401, 404, 422, 503]), deprecated: true, description: '앱은 /api/v1/learning/history/LEARNING/{recordId}를 사용합니다. 응답은 같습니다.' } },
    '/api/v1/inventory': { get: { ...only(secure('인벤토리 조회', [], undefined, { 200: costumeSuccess('인벤토리', costumeObject({
      items: { type: 'array', items: { allOf: [costumeItemRef, costumeObject({ acquireType: { type: 'string', enum: ['DEFAULT', 'PURCHASE'] } })] } },
      equipped: { type: 'array', maxItems: 1, items: equippedCostumeRef },
    })) }), [200, 401, 422, 503]), description: '보유 의상의 획득 방식과 현재 장착 상태를 동일 시점의 데이터로 반환합니다.' } },
    '/api/v1/inventory/{itemId}/equip': { put: { ...only(secure('한벌옷 장착', [uuid('itemId')], undefined, {
      200: costumeSuccess('장착된 코스튬', equippedCostumeRef),
    }), [200, 401, 403, 404, 409, 422, 503]), description: '보유 코스튬과 연결된 직업을 함께 적용합니다. 직업 기본 모습은 직업 변경 경로에서 선택합니다.' } },
    '/api/v1/shop/costumes': { get: { ...only(secure('공용 코스튬 상점', [
      { ...query('category', { type: 'string', enum: ['OUTFIT', 'TOP', 'BOTTOM'] }), deprecated: true, description: '호환용. 생략하거나 세 값 중 하나를 보내면 같은 공용 목록을 반환합니다.' },
      query('page', { type: 'integer', minimum: 1, default: 1 }), query('size', { type: 'integer', minimum: 1, maximum: 100, default: 20 }),
      query('limit', { type: 'integer', minimum: 1, maximum: 100 }),
    ], undefined, { 200: costumeSuccess('상품 목록', costumeObject({ items: { type: 'array', items: costumeItemRef },
      page: { type: 'integer', minimum: 1 }, size: { type: 'integer', minimum: 1 }, total: { type: 'integer', minimum: 0 },
    })) }), [200, 401, 422, 503]), description: '모든 직업에서 같은 판매 상품을 조회합니다. 보유와 장착 상태는 로그인한 사용자 기준입니다.' } },
    '/api/v1/shop/costumes/{itemId}': { get: { ...only(secure('코스튬 상세', [uuid('itemId')], undefined, {
      200: costumeSuccess('상품 상세', costumeItemRef),
    }), [200, 401, 404, 422, 503]), description: '판매 중인 상품의 상세 정보와 사용자별 보유·장착 여부를 반환합니다.' } },
    '/api/v1/shop/purchases': { post: only(secure('코스튬 구매', [], body({
      itemId: costumeId, requestId: { type: 'string', minLength: 1, maxLength: 100 },
    }), { 201: costumeSuccess('구매 결과', costumeObject({ purchaseId: costumeId, itemId: costumeId,
      coinBalance: { type: 'integer', minimum: 0 }, duplicate: { type: 'boolean' },
    }, ['purchaseId', 'itemId', 'coinBalance'])) }), [201, 401, 403, 404, 409, 422, 503]) },
    '/api/v1/study-plans': { post: {
      ...secure('학습 일정 생성 (호환 경로)', require('./calendar.swagger').paths['/api/v1/calendar/plans'].post.parameters, studyPlanBody(['scheduledDate', 'title'])),
      deprecated: true, description: '앱은 /api/v1/calendar/plans를 사용합니다. 이 경로는 목표를 title로 받아 같은 등록 키와 규칙을 적용하며, 응답 필드는 goal입니다.',
    } },
    '/api/v1/study-plans/{planId}': {
      patch: { ...secure('학습 일정 변경 (호환 경로)', [uuid('planId')], studyPlanBody([])), deprecated: true, description: '앱은 /api/v1/calendar/plans/{planId}를 사용합니다. 보내지 않은 필드는 유지합니다.' },
      delete: { ...secure('학습 일정 삭제 (호환 경로)', [uuid('planId')]), deprecated: true },
    },
    '/api/v1/auth/password-reset/request': { post: { tags: ['Auth'], security: [], summary: '비밀번호 재설정 요청',
      description: '등록 여부와 관계없이 접수 응답을 반환합니다. 메일 설정이 비활성화된 환경은 503을 반환합니다.',
      requestBody: body({ email: { type: 'string', format: 'email', maxLength: 255 } }),
      responses: { 200: resetResponse('접수 확인', 'accepted'), 422: error, 503: error },
    } },
    '/api/v1/auth/password-reset/confirm': { post: { tags: ['Auth'], security: [], summary: '비밀번호 재설정 확정',
      description: '유효한 일회성 토큰으로 비밀번호를 변경하고 기존 로그인 세션을 폐기합니다.',
      requestBody: body({ resetToken: { type: 'string', minLength: 1, maxLength: 4096 }, newPassword: { type: 'string', format: 'password', minLength: 8, maxLength: 128 } }),
      responses: { 200: resetResponse('변경 완료', 'reset'), 401: error, 422: error, 503: error },
    } },
    '/api/v1/auth/refresh': { post: { tags: ['Auth'], summary: 'Cookie 또는 Body Refresh Token 재발급', parameters: [{ name: 'refreshToken', in: 'cookie', schema: { type: 'string' } }], responses: { 200: { description: '재발급 성공' }, 401: error } } },
    '/api/v1/auth/logout': { post: { tags: ['Auth'], summary: 'Cookie 또는 Bearer 로그아웃', security: auth, parameters: [{ name: 'refreshToken', in: 'cookie', schema: { type: 'string' } }], responses: { 200: { description: '로그아웃 성공' }, 401: error } } },
  },
};
