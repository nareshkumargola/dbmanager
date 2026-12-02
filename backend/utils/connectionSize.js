// Total size of everything a connection holds, read with one query per engine (no extra pools),
// and kept for a few minutes so lists of connections stay quick.
//   MySQL       data + index size of every schema except the system ones
//   PostgreSQL  pg_database_size of every database the login may connect to
//   MongoDB     sizeOnDisk of every database (listDatabases), or the connection's own database
//   Oracle      segments of the login's schema

const { runOnSideConnection } = require('./pgCatalog');

const CACHE_MS = 5 * 60 * 1000;
const cache = new Map();
// A measurement already running is shared, so many pages asking at once start only one
const inFlight = new Map();

const MYSQL_SYSTEM = ['information_schema', 'performance_schema', 'mysql', 'sys'];
const MONGO_SYSTEM = ['admin', 'local', 'config'];

const perDatabase = async (conn, type, connection) => {
  if (type === 'mysql') {
    const [rows] = await conn.query(
      `SELECT table_schema AS db, SUM(data_length + index_length) AS bytes
       FROM information_schema.tables WHERE table_schema NOT IN (?) GROUP BY table_schema`,
      [MYSQL_SYSTEM],
    );
    return rows.map((r) => ({ name: r.db, bytes: Number(r.bytes) || 0 }));
  }

  if (type === 'postgresql') {
    // Reads the files of every database: slow, so it runs on its own connection, not the shared pool
    const { rows } = await runOnSideConnection(conn, `
      SELECT datname AS db,
             CASE WHEN has_database_privilege(datname, 'CONNECT') THEN pg_database_size(datname) END AS bytes
      FROM pg_database WHERE NOT datistemplate AND datallowconn`);
    return rows.map((r) => ({ name: r.db, bytes: r.bytes === null ? null : Number(r.bytes) }));
  }

  if (type === 'mongodb') {
    try {
      const result = await conn.db('admin').command({ listDatabases: 1, nameOnly: false, authorizedDatabases: true });
      return result.databases
        .filter((d) => !MONGO_SYSTEM.includes(d.name))
        .map((d) => ({ name: d.name, bytes: Number.isFinite(Number(d.sizeOnDisk)) ? Number(d.sizeOnDisk) : null }));
    } catch {
      // Without listDatabases, measure the database the connection points at
      const name = connection.database || 'test';
      const stats = await conn.db(name).stats();
      return [{ name, bytes: Number(stats.storageSize ?? stats.dataSize) || 0 }];
    }
  }

  if (type === 'oracle') {
    const result = await conn.execute('SELECT NVL(SUM(bytes), 0) AS BYTES FROM user_segments');
    return [{ name: connection.database || connection.username, bytes: Number(result.rows[0]?.BYTES ?? result.rows[0]?.bytes) || 0 }];
  }

  return [];
};

/**
 * Total size for a connection. allowed: database names the person may see, or null for all.
 * Returns { sizeBytes, databases, unknown } where unknown counts databases whose size could not be read.
 */
const connectionSize = async (conn, type, connection, allowed = null) => {
  const key = `${connection._id}|${allowed ? [...allowed].sort().join(',') : '*'}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return { ...hit.value, cached: true };

  if (inFlight.has(key)) return inFlight.get(key);
  const measuring = (async () => {
    let list = await perDatabase(conn, type, connection);
    if (allowed && type !== 'oracle') list = list.filter((d) => allowed.includes(d.name));
    const known = list.filter((d) => d.bytes !== null);
    const value = {
      sizeBytes: known.reduce((sum, d) => sum + d.bytes, 0),
      databases: list.length,
      unknown: list.length - known.length,
      measuredAt: new Date().toISOString(),
    };
    cache.set(key, { at: Date.now(), value });
    return value;
  })();
  inFlight.set(key, measuring);
  try {
    return await measuring;
  } finally {
    inFlight.delete(key);
  }
};

const forgetConnectionSize = (connectionId) => {
  for (const key of cache.keys()) if (key.startsWith(`${connectionId}|`)) cache.delete(key);
};

module.exports = { connectionSize, forgetConnectionSize };
