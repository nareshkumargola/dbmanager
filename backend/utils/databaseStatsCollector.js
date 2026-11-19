// The numbers on a connection's Overview cards, for one database: size, tables, active
// connections and triggers. Used by GET /connections/:id/stats and by the hourly history
// snapshot, so both always count the same way.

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
    const [size] = await conn.execute(`
      SELECT
        ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS sizeMB
      FROM information_schema.tables
      WHERE table_schema = ?
    `, [database]);

    const [tables] = await conn.execute(`
      SELECT COUNT(*) as count
      FROM information_schema.tables
      WHERE table_schema = ?
    `, [database]);

    const [processes] = await conn.execute('SHOW PROCESSLIST');

    return {
      type: 'mysql',
      database,
      sizeMB: size[0]?.sizeMB || 0,
      totalTables: tables[0]?.count || 0,
      activeConnections: processes.length,
      triggers: await tryNumber(async () => {
        const [rows] = await conn.execute('SELECT COUNT(*) AS count FROM information_schema.triggers WHERE trigger_schema = ?', [database]);
        return rows[0]?.count;
      }),
    };
  }

  if (type === 'postgresql') {
    const size = await conn.query(
      `SELECT pg_size_pretty(pg_database_size($1)) AS size, pg_database_size($1) AS size_bytes`,
      [database]
    );
    const tables = await conn.query(`
      SELECT COUNT(*) FROM information_schema.tables
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
        AND table_type IN ('BASE TABLE', 'VIEW')
    `);
    return {
      type: 'postgresql',
      database,
      size: size.rows[0]?.size || '0 MB',
      sizeMB: Math.round((Number(size.rows[0]?.size_bytes || 0) / 1024 / 1024) * 100) / 100,
      totalTables: parseInt(tables.rows[0]?.count || 0, 10),
      activeConnections: await tryNumber(async () => (await conn.query('SELECT COUNT(*) AS count FROM pg_stat_activity WHERE datname = $1', [database])).rows[0]?.count),
      triggers: await tryNumber(async () => (await conn.query(`
        SELECT COUNT(DISTINCT trigger_schema || '.' || trigger_name) AS count FROM information_schema.triggers
        WHERE trigger_schema NOT IN ('pg_catalog', 'information_schema')
      `)).rows[0]?.count),
    };
  }

  if (type === 'mongodb') {
    const db = conn.db(database || 'test');
    const dbStats = await db.stats();
    return {
      type: 'mongodb',
      database,
      collections: dbStats.collections || 0,
      totalTables: dbStats.collections || 0,
      documents: dbStats.objects,
      sizeMB: (dbStats.dataSize / 1024 / 1024).toFixed(2),
      // Needs the serverStatus privilege; left empty when the user lacks it
      activeConnections: await tryNumber(async () => (await db.admin().serverStatus()).connections?.current),
    };
  }

  if (type === 'oracle') {
    const sizeResult = await conn.execute(`
      SELECT ROUND(SUM(bytes) / 1024 / 1024, 2) AS SIZEMB FROM user_segments
    `);
    const tablesResult = await conn.execute(`
      SELECT COUNT(*) AS COUNT FROM user_tables
    `);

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
      sizeMB: sizeResult.rows[0]?.SIZEMB || sizeResult.rows[0]?.sizemb || 0,
      totalTables: tablesResult.rows[0]?.COUNT || tablesResult.rows[0]?.count || 0,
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
