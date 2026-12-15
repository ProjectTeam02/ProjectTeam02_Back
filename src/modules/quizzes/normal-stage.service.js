const crypto = require('node:crypto');
const {
  User, TopicPrerequisite, Stage, StageQuestion, QuestionChoice, LearningAttempt,
  QuestionSubmission, UserStageProgress, UserGrowth, UserWallet, LevelThreshold,
  ExpLedger, CoinLedger,
} = require('@leren/database');
const { AppDataSource } = require('../../config/database');
const AppError = require('../../common/errors/AppError');
const { collectWrongAnswer } = require('../reviews/reviewItem.repository');
const { completeLearningPlans } = require('../calendar/plan-completion.repository');
const attemptDto = require('./dto/attemptResponse.dto');
const resultDto = require('./dto/quizResultResponse.dto');
const submitDto = require('./dto/submitAnswerResponse.dto');
const historyDto = require('../learning/dto/historyResponse.dto');
const { gradedReferences, questionSources } = require('../learning/material-sources');
const bossQuestions = require('./boss-question.repository');
const bossCombat = require('./boss-combat');

const { PUBLIC_QUESTION_STATUS, normalRules, hasAnswerKey, hasConfiguredReward } = require('./question-pool-policy');
const readiness = require('./normal-stage-readiness');
const repository = (manager, entity) => manager.getRepository(entity);

function requireGradedChoices(choices) {
  if (!hasAnswerKey(choices.length, choices.filter(choice => choice.isCorrect).length)) {
    throw AppError.unavailable('채점 문항의 선택지 구성이 올바르지 않습니다.');
  }
  return choices;
}

