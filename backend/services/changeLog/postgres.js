// PostgreSQL: WAL health from the server views, and row changes counted per table from
// pg_stat_user_tables. Reading row values out of the WAL needs a logical replication slot,
// which keeps WAL on the server while nobody reads it, so it is not used here.
const { formatBytes, plural, ratePerMinute } = require('./common');

const one = async (conn, sql) => {
  const { rows } = await conn.query(sql);
  return rows[0] || null;
};

const tryOne = async (conn, sql) => {
  try {
    return await one(conn, sql);
  } catch {
    return null;
  }
};

const tryAll = async (conn, sql) => {
  try {
    const { rows } = await conn.query(sql);
    return rows;
  } catch {
    return null;
  }
};

const roleName = (connection) => `"${String(connection?.username || 'your_user').replace(/"/g, '""')}"`;

const tableKey = (row) => (row.schemaname === 'public' ? row.relname : `${row.schemaname}.${row.relname}`);

const readCounters = async (conn) => {
  const { rows } = await conn.query(`
    SELECT schemaname, relname, n_tup_ins::bigint AS ins, n_tup_upd::bigint AS upd, n_tup_del::bigint AS del
    FROM pg_stat_user_tables`);
  return Object.fromEntries(rows.map((row) => [tableKey(row), [Number(row.ins), Number(row.upd), Number(row.del)]]));
};

const toRows = (counters) => Object.entries(counters).map(([name, counts]) => [name, ...counts]);
const fromRows = (rows) => (Array.isArray(rows) ? Object.fromEntries(rows.map(([name, ...counts]) => [name, counts])) : null);

const readLsn = async (conn) => tryOne(conn, `
  SELECT lsn::text AS lsn, pg_wal_lsn_diff(lsn, '0/0')::bigint AS bytes
  FROM (SELECT CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END AS lsn) s`);

/**
 * Compares two readings of the table counters and returns one change per table and operation.
 */
const diffCounters = (previous, current, database) => {
  const events = [];
  const words = [['INSERT', 'inserted'], ['UPDATE', 'updated'], ['DELETE', 'deleted']];
  for (const [table, counts] of Object.entries(current)) {
    const before = previous[table];
    if (!before) {
      events.push({ eventType: 'DDL', database, table, statement: `Table ${table} appeared (created or first used)`, rowCount: null });
      continue;
    }
    words.forEach(([eventType, word], index) => {
      const delta = counts[index] - before[index];
      // A drop means the statistics were reset; the new numbers become the starting point
      if (delta > 0) events.push({ eventType, database, table, statement: `${plural(delta, 'row')} ${word}`, rowCount: delta });
    });
  }
  for (const table of Object.keys(previous)) {
    if (!current[table]) events.push({ eventType: 'DDL', database, table, statement: `Table ${table} was dropped or renamed`, rowCount: null });
  }
  return events;
};

