// MySQL / MariaDB: reads the binary log with SHOW BINLOG EVENTS.
// Row-based logs name the table and the operation but not the row values; with
// binlog_rows_query_log_events = ON the original SQL of each change is in the log too.
const { classifySql, sqlTarget, shorten, formatBytes, formatDuration, ratePerMinute } = require('./common');

const BATCH = 500;
const ROW_EVENT = /^(Write|Update|Delete|Partial_update)_rows(_v1)?$/;
const ROW_OPERATION = { Write: 'INSERT', Update: 'UPDATE', Partial_update: 'UPDATE', Delete: 'DELETE' };
const ROW_VERB = { INSERT: 'Rows inserted into', UPDATE: 'Rows updated in', DELETE: 'Rows deleted from' };
const readGrant = (user) => `GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO '${String(user || 'your_user').replace(/'/g, "''")}'@'%';`;

const query = async (conn, sql, params) => {
  const [rows] = await conn.query(sql, params);
  return rows;
};

const isAccessError = (err) => err && (err.errno === 1227 || err.errno === 1045 || err.errno === 1142 || /access denied|privilege/i.test(err.message || ''));
const isMissingLog = (err) => err && (err.errno === 1220 || err.errno === 1236 || err.errno === 1373 || /could not find|not found|does not exist|Error when executing command SHOW BINLOG EVENTS/i.test(err.message || ''));

// Current binlog file and offset (SHOW BINARY LOG STATUS on 8.2+, SHOW MASTER STATUS before)
const currentPosition = async (conn) => {
  for (const sql of ['SHOW BINARY LOG STATUS', 'SHOW MASTER STATUS']) {
    try {
      const rows = await query(conn, sql);
      if (rows?.[0]?.File) return { file: rows[0].File, position: Number(rows[0].Position) || 4 };
      return null;
    } catch (err) {
      if (isAccessError(err)) throw err;
    }
  }
  return null;
};

const listLogs = async (conn) => {
  const rows = await query(conn, 'SHOW BINARY LOGS');
  return rows.map((row) => ({ name: row.Log_name, size: Number(row.File_size) || 0 }));
};

