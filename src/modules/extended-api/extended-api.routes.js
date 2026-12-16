/**
 * 기존 기능에 없거나 기존 경로와 달랐던 확장 API 모음.
 * 기존 라우터를 제거하지 않고, 호환 경로를 추가해 앱의 점진적 전환을 지원한다.
 */
const express = require('express');
const auth = require('../../common/middleware/auth.middleware');
const validate = require('../../common/middleware/validate.middleware');
const asyncHandler = require('../../common/utils/asyncHandler');
const AppError = require('../../common/errors/AppError');
const { AppDataSource } = require('../../config/database');
const { And, In, IsNull, LessThan, MoreThanOrEqual, Not } = require('typeorm');
const {
  User, UserSetting, CharacterClass, UserCharacter, Topic, Stage, Concept,
  StageQuestion, Question, QuestionChoice, LearningAttempt, QuestionSubmission,
  UserStageProgress, UserGrowth, UserWallet, ExpLedger, CoinLedger,
  ReviewItem, ReviewMission, ReviewAttempt, ReviewSubmission, StudyPlan,
  Costume, CostumeAcquireType, CostumeCategory, UserCostume,
} = require('@leren/database');
const passwordReset = require('../auth/password-reset.service')(AppDataSource);
const notificationSetting = require('../notifications/dto/notificationSetting.dto');
const { saveNotificationSettings, supportsScheduleReminder, supportsReviewReady } = require('../notifications/notification-settings.repository');
const { dayRange } = require('../calendar/calendar-date');
const { completeReviewPlans } = require('../calendar/plan-completion.repository');
const requestDto = require('./dto/extendedRequest.dto');
const responseDto = require('./dto/extendedResponse.dto');
const userUpdateDto = require('../users/dto/updateUserRequest.dto');
const progressRequestDto = require('../learning/dto/readingProgressRequest.dto');
const progressResponseDto = require('../learning/dto/learningProgressResponse.dto');
const reviewSubmitDto = require('../reviews/dto/reviewSubmitRequest.dto');
const reviewResultDto = require('../reviews/dto/reviewResultResponse.dto');
const { questionSources } = require('../learning/material-sources');
const bookmarkResponseDto = require('../reviews/dto/bookmarkResponse.dto');
const reviewItems = require('../reviews/reviewItem.repository');
const reviewReserve = require('../reviews/reviewReserve.repository');
const { seoulDatePlusDays } = require('../reviews/autoReview.repository');
const costumeRequestDto = require('../costumes/dto/purchaseCostumeRequest.dto');
const equipCostumeRequestDto = require('../costumes/dto/equipCostumeRequest.dto');
const { findEquippedCostume, equipCostume } = require('../costumes/userCostume.repository');
const classChangeResponseDto = require('../characters/dto/classChangeResponse.dto');
const jobRepository = require('../characters/job.repository');
const quizSchema = require('../quizzes/quiz.schema');
const { hasAnswerKey } = require('../quizzes/question-pool-policy');
const { questionCount: bossQuestionCount } = require('../quizzes/boss-question.repository');
const bossCombat = require('../quizzes/boss-combat');
const calendarService = require('../calendar/calendar.service')(AppDataSource);
const quizContractService = require('../quizzes/quiz.service')(AppDataSource);
const learningService = require('../learning/learning.service')(AppDataSource);
const characterService = require('../characters/character.service')(AppDataSource);
const userSchema = require('../users/user.schema');

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function id(value, name) {
  if (typeof value !== 'string' || !UUID.test(value)) throw AppError.validation(`${name}이(가) 올바른 UUID가 아닙니다.`);
  return value.toLowerCase();
}

function page(query = {}) {
  const pageValue = query.page === undefined ? 1 : Number(query.page);
  const sizeValue = query.size === undefined && query.limit === undefined ? 20 : Number(query.size ?? query.limit);
  if (!Number.isInteger(pageValue) || pageValue < 1 || !Number.isInteger(sizeValue) || sizeValue < 1 || sizeValue > 100) {
    throw AppError.validation('page와 size는 1~100 범위의 양의 정수여야 합니다.');
  }
  const current = pageValue;
  const size = sizeValue;
  return { page: current, size, skip: (current - 1) * size };
}

function string(value, name, max = 255) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw AppError.validation(`${name}이(가) 올바르지 않습니다.`);
  return value.trim();
}

function data(res, value, status = 200) { return res.status(status).json({ success: true, data: value }); }
function repo(manager, entity) { return manager.getRepository(entity); }

function publicChoice(choice) {
  return responseDto.choice(choice);
}

function publicQuestion(question, choices = []) {
  return responseDto.question(question, choices);
}

function publicStage(stage) {
  return responseDto.stage(stage);
}

function publicMission(mission) {
  return responseDto.mission(mission);
}

function publicGrowth(growth, userId) {
  return responseDto.growth(growth, userId);
}

function publicWallet(wallet, userId) {
  return responseDto.wallet(wallet, userId);
}

// /study-plans는 앱이 쓰는 /calendar/plans의 호환 경로다. 이 경로만 목표를 title로 안내하므로 goal로 바꿔 같은 DTO·서비스에 넘긴다.
// 주제(topicId)·planType 기본값·Stage/Concept 필수 규칙은 달력 DTO와 서비스가 처리한다.
function studyPlanBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.prototype.hasOwnProperty.call(body, 'title')) return body;
  if (Object.prototype.hasOwnProperty.call(body, 'goal')) throw AppError.validation('title과 goal은 함께 보낼 수 없습니다.');
  const { title, ...rest } = body;
  return { ...rest, goal: title };
}

async function planCreate(userId, body, idempotencyKey) {
  return calendarService.create(userId, studyPlanBody(body), idempotencyKey);
}

async function planUpdate(userId, planId, body) {
  return calendarService.update(userId, id(planId, 'planId'), studyPlanBody(body));
}

function serializeCostume(row, owned = false, equipped = false) {
  return responseDto.costume(row, owned, equipped);
}

async function reviewItemResponse(manager, item, originalQuestionId) {
  const question = item.latestQuestion;
  const choices = await repo(manager, QuestionChoice).find({ where: { questionId: question.questionId }, order: { baseOrder: 'ASC' } });
  return { ...responseDto.reviewItem(item, question, choices), originalQuestionId };
}

