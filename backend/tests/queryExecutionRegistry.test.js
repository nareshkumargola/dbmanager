const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { registerQueryExecution, cancelQueryExecution } = require('../utils/queryExecutionRegistry');
const { cancelQueryExecution: cancelQueryExecutionHandler } = require('../controllers/queryJobController');

test('only the owning user can cancel an active query execution', async () => {
  const executionId = randomUUID();
  let cancelled = false;
  const execution = registerQueryExecution(executionId, 'user-1', 'connection-1');
  execution.setCancel(async () => {
    cancelled = true;
    return true;
  });

  try {
    assert.equal(await cancelQueryExecution(executionId, 'user-2', 'connection-1'), false);
    assert.equal(await cancelQueryExecution(executionId, 'user-1', 'connection-2'), false);
    assert.equal(cancelled, false);
    assert.equal(await cancelQueryExecution(executionId, 'user-1', 'connection-1'), true);
    assert.equal(cancelled, true);
  } finally {
    execution.finish();
  }

  assert.equal(await cancelQueryExecution(executionId, 'user-1'), false);
});

test('cancel endpoint invokes the active query cancellation handler', async () => {
  const executionId = randomUUID();
  let cancelled = false;
  const execution = registerQueryExecution(executionId, 'user-1', 'connection-1');
  execution.setCancel(async () => {
    cancelled = true;
    return true;
  });
  const response = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };

  try {
    await cancelQueryExecutionHandler({
      params: { executionId },
      user: { id: 'user-1' },
    }, response);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.body, { cancelled: true });
    assert.equal(cancelled, true);
  } finally {
    execution.finish();
  }
});
