// The database's own log file, record by record, the way the engine's own tools show it:
//   MySQL       binlog file   -> SHOW BINLOG EVENTS
//   PostgreSQL  WAL segment   -> pg_walinspect (the same records pg_waldump prints)
//   MongoDB     oplog         -> local.oplog.rs entries, as db.oplog.rs.find() returns them
//   Oracle      redo log file -> every row LogMiner reads from that one file
// Each reader returns column definitions and plain rows, so one viewer can show all four.
const mongoose = require('mongoose');
const { Timestamp } = require('mongodb');
const mysqlLog = require('./mysql');
const oracleLog = require('./oracle');
const { compact, formatBytes, formatDuration } = require('./common');

const MAX_ROWS = 2000;
const limitOf = (n) => Math.min(MAX_ROWS, Math.max(1, Math.floor(Number(n) || 500)));
const httpError = (message, status) => Object.assign(new Error(message), { status });

// ---------------- MySQL ----------------
const MYSQL_COLUMNS = [
  { key: 'logName', label: 'Log_name' },
  { key: 'pos', label: 'Pos', kind: 'num' },
  { key: 'eventType', label: 'Event_type', kind: 'badge' },
  { key: 'serverId', label: 'Server_id', kind: 'num' },
  { key: 'endLogPos', label: 'End_log_pos', kind: 'num' },
  { key: 'info', label: 'Info', kind: 'wide' },
];

const mysqlRaw = {
  async files(conn) {
    const [files, current] = await Promise.all([mysqlLog.listFiles(conn), mysqlLog.currentPosition(conn)]);
    return {
      title: 'Binlog file',
      subtitle: 'Every event in the file, as SHOW BINLOG EVENTS shows it',
      positionLabel: 'Start at position',
      positionHint: '4 is the start of a file',
      canFollow: true,
      files: files.map((f) => ({
        name: f.name,
        label: `${f.name} · ${formatBytes(f.size)}${current?.file === f.name ? ' (current)' : ''}${f.encrypted ? ' · encrypted' : ''}`,
        size: f.size,
        start: '4',
        current: current?.file === f.name,
      })),
      current: current ? { file: current.file, position: String(current.position) } : null,
    };
  },

  async read(conn, _connection, { file, from, limit, follow }) {
    const files = await mysqlLog.listFiles(conn);
    const match = files.find((f) => f.name === file);
    if (!match) throw httpError(`Binary log ${file || '(none)'} was not found on the server. It may have been purged.`, 404);
    const page = await mysqlLog.readRaw(conn, file, from, limit);
    const current = await mysqlLog.currentPosition(conn).catch(() => null);
    const isCurrent = current?.file === file;
    const rows = page.events.map((e) => ({ ...e, _key: `${e.logName}:${e.pos}`, _type: e.eventType }));
    // While following, a Rotate to another file means MySQL moved on
    const rotate = follow ? page.events.find((e) => e.eventType === 'Rotate' && e.info.split(';')[0].trim() !== file) : null;
    return {
      columns: MYSQL_COLUMNS,
      rows,
      from: String(page.from),
      next: String(page.nextPos),
      atEnd: !page.full && (isCurrent || page.nextPos >= match.size),
      fileSize: match.size,
      isCurrent,
      nextFile: rotate ? rotate.info.split(';')[0].trim() : undefined,
      nextFileStart: rotate ? '4' : undefined,
    };
  },
};

// ---------------- PostgreSQL ----------------
const PG_COLUMNS = [
  { key: 'lsn', label: 'LSN' },
  { key: 'prev', label: 'Prev LSN' },
  { key: 'rmgr', label: 'Resource manager', kind: 'badge' },
  { key: 'recordType', label: 'Record type' },
  { key: 'length', label: 'Length', kind: 'num' },
  { key: 'fpi', label: 'FPI', kind: 'num' },
  { key: 'xid', label: 'Tx', kind: 'num' },
  { key: 'relation', label: 'Relation' },
  { key: 'description', label: 'Description', kind: 'wide' },
  { key: 'blockRef', label: 'Block refs', kind: 'wide' },
];
const WAL_NAME = /^[0-9A-F]{24}$/;
const TWO_32 = 2 ** 32;

const lsnToBytes = (lsn) => {
  const match = String(lsn || '').trim().match(/^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/);
  if (!match) return null;
  return parseInt(match[1], 16) * TWO_32 + parseInt(match[2], 16);
};
const bytesToLsn = (bytes) => `${Math.floor(bytes / TWO_32).toString(16).toUpperCase()}/${(bytes % TWO_32).toString(16).toUpperCase()}`;
// WAL file name: timeline (8 hex), log (8 hex), segment (8 hex)
const segmentStart = (name, segSize) => parseInt(name.slice(8, 16), 16) * TWO_32 + parseInt(name.slice(16, 24), 16) * segSize;