async function inspectReviewAttempt(manager, attempt) {
  const reserve = attempt.reviewType === 'RESERVE';
  const submissions = await repo(manager, ReviewSubmission).find({
    where: { reviewAttemptId: attempt.reviewAttemptId },
    relations: { question: reserve ? { concept: { topic: true } } : true }, order: { sequenceNo: 'ASC' },
  });
  for (const { question } of submissions) {
    const allowed = reserve ? await reviewReserve.canUseReserve(manager, attempt.userId, question) : reviewQuestionAllowed(question);
    if (!allowed) return { contentError: AppError.notFound('공개 복습 문항을 찾을 수 없습니다.') };
  }
  const unanswered = reserve ? [] : submissions.filter(row => !row.submittedAt).map(row => row.questionId);
  const history = await reviewItems.submissionHistory(manager, attempt.userId, unanswered);
  if (unanswered.some(questionId => !history.has(questionId))) {
    return { contentError: AppError.notFound('복습 자격이 있는 문항을 찾을 수 없습니다.') };
  }
  const questionIds = [...new Set(submissions.map(row => row.questionId))];
  const choices = await repo(manager, QuestionChoice).findBy({ questionId: In(questionIds) });
  const byId = new Map(choices.map(choice => [choice.choiceId, choice]));
  const choiceCounts = new Map();
  for (const choice of choices) choiceCounts.set(choice.questionId, (choiceCounts.get(choice.questionId) ?? 0) + 1);
  const slots = [];
  for (const row of submissions) {
    const displayedChoices = row.displayedChoiceOrder.map(choiceId => byId.get(choiceId));
    if (displayedChoices.length !== choiceCounts.get(row.questionId)
      || displayedChoices.some(choice => choice?.questionId !== row.questionId)
      || new Set(row.displayedChoiceOrder).size !== displayedChoices.length
      || !hasAnswerKey(displayedChoices.length, displayedChoices.filter(choice => choice.isCorrect).length)) {
      return { contentError: AppError.unavailable('복습 응시의 저장된 선택지 구성이 올바르지 않습니다.') };
    }
    slots.push({ ...row, displayedChoices });
  }
  // 복습 재개·재조회에도 채점을 마친 슬롯만 모아 한 번에 확인한다.
  const answered = slots.filter(row => row.submittedAt);
  const references = await questionSources(manager, answered.map(row => row.question));
  for (const slot of answered) slot.references = references(slot.question);
  return { slots };
}

function reviewQuestionAllowed(question) {
  return question?.status === 'PUBLISHED' && !question.isReviewReserve;
}

async function reviewAttemptResponse(manager, attempt) {
  const { slots, contentError } = await inspectReviewAttempt(manager, attempt);
  if (contentError) throw contentError;
  return responseDto.reviewAttempt(attempt, slots);
}

async function startReviewAttempt(userId, missionId) {
  const outcome = await AppDataSource.transaction(async manager => {
    // 시작과 채점은 모두 사용자 단위 복습 잠금을 먼저 얻는다.
    await lockKey(manager, `review-attempt:${userId}`);
    let mission = null;
    if (missionId) {
      mission = await repo(manager, ReviewMission).findOne({ where: { missionId, userId }, lock: { mode: 'pessimistic_write' } });
      if (!mission) throw AppError.notFound('복습 임무를 찾을 수 없습니다.');
      if (mission.status === 'COMPLETED') throw AppError.conflict('이미 완료한 복습 임무입니다.');
      if (mission.dueDate > seoulDatePlusDays(new Date(), 0)) {
        throw AppError.conflict('복습 예정일 당일부터 응시할 수 있습니다.');
      }
    }

    const reviewType = mission ? 'AUTO' : 'RECOMMENDED';
    const entryPoint = mission ? 'HOME' : 'REVIEW_NOTE';
    const attemptRepo = repo(manager, ReviewAttempt);
    const activeAttempts = await attemptRepo.find({
      where: mission
        ? { userId, missionId: mission.missionId, status: 'IN_PROGRESS' }
        : { userId, missionId: IsNull(), reviewType, entryPoint, status: 'IN_PROGRESS' },
      // 이전 버전의 중복 응시도 기존 순서대로 확인한다.
      order: { startedAt: 'ASC', reviewAttemptId: 'ASC' },
    });
    const existing = await resumeReviewAttempt(manager, activeAttempts);
    if (existing) return existing;
    if (!activeAttempts.length) {
      return createReviewAttempt(manager, userId, mission, reviewType, entryPoint);
    }
    if (mission?.status === 'IN_PROGRESS') {
      await repo(manager, ReviewMission).update({ missionId: mission.missionId }, { status: 'AVAILABLE' });
    }
    // Keep the user lock and roll back only the replacement on failure.
    try {
      return await manager.transaction(savepoint => createReviewAttempt(savepoint, userId, mission, reviewType, entryPoint, true));
    } catch (error) {
      return { error };
    }
  });
  if (outcome.error) throw outcome.error;
  return outcome;
}

async function createReviewAttempt(manager, userId, mission, reviewType, entryPoint, replacing = false) {
  const conceptCode = mission?.conceptCode || null;
  const items = await repo(manager, ReviewItem).find({ where: { userId, latestQuestion: { status: 'PUBLISHED', isReviewReserve: false } },
    relations: { latestQuestion: true }, order: { lastAnsweredAt: 'ASC', firstRegisteredAt: 'ASC' } });
  const selected = items.filter(item => (conceptCode ? item.conceptCode === conceptCode : true) && (item.wrongCount > 0 || item.isBookmarked));
  const history = await reviewItems.submissionHistory(manager, userId, selected.map(item => item.latestQuestionId));
  const candidates = selected.filter(item => history.has(item.latestQuestionId));
  if (!mission) {
    candidates.sort((a, b) => {
      const left = history.get(a.latestQuestionId);
      const right = history.get(b.latestQuestionId);
      if (left !== right) return left < right ? -1 : 1;
      return b.wrongCount - a.wrongCount || a.reviewItemId.localeCompare(b.reviewItemId);
    });
  }
  const limit = mission?.targetQuestionCount || 5;
  const pools = [];
  for (const item of candidates) {
    const question = item.latestQuestion;
    const choices = await repo(manager, QuestionChoice).find({ where: { questionId: question.questionId }, order: { baseOrder: 'ASC' } });
    if (!hasAnswerKey(choices.length, choices.filter(choice => choice.isCorrect).length)) continue;
    pools.push({ item, question, choices });
    if (pools.length === limit) break;
  }
  if (!pools.length) {
    if (!replacing && candidates.length) throw AppError.unavailable('복습 문항 선택지 구성이 올바르지 않습니다.');
    throw AppError.conflict('복습할 문항이 없습니다.');
  }

  return saveReviewAttempt(manager, { userId, mission, reviewType, entryPoint, conceptCode, pools });
}

