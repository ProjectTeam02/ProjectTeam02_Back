/** 대화 목록의 기본 제목에 사용할 첫 사용자 질문만 읽는다. */
async function firstQuestions(manager, userId, rooms) {
  const ids = rooms.filter(room => !room.title?.trim()).map(room => room.conversationId);
  if (!ids.length) return new Map();

  // 현재 페이지의 본인 대화만 한 번에 조회한다. 방마다 (conversation_id, sequence_no) 순서로
  // 첫 질문에서 멈추므로 오래된 긴 대화의 전체 메시지와 답변은 애플리케이션에 가져오지 않는다.
  const rows = await manager.query(`
    SELECT c.conversation_id, question.content
    FROM tutor.ai_conversations c
    CROSS JOIN LATERAL (
      SELECT m.content FROM tutor.ai_messages m
      WHERE m.conversation_id = c.conversation_id AND m.role = 'USER'
      ORDER BY m.sequence_no LIMIT 1
    ) question
    WHERE c.user_id = $1 AND c.conversation_id = ANY($2::uuid[])
  `, [userId, ids]);
  return new Map(rows.map(row => [row.conversation_id, row.content]));
}

module.exports = { firstQuestions };