const pgBasics = async (conn) => {
  const { rows: [info] } = await conn.query(`
    SELECT current_setting('server_version_num')::int AS version,
           (SELECT setting::bigint FROM pg_settings WHERE name = 'wal_segment_size') AS seg_size,
           pg_is_in_recovery() AS standby,
           EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_walinspect') AS walinspect`);
  const { rows: [pos] } = await conn.query(`
    SELECT (CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_flush_lsn() END)::text AS flush,
           (CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END)::text AS current`);
  return { version: info.version, segSize: Number(info.seg_size) || 16 * 1024 * 1024, standby: info.standby, walinspect: info.walinspect, flush: pos.flush, current: pos.current };
};

const pgSetupProblem = (basics, connection) => {
  if (basics.version < 150000) return 'Reading WAL records from SQL needs PostgreSQL 15 or newer (the pg_walinspect extension). This server is older; use pg_waldump on the server instead.';
  if (!basics.walinspect) return `The pg_walinspect extension is not installed in database ${connection.database || 'postgres'}. A superuser can add it with: CREATE EXTENSION pg_walinspect; and allow this login with: GRANT pg_read_server_files TO "${connection.username || 'your_user'}";`;
  return '';
};

// "blkref #0: rel 1663/16384/16389 fork main blk 0" -> table names in this database
const relationNames = async (conn, rows) => {
  const { rows: [db] } = await conn.query('SELECT oid::bigint AS oid, dattablespace::bigint AS spc FROM pg_database WHERE datname = current_database()');
  const wanted = new Map();
  for (const row of rows) {
    for (const m of String(row.block_ref || '').matchAll(/rel (\d+)\/(\d+)\/(\d+)/g)) {
      const [, spc, dbOid, node] = m;
      if (Number(dbOid) === Number(db.oid) || dbOid === '0') wanted.set(`${spc}/${dbOid}/${node}`, { spc: Number(spc) === Number(db.spc) ? 0 : Number(spc), node: Number(node) });
    }
  }
  if (!wanted.size) return new Map();
  const keys = [...wanted.keys()];
  const { rows: names } = await conn.query(
    'SELECT k, pg_filenode_relation(s::oid, n::oid)::regclass::text AS name FROM unnest($1::text[], $2::bigint[], $3::bigint[]) AS t(k, s, n)',
    [keys, keys.map((k) => wanted.get(k).spc), keys.map((k) => wanted.get(k).node)],
  ).catch(() => ({ rows: [] }));
  return new Map(names.filter((r) => r.name).map((r) => [r.k, r.name]));
};