async function saveReviewAttempt(manager, { userId, mission, reviewType, entryPoint, conceptCode, pools }) {
  const attemptRepo = repo(manager, ReviewAttempt);
  const attempt = await attemptRepo.save(attemptRepo.create({
    userId, missionId: mission?.missionId ?? null, reviewType, entryPoint,
    conceptCode, status: 'IN_PROGRESS', questionCount: pools.length, submittedCount: 0, correctCount: 0,
  }));
  const submissions = repo(manager, ReviewSubmission);
  let sequenceNo = 0;
  for (const { item, question, choices } of pools) {
    sequenceNo += 1;
    await submissions.save(submissions.create({ reviewAttemptId: attempt.reviewAttemptId, reviewItemId: item?.reviewItemId ?? null,
      questionId: question.questionId, sequenceNo, displayedChoiceOrder: choices.map(choice => choice.choiceId),
      choiceId: null, isCorrect: null, bookmarkChecked: item?.isBookmarked ?? false, submittedAt: null }));
  }
  if (mission) {
    await repo(manager, ReviewMission).update({ missionId: mission.missionId }, { status: 'IN_PROGRESS' });
  }
  return { attempt: await reviewAttemptResponse(manager, attempt), resumed: false };
}

async function resumeReviewAttempt(manager, attempts, excludedCode = null) {
  for (const active of attempts) {
    const { slots, contentError } = await inspectReviewAttempt(manager, active);
    if (!contentError && !slots.some(slot => slot.question.questionCode === excludedCode)) {
      return { attempt: responseDto.reviewAttempt(active, slots), resumed: true };
    }
    await repo(manager, ReviewAttempt).update({ reviewAttemptId: active.reviewAttemptId }, { status: 'ABANDONED' });
  }
  return null;
}

function selectedActiveAttempts(manager, userId, original, reviewType) {
  const reserve = reviewType === 'RESERVE';
  return repo(manager, ReviewAttempt).createQueryBuilder('attempt')
    .innerJoin(ReviewSubmission, 'slot', 'slot.reviewAttemptId = attempt.reviewAttemptId')
    .innerJoin(Question, 'question', 'question.questionId = slot.questionId')
    .where('attempt.userId = :userId AND attempt.reviewType = :reviewType AND attempt.status = :status', {
      userId, reviewType, status: 'IN_PROGRESS',
    })
    .andWhere(reserve ? 'question.conceptId = :target' : 'slot.questionId = :target', {
      target: reserve ? original.conceptId : original.questionId,
    })
    .orderBy('attempt.startedAt', 'ASC').addOrderBy('attempt.reviewAttemptId', 'ASC').getMany();
}

async function reserveOverview(manager, userId, original) {
  const pool = await reviewReserve.findPool(manager, userId, original);
  const next = pool.find(row => !row.completed);
  const preparedCount = pool.length;
  const completedCount = pool.filter(row => row.completed).length;
  const isComplete = preparedCount > 0 && completedCount === preparedCount;
  const unavailable = !preparedCount && await reviewReserve.hasUnavailableReserve(manager, original, userId);
  const progress = {
    conceptId: original.conceptId, preparedCount, completedCount,
    progressPercent: preparedCount ? Math.floor(completedCount * 100 / preparedCount) : 0,
    isComplete, state: isComplete ? 'EXHAUSTED' : preparedCount ? 'AVAILABLE' : unavailable ? 'UNAVAILABLE' : 'EMPTY',
  };
  return { progress, next };
}

async function selectedReviewOverview(userId, questionId) {
  return AppDataSource.transaction('REPEATABLE READ', async manager => {
    const original = await reviewItems.requireWrongOriginal(manager, userId, questionId);
    const { progress, next } = await reserveOverview(manager, userId, original);
    const attempts = next ? await selectedActiveAttempts(manager, userId, original, 'RESERVE') : [];
    for (const active of attempts) {
      const { slots, contentError } = await inspectReviewAttempt(manager, active);
      if (!contentError && slots[0].question.questionCode !== original.questionCode) {
        return { ...progress, reviewAttemptId: active.reviewAttemptId,
          nextQuestion: publicQuestion(slots[0].question, slots[0].displayedChoices) };
      }
    }
    const candidate = next && await reviewReserve.findQuestion(manager, next.questionId, userId);
    return { ...progress, reviewAttemptId: null,
      nextQuestion: candidate ? publicQuestion(candidate.question, candidate.choices) : null };
  });
}

async function startSelectedReview(userId, questionId, reviewType) {
  const reserve = reviewType === 'RESERVE';
  const outcome = await AppDataSource.transaction(async manager => {
    await lockKey(manager, `review-attempt:${userId}`);
    const original = await reviewItems.requireWrongOriginal(manager, userId, questionId, !reserve);
    const attempts = await selectedActiveAttempts(manager, userId, original, reviewType);
    if (!reviewQuestionAllowed(original)) {
      if (attempts.length) {
        await repo(manager, ReviewAttempt).update(attempts.map(attempt => attempt.reviewAttemptId), { status: 'ABANDONED' });
      }
      return { error: reviewItems.originalNotFound() };
    }
    const existing = await resumeReviewAttempt(manager, attempts, reserve ? original.questionCode : null);
    if (existing) return existing;

    async function create(manager) {
      let pool;
      if (reserve) {
        const { progress, next } = await reserveOverview(manager, userId, original);
        if (!next) {
          const error = AppError.conflict('시작할 수 있는 예비 문항이 없습니다.');
          error.details = progress;
          throw error;
        }
        pool = await reviewReserve.findQuestion(manager, next.questionId, userId);
      } else {
        const choices = await repo(manager, QuestionChoice).find({ where: { questionId }, order: { baseOrder: 'ASC' } });
        const item = await reviewItems.findLocked(manager, userId, original.questionCode);
        pool = { item, question: original, choices };
      }
      if (!pool || !hasAnswerKey(pool.choices.length, pool.choices.filter(choice => choice.isCorrect).length)) {
        throw AppError.unavailable('복습 문항 선택지 구성이 올바르지 않습니다.');
      }
      return saveReviewAttempt(manager, { userId, reviewType, entryPoint: 'REVIEW_NOTE',
        conceptCode: original.concept?.conceptCode ?? null, pools: [pool] });
    }
    if (!attempts.length) return create(manager);
    try {
      return await manager.transaction(create);
    } catch (error) {
      return { error };
    }
  });
  if (outcome.error) throw outcome.error;
  return outcome;
}

