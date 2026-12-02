// PostgreSQL object lookups straight from pg_catalog.
// information_schema is avoided on purpose: it only lists objects the login has privileges on,
// and it is very slow on large databases. Sizes use the table oid, so a schema the login cannot
// use does not make the whole query fail with "permission denied for schema".

const { Client } = require('pg');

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
  // The other four at the same time
  const [functionFilter, procedureFilter] = await Promise.all([routineFilter(conn, 'function'), routineFilter(conn, 'procedure')]);
  [counts.functions, counts.procedures, counts.triggers, counts.constraints] = await Promise.all([
    count(conn, `SELECT count(*) AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${USER_SCHEMAS} AND ${functionFilter}`),
    count(conn, `SELECT count(*) AS count FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE ${USER_SCHEMAS} AND ${procedureFilter}`),
    count(conn, `SELECT count(*) AS count FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND ${USER_SCHEMAS}`),
    count(conn, `SELECT count(*) AS count FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE ${USER_SCHEMAS}`),
  ]);
  return counts;
};

/**
 * Tables (and partitions) with estimated rows and total size. order: 'name' or 'size'.
 * The exact size (pg_total_relation_size reads the files) is only worked out for the page shown.
 * For 'size', the page is picked by the planner statistics (table + TOAST + index pages), which
 * needs no file access, and then sorted by the exact size.
 */
