// Oracle: redo log health from V$ views, and changes read with LogMiner (SQL_REDO / SQL_UNDO).
const oracledb = require('oracledb');
const { oracleConnectOptions } = require('../../connections/connectionTls');
const { decryptSecret } = require('../../utils/connectionSecrets');
const { classifySql, shorten, formatBytes } = require('./common');

oracledb.outFormat = oracledb.OUT_FORMAT_OBJECT;
const BATCH = 200;
const GRANTS = 'GRANT SELECT ANY DICTIONARY, LOGMINING TO your_user;\nGRANT EXECUTE ON DBMS_LOGMNR TO your_user;';

const readLob = (lob) => new Promise((resolve, reject) => {
  let value = '';
  lob.setEncoding('utf8');
  lob.on('data', (chunk) => { value += chunk; });
  lob.on('end', () => resolve(value));
  lob.on('error', reject);
});

const readValue = async (value) => (value && typeof value === 'object' && typeof value.setEncoding === 'function' ? readLob(value) : value);
const field = (row, name) => row[name] ?? row[name.toLowerCase()];

// LogMiner runs in its own session; the saved password is encrypted
const openSession = (connection) => {
  const plain = connection.toObject ? connection.toObject() : { ...connection };
  return oracledb.getConnection(oracleConnectOptions({ ...plain, password: decryptSecret(plain.password) }));
};

const withPrivilegeHint = (error) => {
  if (/ORA-(?:00942|01031|06550|01435)/.test(error.message || '')) {
    error.message += ' LogMiner needs DBA-granted access to the V$ views and DBMS_LOGMNR.';
    error.hint = GRANTS;
  }
  return error;
};

const getStatus = async (conn) => {
  const facts = [];
  const issues = [];
  let database;
  try {
    const result = await conn.execute('SELECT log_mode, supplemental_log_data_min, force_logging, current_scn FROM v$database');
    database = result.rows[0];
  } catch (error) {
    issues.push({ level: 'error', title: 'Redo log status cannot be read', text: 'The connection user cannot read V$DATABASE.', fix: GRANTS });
    return { ready: false, method: 'logminer', facts, issues, sample: null };
  }
  const logMode = field(database, 'LOG_MODE');
  const supplemental = String(field(database, 'SUPPLEMENTAL_LOG_DATA_MIN') || '').toUpperCase();
  facts.push({ key: 'mode', label: 'Log mode', value: logMode, tone: logMode === 'ARCHIVELOG' ? 'ok' : 'warn' });
  facts.push({ key: 'supplemental', label: 'Supplemental logging', value: supplemental === 'NO' ? 'Off' : 'On', tone: supplemental === 'NO' ? 'down' : 'ok' });
  facts.push({ key: 'scn', label: 'Current SCN', value: Number(field(database, 'CURRENT_SCN')).toLocaleString('en-IN') });

  try {
    const logs = await conn.execute('SELECT group#, sequence#, bytes, status, archived FROM v$log ORDER BY group#');
    const current = logs.rows.find((r) => field(r, 'STATUS') === 'CURRENT');
    facts.push({ key: 'groups', label: 'Redo groups', value: `${logs.rows.length} · ${formatBytes(field(logs.rows[0] || {}, 'BYTES'))} each` });
    if (current) facts.push({ key: 'sequence', label: 'Current sequence', value: String(field(current, 'SEQUENCE#')) });
  } catch {
    // V$LOG needs SELECT ANY DICTIONARY
  }
  try {
    const switches = await conn.execute('SELECT COUNT(*) AS n FROM v$log_history WHERE first_time > SYSDATE - 1/24');
    const n = Number(field(switches.rows[0], 'N'));
    facts.push({ key: 'switches', label: 'Log switches, last hour', value: String(n), tone: n > 12 ? 'warn' : undefined, hint: 'More than a few per hour usually means the redo logs are too small' });
  } catch {
    // optional
  }

  if (supplemental === 'NO') {
    issues.push({ level: 'error', title: 'Supplemental logging is off', text: 'LogMiner cannot rebuild changes without at least minimal supplemental logging.', fix: 'ALTER DATABASE ADD SUPPLEMENTAL LOG DATA;' });
  }
  if (logMode !== 'ARCHIVELOG') {
    issues.push({ level: 'warn', title: 'The database is in NOARCHIVELOG mode', text: 'Only the online redo logs can be read. Changes are lost from the log when it is reused, so capture must keep running to see them.' });
  }
  return { ready: supplemental !== 'NO', method: 'logminer', facts, issues, sample: null };
};

