/**
 * AI 튜터 대화방 응답 데이터 형식 파일
 * 대상: POST /tutor/conversations, PATCH /tutor/conversations/:id (data), GET /tutor/conversations (data.items[])
 * 백엔드 작업: AiConversation 엔티티를 앱에 보낼 형태로 변환
 * 주의: userId, summary, summaryUntilSeq 등 내부 값은 내보내지 않는다.
 *
 * conversation
 *   conversationId    uuid
 *   entryPoint        'NAV' | 'CONCEPT' | 'QUIZ' | 'RESULT' | 'REVIEW' | null
 *   contextTopicId    uuid | null
 *   contextStageId    uuid | null
 *   contextConceptId  uuid | null
 *   title             사용자 지정 제목. 목록에서 미지정 시 첫 질문을 표시하고 빈 대화는 null
 *   status            'ACTIVE' | 'ARCHIVED'
 *   createdAt         ISO 시각
 *   updatedAt         ISO 시각
 *
 * 목록 data: { items: conversation[], total, page, pageSize }
 */
const { iso } = require('../../../common/dto/fields');
const { LIMITS } = require('./tutorRequest.dto');

// 옛 대화도 별도 백필 없이 첫 질문을 한 줄로 보여 준다. 자동 제목은 DB에 덮어쓰지 않는다.
function questionTitle(question) {
  const value = question?.replace(/[\s\p{Cc}]+/gu, ' ').trim();
  if (!value) return null;
  const chars = [...value];
  return chars.length <= LIMITS.title ? value : chars.slice(0, LIMITS.title - 1).join('') + '…';
}

function conversation(entity) {
  return {
    conversationId: entity.conversationId,
    entryPoint: entity.entryPoint ?? null,
    contextTopicId: entity.contextTopicId ?? null,
    contextStageId: entity.contextStageId ?? null,
    contextConceptId: entity.contextConceptId ?? null,
    title: entity.title ?? null,
    status: entity.status ?? 'ACTIVE',
    createdAt: iso(entity.createdAt),
    updatedAt: iso(entity.updatedAt),
  };
}

function list({ items, total, firstQuestions }, { page, pageSize }) {
  const rooms = items.map(item => ({
    ...conversation(item),
    title: item.title?.trim() || questionTitle(firstQuestions?.get(item.conversationId)),
  }));
  return { items: rooms, total, page, pageSize };
}

module.exports = { conversation, list };
