const reviewGeneratedQuestions = require('../src/modules/questions/learner-generation-review.service');
const dataSource = require('@leren/database/dist/migration-data-source').default;

async function main() {
  const [requestId, reviewerId, decision, comment, extra] = process.argv.slice(2);
  if (!requestId || !reviewerId || !decision || !comment || extra !== undefined) {
    console.error('사용법: node scripts/review-learner-generated-questions.js <requestId> <reviewerUserId> <APPROVE|REJECT> "<검수 의견>"');
    process.exitCode = 2;
    return;
  }
  await dataSource.initialize();
  try {
    console.log(JSON.stringify(await reviewGeneratedQuestions(dataSource, { requestId, reviewerId, decision, comment })));
  } finally {
    await dataSource.destroy();
  }
}

main().catch(error => {
  console.error(error.statusCode ? error.message : '검수 작업에 실패했습니다. DB 연결 설정과 권한을 확인하세요.');
  process.exitCode = 1;
});
