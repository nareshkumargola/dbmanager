const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const {
  registerQueryExecution,
  cancelQueryExecution,
} = require('../utils/queryExecutionRegistry');

test('only the owning user can cancel an active query, and completion removes it', async () => {
  const queryExecutionId = randomUUID();
  const execution = registerQueryExecution(queryExecutionId, 'user-1', 'connection-1');
  let cancelCount = 0;
  execution.setCancel(async () => { cancelCount += 1; });

  assert.equal(await cancelQueryExecution(queryExecutionId, 'user-2', 'connection-1'), false);
  assert.equal(await cancelQueryExecution(queryExecutionId, 'user-1', 'connection-2'), false);
  assert.equal(await cancelQueryExecution(queryExecutionId, 'user-1', 'connection-1'), true);
  assert.equal(cancelCount, 1);

  execution.finish();
  assert.equal(await cancelQueryExecution(queryExecutionId, 'user-1', 'connection-1'), false);
});