async function answerReview(userId, reviewAttemptId, input) {
  return AppDataSource.transaction(async manager => {
    await lockKey(manager, `review-attempt:${userId}`);
    const attempt = await repo(manager, ReviewAttempt).findOne({ where: { reviewAttemptId, userId }, lock: { mode: 'pessimistic_write' } });
    if (!attempt) throw AppError.notFound('복습 응시를 찾을 수 없습니다.');
    const { submissionId, questionId, choiceId } = input;
    const submission = await repo(manager, ReviewSubmission).findOne({ where: { reviewAttemptId: attempt.reviewAttemptId, submissionId, questionId }, lock: { mode: 'pessimistic_write' } });
    if (!submission) throw AppError.conflict('현재 복습 응시의 문항이 아닙니다.');
    const reserve = attempt.reviewType === 'RESERVE';
    const question = await repo(manager, Question).findOne({
      where: { questionId: submission.questionId },
      ...(reserve ? { relations: { concept: { topic: true } } } : {}),
    });
    const allowed = reserve ? await reviewReserve.canUseReserve(manager, userId, question) : reviewQuestionAllowed(question);
    if (!allowed) throw AppError.notFound('공개 복습 문항을 찾을 수 없습니다.');
    if (submission.submittedAt && submission.choiceId !== choiceId) throw AppError.conflict('이미 제출한 문항입니다.');
    if (!submission.displayedChoiceOrder.includes(choiceId)) {
      throw AppError.validation('해당 복습 슬롯의 선택지가 아닙니다.');
    }
    // 중복 제출도 현재 요청한 슬롯과 같은 출처를 돌려준다.
    const withResult = async duplicate => {
      const response = await reviewAttemptResponse(manager, attempt);
      const answer = response.answers.find(slot => slot.submissionId === submissionId);
      return { ...response, result: { isCorrect: Boolean(submission.isCorrect),
        explanation: question.explanation || null, sources: answer?.sources ?? [], duplicate } };
    };
    if (submission.submittedAt) return withResult(true);
    if (attempt.status !== 'IN_PROGRESS') throw AppError.conflict('종료된 복습 응시에는 제출할 수 없습니다.');
    if (!reserve && !(await reviewItems.submissionHistory(manager, userId, [questionId])).has(questionId)) {
      throw AppError.notFound('복습 자격이 있는 문항을 찾을 수 없습니다.');
    }
    const choice = await repo(manager, QuestionChoice).findOneBy({ questionId: submission.questionId, choiceId });
    if (!choice) throw AppError.validation('해당 문항의 선택지가 아닙니다.');
    submission.choiceId = choice.choiceId; submission.isCorrect = Boolean(choice.isCorrect); submission.submittedAt = new Date();
    await repo(manager, ReviewSubmission).save(submission);
    attempt.submittedCount += 1; if (choice.isCorrect) attempt.correctCount += 1;
    if (attempt.submittedCount >= attempt.questionCount) { attempt.status = 'COMPLETED'; attempt.completedAt = new Date(); }
    await repo(manager, ReviewAttempt).save(attempt);
    if (submission.reviewItemId) {
      const item = await reviewItems.findLocked(manager, userId, question.questionCode);
      if (item?.reviewItemId === submission.reviewItemId) {
        reviewItems.recordAnswer(item, submission.isCorrect);
        await repo(manager, ReviewItem).save(item);
      }
    }
    // 임무가 없는 원문·예비 문항 복습도 마지막 답안을 저장한 시점에 일정을 마감합니다.
    if (attempt.status === 'COMPLETED') await completeReviewPlans(manager, userId, reviewAttemptId);
    if (attempt.status === 'COMPLETED' && attempt.missionId) {
      await repo(manager, ReviewMission).update(
        { missionId: attempt.missionId, userId, status: Not('COMPLETED') },
        { status: 'COMPLETED', completedAt: attempt.completedAt },
      );
    }
    return withResult(false);
  });
}

/** 트랜잭션 안에서 같은 key의 요청을 한 번에 하나씩 처리한다 (트랜잭션 종료 시 자동 해제) */
async function lockKey(manager, key) {
  await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
}

const sendReviewStart = asyncHandler(async (req, res) => {
  const { attempt, resumed } = await startReviewAttempt(req.user.sub, req.params.missionId);
  return data(res, attempt, resumed ? 200 : 201);
});

async function upsertBookmark(userId, questionId, bookmarked) {
  return AppDataSource.transaction(async manager => {
    const question = await repo(manager, Question).findOne({ where: { questionId: id(questionId, 'questionId') }, relations: { concept: true } });
    if (!question || (bookmarked && !reviewQuestionAllowed(question))) throw AppError.notFound('문항을 찾을 수 없습니다.');
    const conceptCode = question.concept?.conceptCode;
    if (!conceptCode) throw AppError.unavailable('문항의 개념 정보가 없습니다.');
    let item = await reviewItems.findLocked(manager, userId, question.questionCode);
    if (bookmarked && !(await reviewItems.submissionHistory(manager, userId, [question.questionId])).has(question.questionId)) {
      throw AppError.forbidden('답안을 제출한 문항만 북마크할 수 있습니다.');
    }
    if (!item && !bookmarked) return { questionId: question.questionId, bookmarked: false, reviewItemId: null };
    if (!item) item = repo(manager, ReviewItem).create({ userId, questionCode: question.questionCode, latestQuestionId: question.questionId,
      conceptCode, firstReason: 'BOOKMARK', wrongCount: 0, isBookmarked: bookmarked, bookmarkedAt: bookmarked ? new Date() : null, unbookmarkedAt: bookmarked ? null : new Date() });
    else {
      if (bookmarked) {
        item.latestQuestionId = question.questionId;
        item.conceptCode = conceptCode;
        item.bookmarkedAt = new Date();
      }
      item.isBookmarked = bookmarked;
      item.unbookmarkedAt = bookmarked ? null : new Date();
    }
    await repo(manager, ReviewItem).save(item);
    return { questionId: question.questionId, bookmarked, reviewItemId: item.reviewItemId };
  });
}

