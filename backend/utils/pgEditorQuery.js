// Runs a Query Editor statement on PostgreSQL with a time limit.
//
// Without a limit one heavy query (for example SELECT * on a big table with no LIMIT) keeps one
// of the pool's few connections busy for minutes, and everyone else using that database then
// gets "timeout exceeded when trying to connect". statement_timeout makes PostgreSQL itself stop
// the query, so the connection always comes back.

const QUERY_TIMEOUT_SECONDS = Math.max(5, Number(process.env.QUERY_TIMEOUT_SECONDS) || 60);
const BACKGROUND_QUERY_TIMEOUT_SECONDS = Math.max(
  QUERY_TIMEOUT_SECONDS,
  Number(process.env.BACKGROUND_QUERY_TIMEOUT_SECONDS) || 300,
);
const getQueryTimeoutSeconds = (background = false) => (
  background ? BACKGROUND_QUERY_TIMEOUT_SECONDS : QUERY_TIMEOUT_SECONDS
);
const MAX_RESULT_ROWS = 1000;
const FETCH_RESULT_ROWS = MAX_RESULT_ROWS + 1;

const addDefaultRowLimit = (query) => {
  let depth = 0;
  let index = 0;
  let lastCodeIndex = -1;
  const topLevelWords = [];
  const semicolons = [];

  while (index < query.length) {
    const char = query[index];
    const next = query[index + 1];

    if (char === '-' && next === '-') {
      index += 2;
      while (index < query.length && query[index] !== '\n') index += 1;
      continue;
    }

    if (char === '/' && next === '*') {
      let commentDepth = 1;
      index += 2;
      while (index < query.length && commentDepth > 0) {
        if (query[index] === '/' && query[index + 1] === '*') {
          commentDepth += 1;
          index += 2;
        } else if (query[index] === '*' && query[index + 1] === '/') {
          commentDepth -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (char === "'" || char === '"') {
      const quote = char;
      lastCodeIndex = index;
      index += 1;
      while (index < query.length) {
        lastCodeIndex = index;
        if (query[index] === quote) {
          if (query[index + 1] === quote) {
            lastCodeIndex = index + 1;
            index += 2;
            continue;
          }
          index += 1;
          break;
        }
        if (query[index] === '\\' && query[index + 1]) {
          lastCodeIndex = index + 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }

    if (char === '$') {
      const delimiter = query.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/)?.[0];
      if (delimiter) {
        const closingIndex = query.indexOf(delimiter, index + delimiter.length);
        const endIndex = closingIndex === -1 ? query.length : closingIndex + delimiter.length;
        lastCodeIndex = endIndex - 1;
        index = endIndex;
        continue;
      }
    }

    if (char === '(') {
      depth += 1;
      lastCodeIndex = index;
      index += 1;
      continue;
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1);
      lastCodeIndex = index;
      index += 1;
      continue;
    }
    if (char === ';' && depth === 0) {
      semicolons.push(index);
      lastCodeIndex = index;
      index += 1;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }

    const word = query.slice(index).match(/^[A-Za-z_][A-Za-z0-9_$]*/)?.[0];
    if (word) {
      if (depth === 0) topLevelWords.push({ value: word.toUpperCase(), index });
      lastCodeIndex = index + word.length - 1;
      index += word.length;
      continue;
    }

    lastCodeIndex = index;
    index += 1;
  }

  const firstWord = topLevelWords[0]?.value;
  const isSelect = firstWord === 'SELECT'
    || (firstWord === 'WITH' && topLevelWords.some(({ value }) => value === 'SELECT'));
  const hasMultipleStatements = semicolons.length > 1
    || (semicolons.length === 1 && topLevelWords.some(({ index: wordIndex }) => wordIndex > semicolons[0]));
  const hasExistingLimit = topLevelWords.some(({ value }) => value === 'LIMIT' || value === 'FETCH');
  const hasUnsupportedClause = topLevelWords.some(({ value }) => value === 'INTO' || value === 'FOR');

  if (!isSelect || hasMultipleStatements || hasExistingLimit || hasUnsupportedClause || lastCodeIndex < 0) {
    return { query, limited: false };
  }

  const insertAt = semicolons[0] ?? lastCodeIndex + 1;
  return {
    query: `${query.slice(0, insertAt).trimEnd()} LIMIT ${FETCH_RESULT_ROWS}${query.slice(insertAt)}`,
    limited: true,
  };
};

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

const runPgEditorQueryDetailed = async (pool, query, { timeoutSeconds = QUERY_TIMEOUT_SECONDS, onCancel } = {}) => {
  const prepared = addDefaultRowLimit(query);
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
    const queryPromise = client.query(prepared.query);
    onCancel?.(() => cancelPgQuery(client));
    const result = await queryPromise;
    let results = toEditorResult(result);
    const truncated = prepared.limited && Array.isArray(results) && results.length > MAX_RESULT_ROWS;
    if (truncated) results = results.slice(0, MAX_RESULT_ROWS);
    return { results, truncated };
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

const runPgEditorQuery = async (pool, query, options) => {
  const { results } = await runPgEditorQueryDetailed(pool, query, options);
  return results;
};

module.exports = {
  addDefaultRowLimit,
  runPgEditorQuery,
  runPgEditorQueryDetailed,
  toEditorResult,
  poolState,
  QUERY_TIMEOUT_SECONDS,
  BACKGROUND_QUERY_TIMEOUT_SECONDS,
  getQueryTimeoutSeconds,
  MAX_RESULT_ROWS,
  cancelPgQuery,
};
