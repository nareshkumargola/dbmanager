const assert = require('node:assert/strict');
const test = require('node:test');
const {
  addDefaultRowLimit,
  getQueryTimeoutSeconds,
  runPgEditorQueryDetailed,
  MAX_RESULT_ROWS,
} = require('../utils/pgEditorQuery');

test('adds a default row cap to PostgreSQL SELECT and CTE queries', () => {
  assert.deepEqual(addDefaultRowLimit('SELECT * FROM users;'), {
    query: `SELECT * FROM users LIMIT ${MAX_RESULT_ROWS + 1};`,
    limited: true,
  });
  assert.deepEqual(addDefaultRowLimit('WITH recent AS (SELECT * FROM events) SELECT * FROM recent'), {
    query: `WITH recent AS (SELECT * FROM events) SELECT * FROM recent LIMIT ${MAX_RESULT_ROWS + 1}`,
    limited: true,
  });
});

test('preserves explicit limits and does not rewrite locking or multiple statements', () => {
  for (const query of [
    'SELECT * FROM users LIMIT 500',
    'SELECT * FROM users FOR UPDATE',
    'SELECT * FROM users; SELECT * FROM roles',
  ]) {
    assert.deepEqual(addDefaultRowLimit(query), { query, limited: false });
  }
});

test('uses the longer configured timeout for background PostgreSQL queries', async () => {
  const calls = [];
  const client = {
    async query(query) {
      calls.push(query);
      if (query.startsWith('SELECT')) return { rows: [{ id: 1 }], fields: [{ name: 'id' }], command: 'SELECT' };
      return {};
    },
    release() {},
  };
  const pool = { async connect() { return client; } };
  const timeoutSeconds = getQueryTimeoutSeconds(true);

  assert.ok(timeoutSeconds >= getQueryTimeoutSeconds(false));
  await runPgEditorQueryDetailed(pool, 'SELECT 1', { timeoutSeconds });
  assert.ok(calls.includes(`SET statement_timeout = ${timeoutSeconds * 1000}`));
});

test('returns only the configured rows and reports truncation', async () => {
  const rows = Array.from({ length: MAX_RESULT_ROWS + 1 }, (_, id) => ({ id }));
  const calls = [];
  const client = {
    async query(query) {
      calls.push(query);
      if (query.startsWith('SELECT')) {
        return { rows, fields: [{ name: 'id' }], command: 'SELECT' };
      }
      return {};
    },
    release(error) {
      assert.equal(error, undefined);
    },
  };
  const pool = {
    totalCount: 1,
    idleCount: 0,
    waitingCount: 0,
    options: { max: 1 },
    async connect() { return client; },
  };

  const result = await runPgEditorQueryDetailed(pool, 'SELECT * FROM users');

  assert.equal(result.results.length, MAX_RESULT_ROWS);
  assert.equal(result.truncated, true);
  assert.ok(calls.includes(`SELECT * FROM users LIMIT ${MAX_RESULT_ROWS + 1}`));
  assert.ok(calls.includes('RESET statement_timeout'));
});
