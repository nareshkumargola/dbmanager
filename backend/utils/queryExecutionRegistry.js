const executions = new Map();
const EXECUTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const registerQueryExecution = (executionId, userId, connectionId) => {
  if (!executionId) return null;
  if (typeof executionId !== 'string' || !EXECUTION_ID_PATTERN.test(executionId)) {
    throw new Error('Invalid query execution ID.');
  }
  if (executions.has(executionId)) {
    throw new Error('Query execution ID is already in use.');
  }

  const entry = {
    userId: String(userId),
    connectionId: connectionId ? String(connectionId) : null,
    cancel: null,
  };
  executions.set(executionId, entry);

  return {
    setCancel: (cancel) => { entry.cancel = cancel; },
    finish: () => {
      if (executions.get(executionId) === entry) executions.delete(executionId);
    },
  };
};

const cancelQueryExecution = async (executionId, userId, connectionId = null) => {
  const entry = executions.get(executionId);
  if (
    !entry ||
    entry.userId !== String(userId) ||
    (connectionId && entry.connectionId !== String(connectionId)) ||
    !entry.cancel
  ) {
    return false;
  }

  const cancelled = await entry.cancel();
  return cancelled !== false;
};

module.exports = { registerQueryExecution, cancelQueryExecution };
