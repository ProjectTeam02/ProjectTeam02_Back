/** 잠금 화면에는 공개된 학습 제목만 사용한다. 개인이 입력한 목표나 계정 정보는 포함하지 않는다. */
function planLabel(plan) {
  const { conceptTitle, stageTitle, planType } = plan;
  const raw = planType === 'REVIEW' ? conceptTitle || stageTitle : stageTitle || conceptTitle;
  const title = Array.from(raw?.trim().replace(/\s+/g, ' ') || '');
  if (!title.length) return null;
  return '‘' + title.slice(0, 32).join('') + (title.length > 32 ? '…’' : '’');
}

function planBody(plan, combined) {
  const label = planLabel(plan);
  if (plan.remaining > 1) {
    const count = label ? `${label} 외 ${plan.remaining - 1}개` : `${plan.remaining}개`;
    return combined ? `학습 시간이에요! 오늘 남은 일정은 ${count}예요.` : `오늘은 ${count}의 학습 일정이 있어요.`;
  }
  if (!label) return combined ? '오늘 계획한 학습을 시작해 볼까요?' : '오늘의 학습 일정을 확인해 보세요!';
  if (plan.planType === 'REVIEW') return `${label} 복습으로 기억을 되살려 볼까요?`;
  return combined ? `학습 시간이에요! ${label} 학습을 시작해 볼까요?` : `오늘은 ${label} 학습이 예정되어 있어요!`;
}

function reminderMessage(plan = {}) {
  const schedule = plan.type === 'SCHEDULE_REMINDER';
  const data = schedule ? { type: 'SCHEDULE_REMINDER', scheduledDate: plan.scheduledDate } : { type: 'LEARNING_REMINDER' };
  const body = schedule || (plan.combined && plan.remaining)
    ? planBody(plan, !schedule)
    : '오늘의 경제 학습, 잠깐 해볼까요?';
  return { title: 'Leren', body, data, sound: 'default', channelId: 'default' };
}

function reviewReadyMessage(conceptTitle, originalQuestionId) {
  const label = planLabel({ conceptTitle });
  return {
    title: '새로운 문제가 도착했어요!',
    body: label ? `요청하신 ${label} 문제가 준비됐어요. 지금 풀어볼까요?` : '요청하신 유사 문항이 준비됐어요. 지금 풀어볼까요?',
    data: { type: 'REVIEW_READY', originalQuestionId },
    sound: 'default', channelId: 'default',
  };
}

module.exports = { reminderMessage, reviewReadyMessage };
