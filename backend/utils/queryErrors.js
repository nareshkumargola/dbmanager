// Turns a database error from the Query Editor into plain words: why it happened (reason)
// and what to do about it (hint). The original database message is still shown as well.

const STATEMENT_WORDS = new Set(['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'EXPLAIN', 'SHOW', 'CALL', 'DO', 'VALUES', 'TABLE']);
const ENGINE = { postgresql: 'PostgreSQL', mysql: 'MySQL', mongodb: 'MongoDB', oracle: 'Oracle' };

// 1-based character position in the query -> line and column
const lineAndColumn = (query, position) => {
  const before = query.slice(0, Math.max(0, position - 1));
  const lines = before.split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
};

// "near X" where X starts a new statement and the text before it has no ";" means a missing ";"
const missingSemicolonHint = (query, index) => {
  const word = (query.slice(index).match(/^[A-Za-z_]+/) || [''])[0].toUpperCase();
  if (!STATEMENT_WORDS.has(word)) return null;
  const before = query.slice(0, index).replace(/\s+$/, '');
  if (!before || /[;(]$/.test(before) || /\b(UNION|INTERSECT|EXCEPT|ALL|AS|THEN|ELSE|EXISTS|IN)$/i.test(before)) return null;
  const prevLine = before.split('\n').length;
  const { line } = lineAndColumn(query, index + 1);
  return line > prevLine
    ? `Line ${prevLine} does not end with ";", so the database read the next line as part of the same query. Add ";" at the end of line ${prevLine}, or select just one query and use Run Selection.`
    : `There is no ";" before "${word.toLowerCase()}", so two queries were read as one. Put ";" between them, or select just one query and use Run Selection.`;
};

const connectReason = (err, ctx) => {
  const where = ctx.host ? `${ctx.host}${ctx.port ? `:${ctx.port}` : ''}` : 'the database server';
  const pool = err.poolState;
  const engine = ENGINE[ctx.type] || 'database';
  if (pool && pool.max && pool.total >= pool.max && pool.idle === 0) {
    return {
      reason: `The app's connections to this database are all busy: ${pool.total} of ${pool.max} are running other queries (yours or other people's)${pool.waiting ? `, and ${pool.waiting} more ${pool.waiting === 1 ? 'request is' : 'requests are'} waiting` : ''}. None became free within ${ctx.connectSeconds || 10} seconds.`,
      hint: 'Wait a few seconds and run it again. Queries on big tables without LIMIT or WHERE keep connections busy for a long time; each query now stops after the editor time limit.',
    };
  }
  return {
    reason: `The ${engine} server at ${where} did not answer within ${ctx.connectSeconds || 10} seconds.`,
    hint: 'The server may be down, very busy, or blocked by the network, VPN or firewall. Try again in a moment; if it keeps happening, ask your DBA to check the server and the network.',
  };
};

const describeQueryError = (err, ctx = {}) => {
  const message = String(err?.message || '');
  const code = err?.code;
  const query = ctx.query || '';
  const where = ctx.host ? `${ctx.host}${ctx.port ? `:${ctx.port}` : ''}` : 'the database server';

  // ── Through a DMS Agent ──
  if (code === 'AGENT_OFFLINE') {
    return {
      reason: message,
      hint: "Start the agent on the client's server (service 'allatone-agent' on Linux, task 'AllatoneAgent' on Windows) and check that server can reach the DMS. Admins see its status under Agents.",
    };
  }
  if (code === 'AGENT_TARGET_FAILED') {
    return {
      reason: message,
      hint: "Check the host and port as seen from the agent's server, that the database is running, and that the address is in the agent's allow-list.",
    };
  }

  // ── Could not get a connection ──
  if (/timeout exceeded when trying to connect|Connection terminated due to connection timeout/i.test(message)
    || ['ETIMEDOUT', 'ESOCKETTIMEDOUT'].includes(code)) {
    return connectReason(err, ctx);
  }
  if (code === 'ECONNREFUSED') {
    return { reason: `Nothing is accepting connections at ${where}.`, hint: 'The database service may be stopped, or the host or port in the connection is wrong.' };
  }
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) {
    return { reason: `The host name "${ctx.host || ''}" could not be found.`, hint: 'Check the host in the connection settings, or the DNS / VPN on the server running this app.' };
  }
  if (['EHOSTUNREACH', 'ENETUNREACH'].includes(code)) {
    return { reason: `The network has no route to ${where}.`, hint: 'The server running this app cannot reach that network. Check the VPN, firewall or security group.' };
  }
  if (code === 'ECONNRESET' || /Connection terminated unexpectedly|PROTOCOL_CONNECTION_LOST|server closed the connection/i.test(message)) {
    return { reason: 'The database server closed the connection while the query was running.', hint: 'The server may have restarted, or a network device dropped the connection. Run it again.' };
  }

  // ── PostgreSQL ──
  if (code === '57014') {
    if (/statement timeout/i.test(message)) {
      const seconds = err.timeoutSeconds || 60;
      return {
        reason: `The query was stopped after ${seconds} seconds, the time limit for queries in the editor.`,
        hint: 'Make it lighter: add a WHERE filter or LIMIT, or select fewer columns. A long query holds a shared connection that other people need.',
      };
    }
    return { reason: 'The query was cancelled before it finished.', hint: 'Someone (or the server) cancelled it. Run it again if you still need it.' };
  }
  if (code === '42601') {
    const position = Number(err.position);
    if (position > 0 && query) {
      const { line, column } = lineAndColumn(query, position);
      const near = (message.match(/at or near "([^"]*)"/) || [])[1];
      return {
        reason: `Syntax error${near ? ` near "${near}"` : ''} on line ${line}, column ${column}.`,
        hint: missingSemicolonHint(query, position - 1) || `Check the SQL around line ${line}: a missing comma, quote, bracket or keyword is the usual cause.`,
      };
    }
    return { reason: 'The SQL is not valid PostgreSQL syntax.', hint: 'Check for a missing comma, quote, bracket or ";".' };
  }
  if (code === '42883') {
    if (/boolean ~~\*? /i.test(message)) {
      return {
        reason: 'LIKE / ILIKE was used on a true/false (boolean) column, and that only works on text.',
        hint: 'Compare it directly instead, for example: WHERE panstatus = true (or = false).',
      };
    }
    return { reason: 'The values being compared or the function arguments have types that do not match.', hint: 'Add a cast, for example column::text, or compare with a value of the same type.' };
  }
  if (code === '22P02') {
    return { reason: 'A value does not fit the column type (for example text where a number or true/false is expected).', hint: 'Check the values in WHERE and VALUES, and their quotes.' };
  }
  if (code === '42501') {
    return { reason: 'The database user saved in this connection is not allowed to do this.', hint: 'Ask your DBA to GRANT the needed permission on that table or schema to this user.' };
  }
  if (code === '25006') {
    return { reason: 'This database is read-only (often a standby / replica server), so it cannot change data.', hint: 'Run changes on the primary server instead.' };
  }
  if (code === '53300') {
    return { reason: 'The PostgreSQL server has reached its connection limit (max_connections).', hint: 'Too many apps or people are connected. Close unused sessions, or ask your DBA to raise the limit.' };
  }
  if (code === '57P03') {
    return { reason: 'The PostgreSQL server is starting up or shutting down and is not taking queries yet.', hint: 'Wait a minute and try again.' };
  }
  if (['28P01', '28000'].includes(code)) {
    return { reason: 'The database refused the user name or password saved in this connection.', hint: 'Ask an admin to update the connection with the right credentials.' };
  }
  if (code === '3D000') {
    return { reason: 'That database does not exist on this server.', hint: 'Pick another database from the list, or check its exact name.' };
  }
  if (code === '42P01') {
    return { reason: 'No table or view with that name was found in this database.', hint: 'Check the name and schema, and that the right database is selected.' };
  }
  if (code === '42703') {
    return { reason: 'A column with that name does not exist in the table.', hint: 'Check the column name; names with capital letters need "double quotes" in PostgreSQL.' };
  }

  // ── MySQL ──
  if (err instanceof RangeError || /out of range|ERR_OUT_OF_RANGE|ERR_BUFFER_OUT_OF_BOUNDS/i.test(message)) {
    return {
      reason: 'The MySQL server returned a packet that is too large or malformed.',
      hint: 'Reduce the result size by selecting fewer columns or adding a WHERE or LIMIT clause. If the error persists, update and restart the Allatone DMS Agent on the client server, and check for unusually large TEXT/BLOB values.',
    };
  }
  if (code === 'ER_PARSE_ERROR' || err?.errno === 1064) {
    const m = message.match(/near '([\s\S]*?)' at line (\d+)/);
    if (m && query) {
      const nearText = m[1];
      const index = nearText ? query.indexOf(nearText) : -1;
      return {
        reason: `Syntax error near "${nearText.split('\n')[0].slice(0, 40)}" on line ${m[2]}.`,
        hint: (index >= 0 && missingSemicolonHint(query, index)) || `Check the SQL around line ${m[2]}: a missing comma, quote, bracket or keyword is the usual cause.`,
      };
    }
    return { reason: 'The SQL is not valid MySQL syntax.', hint: 'Check for a missing comma, quote, bracket or ";".' };
  }
  if (code === 'ER_QUERY_TIMEOUT' || err?.errno === 3024) {
    return { reason: 'The query was stopped because it ran longer than the time limit.', hint: 'Add a WHERE filter or LIMIT to make it lighter.' };
  }
  if (code === 'ER_CON_COUNT_ERROR') {
    return { reason: 'The MySQL server has reached its connection limit (max_connections).', hint: 'Close unused sessions, or ask your DBA to raise the limit.' };
  }
  if (code === 'ER_ACCESS_DENIED_ERROR') {
    return { reason: 'The database refused the user name or password saved in this connection.', hint: 'Ask an admin to update the connection with the right credentials.' };
  }
  if (['ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_SPECIFIC_ACCESS_DENIED_ERROR'].includes(code)) {
    return { reason: 'The database user saved in this connection is not allowed to do this.', hint: 'Ask your DBA to GRANT the needed permission to this user.' };
  }
  if (code === 'ER_BAD_DB_ERROR') {
    return { reason: 'That database does not exist on this server.', hint: 'Pick another database from the list, or check its exact name.' };
  }
  if (code === 'ER_NO_SUCH_TABLE') {
    return { reason: 'No table with that name was found in this database.', hint: 'Check the name, and that the right database is selected.' };
  }
  if (code === 'ER_BAD_FIELD_ERROR') {
    return { reason: 'A column with that name does not exist in the table.', hint: 'Check the column name and spelling.' };
  }

  return { reason: null, hint: null };
};

module.exports = { describeQueryError, lineAndColumn };