const listTables = async (conn, { limit, offset, order = 'name' }) => {
  const pick = order === 'size'
    ? `SELECT c.oid, c.relname, n.nspname, c.reltuples,
              c.relpages
              + COALESCE((SELECT t.relpages FROM pg_class t WHERE t.oid = c.reltoastrelid), 0)
              + COALESCE((SELECT sum(i.relpages) FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid WHERE x.indrelid = c.oid), 0) AS est_pages
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND ${USER_SCHEMAS}
       ORDER BY est_pages DESC, c.relname
       LIMIT $1 OFFSET $2`
    : `SELECT c.oid, c.relname, n.nspname, c.reltuples
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'p') AND ${USER_SCHEMAS}
       ORDER BY c.relname, n.nspname
       LIMIT $1 OFFSET $2`;
  const { rows } = await conn.query(`
    SELECT p.relname AS table_name, p.nspname AS table_schema, p.reltuples AS row_estimate,
           pg_total_relation_size(p.oid) AS size_bytes
    FROM (${pick}) p
    ORDER BY ${order === 'size' ? 'size_bytes DESC, p.relname' : 'p.relname, p.nspname'}`, [limit, offset]);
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

// ---- Database size without the wait ----
// pg_database_size reads every file of the database, which takes many seconds when there are
// thousands of tables. The size from the planner statistics (relpages) is instant and close;
// the exact size is worked out once in the background and used for the next 15 minutes.
const EXACT_SIZE_TTL = 15 * 60 * 1000;
const exactSizes = new WeakMap(); // per database pool
const measuring = new WeakSet();

// Slow reads such as pg_database_size run on their own short-lived connection, never on one of
// the pool's few connections: there they kept a connection busy for many seconds (more on big
// databases) and people's own queries failed with "timeout exceeded when trying to connect".
const SIDE_QUERY_TIMEOUT_MS = 5 * 60 * 1000;
const runOnSideConnection = async (pool, sql, params = []) => {
  const o = pool?.options;
  // Not a real pool (for example in a test): just use what was given
  if (!o || (!o.host && !o.connectionString)) return pool.query(sql, params);
  const client = new Client({
    host: o.host,
    port: o.port,
    user: o.user,
    password: o.password,
    database: o.database,
    connectionString: o.connectionString,
    ssl: o.ssl,
    connectionTimeoutMillis: o.connectionTimeoutMillis || 10000,
    statement_timeout: SIDE_QUERY_TIMEOUT_MS,
    application_name: 'allatone-dms-size',
  });
  client.on('error', () => {});
  await client.connect();
  try {
    return await client.query(sql, params);
  } finally {
    client.end().catch(() => {});
  }
};

const databaseSize = async (conn, database) => {
  const known = exactSizes.get(conn);
  if (known && Date.now() - known.at < EXACT_SIZE_TTL) return { bytes: known.bytes, exact: true };

  // One exact measurement at a time per database, in the background
  if (!measuring.has(conn)) {
    measuring.add(conn);
    runOnSideConnection(conn, 'SELECT pg_database_size($1)::bigint AS bytes', [database])
      .then(({ rows }) => exactSizes.set(conn, { bytes: Number(rows[0].bytes), at: Date.now() }))
      .catch((err) => console.warn('Exact database size skipped:', err.message))
      .finally(() => measuring.delete(conn));
  }
  // An older exact figure is still closer than the estimate
  if (known) return { bytes: known.bytes, exact: true };
  const { rows: [r] } = await conn.query(
    "SELECT COALESCE(sum(relpages), 0)::bigint * current_setting('block_size')::bigint AS bytes FROM pg_class",
  );
  return { bytes: Number(r.bytes) || 0, exact: false };
};

// Same style as pg_size_pretty ("241 MB"), worked out here so no query is needed
const formatBytes = (bytes) => {
  const units = ['bytes', 'kB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, Number(bytes) || 0);
  let unit = 0;
  while (value >= 10240 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${Math.round(value)} ${units[unit]}`;
};

// ---- Help for names typed without quotes ----
// PostgreSQL folds unquoted names to lower case, so scheme.GroupResult looks for scheme.groupresult.
// When that fails and the real object differs only in case, suggest the query with the name quoted.

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;
// Quote only when needed (upper case, spaces or other characters)
const identFor = (name) => (/^[a-z_][a-z0-9_$]*$/.test(name) ? name : quoteIdent(name));
const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Applies a replacement only outside string literals, quoted identifiers and comments
const replaceInCode = (sql, pattern, replacement) => {
  const parts = String(sql).split(/('(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|\$\$[\s\S]*?\$\$)/);
  let changed = false;
  const out = parts.map((part, index) => {
    if (index % 2 === 1) return part;
    const next = part.replace(pattern, replacement);
    if (next !== part) changed = true;
    return next;
  });
  return changed ? out.join('') : null;
};

// The table is not here in any case: say whether the schema exists in this database, or whether a
// table of that name sits in another schema. Each PostgreSQL database is separate, so a table in
// another database cannot be reached from this one.
const whereIsIt = async (conn, schema, table) => {
  const { rows: [{ db }] } = await conn.query('SELECT current_database() AS db');
  const { rows: others } = await conn.query(`
    SELECT n.nspname AS schema, c.relname AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE lower(c.relname) = lower($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_SCHEMAS}
    ORDER BY n.nspname LIMIT 3`, [table]);
  if (others.length) {
    const places = others.map((o) => `${identFor(o.schema)}.${quoteIdent(o.name)}`).join(', ');
    return { hint: `There is no ${schema ? `${schema}.` : ''}${table} in database "${db}", but there is ${places}. Use that name, or pick the database that holds the table you meant.` };
  }
  if (schema) {
    const { rows: schemas } = await conn.query('SELECT nspname FROM pg_namespace WHERE lower(nspname) = lower($1)', [schema]);
    if (!schemas.length) {
      return { hint: `You are on database "${db}", which has no schema "${schema}". Every PostgreSQL database is separate: pick the database that holds this table in the list on the left (the active database is shown at the top), then run the query again.` };
    }
  }
  return { hint: `Database "${db}" has no table "${table}"${schema ? ` in schema "${schema}"` : ''}. Check the name, or pick the database that holds it in the list on the left.` };
};

/**
 * For "relation ... does not exist" (42P01) and "column ... does not exist" (42703):
 * { hint, suggestedQuery } when the object exists with different upper/lower case, otherwise null.
 */
const caseSuggestion = async (conn, query, err) => {
  if (!err || !['42P01', '42703'].includes(err.code)) return null;

  if (err.code === '42P01') {
    const missing = (String(err.message).match(/relation "([^"]+)" does not exist/) || [])[1];
    if (!missing) return null;
    const dot = missing.lastIndexOf('.');
    const schema = dot > 0 ? missing.slice(0, dot) : null;
    const table = dot > 0 ? missing.slice(dot + 1) : missing;
    const { rows } = await conn.query(`
      SELECT n.nspname AS schema, c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE lower(c.relname) = lower($1) AND c.relname <> $1
        AND ($2::text IS NULL OR lower(n.nspname) = lower($2))
        AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_SCHEMAS}
      LIMIT 2`, [table, schema]);
    if (rows.length !== 1) return whereIsIt(conn, schema, table);
    const real = rows[0];
    const fixedName = schema ? `${identFor(real.schema)}.${quoteIdent(real.name)}` : quoteIdent(real.name);
    // schema.table (any case, with optional spaces round the dot), or the bare table name
    const pattern = schema
      ? new RegExp(`(?<![\\w$."])${escapeRegex(schema)}\\s*\\.\\s*${escapeRegex(table)}(?![\\w$"])`, 'gi')
      : new RegExp(`(?<![\\w$."])${escapeRegex(table)}(?![\\w$"])`, 'gi');
    const suggestedQuery = replaceInCode(query, pattern, fixedName);
    return {
      hint: `PostgreSQL reads names without quotes in lower case. The ${real.schema !== 'public' || schema ? `table is ${real.schema}.${real.name}` : `table is ${real.name}`}, so write it as ${fixedName}.`,
      suggestedQuery,
    };
  }

  // 42703: column "groupid" does not exist, or column g.groupid does not exist
  const column = (String(err.message).match(/column (?:"([^"]+)"|[\w$]+\.([\w$]+)|([\w$]+)) does not exist/) || []).slice(1).find(Boolean);
  if (!column) return null;
  const { rows } = await conn.query(`
    SELECT DISTINCT a.attname AS name
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE lower(a.attname) = lower($1) AND a.attname <> $1 AND a.attnum > 0 AND NOT a.attisdropped
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_SCHEMAS}
    LIMIT 2`, [column]);
  if (rows.length !== 1) return null;
  const real = rows[0].name;
  const suggestedQuery = replaceInCode(query, new RegExp(`(?<![\\w$"])${escapeRegex(column)}(?![\\w$"])`, 'gi'), quoteIdent(real));
  return {
    hint: `PostgreSQL reads names without quotes in lower case. The column is ${real}, so write it as ${quoteIdent(real)}.`,
    suggestedQuery,
  };
};

module.exports = { databaseSize, runOnSideConnection, formatBytes, USER_SCHEMAS, serverVersion, routineFilter, objectCounts, listTables, listConstraints, listTriggers, caseSuggestion, quoteIdent, replaceInCode };