function routes() {
  // Content tree and details
  router.get('/topics/tree', auth, validate(requestDto.empty), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const topics = await repo(manager, Topic).find({ where: { status: 'PUBLISHED' }, order: { topicNo: 'ASC' } });
    const stages = await repo(manager, Stage).find({ where: { status: 'PUBLISHED' }, order: { stageNo: 'ASC' } });
    return { items: topics.map(topic => ({ topicId: topic.topicId, topicCode: topic.topicCode, title: topic.title,
      description: topic.description, stages: stages.filter(stage => stage.topicId === topic.topicId).map(stage => ({ stageId: stage.stageId, stageNo: stage.stageNo, stageType: stage.stageType, title: stage.title })) })) };
  }))));
  router.get('/topics/:topicId', auth, validate(requestDto.topic), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const topic = await repo(manager, Topic).findOneBy({ topicId: req.params.topicId, status: 'PUBLISHED' });
    if (!topic) throw AppError.notFound('공개된 주제를 찾을 수 없습니다.');
    const stages = await repo(manager, Stage).find({ where: { topicId: topic.topicId, status: 'PUBLISHED' }, order: { stageNo: 'ASC' } });
    return { topicId: topic.topicId, topicCode: topic.topicCode, title: topic.title, description: topic.description, stages: stages.map(publicStage) };
  }))));
  router.post('/stages/:stageId/relearn', auth, validate(requestDto.pathOnly('stageId')), asyncHandler(async (req, res) => {
    const result = await quizContractService.relearn(req.user.sub, req.params.stageId);
    return data(res, result, result.resumed ? 200 : 201);
  }));
  router.get('/bosses/:bossId', auth, validate(requestDto.boss), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const stage = await repo(manager, Stage).findOne({ where: { stageId: req.params.bossId, stageType: 'BOSS', status: 'PUBLISHED', topic: { status: 'PUBLISHED' } } });
    if (!stage) throw AppError.notFound('공개된 Boss Stage를 찾을 수 없습니다.');
    return { ...publicStage(stage), maxQuestionCount: bossQuestionCount,
      initialMonsterHp: bossCombat.initialHp, requiredCorrectCount: bossCombat.minimumCorrectCount };
  }))));
  router.post('/bosses/:bossId/attempts', auth, validate(requestDto.bossStart), asyncHandler(async (req, res) => {
    const result = await quizContractService.bossStart(req.user.sub, req.params.bossId, req.body.mode);
    return data(res, result, result.resumed ? 200 : 201);
  }));
  router.get('/boss-attempts/:attemptId', auth, validate(quizSchema.attempt), asyncHandler(async (req, res) => data(res, await quizContractService.bossGet(req.user.sub, req.params.attemptId))));
  router.post('/boss-attempts/:attemptId/answers', auth, validate(quizSchema.newAnswer), asyncHandler(async (req, res) => data(res, await quizContractService.bossSubmit(req.user.sub, req.body.questionId, { ...req.body, attemptId: req.params.attemptId }), 201)));

  // Study plan aliases for the public API contract.
  router.post('/study-plans', auth, asyncHandler(async (req, res) => data(res, await planCreate(req.user.sub, req.body, req.get('Idempotency-Key')), 201)));
  router.patch('/study-plans/:planId', auth, asyncHandler(async (req, res) => data(res, await planUpdate(req.user.sub, req.params.planId, req.body))));
  router.delete('/study-plans/:planId', auth, asyncHandler(async (req, res) => data(res, await calendarService.remove(req.user.sub, id(req.params.planId, 'planId')))));

  // Progress and history aliases.
  router.get('/learning/progress/active', auth, validate(requestDto.empty), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const rows = await repo(manager, UserStageProgress).find({ where: { userId: req.user.sub, progressStatus: 'IN_PROGRESS' }, relations: { stage: true }, order: { startedAt: 'DESC' } });
    return { items: rows.map(row => progressResponseDto.item(row, row.stage)) };
  }))));
  router.put('/learning/progress/:stageId', auth, validate(progressRequestDto.parse), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const stageId = req.params.stageId; const position = req.body.contentPosition;
    const stage = await repo(manager, Stage).findOneBy({ stageId, status: 'PUBLISHED', topic: { status: 'PUBLISHED' } }); if (!stage) throw AppError.notFound('Stage를 찾을 수 없습니다.');
    if (stage.stageType === 'BOSS') throw AppError.validation('Boss Stage에는 학습 진도를 저장할 수 없습니다.');
    const progressRepo = repo(manager, UserStageProgress);
    const userId = req.user.sub;
    const now = new Date();
    await progressRepo.createQueryBuilder().insert().values({
      userId, stageId, progressStatus: 'IN_PROGRESS', startedAt: now, contentPosition: position, contentPositionUpdatedAt: now,
    }).orUpdate(['content_position', 'content_position_updated_at'], ['user_id', 'stage_id']).execute();
    const progress = await progressRepo.findOneByOrFail({ userId, stageId });
    return progressResponseDto.updated(progress);
  }))));
  // 앱이 쓰는 /learning/history/LEARNING/{recordId}와 같은 응답 (이력 DTO). 이 확장 경로는 정리 이슈에서 삭제 예정
  router.get('/learning/history/:historyId', auth, validate(requestDto.pathOnly('historyId')), asyncHandler(async (req, res) => data(res, await learningService.historyDetail(req.user.sub, 'LEARNING', req.params.historyId))));

  // Review list, mission and answer APIs.
  router.get('/reviews/items', auth, validate(requestDto.reviewItems), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const paging = page(req.query); let rows = await repo(manager, ReviewItem).find({
      where: { userId: req.user.sub, latestQuestion: { status: 'PUBLISHED', isReviewReserve: false } },
      relations: { latestQuestion: { concept: true } }, order: { firstRegisteredAt: 'DESC' },
    });
    if (req.query.source === 'BOOKMARK') rows = rows.filter(row => row.isBookmarked); if (req.query.source === 'WRONG') rows = rows.filter(row => row.wrongCount > 0);
    if (req.query.conceptId) rows = rows.filter(row => row.latestQuestion?.conceptId === req.query.conceptId);
    if (req.query.topicId) rows = rows.filter(row => row.latestQuestion?.concept?.topicId === req.query.topicId);
    const history = await reviewItems.submissionHistory(manager, req.user.sub, rows.map(row => row.latestQuestionId));
    rows = rows.filter(row => history.has(row.latestQuestionId));
    const total = rows.length;
    const pageRows = rows.slice(paging.skip, paging.skip + paging.size);
    const originals = await reviewItems.wrongOriginals(manager, req.user.sub, {
      questionCodes: pageRows.filter(row => row.wrongCount > 0).map(row => row.questionCode),
    });
    const items = await Promise.all(pageRows.map(row => reviewItemResponse(manager, row, originals.get(row.questionCode) ?? null)));
    return { items, page: paging.page, size: paging.size, total };
  }))));
  router.get('/reviews/due', auth, validate(requestDto.due), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const date = req.query.date;
    const today = seoulDatePlusDays(new Date(), 0);
    const transitionCutoff = date < today ? date : today;
    await repo(manager, ReviewMission).createQueryBuilder()
      .update()
      .set({ status: 'AVAILABLE' })
      .where('user_id = :userId', { userId: req.user.sub })
      .andWhere('status = :status', { status: 'SCHEDULED' })
      .andWhere('due_date <= :transitionCutoff', { transitionCutoff })
      .execute();
    const rows = await repo(manager, ReviewMission).find({ where: { userId: req.user.sub }, order: { dueDate: 'ASC' } });
    return { date, items: rows.filter(row => String(row.dueDate).slice(0, 10) <= date).map(publicMission) };
  }))));
  router.get('/reviews/missions/:missionId', auth, validate(requestDto.mission), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const row = await repo(manager, ReviewMission).findOneBy({ missionId: req.params.missionId, userId: req.user.sub }); if (!row) throw AppError.notFound('복습 임무를 찾을 수 없습니다.'); return publicMission(row);
  }))));
  router.post('/reviews/attempts', auth, validate(requestDto.empty), sendReviewStart);
  router.post('/reviews/items/:questionId/attempts', auth, validate(requestDto.question), asyncHandler(async (req, res) => {
    const { attempt, resumed } = await startSelectedReview(req.user.sub, req.params.questionId, 'SINGLE');
    return data(res, attempt, resumed ? 200 : 201);
  }));
  router.get('/reviews/items/:questionId/reserve', auth, validate(requestDto.question), asyncHandler(async (req, res) =>
    data(res, await selectedReviewOverview(req.user.sub, req.params.questionId))));
  router.post('/reviews/items/:questionId/reserve/attempts', auth, validate(requestDto.question), asyncHandler(async (req, res) => {
    const { attempt, resumed } = await startSelectedReview(req.user.sub, req.params.questionId, 'RESERVE');
    return data(res, attempt, resumed ? 200 : 201);
  }));
  router.post('/reviews/missions/:missionId/attempts', auth, validate(requestDto.mission), sendReviewStart);
  router.get('/review-attempts/:reviewAttemptId', auth, validate(requestDto.reviewAttempt), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const attempt = await repo(manager, ReviewAttempt).findOneBy({ reviewAttemptId: req.params.reviewAttemptId, userId: req.user.sub }); if (!attempt) throw AppError.notFound('복습 응시를 찾을 수 없습니다.'); return reviewAttemptResponse(manager, attempt);
  }))));
  router.post('/review-attempts/:reviewAttemptId/answers', auth, validate(reviewSubmitDto.parse), asyncHandler(async (req, res) => data(res, reviewResultDto.response(await answerReview(req.user.sub, req.params.reviewAttemptId, req.body)))));
  router.put('/questions/:questionId/bookmark', auth, validate(requestDto.question), asyncHandler(async (req, res) => data(res, bookmarkResponseDto.response(await upsertBookmark(req.user.sub, req.params.questionId, true)))));
  router.delete('/questions/:questionId/bookmark', auth, validate(requestDto.question), asyncHandler(async (req, res) => data(res, bookmarkResponseDto.response(await upsertBookmark(req.user.sub, req.params.questionId, false)))));

  // User profile, settings and economy.
  router.patch('/users/me', auth, validate(userUpdateDto.parse), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const user = await repo(manager, User).findOneBy({ userId: req.user.sub }); if (!user) throw AppError.notFound('사용자를 찾을 수 없습니다.');
    user.nickname = req.body.nickname; user.nicknameUpdatedAt = new Date(); await repo(manager, User).save(user); return userUpdateDto.response(user);
  }))));
  // 알림 설정 (공식): 아직 저장한 값이 없으면 기본 응답만 반환한다.
  router.get('/users/me/notification-settings', auth, validate(requestDto.empty), asyncHandler(async (req, res) => {
    const setting = await AppDataSource.getRepository(UserSetting).findOneBy({ userId: req.user.sub });
    return data(res, notificationSetting.response(setting, supportsScheduleReminder(AppDataSource), supportsReviewReady(AppDataSource)));
  }));
  // 보낸 필드만 바꾸고 나머지는 유지한다
  router.patch('/users/me/notification-settings', auth, validate(requestDto.notificationUpdate), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const supportsSchedule = supportsScheduleReminder(manager);
    if (!supportsSchedule && req.body.scheduleReminderEnabled !== undefined) {
      throw AppError.unavailable('학습 일정 알림을 아직 사용할 수 없습니다.');
    }
    const supportsReview = supportsReviewReady(manager);
    if (!supportsReview && req.body.reviewReadyEnabled !== undefined) {
      throw AppError.unavailable('새 문제 준비 알림을 아직 사용할 수 없습니다.');
    }
    return notificationSetting.response(await saveNotificationSettings(manager, req.user.sub, req.body), supportsSchedule, supportsReview);
  }))));
  // 호환 경로: 직업 최초 선택(PATCH /users/me/character-class)과 같은 동작. 정리 이슈에서 삭제 예정
  router.put('/users/me/character/class', auth, validate(userSchema.characterClass), asyncHandler(async (req, res) => data(res, await characterService.select(req.user.sub, req.body.classCode))));
  router.patch('/users/me/character/class', auth, validate(requestDto.classUpdate), asyncHandler(async (req, res) => data(res, classChangeResponseDto.response(await changeClass(req.user.sub, req.body.classCode)))));
  router.get('/inventory', auth, validate(requestDto.empty), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction('REPEATABLE READ', async manager => {
    const userId = req.user.sub;
    const owned = await repo(manager, UserCostume).find({ where: { userId }, relations: { costume: true } });
    const equipped = await findEquippedCostume(manager, userId);
    return {
      items: owned.map(row => ({ ...serializeCostume(row.costume, true, equipped?.itemId === row.itemId), acquireType: row.acquireType })),
      equipped: equipped ? [{ category: equipped.category, itemId: equipped.itemId }] : [],
    };
  }))));
  router.put('/inventory/:itemId/equip', auth, validate(equipCostumeRequestDto.parse), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const userId = req.user.sub;
    const itemId = req.params.itemId;
    // 기존 장착 행이 없어도 같은 사용자의 장착·구매 요청을 같은 사용자 행에서 직렬화한다.
    const jobs = jobRepository(manager);
    const user = await jobs.lockUser(userId);
    if (!user) throw AppError.notFound('사용자를 찾을 수 없습니다.');
    const owned = await repo(manager, UserCostume).findOne({ where: { userId, itemId }, relations: { costume: true } });
    if (!owned?.costume) throw AppError.forbidden('보유하지 않은 코스튬입니다.');

    if (owned.acquireType === CostumeAcquireType.Default && await repo(manager, CharacterClass).existsBy({ defaultItemId: itemId })) {
      throw AppError.conflict('직업 기본 모습은 현재 직업에서 선택해 주세요.');
    }
    const { category, classCode } = owned.costume;
    if (classCode) {
      const characterClass = await jobs.findActiveForSelection(classCode);
      if (!characterClass) throw AppError.conflict('이 코스튬과 연결된 직업을 현재 선택할 수 없습니다.');
      // 직업과 한벌옷을 같은 트랜잭션에서 저장합니다.
      await updateSelectedClass(manager, userId, characterClass.classId);
    }
    await equipCostume(manager, userId, category, itemId);
    return { category, itemId };
  }))));
  router.get('/shop/costumes', auth, validate(requestDto.shopList), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction('REPEATABLE READ', async manager => {
    const p = page(req.query);
    const userId = req.user.sub;
    const rows = await repo(manager, Costume).find({ where: { isOnSale: true }, order: { sortOrder: 'ASC', itemId: 'ASC' } });
    const owned = new Set((await repo(manager, UserCostume).findBy({ userId })).map(row => row.itemId));
    const equipped = await findEquippedCostume(manager, userId);
    return { items: rows.slice(p.skip, p.skip + p.size).map(row => serializeCostume(row, owned.has(row.itemId), equipped?.itemId === row.itemId)),
      page: p.page, size: p.size, total: rows.length };
  }))));
  router.get('/shop/costumes/:itemId', auth, validate(requestDto.item), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction('REPEATABLE READ', async manager => {
    const row = await repo(manager, Costume).findOneBy({ itemId: req.params.itemId, isOnSale: true });
    if (!row) throw AppError.notFound('판매 중인 코스튬을 찾을 수 없습니다.');
    const userId = req.user.sub;
    const owned = await repo(manager, UserCostume).findOneBy({ userId, itemId: row.itemId });
    const equipped = await findEquippedCostume(manager, userId);
    return serializeCostume(row, Boolean(owned), equipped?.itemId === row.itemId);
  }))));
  router.post('/shop/purchases', auth, validate(costumeRequestDto.parse), asyncHandler(async (req, res) => data(res, await purchase(req.user.sub, req.body), 201)));

  // Password reset, growth, reward ledger, home and statistics.
  router.post('/auth/password-reset/request', validate(requestDto.passwordResetRequest), asyncHandler(async (req, res) => data(res, await passwordReset.request(req.body.email))));
  router.post('/auth/password-reset/confirm', validate(requestDto.passwordResetConfirm), asyncHandler(async (req, res) => data(res, await passwordReset.confirm(req.body.resetToken, req.body.newPassword))));
  router.get('/growth/me', auth, validate(requestDto.empty), asyncHandler(async (req, res) => data(
    res,
    await AppDataSource.transaction(async manager => publicGrowth(
      await repo(manager, UserGrowth).findOneBy({ userId: req.user.sub }), req.user.sub,
    )),
  )));
  router.get('/users/me/reward-ledger', auth, validate(requestDto.rewardLedger), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const p = page(req.query);
    const [coins, exp] = await Promise.all([
      repo(manager, CoinLedger).find({ where: { userId: req.user.sub, transactionType: 'EARN', reason: 'STAGE_FIRST_CLEAR' }, order: { createdAt: 'DESC' } }),
      repo(manager, ExpLedger).find({ where: { userId: req.user.sub }, order: { createdAt: 'DESC' } }),
    ]);
    const items = [...coins.map(row => responseDto.rewardCoin(row)), ...exp.map(row => responseDto.rewardExp(row))].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return { items: items.slice(p.skip, p.skip + p.size), page: p.page, size: p.size, total: items.length };
  }))));
  router.get('/home/summary', auth, validate(requestDto.empty), asyncHandler(async (req, res) => data(res, await summary(req.user.sub))));
  router.get('/mypage/summary', auth, validate(requestDto.empty), asyncHandler(async (req, res) => data(res, await summary(req.user.sub))));
  router.get('/statistics/overall', auth, validate(requestDto.statisticsOverall), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const { from, to } = req.query;
    const bounds = [];
    if (from) bounds.push(MoreThanOrEqual(dayRange(from).start));
    if (to) bounds.push(LessThan(dayRange(to).end));
    const where = { userId: req.user.sub };
    if (bounds.length) where.startedAt = And(...bounds);
    return responseDto.statisticsOverall(await repo(manager, LearningAttempt).findBy(where));
  }))));
  router.get('/statistics/concepts', auth, validate(requestDto.statisticsConcepts), asyncHandler(async (req, res) => data(res, await AppDataSource.transaction(async manager => {
    const concepts = await repo(manager, Concept).find({ where: { status: 'PUBLISHED' }, order: { title: 'ASC' } });
    const submissions = await repo(manager, QuestionSubmission).find({ where: { attempt: { userId: req.user.sub } }, relations: { attempt: true, question: true } });
    return responseDto.conceptStatistics(concepts, submissions, req.query);
  }))));
  return router;
}