function submissionIdFor(attemptId, key) {
  const bytes = crypto.createHash('sha256').update(attemptId).update('\0').update(key).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function transition(attempt, isCorrect) {
  const hpBefore = attempt.finalHp ?? attempt.initialHp;
  const hpAfter = Math.max(0, hpBefore - (isCorrect ? 1 : 0));
  const submittedCount = attempt.submittedCount + 1;
  const correctCount = attempt.correctCount + (isCorrect ? 1 : 0);
  const passed = hpAfter === 0 || correctCount >= attempt.requiredCorrectCount;
  const failed = !passed && submittedCount === attempt.maxQuestionCount;
  return {
    hpBefore, hpAfter, submittedCount, correctCount,
    status: passed ? 'PASSED' : failed ? 'FAILED' : 'IN_PROGRESS',
  };
}

async function questionAt(manager, attempt, questionOrder, expectedType) {
  if (expectedType === 'BOSS') {
    const snapshot = await bossQuestions.findForAttempt(manager, attempt.attemptId, questionOrder);
    if (snapshot !== undefined) return snapshot;
  }
  return repository(manager, StageQuestion).findOne({
    where: { stageId: attempt.stageId, questionOrder }, relations: { question: true },
  });
}

async function currentQuestion(manager, attempt, expectedType) {
  if (attempt.status !== 'IN_PROGRESS') return null;
  const mapping = await questionAt(manager, attempt, attempt.submittedCount + 1, expectedType);
  if (!mapping || mapping.question?.status !== PUBLIC_QUESTION_STATUS || mapping.question.isReviewReserve) {
    throw AppError.unavailable('진행 중인 응시의 문항 구성이 올바르지 않습니다.');
  }
  const choices = await repository(manager, QuestionChoice).find({
    where: { questionId: mapping.questionId }, order: { baseOrder: 'ASC' },
  });
  if (choices.length !== 4) throw AppError.unavailable('문항 선택지 구성이 올바르지 않습니다.');
  return attemptDto.question(mapping.question, choices);
}

async function requireStage(manager, stageId, expectedType = 'NORMAL') {
  const stage = await repository(manager, Stage).findOne({
    where: { stageId }, relations: { topic: true },
  });
  if (!stage || stage.status !== 'PUBLISHED' || stage.topic?.status !== 'PUBLISHED') {
    throw AppError.notFound('공개된 Stage를 찾을 수 없습니다.');
  }
  if (stage.stageType !== expectedType) throw AppError.validation(`이번 Quiz는 ${expectedType} Stage만 지원합니다.`);
  if (expectedType === 'NORMAL') {
    const failure = readiness.configurationFailure(stage);
    if (failure) throw AppError.unavailable(failure.message);
  }
  return stage;
}

async function requireNormalAttempt(manager, attempt, expectedType = 'NORMAL') {
  const stage = await repository(manager, Stage).findOneBy({ stageId: attempt.stageId });
  if (stage?.stageType !== expectedType || (expectedType === 'NORMAL' && (attempt.maxQuestionCount !== normalRules.questions
    || attempt.requiredCorrectCount !== normalRules.correct || attempt.initialHp !== normalRules.hp))) {
    throw AppError.validation(`이번 Quiz는 ${expectedType} Stage만 지원합니다.`);
  }
  return stage;
}

async function requireUnlocked(manager, userId, stage) {
  const progressRepo = repository(manager, UserStageProgress);
  const existing = await progressRepo.findOneBy({ userId, stageId: stage.stageId });
  if (existing?.progressStatus === 'PASSED') return existing;
  if (stage.stageNo > 1) {
    const previous = await repository(manager, Stage).findOneBy({ topicId: stage.topicId, stageNo: stage.stageNo - 1, status: 'PUBLISHED' });
    if (!previous || !await progressRepo.findOneBy({ userId, stageId: previous.stageId, progressStatus: 'PASSED' })) {
      throw AppError.forbidden('이전 Stage를 먼저 통과해야 합니다.');
    }
  } else {
    const prerequisites = await repository(manager, TopicPrerequisite).findBy({ topicId: stage.topicId });
    for (const prerequisite of prerequisites) {
      const boss = await repository(manager, Stage).findOneBy({
        topicId: prerequisite.prerequisiteTopicId, stageType: 'BOSS', status: 'PUBLISHED', topic: { status: 'PUBLISHED' },
      });
      if (!boss || !await progressRepo.findOneBy({ userId, stageId: boss.stageId, progressStatus: 'PASSED' })) {
        throw AppError.forbidden('선수 주제를 먼저 통과해야 합니다.');
      }
    }
  }
  return existing;
}

async function levelFor(manager, scope, exp) {
  const rows = await repository(manager, LevelThreshold).find({ where: { scope }, order: { requiredExp: 'DESC' } });
  const row = rows.find(item => item.requiredExp <= exp);
  if (!row) throw AppError.unavailable('레벨 기준이 설정되지 않았습니다.');
  return row.level;
}

async function grantFirstPass(manager, userId, stage, attempt) {
  if (!hasConfiguredReward(stage)) {
    throw AppError.unavailable('Stage 최초 통과 보상이 설정되지 않았습니다.');
  }
  // One user row serializes balance changes from distinct Stage completions.
  const user = await repository(manager, User).findOne({ where: { userId }, lock: { mode: 'pessimistic_write' } });
  if (!user) throw AppError.notFound('사용자를 찾을 수 없습니다.');
  const growthRepo = repository(manager, UserGrowth);
  const walletRepo = repository(manager, UserWallet);
  let growth = await growthRepo.findOneBy({ userId });
  if (!growth) growth = await growthRepo.save(growthRepo.create({ userId }));
  let wallet = await walletRepo.findOneBy({ userId });
  if (!wallet) wallet = await walletRepo.save(walletRepo.create({ userId }));
  const totalExp = growth.totalExp + stage.rewardTotalExp;
  const economyExp = growth.economyExp + stage.rewardEconomyExp;
  const coinBalance = wallet.coinBalance + stage.rewardCoin;
  if (![totalExp, economyExp, coinBalance].every(Number.isSafeInteger)) throw AppError.unavailable('보상 잔액 범위를 초과했습니다.');
  const totalLevel = await levelFor(manager, 'ACCOUNT', totalExp);
  const economyLevel = await levelFor(manager, 'ECONOMY', economyExp);
  await repository(manager, ExpLedger).save({
    userId, sourceType: 'STAGE_FIRST_CLEAR', sourceStageId: stage.stageId, attemptId: attempt.attemptId,
    totalExpAmount: stage.rewardTotalExp, economyExpAmount: stage.rewardEconomyExp,
    totalExpAfter: totalExp, economyExpAfter: economyExp,
    totalLevelAfter: totalLevel, economyLevelAfter: economyLevel,
  });
  await repository(manager, CoinLedger).save({
    userId, transactionType: 'EARN', reason: 'STAGE_FIRST_CLEAR', amount: stage.rewardCoin,
    balanceBefore: wallet.coinBalance, balanceAfter: coinBalance,
    refType: 'STAGE', refId: stage.stageId, attemptId: attempt.attemptId,
  });
  await growthRepo.update({ userId }, {
    totalExp, economyExp, totalLevel, economyLevel,
    ...(totalLevel > growth.totalLevel || economyLevel > growth.economyLevel ? { lastLevelUpAt: new Date() } : {}),
  });
  await walletRepo.update({ userId }, { coinBalance, version: wallet.version + 1 });
}

module.exports = function normalStageService(dataSource = AppDataSource) {
  return {
    async start(userId, stageId, requestedMode = null, attemptType = 'PLAY', expectedType = 'NORMAL') {
      return dataSource.transaction(async manager => {
        const user = await repository(manager, User).findOne({ where: { userId }, lock: { mode: 'pessimistic_write' } });
        if (!user) throw AppError.notFound('사용자를 찾을 수 없습니다.');
        const stage = await requireStage(manager, stageId, expectedType);
        const attemptRepo = repository(manager, LearningAttempt);
        const active = await attemptRepo.findOneBy({ userId, stageId, status: 'IN_PROGRESS' });
        if (active) return attemptDto.started(active, await currentQuestion(manager, active, expectedType), true);
        const progress = await requireUnlocked(manager, userId, stage);
        if (attemptType === 'RELEARN' && progress?.progressStatus !== 'PASSED') throw AppError.conflict('통과한 Stage만 재학습할 수 있습니다.');
        if (expectedType === 'NORMAL') {
          const failure = await readiness.poolFailure(manager, stageId);
          if (failure) throw AppError.unavailable(failure.message);
        }
        const previous = await attemptRepo.findOne({ where: { userId, stageId }, order: { attemptNo: 'DESC' } });
        if (requestedMode === 'START' && previous) {
          throw AppError.conflict('이미 시작한 Stage는 RETRY 모드로 다시 응시해야 합니다.');
        }
        if (requestedMode === 'RETRY' && !previous) {
          throw AppError.validation('처음 응시하는 Stage는 START 모드로 시작해야 합니다.');
        }
        const bossQuestionIds = expectedType === 'BOSS' ? await bossQuestions.draw(manager, stage.topicId) : null;
        const attempt = await attemptRepo.save(attemptRepo.create({
          userId, stageId, attemptNo: (previous?.attemptNo || 0) + 1,
          attemptType, mode: requestedMode || (previous ? 'RETRY' : 'START'), status: 'IN_PROGRESS',
          maxQuestionCount: bossQuestionIds?.length ?? stage.maxQuestionCount,
          requiredCorrectCount: bossQuestionIds ? bossCombat.minimumCorrectCount : stage.requiredCorrectCount,
          initialHp: bossQuestionIds ? bossCombat.initialHp : stage.initialMonsterHp,
          ...(bossQuestionIds ? { bossCombatState: bossCombat.initialState() } : {}),
          finalHp: null, submittedCount: 0, correctCount: 0,
        }));
        if (bossQuestionIds) await bossQuestions.save(manager, attempt.attemptId, bossQuestionIds);
        if (!progress) await repository(manager, UserStageProgress).save({
          userId, stageId, progressStatus: 'IN_PROGRESS', startedAt: new Date(),
        });
        return attemptDto.started(attempt, await currentQuestion(manager, attempt, expectedType), false);
      });
    },
    async get(userId, attemptId, expectedType = 'NORMAL') {
      return dataSource.transaction('REPEATABLE READ', async manager => {
        const attempt = await repository(manager, LearningAttempt).findOneBy({ attemptId, userId });
        if (!attempt) throw AppError.notFound('응시를 찾을 수 없습니다.');
        await requireNormalAttempt(manager, attempt, expectedType);
        return attemptDto.view(attempt, await currentQuestion(manager, attempt, expectedType));
      });
    },
    async result(userId, attemptId, expectedType = 'NORMAL') {
      return dataSource.transaction('REPEATABLE READ', async manager => {
        const attempt = await repository(manager, LearningAttempt).findOneBy({ attemptId, userId });
        if (!attempt) throw AppError.notFound('응시를 찾을 수 없습니다.');
        await requireNormalAttempt(manager, attempt, expectedType);
        if (!['PASSED', 'FAILED'].includes(attempt.status)) throw AppError.conflict('완료된 일반 Stage 결과가 없습니다.');
        return resultDto.result(attempt);
      });
    },
    async getAttemptDetails(userId, attemptId, expectedType = 'NORMAL') {
      return dataSource.transaction('REPEATABLE READ', async manager => {
        const attempt = await repository(manager, LearningAttempt).findOneBy({ attemptId, userId });
        if (!attempt) throw AppError.notFound('응시를 찾을 수 없습니다.');
        await requireNormalAttempt(manager, attempt, expectedType);
        const submissions = await repository(manager, QuestionSubmission).find({
          where: { attemptId },
          relations: { question: { concept: true }, choice: true },
          order: { sequenceNo: 'ASC', submissionId: 'ASC' },
        });
        const progress = await repository(manager, UserStageProgress).findOneBy({ userId, stageId: attempt.stageId });
        const references = await questionSources(manager, submissions.map(row => row.question));
        const answers = submissions.map(row => historyDto.submission(row, references(row.question)));
        return {
          ...resultDto.result(attempt),
          passed: attempt.status === 'PASSED',
          answers,
          wrongQuestionIds: submissions.filter(row => !row.isCorrect).map(row => row.questionId),
          passHistory: {
            firstPassedAt: progress?.firstPassedAt ? new Date(progress.firstPassedAt).toISOString() : null,
            firstPassAttemptId: progress?.firstPassAttemptId ?? null,
            isFirstPass: Boolean(attempt.isFirstPass),
          },
          reward: { granted: Boolean(attempt.rewardGranted) },
        };
      });
    },
    async submit(userId, questionId, { choiceId, attemptId, idempotencyKey, submissionId }, expectedType = 'NORMAL') {
      if (!attemptId) throw AppError.validation('attemptId가 필요합니다.');
      try {
        return await dataSource.transaction(async manager => {
          const attemptRepo = repository(manager, LearningAttempt);
          const attempt = await attemptRepo.findOne({
            where: { attemptId, userId }, lock: { mode: 'pessimistic_write' },
          });
          if (!attempt) throw AppError.notFound('응시를 찾을 수 없습니다.');
          const usesBossCombat = expectedType === 'BOSS' && attempt.bossCombatState != null;
          const submissionRepo = repository(manager, QuestionSubmission);
          const effectiveSubmissionId = submissionId || (idempotencyKey ? submissionIdFor(attemptId, idempotencyKey) : crypto.randomUUID());
          if (submissionId || idempotencyKey) {
            const priorKey = await submissionRepo.findOneBy({ submissionId: effectiveSubmissionId });
            if (priorKey) {
              if (priorKey.attemptId !== attemptId || priorKey.questionId !== questionId || priorKey.choiceId !== choiceId) {
                throw AppError.conflict('submissionId가 다른 답안에 이미 사용되었습니다.');
              }
              await requireNormalAttempt(manager, attempt, expectedType);
              const priorRows = await submissionRepo.findBy({ attemptId });
              const earlier = priorRows.filter(row => row.sequenceNo <= priorKey.sequenceNo);
              const combat = usesBossCombat ? bossCombat.replay(attempt, earlier.sort((a, b) => a.sequenceNo - b.sequenceNo)) : null;
              const correctCount = combat?.correctCount ?? earlier.filter(row => row.isCorrect).length;
              const status = combat?.status ?? (priorKey.hpAfter === 0 || correctCount >= attempt.requiredCorrectCount
                ? 'PASSED' : priorKey.sequenceNo === attempt.maxQuestionCount ? 'FAILED' : 'IN_PROGRESS');
              let question;
              if (expectedType === 'BOSS') {
                question = await bossQuestions.findForAttempt(manager, attemptId, priorKey.sequenceNo);
              }
              if (question === undefined) question = await repository(manager, StageQuestion).findOne({
                where: { stageId: attempt.stageId, questionId }, relations: { question: true },
              });
              const gradedChoices = expectedType === 'NORMAL'
                ? requireGradedChoices(await repository(manager, QuestionChoice).find({
                    where: { questionId: priorKey.questionId }, order: { baseOrder: 'ASC' },
                  }))
                : undefined;
              const replayPosition = { ...attempt, status, submittedCount: priorKey.sequenceNo };
              return submitDto.submitted({
                attemptId, questionId: priorKey.questionId, choiceId: priorKey.choiceId, isCorrect: priorKey.isCorrect,
                explanation: question?.question?.explanation,
                references: await gradedReferences(manager, question?.question),
                gradedChoices,
                hpBefore: priorKey.hpBefore, hpAfter: priorKey.hpAfter,
                submittedCount: priorKey.sequenceNo, correctCount, status,
                rewardGranted: status === 'PASSED' && attempt.rewardGranted,
                duplicate: true,
                currentQuestion: status === 'IN_PROGRESS' ? await currentQuestion(manager, replayPosition, expectedType) : null,
                bossCombat: bossCombat.answerDetails(combat),
              });
            }
          }
          if (attempt.status !== 'IN_PROGRESS') throw AppError.conflict('종료된 응시에는 제출할 수 없습니다.');
          const stage = await requireNormalAttempt(manager, attempt, expectedType);
          const order = attempt.submittedCount + 1;
          if (order > attempt.maxQuestionCount) throw AppError.conflict('제출 가능한 문항 수를 초과했습니다.');
          const mapping = await questionAt(manager, attempt, order, expectedType);
          if (!mapping || mapping.question?.status !== PUBLIC_QUESTION_STATUS || mapping.question.isReviewReserve) {
            throw AppError.unavailable('현재 문항을 찾을 수 없습니다.');
          }
          if (mapping.questionId !== questionId) throw AppError.conflict('현재 제출 가능한 문항이 아닙니다.');
          const previous = await submissionRepo.findOneBy({ attemptId, questionId });
          if (previous) throw AppError.conflict('이미 제출한 문제입니다.');
          const choices = await repository(manager, QuestionChoice).find({ where: { questionId }, order: { baseOrder: 'ASC' } });
          const choice = choices.find(item => item.choiceId === choiceId);
          if (!choice) throw AppError.validation('해당 문제의 선택지가 아닙니다.');
          const gradedChoices = expectedType === 'NORMAL' ? requireGradedChoices(choices) : undefined;
          const isCorrect = Boolean(choice.isCorrect);
          const combat = usesBossCombat ? bossCombat.transition(attempt, isCorrect) : null;
          const { hpBefore, hpAfter, submittedCount, correctCount, status } = combat ?? transition(attempt, isCorrect);
          const passed = status === 'PASSED';
          const now = status === 'IN_PROGRESS' ? null : new Date();
          await submissionRepo.insert({
            submissionId: effectiveSubmissionId, attemptId, questionId, sequenceNo: order,
            displayedChoiceOrder: choices.map(item => item.choiceId), choiceId,
            selectedPosition: choice.baseOrder, isCorrect, hpBefore, hpAfter,
          });
          Object.assign(attempt, {
            submittedCount, correctCount, finalHp: hpAfter, status,
            endReason: submitDto.endReasonFor(status),
            endedAt: now, resultSavedAt: now,
          });
          if (combat) attempt.bossCombatState = combat.bossCombatState;
          if (passed) {
            const progressRepo = repository(manager, UserStageProgress);
            let progress = await progressRepo.findOne({ where: { userId, stageId: attempt.stageId }, lock: { mode: 'pessimistic_write' } });
            if (!progress) progress = progressRepo.create({ userId, stageId: attempt.stageId, progressStatus: 'IN_PROGRESS' });
            if (progress.progressStatus !== 'PASSED') {
              const earlierPass = await attemptRepo.findOne({
                where: { userId, stageId: attempt.stageId, status: 'PASSED' },
                order: { endedAt: 'ASC', attemptNo: 'ASC' },
              });
              if (!earlierPass) {
                // Normal first clears must settle or roll back. Boss keeps its existing optional reward.
                if (stage.stageType === 'NORMAL' || hasConfiguredReward(stage)) {
                  await grantFirstPass(manager, userId, stage, attempt);
                  attempt.rewardGranted = true;
                }
                attempt.isFirstPass = true;
              }
              progress.progressStatus = 'PASSED';
              progress.firstPassedAt = earlierPass?.endedAt || now;
              progress.firstPassAttemptId = earlierPass?.attemptId || attemptId;
              await progressRepo.save(progress);
            }
          }
          await attemptRepo.save(attempt);
          // 보상 지급 여부와 무관하게 이번에 통과한 단계의 일정만 마감합니다.
          if (passed) await completeLearningPlans(manager, userId, attemptId);
          if (!isCorrect) await collectWrongAnswer(manager, { userId, question: mapping.question, stageId: attempt.stageId });
          return submitDto.submitted({
            attemptId, questionId, choiceId, isCorrect, explanation: mapping.question.explanation,
            references: await gradedReferences(manager, mapping.question),
            gradedChoices,
            hpBefore, hpAfter, submittedCount, correctCount, status,
            endReason: attempt.endReason, rewardGranted: attempt.rewardGranted,
            currentQuestion: status === 'IN_PROGRESS' ? await currentQuestion(manager, attempt, expectedType) : null,
            bossCombat: bossCombat.answerDetails(combat),
          });
        });
      } catch (error) {
        if (error?.code === '23505' || error?.driverError?.code === '23505') throw AppError.conflict('이미 처리된 제출입니다.');
        throw error;
      }
    },
    bossStart: (userId, bossId, mode) => normalStageService(dataSource).start(userId, bossId, mode, 'PLAY', 'BOSS'),
    bossGet: (userId, attemptId) => normalStageService(dataSource).get(userId, attemptId, 'BOSS'),
    bossSubmit: (userId, questionId, input) => normalStageService(dataSource).submit(userId, questionId, input, 'BOSS'),
    relearn: (userId, stageId) => normalStageService(dataSource).start(userId, stageId, 'RETRY', 'RELEARN', 'NORMAL'),
  };
};

module.exports.transition = transition;
