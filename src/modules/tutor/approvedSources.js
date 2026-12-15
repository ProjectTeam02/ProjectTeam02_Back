/**
 * Verify that all AI Tutor citation documents exist and have been content-approved.
 * License approval is also required to publish the readable document version.
 */
const AppError = require('../../common/errors/AppError');
const { materialCatalog, tutorSources } = require('../learning/material-sources');

async function assertApprovedTutorSources(manager, sources) {
  if (!sources?.length) return [];

  const documentIds = [...new Set(sources.map((source) => source.documentId))];
  const catalog = await materialCatalog(manager, documentIds);
  if (documentIds.some(id => catalog.get(id)?.review_status?.toLowerCase() !== 'approved')) {
    throw AppError.unavailable('AI 답변의 출처 문서를 검증할 수 없습니다. 잠시 후 다시 시도해 주세요.');
  }
  // 답변 저장 정책은 그대로 두고 앱 열람 버전에만 이용 승인까지 적용한다.
  return tutorSources(sources, catalog);
}

module.exports = { assertApprovedTutorSources };
