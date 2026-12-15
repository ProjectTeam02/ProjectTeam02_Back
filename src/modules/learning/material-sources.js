/**
 * 문항과 튜터에서 공통으로 쓰는 열람용 메타데이터다.
 * 문서 본문·검색 청크를 조회하지 않고, 한 응답에 필요한 ID만 한 번에 읽는다.
 */
async function materialCatalog(manager, documentIds) {
  const ids = [...new Set(documentIds.filter(id => typeof id === 'string' && id.trim()))];
  if (!ids.length) return new Map();
  const rows = await manager.query(
    `SELECT document_id, version, title, review_status, license_review_status
       FROM ai.rag_documents
      WHERE document_id = ANY($1::varchar[])`, [ids],
  );
  return new Map(rows.map(row => [row.document_id, row]));
}

function readable(row) {
  return !!row?.version?.trim() && row.review_status?.toLowerCase() === 'approved'
    && row.license_review_status?.toUpperCase() === 'APPROVED';
}

// 승인된 정리본의 버전만 공개한다. 이전 대화의 문서 버전을 현재 버전으로 덮어쓰지 않는다.
function tutorSources(sources, catalog) {
  return sources.map(source => {
    const row = catalog.get(source.documentId);
    const matched = readable(row) && source.documentVersion === row.version;
    return { ...source, documentVersion: matched ? row.version : null };
  });
}

// 제출한 문항의 근거만 사용한다. 개념 전체나 다음 문제의 출처로 대체하지 않는다.
async function questionSources(manager, questions) {
  const catalog = await materialCatalog(manager, questions.flatMap(q => q?.sourceDocumentIds ?? []));
  return question => {
    const sources = [];
    for (const documentId of new Set(question?.sourceDocumentIds ?? [])) {
      const row = catalog.get(documentId);
      if (readable(row)) sources.push({ documentId, documentVersion: row.version, title: row.title });
    }
    // 앱이 작성 코드와 버전으로 해당 문항에서 검수된 강조 위치를 찾는다.
    return sources.length
      ? { sources, questionCode: question.questionCode, questionVersion: question.version }
      : { sources };
  };
}

async function gradedReferences(manager, question) {
  const references = await questionSources(manager, [question]);
  return references(question);
}

module.exports = { materialCatalog, tutorSources, questionSources, gradedReferences };