// "use `shop`; INSERT ..." -> database and statement
const splitUse = (info) => {
  const text = String(info || '').replace(/\s*\/\*\s*xid=\d+\s*\*\/\s*$/i, '').trim();
  const match = text.match(/^use\s+`?([^`;]+)`?\s*;\s*([\s\S]*)$/i);
  return match ? { database: match[1], statement: match[2].trim() } : { database: '', statement: text };
};

/**
 * Turns SHOW BINLOG EVENTS rows into change events.
 * cursor keeps the table map and an unfinished statement between batches.
 */
const parseBinlogRows = (rows, fileName, startPosition, cursor = {}) => {
  const tables = { ...(cursor.tables || {}) };
  let rowsQuery = cursor.rowsQuery || '';
  let txnId = cursor.txnId || '';
  let pending = cursor.pending || null;
  let nextFile = fileName;
  let nextPosition = startPosition;
  let rotated = false;
  let stopped = false;
  const events = [];

  const flush = () => {
    if (!pending) return;
    const target = tables[pending.tableId] || { database: '', table: '' };
    events.push({
      eventType: pending.operation,
      database: target.database,
      table: target.table,
      statement: shorten(pending.sql || `${ROW_VERB[pending.operation]} ${target.database ? `${target.database}.` : ''}${target.table || 'an unknown table'}`),
      rowCount: null,
      position: `${pending.file}:${pending.pos}`,
      txnId: pending.txnId,
      rowEvents: pending.count,
    });
    pending = null;
  };

  for (const row of rows) {
    const type = row.Event_type || '';
    const info = row.Info || '';

    if (type === 'Rotate') {
      // The first Rotate of a file points at itself; only a later one moves on
      const [name, posPart] = info.split(';');
      const target = name.trim();
      if (target && target !== fileName) {
        flush();
        nextFile = target;
        nextPosition = Number(String(posPart || '').split('=')[1]) || 4;
        rotated = true;
        break;
      }
    } else if (type === 'Stop') {
      stopped = true;
    } else if (type === 'Gtid' || type === 'Anonymous_Gtid' || type === 'Gtid_log_event') {
      const match = info.match(/GTID_NEXT\s*=\s*'([^']+)'/i);
      txnId = match && match[1] !== 'ANONYMOUS' ? match[1] : '';
    } else if (type === 'Rows_query') {
      rowsQuery = info.replace(/^#\s?/, '').trim();
    } else if (type === 'Table_map') {
      const match = info.match(/table_id:\s*(\d+)\s*\(([^)]+)\)/i);
      if (match) {
        const [database, ...rest] = match[2].split('.');
        tables[match[1]] = { database: database.replace(/`/g, ''), table: rest.join('.').replace(/`/g, '') };
      }
    } else if (ROW_EVENT.test(type)) {
      const tableId = (info.match(/table_id:\s*(\d+)/i) || [])[1] || '';
      const operation = ROW_OPERATION[type.replace(/_rows(_v1)?$/, '')] || 'OTHER';
      if (pending && (pending.tableId !== tableId || pending.operation !== operation)) flush();
      if (!pending) pending = { tableId, operation, sql: rowsQuery, file: fileName, pos: row.Pos, txnId, count: 0 };
      pending.count += 1;
      if (/STMT_END_F/.test(info)) {
        flush();
        rowsQuery = '';
      }
    } else if (type === 'Query') {
      const { database, statement } = splitUse(info);
      const upper = statement.toUpperCase();
      if (!['BEGIN', 'COMMIT', 'ROLLBACK'].includes(upper) && !upper.startsWith('XA ') && !upper.startsWith('SAVEPOINT')) {
        flush();
        const target = sqlTarget(statement);
        events.push({
          eventType: classifySql(statement),
          database: target.database || database,
          table: target.table,
          statement: shorten(statement),
          rowCount: null,
          position: `${fileName}:${row.Pos}`,
          txnId,
        });
      }
    } else if (type === 'Xid' || type === 'XA_prepare') {
      flush();
      txnId = '';
      rowsQuery = '';
    }
    nextPosition = Number(row.End_log_pos) || nextPosition;
  }

  return {
    events,
    nextFile,
    nextPosition,
    rotated,
    stopped,
    // Keep only the most recent table ids so the cursor stays small
    cursor: { tables: Object.fromEntries(Object.entries(tables).slice(-200)), rowsQuery, txnId, pending },
  };
};

const readVariables = async (conn) => {
  const rows = await query(conn, `SHOW VARIABLES WHERE Variable_name IN
    ('log_bin', 'binlog_format', 'binlog_row_image', 'binlog_expire_logs_seconds', 'expire_logs_days',
     'gtid_mode', 'binlog_rows_query_log_events', 'max_binlog_size', 'version')`);
  return Object.fromEntries(rows.map((row) => [row.Variable_name, row.Value]));
};

const getStatus = async (conn, state, connection) => {
  const vars = await readVariables(conn);
  const issues = [];
  const facts = [];
  const logOn = String(vars.log_bin).toUpperCase() === 'ON' || vars.log_bin === '1';
  facts.push({ key: 'log', label: 'Binary log', value: logOn ? 'On' : 'Off', tone: logOn ? 'ok' : 'down' });

  if (!logOn) {
    issues.push({
      level: 'error',
      title: 'Binary logging is off',
      text: 'MySQL is not writing a binary log, so there are no changes to read. Turn it on in the server settings and restart MySQL.',
      fix: '[mysqld]\nlog_bin = mysql-bin\nserver_id = 1\nbinlog_format = ROW',
    });
    return { ready: false, method: 'binlog', facts, issues, sample: null };
  }

  const format = String(vars.binlog_format || '').toUpperCase();
  facts.push({ key: 'format', label: 'Format', value: format || null, hint: vars.binlog_row_image && format !== 'STATEMENT' ? `Row image: ${vars.binlog_row_image.toLowerCase()}` : undefined });

  let current = null;
  let readable = true;
  try {
    current = await currentPosition(conn);
  } catch (err) {
    if (!isAccessError(err)) throw err;
    readable = false;
  }
  facts.push({ key: 'file', label: 'Current file', value: current ? current.file : null });
  facts.push({ key: 'position', label: 'Position', value: current ? Number(current.position).toLocaleString('en-IN') : null });

  let logs = null;
  try {
    logs = await listLogs(conn);
  } catch (err) {
    if (!isAccessError(err)) throw err;
    readable = false;
  }
  const totalBytes = logs ? logs.reduce((sum, log) => sum + log.size, 0) : null;
  facts.push({ key: 'files', label: 'Log files', value: logs ? `${logs.length} · ${formatBytes(totalBytes)}` : null });

  const sample = totalBytes !== null ? { bytes: totalBytes, at: Date.now() } : null;
  const rate = ratePerMinute(state?.sample, sample);
  facts.push({ key: 'rate', label: 'Written per minute', value: rate !== null ? formatBytes(rate) : (state ? 'Measuring…' : null), hint: 'From the growth of the binary log files between two checks' });

  const keepSeconds = Number(vars.binlog_expire_logs_seconds) || (Number(vars.expire_logs_days) || 0) * 86400;
  facts.push({ key: 'keep', label: 'Kept for', value: keepSeconds > 0 ? formatDuration(keepSeconds) : 'Until removed by hand' });
  if (vars.gtid_mode) facts.push({ key: 'gtid', label: 'GTID', value: String(vars.gtid_mode).toUpperCase() === 'ON' ? 'On' : 'Off' });

  // Reading the log itself needs REPLICATION SLAVE
  if (readable) {
    try {
      await query(conn, 'SHOW BINLOG EVENTS LIMIT 1');
    } catch (err) {
      if (!isAccessError(err)) throw err;
      readable = false;
    }
  }
  if (!readable) {
    issues.push({
      level: 'error',
      title: 'This login cannot read the binary log',
      text: 'Ask a database admin to give the connection user replication rights, then press Start capture again.',
      fix: readGrant(connection?.username),
    });
  }

  if (format === 'ROW' && String(vars.binlog_rows_query_log_events).toUpperCase() !== 'ON') {
    issues.push({
      level: 'info',
      title: 'Only table names are shown for row changes',
      text: 'With row-based logging MySQL stores row images, not SQL. Turn on binlog_rows_query_log_events to also see the statement that made each change. Changes run from the Allatone query editor always show their SQL.',
      fix: 'SET PERSIST binlog_rows_query_log_events = ON;',
    });
  }

  return { ready: readable && Boolean(current), method: 'binlog', facts, issues, sample };
};

const init = async (conn) => {
  const current = await currentPosition(conn);
  if (!current) throw new Error('MySQL did not report a binary log position. Is binary logging on?');
  return { method: 'binlog', logFile: current.file, position: current.position, cursor: {} };
};

const poll = async (conn, state) => {
  const file = state.logFile;
  const start = Number(state.position) || 4;
  let rows;
  try {
    rows = await query(conn, `SHOW BINLOG EVENTS IN ? FROM ${Math.max(4, Math.floor(start))} LIMIT ${BATCH}`, [file]);
  } catch (err) {
    if (!isMissingLog(err)) throw err;
    // The file was removed (expired or purged) before it was read: carry on from now
    const current = await currentPosition(conn);
    if (!current) throw err;
    return {
      events: [],
      logFile: current.file,
      position: current.position,
      cursor: {},
      notice: `Binary log ${file} was removed before Allatone read it, so changes in it were missed.`,
    };
  }

  const parsed = parseBinlogRows(rows, file, start, state.cursor || {});
  let { nextFile, nextPosition } = parsed;

  // At the end of a file that MySQL closed without a Rotate event (for example after a restart),
  // move on to the next file
  if (!parsed.rotated && rows.length < BATCH) {
    try {
      const logs = await listLogs(conn);
      const index = logs.findIndex((log) => log.name === file);
      if (index !== -1 && index < logs.length - 1 && (parsed.stopped || nextPosition >= logs[index].size)) {
        nextFile = logs[index + 1].name;
        nextPosition = 4;
      }
    } catch {
      // Without REPLICATION CLIENT the next file is found once MySQL writes a Rotate event
    }
  }

  // After moving to a new file, read it straight away instead of waiting for the next interval
  const movedOn = nextFile !== file;
  return { events: parsed.events, logFile: nextFile, position: nextPosition, cursor: parsed.cursor, more: rows.length >= BATCH || movedOn };
};

// ---- Raw view of one binlog file, event by event, as SHOW BINLOG EVENTS prints it ----
const RAW_MAX = 2000;

const listFiles = async (conn) => {
  const rows = await query(conn, 'SHOW BINARY LOGS');
  return rows.map((row) => ({ name: row.Log_name, size: Number(row.File_size) || 0, encrypted: String(row.Encrypted || '').toUpperCase() === 'YES' }));
};

/** Events of one file from a position, exactly as MySQL returns them. */
const readRaw = async (conn, file, from, limit) => {
  const start = Math.max(4, Math.floor(Number(from) || 4));
  const size = Math.min(RAW_MAX, Math.max(1, Math.floor(Number(limit) || 500)));
  const rows = await query(conn, `SHOW BINLOG EVENTS IN ? FROM ${start} LIMIT ${size}`, [file]);
  const events = rows.map((row) => ({
    logName: row.Log_name,
    pos: Number(row.Pos),
    eventType: row.Event_type,
    serverId: Number(row.Server_id),
    endLogPos: Number(row.End_log_pos),
    info: row.Info ?? '',
  }));
  const nextPos = events.length ? events[events.length - 1].endLogPos : start;
  return { events, from: start, nextPos, full: events.length === size };
};

module.exports = { getStatus, init, poll, parseBinlogRows, splitUse, currentPosition, listFiles, readRaw, isAccessError, RAW_MAX };