const pgRaw = {
  async files(conn, connection) {
    const basics = await pgBasics(conn);
    const currentName = basics.standby ? null : (await conn.query('SELECT pg_walfile_name(pg_current_wal_lsn()) AS n')).rows[0].n;
    let names = [];
    try {
      names = (await conn.query('SELECT name, size FROM pg_ls_waldir() ORDER BY name')).rows.filter((r) => WAL_NAME.test(r.name));
    } catch {
      // Listing pg_wal needs pg_monitor; the current segment is still readable
      if (currentName) names = [{ name: currentName, size: basics.segSize }];
    }
    const currentBytes = lsnToBytes(basics.current);
    // Segments after the current one are recycled files waiting to be reused; they hold no new WAL
    const files = names
      .map((r) => ({ name: r.name, start: segmentStart(r.name, basics.segSize) }))
      .filter((f) => f.start <= currentBytes)
      .map((f) => ({
        name: f.name,
        label: `${f.name} · ${bytesToLsn(f.start)}${f.name === currentName ? ' (current)' : ''}`,
        size: basics.segSize,
        start: bytesToLsn(f.start),
        current: f.name === currentName || (!currentName && f === names[names.length - 1]),
      }));
    return {
      title: 'WAL file',
      subtitle: 'Every WAL record in the segment, the same records pg_waldump prints',
      positionLabel: 'Start at LSN',
      positionHint: 'An LSN such as 0/1A00000',
      canFollow: true,
      problem: pgSetupProblem(basics, connection),
      files,
      current: { file: currentName || files[files.length - 1]?.name, position: basics.current },
    };
  },

  async read(conn, connection, { file, from, limit, follow }) {
    if (!WAL_NAME.test(String(file || ''))) throw httpError('Pick a WAL file from the list.', 400);
    const basics = await pgBasics(conn);
    const problem = pgSetupProblem(basics, connection);
    if (problem) throw httpError(problem, 409);
    const segStart = segmentStart(file, basics.segSize);
    const flush = lsnToBytes(basics.flush);
    let start = from ? lsnToBytes(from) : segStart;
    if (start === null) throw httpError('That is not an LSN. Use the form 0/1A00000.', 400);
    const stop = follow ? flush : Math.min(segStart + basics.segSize, flush);
    const max = limitOf(limit);
    const rows = [];
    const WINDOW = 2 * 1024 * 1024;
    while (start < stop && rows.length < max) {
      const windowEnd = Math.min(start + WINDOW, stop);
      let batch = [];
      try {
        batch = (await conn.query(`
          SELECT start_lsn::text, end_lsn::text, prev_lsn::text, xid::text, resource_manager, record_type,
                 record_length, main_data_length, fpi_length, description, block_ref
          FROM pg_get_wal_records_info($1::pg_lsn, $2::pg_lsn) LIMIT $3`, [bytesToLsn(start), bytesToLsn(windowEnd), max - rows.length])).rows;
      } catch (err) {
        if (/permission denied/i.test(err.message)) throw httpError(`This login cannot read WAL records. A superuser can allow it with: GRANT pg_read_server_files TO "${connection.username || 'your_user'}";`, 403);
        // No complete record starts in this stretch (or the WAL there was already removed)
        if (!/could not find a valid record|invalid record|requested WAL segment .* has already been removed|could not read WAL/i.test(err.message)) throw err;
        if (/already been removed/i.test(err.message)) throw httpError('This WAL file has already been recycled by the server and can no longer be read.', 410);
      }
      rows.push(...batch);
      start = batch.length && rows.length >= max ? lsnToBytes(batch[batch.length - 1].end_lsn) : windowEnd;
    }
    const names = await relationNames(conn, rows);
    return {
      columns: PG_COLUMNS,
      rows: rows.map((r) => ({
        lsn: r.start_lsn,
        prev: r.prev_lsn,
        rmgr: r.resource_manager,
        recordType: r.record_type,
        length: Number(r.record_length),
        fpi: Number(r.fpi_length),
        xid: Number(r.xid) || '',
        relation: [...String(r.block_ref || '').matchAll(/rel (\d+\/\d+\/\d+)/g)].map((m) => names.get(m[1])).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', '),
        description: r.description || '',
        blockRef: r.block_ref || '',
        _key: r.start_lsn,
        _type: r.resource_manager,
        _txn: Number(r.xid) || '',
      })),
      from: from || bytesToLsn(segStart),
      next: bytesToLsn(start),
      atEnd: start >= stop,
      fileSize: basics.segSize,
      isCurrent: segStart <= lsnToBytes(basics.current) && lsnToBytes(basics.current) < segStart + basics.segSize,
    };
  },
};

// ---------------- MongoDB ----------------
const MONGO_COLUMNS = [
  { key: 'ts', label: 'ts' },
  { key: 'wall', label: 'wall', kind: 'time' },
  { key: 'op', label: 'op', kind: 'badge' },
  { key: 'ns', label: 'ns' },
  { key: 'o', label: 'o', kind: 'json' },
  { key: 'o2', label: 'o2', kind: 'json' },
  { key: 'txn', label: 'txnNumber', kind: 'num' },
];
// Changes to Allatone's own database and to database user accounts carry passwords; they are hidden
const hiddenNamespace = (ns) => {
  const db = String(ns || '').split('.')[0];
  return (db && db === mongoose.connection?.name) || /\.system\.users$|^admin\.system\./.test(String(ns || ''));
};
const redact = (entry) => {
  const inner = Array.isArray(entry.o?.applyOps) ? entry.o.applyOps : null;
  if (inner && inner.some((op) => hiddenNamespace(op.ns))) {
    return { ...entry, o: { applyOps: inner.map((op) => (hiddenNamespace(op.ns) ? { op: op.op, ns: op.ns, o: '(hidden)' } : op)) } };
  }
  return hiddenNamespace(entry.ns) ? { ...entry, o: '(hidden: credentials or Allatone data)', o2: entry.o2 ? '(hidden)' : undefined } : entry;
};
const tsText = (ts) => (ts ? `${ts.t ?? ts.high}:${ts.i ?? ts.low}` : '');
const parseTs = (text) => {
  const value = String(text || '').trim();
  if (!value) return null;
  const match = value.match(/^(\d+):(\d+)$/);
  if (match) return new Timestamp({ t: Number(match[1]), i: Number(match[2]) });
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw httpError('Use a timestamp like 1795162808:2, or a date and time.', 400);
  return new Timestamp({ t: Math.floor(ms / 1000), i: 0 });
};