// 직업 선택과 코스튬 장착은 최초 선택 이력과 실제 직업 변경 시각을 같은 방식으로 관리합니다.
async function updateSelectedClass(manager, userId, classId) {
  const character = await repo(manager, UserCharacter).findOne({ where: { userId }, lock: { mode: 'pessimistic_write' } });
  if (!character) throw AppError.conflict('직업을 아직 선택하지 않았습니다. 직업 선택(PATCH /api/v1/users/me/character-class)을 먼저 진행하세요.');
  if (character.classId !== classId) {
    character.classId = classId;
    character.classChangedAt = new Date();
    await repo(manager, UserCharacter).save(character);
  }
}

// 직접 직업을 고르면 해당 직업의 기본 모습으로 돌아갑니다.
async function changeClass(userId, classCode) {
  return AppDataSource.transaction(async manager => {
    const jobs = jobRepository(manager);
    // 옷장 장착이나 최초 직업 선택과 같은 사용자 행을 먼저 잠근다.
    if (!await jobs.lockUser(userId)) throw AppError.notFound('사용자를 찾을 수 없습니다.');
    const classRow = await jobs.findActiveForSelection(classCode);
    if (!classRow) throw AppError.notFound('선택할 수 있는 직업을 찾을 수 없습니다.');
    await updateSelectedClass(manager, userId, classRow.classId);
    // 같은 직업을 다시 선택한 경우에도 그 직업의 기본 한벌옷을 장착한다.
    await jobs.grantDefaultCostume(userId, classRow.defaultItemId);
    await equipCostume(manager, userId, CostumeCategory.Outfit, classRow.defaultItemId);
    return { userId, classId: classRow.classId, classCode: classRow.classCode };
  });
}

