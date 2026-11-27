// PostgreSQL object lookups straight from pg_catalog.
// information_schema is avoided on purpose: it only lists objects the login has privileges on,
// and it is very slow on large databases. Sizes use the table oid, so a schema the login cannot
// use does not make the whole query fail with "permission denied for schema".

const USER_SCHEMAS = `n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%'`;

const versionCache = new WeakMap();
const serverVersion = async (conn) => {
  if (versionCache.has(conn)) return versionCache.get(conn);
  const { rows } = await conn.query("SELECT current_setting('server_version_num')::int AS v");
  const version = Number(rows[0]?.v) || 0;
  versionCache.set(conn, version);
  return version;
};

// pg_proc.prokind exists from PostgreSQL 11; before that there were no procedures
const routineFilter = async (conn, kind) => {
  if ((await serverVersion(conn)) >= 110000) return `p.prokind = '${kind === 'procedure' ? 'p' : 'f'}'`;
  return kind === 'procedure' ? 'false' : 'NOT p.proisagg AND NOT p.proiswindow';
};

const count = async (conn, sql) => {
  try {
    const { rows } = await conn.query(sql);
    return Number(rows[0]?.count) || 0;
  } catch (err) {
    console.warn('PostgreSQL count skipped:', err.message);
    return 0;
  }
};

/** Counts for the database sidebar. Each number is read on its own, so one failure leaves the rest. */
const objectCounts = async (conn) => {
  const counts = { totalTables: 0, views: 0, procedures: 0, functions: 0, triggers: 0, indexes: 0, constraints: 0 };
  try {
    const { rows: [r] } = await conn.query(`
      SELECT count(*) FILTER (WHERE c.relkind IN ('r', 'p')) AS tables,
             count(*) FILTER (WHERE c.relkind IN ('v', 'm')) AS views,
             count(*) FILTER (WHERE c.relkind IN ('i', 'I')) AS indexes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${USER_SCHEMAS}`);
    counts.totalTables = Number(r.tables) || 0;
    counts.views = Number(r.views) || 0;
    counts.indexes = Number(r.indexes) || 0;
  } catch (err) {
    console.warn('PostgreSQL relation counts skipped:', err.message);
  }
  counts.functions = await count(conn, `SELECT count(*) AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${USER_SCHEMAS} AND ${await routineFilter(conn, 'function')}`);
  counts.procedures = await count(conn, `SELECT count(*) AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${USER_SCHEMAS} AND ${await routineFilter(conn, 'procedure')}`);
  counts.triggers = await count(conn, `SELECT count(*) AS count FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND ${USER_SCHEMAS}`);
  counts.constraints = await count(conn, `SELECT count(*) AS count FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${USER_SCHEMAS}`);
  return counts;
};

/** Tables (and partitions) with estimated rows and total size. order: 'name' or 'size'. */
const listTables = async (conn, { limit, offset, order = 'name' }) => {
  const { rows } = await conn.query(`
    SELECT c.relname AS table_name, n.nspname AS table_schema, c.reltuples AS row_estimate,
           pg_total_relation_size(c.oid) AS size_bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p') AND ${USER_SCHEMAS}
    ORDER BY ${order === 'size' ? 'pg_total_relation_size(c.oid) DESC, c.relname' : 'c.relname, n.nspname'}
    LIMIT $1 OFFSET $2`, [limit, offset]);
  return rows;
};

const CONSTRAINT_TYPES = { p: 'PRIMARY KEY', f: 'FOREIGN KEY', u: 'UNIQUE', c: 'CHECK', x: 'EXCLUDE', t: 'CONSTRAINT TRIGGER', n: 'NOT NULL' };

const listConstraints = async (conn) => {
  const { rows } = await conn.query(`
    SELECT con.conname AS name, c.relname AS table_name, n.nspname AS schema, con.contype
    FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE ${USER_SCHEMAS}
    ORDER BY c.relname, con.conname`);
  return rows.map((r) => ({ ...r, constraint_type: CONSTRAINT_TYPES[r.contype] || r.contype }));
};

// tgtype bits: 2 BEFORE, 4 INSERT, 8 DELETE, 16 UPDATE, 32 TRUNCATE, 64 INSTEAD OF
const triggerEvents = (tgtype) => [[4, 'INSERT'], [16, 'UPDATE'], [8, 'DELETE'], [32, 'TRUNCATE']].filter(([bit]) => tgtype & bit).map(([, name]) => name).join(' OR ');

const listTriggers = async (conn) => {
  const { rows } = await conn.query(`
    SELECT t.tgname AS name, t.tgtype::int AS tgtype, c.relname AS table_name, n.nspname AS schema,
           pg_get_triggerdef(t.oid) AS statement
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE NOT t.tgisinternal AND ${USER_SCHEMAS}
    ORDER BY t.tgname`);
  return rows.map((r) => ({ ...r, event: triggerEvents(r.tgtype) }));
};

module.exports = { USER_SCHEMAS, serverVersion, routineFilter, objectCounts, listTables, listConstraints, listTriggers };