const mongoRaw = {
  async files(client) {
    const hello = await client.db('admin').command({ hello: 1 });
    const base = { title: 'Oplog', subtitle: 'Every entry in local.oplog.rs, as db.oplog.rs.find() returns it', positionLabel: 'Start at timestamp', positionHint: 'ts as t:i, or a date and time', canFollow: true };
    if (!hello.setName) {
      return { ...base, problem: 'This server is not a replica set member, so it has no oplog. Start mongod with --replSet and run rs.initiate() once to get one.', files: [], current: null };
    }
    const oplog = client.db('local').collection('oplog.rs');
    const [first, last] = await Promise.all([
      oplog.find({}, { projection: { ts: 1 } }).sort({ $natural: 1 }).limit(1).next(),
      oplog.find({}, { projection: { ts: 1 } }).sort({ $natural: -1 }).limit(1).next(),
    ]);
    let size = '';
    try {
      const [stats] = await oplog.aggregate([{ $collStats: { storageStats: {} } }]).toArray();
      size = ` · ${formatBytes(stats.storageStats.size)} of ${formatBytes(stats.storageStats.maxSize || stats.storageStats.size)}`;
    } catch { /* needs clusterMonitor */ }
    const span = first && last ? formatDuration((last.ts.t ?? last.ts.high) - (first.ts.t ?? first.ts.high)) : null;
    return {
      ...base,
      files: [{ name: 'local.oplog.rs', label: `oplog.rs (${hello.setName})${size}${span ? ` · covers ${span}` : ''}`, start: tsText(first?.ts), current: true }],
      current: { file: 'local.oplog.rs', position: tsText(last?.ts), exclusive: true },
    };
  },

  async read(client, _connection, { from, exclusive, limit }) {
    const max = limitOf(limit);
    const ts = parseTs(from);
    const filter = ts ? { ts: { [exclusive ? '$gt' : '$gte']: ts } } : {};
    const entries = await client.db('local').collection('oplog.rs').find(filter).sort({ $natural: 1 }).limit(max).toArray();
    const rows = entries.map((raw) => {
      const e = redact(raw);
      const key = tsText(e.ts);
      return {
        ts: key,
        wall: e.wall ? new Date(e.wall).toISOString() : '',
        op: e.op,
        ns: e.ns,
        o: compact(e.o),
        o2: e.o2 === undefined ? null : compact(e.o2),
        txn: e.txnNumber !== undefined ? Number(e.txnNumber) : '',
        _key: key,
        _type: e.op,
        _txn: e.txnNumber !== undefined ? `${e.lsid?.id?.toString?.('hex') || ''}:${e.txnNumber}` : '',
      };
    });
    const lastTs = entries.length ? tsText(entries[entries.length - 1].ts) : (from || '');
    return { columns: MONGO_COLUMNS, rows, from: from || rows[0]?.ts || '', next: lastTs, nextExclusive: true, atEnd: entries.length < max, isCurrent: true };
  },
};

// ---------------- Oracle ----------------
const ORACLE_COLUMNS = [
  { key: 'scn', label: 'SCN', kind: 'num' },
  { key: 'time', label: 'Timestamp', kind: 'time' },
  { key: 'operation', label: 'Operation', kind: 'badge' },
  { key: 'owner', label: 'Owner' },
  { key: 'table', label: 'Table' },
  { key: 'xid', label: 'XID' },
  { key: 'user', label: 'Username' },
  { key: 'sql', label: 'SQL_REDO', kind: 'wide' },
];
const { field } = oracleLog;

const oracleFiles = async (conn) => {
  const online = await conn.execute(`
    SELECT l.group# AS grp, l.sequence# AS seq, l.bytes, l.status, l.archived, l.first_change# AS first_scn,
           (SELECT MIN(f.member) FROM v$logfile f WHERE f.group# = l.group#) AS member
    FROM v$log l ORDER BY l.sequence# DESC`);
  let archived = { rows: [] };
  try {
    archived = await conn.execute(`
      SELECT * FROM (
        SELECT name, sequence# AS seq, blocks * block_size AS bytes, first_change# AS first_scn
        FROM v$archived_log WHERE name IS NOT NULL AND deleted = 'NO' ORDER BY sequence# DESC
      ) WHERE ROWNUM <= 50`);
  } catch { /* NOARCHIVELOG or no access */ }
  return [
    ...online.rows.map((r) => ({
      name: field(r, 'MEMBER'),
      label: `Online group ${field(r, 'GRP')} · seq ${field(r, 'SEQ')} · ${field(r, 'STATUS')} · ${formatBytes(field(r, 'BYTES'))}`,
      size: Number(field(r, 'BYTES')),
      start: String(field(r, 'FIRST_SCN')),
      current: field(r, 'STATUS') === 'CURRENT',
    })),
    ...archived.rows.map((r) => ({
      name: field(r, 'NAME'),
      label: `Archived · seq ${field(r, 'SEQ')} · ${formatBytes(field(r, 'BYTES'))}`,
      size: Number(field(r, 'BYTES')),
      start: String(field(r, 'FIRST_SCN')),
      current: false,
    })),
  ].filter((f) => f.name);
};