const startSession = async (connection, startScn) => {
  const conn = await openSession(connection);
  try {
    const databaseResult = await conn.execute('SELECT log_mode, supplemental_log_data_min, current_scn FROM v$database');
    const databaseInfo = databaseResult.rows[0];
    if (!databaseInfo) throw new Error('Oracle did not return database LogMiner status.');
    const supplementalLogging = String(field(databaseInfo, 'SUPPLEMENTAL_LOG_DATA_MIN') || '').toUpperCase();
    if (!['YES', 'IMPLICIT'].includes(supplementalLogging)) {
      throw new Error('Oracle LogMiner requires minimal supplemental logging. Ask a DBA to run: ALTER DATABASE ADD SUPPLEMENTAL LOG DATA;');
    }

    const logRows = await conn.execute(`
      SELECT member FROM (
        SELECT MIN(member) AS member FROM v$logfile GROUP BY group#
        UNION
        SELECT name AS member
        FROM (
          SELECT name, ROW_NUMBER() OVER (ORDER BY first_change# DESC) AS log_rank
          FROM v$archived_log
          WHERE name IS NOT NULL AND archived = 'YES' AND deleted = 'NO'
        )
        WHERE log_rank <= 100
      )
      WHERE member IS NOT NULL`);
    const logFiles = [...new Set(logRows.rows.map((row) => field(row, 'MEMBER')).filter(Boolean))];
    if (logFiles.length === 0) throw new Error('Oracle returned no online or archived redo log files for LogMiner.');

    for (let index = 0; index < logFiles.length; index += 1) {
      await conn.execute(
        `BEGIN DBMS_LOGMNR.ADD_LOGFILE(LOGFILENAME => :fileName, OPTIONS => DBMS_LOGMNR.${index === 0 ? 'NEW' : 'ADDFILE'}); END;`,
        { fileName: logFiles[index] },
      );
    }

    const currentScn = Number(field(databaseInfo, 'CURRENT_SCN'));
    const beginScn = Math.max(0, Number(startScn) || currentScn || 0);
    await conn.execute(
      'BEGIN DBMS_LOGMNR.START_LOGMNR(STARTSCN => :startScn, OPTIONS => DBMS_LOGMNR.DICT_FROM_ONLINE_CATALOG); END;',
      { startScn: beginScn },
    );
    return { conn, currentScn };
  } catch (error) {
    try { await conn.close(); } catch { /* already closed */ }
    throw withPrivilegeHint(error);
  }
};

const closeLogMiner = async (conn) => {
  if (!conn) return;
  try {
    await conn.execute('BEGIN DBMS_LOGMNR.END_LOGMNR; END;');
  } catch (error) {
    if (!String(error.message).includes('ORA-01307')) throw error;
  } finally {
    await conn.close();
  }
};

const init = async (_conn, connection) => {
  const session = await startSession(connection, undefined);
  await closeLogMiner(session.conn);
  return { method: 'logminer', logFile: 'oracle-logminer', position: session.currentScn, cursor: { rsId: '', ssn: 0 } };
};

const poll = async (_conn, state, connection) => {
  const startScn = Number(state.position) || 0;
  const cursor = state.cursor || { rsId: '', ssn: 0 };
  const session = await startSession(connection, startScn);
  const events = [];
  let nextScn = startScn || session.currentScn;
  let nextCursor = cursor;
  try {
    const result = await session.conn.execute(
      `SELECT * FROM (
         SELECT scn, timestamp, username, operation, seg_owner, table_name, sql_redo, sql_undo, rs_id, ssn, xid
         FROM v$logmnr_contents
         WHERE (scn > :lastScn OR (scn = :lastScn AND (rs_id > :lastRsId OR (rs_id = :lastRsId AND ssn > :lastSsn))))
           AND operation IN ('INSERT', 'UPDATE', 'DELETE', 'DDL')
           AND (seg_owner IS NULL OR seg_owner NOT IN ('SYS', 'SYSTEM', 'AUDSYS', 'XDB', 'MDSYS', 'CTXSYS', 'DBSNMP', 'OUTLN', 'WMSYS', 'GSMADMIN_INTERNAL'))
         ORDER BY scn, rs_id, ssn
       ) WHERE ROWNUM <= ${BATCH}`,
      { lastScn: startScn, lastRsId: cursor.rsId || '', lastSsn: Number(cursor.ssn) || 0 },
      { resultSet: true, fetchArraySize: BATCH },
    );
    try {
      let rows = await result.resultSet.getRows(BATCH);
      while (rows.length) {
        for (const row of rows) {
          const scn = Number(field(row, 'SCN'));
          const operation = String(field(row, 'OPERATION') || 'OTHER').toUpperCase();
          const redo = (await readValue(field(row, 'SQL_REDO'))) || '';
          const undo = (await readValue(field(row, 'SQL_UNDO'))) || '';
          const timestamp = field(row, 'TIMESTAMP');
          const xid = field(row, 'XID');
          events.push({
            eventType: operation === 'DDL' ? 'DDL' : (['INSERT', 'UPDATE', 'DELETE'].includes(operation) ? operation : classifySql(redo)),
            database: field(row, 'SEG_OWNER') || connection.username || '',
            table: field(row, 'TABLE_NAME') || '',
            statement: shorten(redo || `${operation} (SQL_REDO unavailable)`),
            rowCount: operation === 'DDL' ? null : 1,
            before: undo ? { sqlUndo: shorten(undo, 4000) } : null,
            after: null,
            position: `SCN ${scn}`,
            txnId: xid ? Buffer.isBuffer(xid) ? xid.toString('hex') : String(xid) : '',
            dbUser: field(row, 'USERNAME') || '',
            occurredAt: timestamp instanceof Date ? timestamp : new Date(timestamp || Date.now()),
            timeExact: Boolean(timestamp),
          });
          nextScn = scn;
          nextCursor = { rsId: String(field(row, 'RS_ID') || ''), ssn: Number(field(row, 'SSN') || 0) };
        }
        rows = await result.resultSet.getRows(BATCH);
      }
    } finally {
      await result.resultSet.close();
    }
    if (events.length === 0) {
      nextScn = Math.max(nextScn, session.currentScn);
      nextCursor = { rsId: '', ssn: 0 };
    }
    return { events, logFile: 'oracle-logminer', position: nextScn, cursor: nextCursor };
  } finally {
    await closeLogMiner(session.conn);
  }
};

module.exports = { getStatus, init, poll, openSession, closeLogMiner, readValue, field, withPrivilegeHint };
