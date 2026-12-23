const test = require('node:test');
const assert = require('node:assert/strict');

const { validateQueryPermissions } = require('../utils/readOnlyQueryValidator');

const readUser = { id: 'user-1', role: 'user' };

test('allows read-only CTE queries', () => {
  const result = validateQueryPermissions(
    'WITH recent AS (SELECT * FROM orders WHERE id > 10) SELECT * FROM recent',
    readUser,
    'mysql',
    'app',
    null,
    'read'
  );

  assert.equal(result.isAllowed, true);
});

test('rejects DML hidden inside a WITH clause', () => {
  const result = validateQueryPermissions(
    'WITH recent AS (DELETE FROM orders WHERE id = 1) SELECT * FROM recent',
    readUser,
    'mysql',
    'app',
    null,
    'read'
  );

  assert.equal(result.isAllowed, false);
  assert.match(result.error, /Read User/);
});

test('ignores semicolons wrapped inside quoted strings', () => {
  const result = validateQueryPermissions(
    "SELECT 'drop; table' AS label FROM orders WHERE id = 1",
    readUser,
    'mysql',
    'app',
    null,
    'read'
  );

  assert.equal(result.isAllowed, true);
});

test('blocks multi-statement SQL with a trailing write query', () => {
  const result = validateQueryPermissions(
    "SELECT 1; DELETE FROM orders WHERE id = 1",
    readUser,
    'mysql',
    'app',
    null,
    'read'
  );

  assert.equal(result.isAllowed, false);
});

test('rejects read queries that write results or acquire row locks', () => {
  for (const query of [
    'SELECT * INTO new_table FROM orders',
    'SELECT * FROM orders INTO OUTFILE \'/tmp/orders.csv\'',
    'SELECT * FROM orders FOR UPDATE',
    'SELECT * FROM orders LOCK IN SHARE MODE',
  ]) {
    const result = validateQueryPermissions(query, readUser, 'mysql', 'app', null, 'read');
    assert.equal(result.isAllowed, false, query);
  }
});

test('allows Oracle EXPLAIN PLAN only for read statements', () => {
  const allowed = validateQueryPermissions(
    'EXPLAIN PLAN FOR SELECT * FROM orders',
    readUser,
    'oracle',
    'app',
    null,
    'read'
  );
  const rejected = validateQueryPermissions(
    'EXPLAIN PLAN FOR DELETE FROM orders',
    readUser,
    'oracle',
    'app',
    null,
    'read'
  );

  assert.equal(allowed.isAllowed, true);
  assert.equal(rejected.isAllowed, false);
});
