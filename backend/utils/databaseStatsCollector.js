// The numbers on a connection's Overview cards, for one database: size, tables, active
// connections and triggers. Used by GET /connections/:id/stats and by the hourly history
// snapshot, so both always count the same way.

const { USER_SCHEMAS } = require('./pgCatalog');

// Extras are best-effort: a missing privilege must not break the whole card row
const tryNumber = async (read) => {
  try {
    const value = Number(await read());
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

const collectDatabaseStats = async (conn, type, database) => {
  if (type === 'mysql') {
    // Each number on its own, so a slow size query or a missing privilege leaves the rest
    const sizeMB = await tryNumber(async () => {
      const [rows] = await conn.execute('SELECT ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS sizeMB FROM information_schema.tables WHERE table_schema = ?', [database]);
      return rows[0]?.sizeMB ?? 0;
    });
    const totalTables = await tryNumber(async () => {
      const [rows] = await conn.execute('SELECT COUNT(*) AS count FROM information_schema.tables WHERE table_schema = ?', [database]);
      return rows[0]?.count;
    });
    // Threads connected to this database (the processlist shows other users' threads only with PROCESS)
    const activeConnections = await tryNumber(async () => {
      const [rows] = await conn.query('SHOW PROCESSLIST');
      return rows.length;
    });

    return {
      type: 'mysql',
      database,
      sizeMB: sizeMB ?? 0,
      totalTables: totalTables ?? 0,
      activeConnections,
      triggers: await tryNumber(async () => {
        const [rows] = await conn.execute('SELECT COUNT(*) AS count FROM information_schema.triggers WHERE trigger_schema = ?', [database]);
        return rows[0]?.count;
      }),
    };
  }

  if (type === 'postgresql') {
    // Instant size from statistics on the first look, the exact size once it has been measured
    const { databaseSize } = require('./pgCatalog');
    const { formatBytes } = require('../services/changeLog/common');
    const measured = await databaseSize(conn, database);
    // Tables and views from pg_catalog: quick on big databases, and not limited by the login's privileges
    const tableCount = await tryNumber(async () => (await conn.query(`
      SELECT count(*) AS count FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${USER_SCHEMAS}`)).rows[0]?.count);
    return {
      type: 'postgresql',
      database,
      size: formatBytes(measured.bytes),
      sizeMB: Math.round((measured.bytes / 1024 / 1024) * 100) / 100,
      sizeEstimated: !measured.exact,
      totalTables: tableCount ?? 0,
      activeConnections: await tryNumber(async () => (await conn.query('SELECT COUNT(*) AS count FROM pg_stat_activity WHERE datname = $1', [database])).rows[0]?.count),
      triggers: await tryNumber(async () => (await conn.query(`
        SELECT count(*) AS count FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND ${USER_SCHEMAS}`)).rows[0]?.count),
    };
  }

  if (type === 'mongodb') {
    const db = conn.db(database || 'test');
    // Without the dbStats privilege the collection count is still shown; size stays empty
    const { databaseStats, listCollections } = require('./mongoCatalog');
    const dbStats = await databaseStats(db);
    // dbStats also counts MongoDB's own system.* collections; count the user's collections instead
    const collectionCount = await tryNumber(async () => (await listCollections(db))
      .filter((c) => c.type !== 'view' && !c.options?.viewOn && !c.name.startsWith('system.')).length);
    return {
      type: 'mongodb',
      database,
      collections: collectionCount ?? dbStats.collections ?? 0,
      totalTables: collectionCount ?? dbStats.collections ?? 0,
      documents: dbStats.objects,
      sizeMB: Number.isFinite(dbStats.dataSize) ? (dbStats.dataSize / 1024 / 1024).toFixed(2) : undefined,
      // Needs the serverStatus privilege; left empty when the user lacks it
      activeConnections: await tryNumber(async () => (await db.admin().serverStatus()).connections?.current),
    };
  }

  if (type === 'oracle') {
    // Each number on its own, so a missing privilege leaves the rest
    const sizeMB = await tryNumber(async () => {
      const result = await conn.execute('SELECT ROUND(NVL(SUM(bytes), 0) / 1024 / 1024, 2) AS SIZEMB FROM user_segments');
      return result.rows[0]?.SIZEMB ?? result.rows[0]?.sizemb;
    });
    const tableCount = await tryNumber(async () => {
      const result = await conn.execute("SELECT COUNT(*) AS COUNT FROM user_tables WHERE table_name NOT LIKE 'BIN$%'");
      return result.rows[0]?.COUNT ?? result.rows[0]?.count;
    });

    let activeConnections = 1;
    try {
      const connResult = await conn.execute(`
        SELECT COUNT(*) AS COUNT FROM v$session WHERE status = 'ACTIVE'
      `);
      activeConnections = connResult.rows[0]?.COUNT || connResult.rows[0]?.count || 1;
    } catch {
      // Fallback
    }

    return {
      type: 'oracle',
      database,
      sizeMB: sizeMB ?? 0,
      totalTables: tableCount ?? 0,
      activeConnections,
      triggers: await tryNumber(async () => {
        const result = await conn.execute('SELECT COUNT(*) AS COUNT FROM user_triggers');
        return result.rows[0]?.COUNT ?? result.rows[0]?.count;
      }),
    };
  }

  return {};
};

module.exports = { collectDatabaseStats };