const oracleRaw = {
  async files(conn) {
    const files = await oracleFiles(conn);
    return {
      title: 'Redo log file',
      subtitle: 'Every record LogMiner reads from the file: SCN, operation, table and SQL_REDO',
      positionLabel: 'Start after SCN',
      positionHint: 'An SCN, or leave the start of the file',
      canFollow: false,
      files,
      current: files.find((f) => f.current) ? { file: files.find((f) => f.current).name, position: '' } : null,
    };
  },

  async read(conn, connection, { file, from, limit }) {
    const files = await oracleFiles(conn);
    if (!files.some((f) => f.name === file)) throw httpError('That redo log file is not in the list any more. Refresh the list.', 404);
    const max = limitOf(limit);
    // from is "scn|rs_id|ssn" from a previous page, or a plain SCN typed in
    const [scnText, rsId = '', ssnText = '-1'] = String(from || '').split('|');
    const scn = scnText ? Number(scnText) : -1;
    if (scnText && !Number.isFinite(scn)) throw httpError('Type an SCN number.', 400);
    const session = await oracleLog.openSession(connection);
    try {
      await session.execute('BEGIN DBMS_LOGMNR.ADD_LOGFILE(LOGFILENAME => :f, OPTIONS => DBMS_LOGMNR.NEW); END;', { f: file });
      await session.execute('BEGIN DBMS_LOGMNR.START_LOGMNR(OPTIONS => DBMS_LOGMNR.DICT_FROM_ONLINE_CATALOG); END;');
      const result = await session.execute(
        `SELECT * FROM (
           SELECT scn, timestamp, operation, seg_owner, table_name, username,
                  xidusn || '.' || xidslt || '.' || xidsqn AS xid, sql_redo, rs_id, ssn
           FROM v$logmnr_contents
           WHERE scn > :s OR (scn = :s AND (rs_id > :r OR (rs_id = :r AND ssn > :n)))
           ORDER BY scn, rs_id, ssn
         ) WHERE ROWNUM <= ${max}`,
        { s: scn, r: rsId, n: Number(ssnText) },
        { resultSet: true, fetchArraySize: max },
      );
      const rows = [];
      try {
        let batch = await result.resultSet.getRows(max);
        while (batch.length) {
          for (const r of batch) {
            const rowScn = Number(field(r, 'SCN'));
            const rowRs = String(field(r, 'RS_ID') || '');
            const rowSsn = Number(field(r, 'SSN') || 0);
            const time = field(r, 'TIMESTAMP');
            rows.push({
              scn: rowScn,
              time: time instanceof Date ? time.toISOString() : String(time || ''),
              operation: field(r, 'OPERATION'),
              owner: field(r, 'SEG_OWNER') || '',
              table: field(r, 'TABLE_NAME') || '',
              xid: field(r, 'XID') || '',
              user: field(r, 'USERNAME') || '',
              sql: (await oracleLog.readValue(field(r, 'SQL_REDO'))) || '',
              _key: `${rowScn}|${rowRs}|${rowSsn}`,
              _type: field(r, 'OPERATION'),
              _txn: field(r, 'XID') || '',
            });
          }
          batch = await result.resultSet.getRows(max);
        }
      } finally {
        await result.resultSet.close();
      }
      const last = rows[rows.length - 1];
      return { columns: ORACLE_COLUMNS, rows, from: from || '', next: last ? last._key : (from || ''), atEnd: rows.length < max, isCurrent: files.find((f) => f.name === file)?.current };
    } catch (error) {
      throw oracleLog.withPrivilegeHint(error);
    } finally {
      await oracleLog.closeLogMiner(session);
    }
  },
};

const READERS = { mysql: mysqlRaw, postgresql: pgRaw, mongodb: mongoRaw, oracle: oracleRaw };

module.exports = { READERS, lsnToBytes, bytesToLsn, segmentStart, redact, parseTs };