async function purchase(userId, body) {
  const itemId = id(body?.itemId, 'itemId'); const requestId = string(body?.requestId, 'requestId', 100);
  return AppDataSource.transaction(async manager => {
    const user = await repo(manager, User).findOne({ where: { userId }, lock: { mode: 'pessimistic_write' } });
    if (!user) throw AppError.notFound('사용자를 찾을 수 없습니다.');
    // coin_ledger.request_id는 전체 사용자 기준 유니크라 사용자 구분 없이 조회하고, 다른 사용자의 동시 요청도 순서대로 처리
    await lockKey(manager, `purchase:${requestId}`);
    const existing = await repo(manager, CoinLedger).findOneBy({ requestId });
    if (existing) {
      if (existing.userId !== userId || existing.refId !== itemId) throw AppError.conflict('requestId가 다른 구매에 이미 사용되었습니다.');
      return { purchaseId: existing.coinLedgerId, itemId, duplicate: true, coinBalance: existing.balanceAfter };
    }
    const costume = await repo(manager, Costume).findOneBy({ itemId, isOnSale: true }); if (!costume || costume.priceCoin === null) throw AppError.notFound('판매 중인 코스튬을 찾을 수 없습니다.');
    if (await repo(manager, UserCostume).findOneBy({ userId, itemId })) throw AppError.conflict('이미 보유한 코스튬입니다.');
    const walletRepo = repo(manager, UserWallet); let wallet = await walletRepo.findOne({ where: { userId }, lock: { mode: 'pessimistic_write' } }); if (!wallet) wallet = await walletRepo.save(walletRepo.create({ userId }));
    if (wallet.coinBalance < costume.priceCoin) throw AppError.conflict('코인이 부족합니다.');
    const before = wallet.coinBalance; wallet.coinBalance -= costume.priceCoin; wallet.version += 1; await walletRepo.save(wallet);
    const ledger = await repo(manager, CoinLedger).save({ userId, transactionType: 'SPEND', reason: 'COSTUME_PURCHASE', amount: -costume.priceCoin, balanceBefore: before, balanceAfter: wallet.coinBalance, refType: 'COSTUME', refId: itemId, requestId });
    await repo(manager, UserCostume).save({ userId, itemId, acquireType: 'PURCHASE', coinLedgerId: ledger.coinLedgerId }); return { purchaseId: ledger.coinLedgerId, itemId, coinBalance: wallet.coinBalance };
  });
}

async function summary(userId) {
  return AppDataSource.transaction(async manager => {
    const [user, growth, wallet, progress] = await Promise.all([
      repo(manager, User).findOneBy({ userId }), repo(manager, UserGrowth).findOneBy({ userId }), repo(manager, UserWallet).findOneBy({ userId }),
      repo(manager, UserStageProgress).find({ where: { userId }, relations: { stage: true }, order: { startedAt: 'DESC' } }),
    ]);
    if (!user) throw AppError.notFound('사용자를 찾을 수 없습니다.');
    return { user: { userId: user.userId, nickname: user.nickname }, growth: publicGrowth(growth, userId),
      wallet: publicWallet(wallet, userId), activeStages: progress.filter(row => row.progressStatus === 'IN_PROGRESS').slice(0, 3).map(row => ({
        stageId: row.stageId, stage: row.stage ? publicStage(row.stage) : null, progressStatus: row.progressStatus,
        contentPosition: row.contentPosition, startedAt: row.startedAt,
      })), passedStageCount: progress.filter(row => row.progressStatus === 'PASSED').length };
  });
}

module.exports = routes();