const getStatus = async (conn, state, connection) => {
  const facts = [];
  const issues = [];
  const settings = await one(conn, `
    SELECT current_setting('wal_level') AS wal_level, current_setting('archive_mode') AS archive_mode,
           current_setting('max_wal_size') AS max_wal_size, pg_is_in_recovery() AS standby`);
  facts.push({ key: 'level', label: 'WAL level', value: settings.wal_level });

  const lsn = await readLsn(conn);
  facts.push({ key: 'lsn', label: settings.standby ? 'Replayed up to' : 'Current LSN', value: lsn?.lsn || null });

  const sample = lsn ? { bytes: Number(lsn.bytes), at: Date.now() } : null;
  const rate = ratePerMinute(state?.sample, sample);
  facts.push({ key: 'rate', label: 'WAL per minute', value: rate !== null ? formatBytes(rate) : (state ? 'Measuring…' : null), hint: 'How fast the WAL position moved between two checks' });

  const walDir = await tryOne(conn, 'SELECT count(*)::int AS files, coalesce(sum(size), 0)::bigint AS bytes FROM pg_ls_waldir()');
  facts.push({ key: 'files', label: 'WAL files', value: walDir ? `${walDir.files} · ${formatBytes(walDir.bytes)}` : null });

  if (settings.archive_mode === 'off') {
    facts.push({ key: 'archive', label: 'Archiving', value: 'Off' });
  } else {
    const archiver = await tryOne(conn, 'SELECT archived_count, failed_count, last_failed_time, last_archived_time FROM pg_stat_archiver');
    const failed = Number(archiver?.failed_count) || 0;
    facts.push({ key: 'archive', label: 'Archiving', value: archiver ? `${Number(archiver.archived_count).toLocaleString('en-IN')} archived${failed ? ` · ${failed} failed` : ''}` : 'On', tone: failed ? 'warn' : 'ok' });
    if (failed && archiver.last_failed_time && (!archiver.last_archived_time || archiver.last_failed_time > archiver.last_archived_time)) {
      issues.push({ level: 'warn', title: 'WAL archiving is failing', text: `The last archive attempt failed at ${new Date(archiver.last_failed_time).toLocaleString('en-IN')}. WAL files stay on disk until archiving works again. Check archive_command in the server log.` });
    }
  }

  const replicas = await tryAll(conn, `SELECT application_name, state, extract(epoch FROM replay_lag)::float AS lag FROM pg_stat_replication`);
  if (replicas) {
    const maxLag = replicas.reduce((max, r) => Math.max(max, Number(r.lag) || 0), 0);
    facts.push({ key: 'replicas', label: 'Replicas', value: replicas.length ? `${replicas.length} · lag ${maxLag.toFixed(1)} s` : 'None', tone: maxLag > 30 ? 'warn' : undefined });
  }

  const slots = await tryAll(conn, `
    SELECT slot_name, slot_type, active,
           pg_wal_lsn_diff(CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END, restart_lsn)::bigint AS retained
    FROM pg_replication_slots`);
  if (slots) {
    const retained = slots.reduce((sum, s) => sum + (Number(s.retained) || 0), 0);
    facts.push({ key: 'slots', label: 'Replication slots', value: slots.length ? `${slots.length} · holding ${formatBytes(retained)}` : 'None' });
    slots.filter((s) => !s.active && Number(s.retained) > 1024 ** 3).forEach((s) => {
      issues.push({
        level: 'warn',
        title: `Slot ${s.slot_name} is not in use`,
        text: `It is keeping ${formatBytes(s.retained)} of WAL on disk. WAL keeps growing until the slot is used again or dropped.`,
        fix: `SELECT pg_drop_replication_slot('${String(s.slot_name).replace(/'/g, "''")}');`,
      });
    });
  }

  let ready = true;
  try {
    await conn.query('SELECT 1 FROM pg_stat_user_tables LIMIT 1');
  } catch {
    ready = false;
    issues.push({ level: 'error', title: 'Table statistics cannot be read', text: 'The connection user cannot read pg_stat_user_tables.', fix: `GRANT pg_monitor TO ${roleName(connection)};` });
  }
  if (!walDir) {
    issues.push({ level: 'info', title: 'WAL file sizes are hidden', text: 'Listing the WAL folder needs the pg_monitor role.', fix: `GRANT pg_monitor TO ${roleName(connection)};` });
  }
  issues.push({
    level: 'info',
    title: 'Row changes are counted, not read from the WAL',
    text: `Every 15 seconds Allatone counts inserted, updated and deleted rows per table in database ${connection.database || 'postgres'}. The values of changed rows are not shown. Changes run from the Allatone query editor show their SQL.`,
  });

  return { ready, method: 'table-stats', facts, issues, sample };
};

const init = async (conn) => {
  const lsn = await readLsn(conn);
  // Stored as [name, inserted, updated, deleted] rows: table names can contain dots
  return { method: 'table-stats', logFile: 'pg_stat_user_tables', position: 0, cursor: { tables: toRows(await readCounters(conn)), lsn: lsn?.lsn || '' } };
};

const poll = async (conn, state, connection) => {
  const current = await readCounters(conn);
  const lsn = await readLsn(conn);
  const previous = fromRows(state.cursor?.tables);
  const database = connection.database || 'postgres';
  const events = previous ? diffCounters(previous, current, database) : [];
  const position = lsn?.lsn ? `LSN ${lsn.lsn}` : '';
  events.forEach((event) => { event.position = position; });
  return { events, logFile: 'pg_stat_user_tables', position: 0, cursor: { tables: toRows(current), lsn: lsn?.lsn || '' } };
};

module.exports = { getStatus, init, poll, diffCounters };
