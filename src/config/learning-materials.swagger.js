/** 제출된 문항의 참고 자료다. 학습 자료 버전과 문항 버전은 서로 다르다. */
const sources = {
  type: 'array',
  description: '내용과 이용 승인을 모두 받은 문서의 현재 버전. 미제출이거나 연결된 공개 자료가 없으면 빈 배열',
  items: {
    type: 'object', required: ['documentId', 'documentVersion', 'title'],
    properties: {
      documentId: { type: 'string' },
      documentVersion: { type: 'string', description: '앱의 정리 자료와 일치해야 열람 가능한 버전 문자열' },
      title: { type: 'string' },
    },
  },
};

const referenceFields = {
  sources,
  questionCode: { type: 'string', description: '공개 자료가 있을 때만 제공하는 출제 코드' },
  questionVersion: { type: 'integer', description: '해당 제출 문항의 버전. 출제 코드와 함께 앱의 검수 구간을 찾는다.' },
};

module.exports = { sources, referenceFields };
