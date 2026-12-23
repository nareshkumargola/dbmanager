// Runs a Query Editor statement on PostgreSQL with a time limit.
//
// Without a limit one heavy query (for example SELECT * on a big table with no LIMIT) keeps one
// of the pool's few connections busy for minutes, and everyone else using that database then
// gets "timeout exceeded when trying to connect". statement_timeout makes PostgreSQL itself stop
// the query, so the connection always comes back.

const QUERY_TIMEOUT_SECONDS = Math.max(5, Number(process.env.QUERY_TIMEOUT_SECONDS) || 900);

// How full the pool was, so the error can say "busy" instead of "server unreachable"
const poolState = (pool) => ({
  total: pool.totalCount,
  idle: pool.idleCount,
  waiting: pool.waitingCount,
  max: pool.options?.max,
});

// Several statements return several results: show the last one that has columns.
// INSERT / UPDATE / DELETE / MERGE report how many rows they changed.
const toEditorResult = (result) => {
  const all = Array.isArray(result) ? result : [result];
  const withColumns = [...all].reverse().find((r) => r && Array.isArray(r.fields) && r.fields.length > 0);
  if (withColumns) return withColumns.rows;
  const last = all[all.length - 1];
  if (last && ['INSERT', 'UPDATE', 'DELETE', 'MERGE'].includes(last.command)) {
    return { affectedRows: last.rowCount ?? 0 };
  }
  return last?.rows || [];
};

const cancelPgQuery = (client) => {
  const activeQuery = client.activeQuery;
  if (!activeQuery) return false;
  client.cancel(client, activeQuery);
  return true;
};

const runPgEditorQuery = async (pool, query, { timeoutSeconds = QUERY_TIMEOUT_SECONDS, onCancel } = {}) => {
  let client;
  try {
    client = await pool.connect();
  } catch (err) {
    err.stage = 'connect';
    err.poolState = poolState(pool);
    throw err;
  }

  let broken;
  try {
    await client.query(`SET statement_timeout = ${Math.round(timeoutSeconds * 1000)}`);
    const queryPromise = client.query(query);
    onCancel?.(() => cancelPgQuery(client));
    const result = await queryPromise;
    return toEditorResult(result);
  } catch (err) {
    err.timeoutSeconds = timeoutSeconds;
    throw err;
  } finally {
    // An open, failed transaction refuses RESET; then the connection is thrown away, not reused
    try {
      await client.query('RESET statement_timeout');
    } catch (resetErr) {
      broken = resetErr;
    }
    client.release(broken);
  }
};

module.exports = { runPgEditorQuery, toEditorResult, poolState, QUERY_TIMEOUT_SECONDS, cancelPgQuery };
