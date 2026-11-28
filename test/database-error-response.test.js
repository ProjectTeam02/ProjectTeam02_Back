const assert = require('node:assert/strict');
const test = require('node:test');
const { QueryFailedError } = require('typeorm');
const errors = require('../src/common/middleware/error.middleware');
const AppError = require('../src/common/errors/AppError');

function response(error) {
  const res = {
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; },
  };
  errors(error, {}, res);
  return { status: res.statusCode, body: res.body };
}

test('transient database failures keep 503 and unhandled integrity failures are internal', t => {
  const log = t.mock.method(console, 'error', () => {});
  for (const code of ['23502', '23503', '23505', '23514']) {
    const error = new QueryFailedError('secret SQL query', ['private-parameter'], Object.assign(new Error('private detail'), { code }));
    assert.deepEqual(response(error), { status: 500, body: {
      success: false, message: 'Internal server error', code: 'INTERNAL_ERROR',
    } });
  }
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(call => call.arguments)), /private|secret/);
  for (const code of ['ECONNREFUSED', '08006', '57P01', '57P03']) {
    assert.equal(response(Object.assign(new Error('internal'), { code })).status, 503);
  }
  for (const code of ['55P03', '40001']) {
    assert.equal(response(new QueryFailedError('sql', [], Object.assign(new Error('internal'), { code }))).status, 503);
  }
  assert.equal(response(AppError.validation('known user input')).status, 422);
  assert.equal(response(AppError.conflict('known unique collision')).status, 409);
});
