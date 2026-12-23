const assert = require('node:assert/strict');
const test = require('node:test');
const { parseMongoSqlWhere } = require('../utils/mongoSqlWhere');

test('parses equality, comparison, and logical WHERE conditions', () => {
  assert.deepEqual(
    parseMongoSqlWhere("status = 'active' AND age >= 18 OR verified = true"),
    {
      $or: [
        { $and: [{ status: 'active' }, { age: { $gte: 18 } }] },
        { verified: true },
      ],
    },
  );
});

test('supports IN, LIKE, null checks, and JSON filters', () => {
  assert.deepEqual(parseMongoSqlWhere("role IN ('admin', 'operator')"), {
    role: { $in: ['admin', 'operator'] },
  });
  assert.deepEqual(parseMongoSqlWhere("email LIKE '%@example.com'"), {
    email: { $regex: '^.*@example\\.com$', $options: 'i' },
  });
  assert.deepEqual(parseMongoSqlWhere('deleted_at IS NULL'), { deleted_at: null });
  assert.deepEqual(parseMongoSqlWhere('{"age":{"$gt":18}}'), { age: { $gt: 18 } });
});

test('rejects malformed or unsupported conditions instead of dropping the filter', () => {
  assert.throws(() => parseMongoSqlWhere('status ='), /Expected a value/);
  assert.throws(() => parseMongoSqlWhere('status = 1; DELETE FROM users'), /Unsupported|Expected/);
  assert.throws(() => parseMongoSqlWhere('status = 1; --comment'), /Unsupported/);
});
