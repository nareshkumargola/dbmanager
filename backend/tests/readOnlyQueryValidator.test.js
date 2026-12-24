const test = require('node:test');
const assert = require('node:assert/strict');

const { validateQueryPermissions, getEffectiveAccessMode } = require('../utils/readOnlyQueryValidator');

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

test('allows stored procedure calls only when the effective database access is readwrite', () => {
  const query = 'CALL refresh_stock_report()';
  const allowedConnections = [{
    connectionId: 'connection-1',
    databaseModes: { stock: 'read' },
  }];
  const user = { id: 'user-1', role: 'readwrite', accessMode: 'readwrite', allowedConnections };

  assert.equal(getEffectiveAccessMode(user, 'stock', 'connection-1', 'readwrite'), 'read');
  assert.equal(validateQueryPermissions(query, user, 'mysql', 'stock', 'connection-1', 'readwrite').isAllowed, false);
  assert.equal(validateQueryPermissions(query, user, 'mysql', 'other', 'connection-1', 'readwrite').isAllowed, true);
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

test('allows PostgreSQL EXPLAIN ANALYZE options only for read statements', () => {
  const allowed = validateQueryPermissions(
    'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT * FROM orders',
    readUser,
    'postgresql',
    'app',
    null,
    'read'
  );
  const rejectedWrite = validateQueryPermissions(
    'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) DELETE FROM orders',
    readUser,
    'postgresql',
    'app',
    null,
    'read'
  );
  const rejectedCteWrite = validateQueryPermissions(
    'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) WITH removed AS (DELETE FROM orders RETURNING *) SELECT * FROM removed',
    readUser,
    'postgresql',
    'app',
    null,
    'read'
  );

  assert.equal(allowed.isAllowed, true);
  assert.equal(rejectedWrite.isAllowed, false);
  assert.equal(rejectedCteWrite.isAllowed, false);
});
