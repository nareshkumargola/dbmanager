const { getConnection } = require('../connections/connectionManager');
const Connection = require('../models/connectionModel');
const MonitoringSnapshot = require('../models/monitoringSnapshotModel');
const Alert = require('../models/alertModel');
const { getOracleMonitoringMetrics } = require('../utils/oracleMonitoringUtils');
const pgCatalog = require('../utils/pgCatalog');
const { formatBytes } = require('../services/changeLog/common');

// ─── HELPER: Group snapshots by hour ──────────────────
const groupByHour = (snapshots) => {
  const grouped = {};
  snapshots.forEach(snap => {
    const hour = new Date(snap.createdAt);
    hour.setMinutes(0, 0, 0);
    const key = hour.toISOString();
    if (!grouped[key]) {
      grouped[key] = [];
    }
    grouped[key].push(snap);
  });
  return grouped;
};

// ─── HELPER: Calculate average for hour ──────────────
const getHourlyAverage = (snapshots, includeDate = false) => {
  if (snapshots.length === 0) return null;
  
  const dateObj = new Date(snapshots[0].createdAt);
  const timeLabel = includeDate
    ? dateObj.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) + ', ' + dateObj.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : dateObj.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false });

  const avg = {
    hour: timeLabel,
    activeConnections: Math.round(snapshots.reduce((sum, s) => sum + s.activeConnections, 0) / snapshots.length),
    maxConnections: snapshots[snapshots.length - 1]?.maxConnections || 0,
    queriesPerSecond: parseFloat((snapshots.reduce((sum, s) => sum + s.queriesPerSecond, 0) / snapshots.length).toFixed(2)),
    slowQueries: Math.round(snapshots.reduce((sum, s) => sum + s.slowQueries, 0) / snapshots.length),
    sizeMB: parseFloat((snapshots.reduce((sum, s) => sum + s.sizeMB, 0) / snapshots.length).toFixed(2)),
    totalTables: snapshots[snapshots.length - 1]?.totalTables || 0,
    bytesSent: Math.round(snapshots.reduce((sum, s) => sum + (s.bytesSent || 0), 0) / snapshots.length),
    bytesReceived: Math.round(snapshots.reduce((sum, s) => sum + (s.bytesReceived || 0), 0) / snapshots.length),
    uptime: snapshots[snapshots.length - 1]?.uptime || 0,
    cacheHitRate: parseFloat((snapshots.reduce((sum, s) => sum + (s.cacheHitRate || 0), 0) / snapshots.length).toFixed(2)),
    commits: snapshots[snapshots.length - 1]?.commits || 0,
    rollbacks: snapshots[snapshots.length - 1]?.rollbacks || 0,
    blocksRead: snapshots[snapshots.length - 1]?.blocksRead || 0,
    blocksHit: snapshots[snapshots.length - 1]?.blocksHit || 0,
    totalCollections: snapshots[snapshots.length - 1]?.totalCollections || 0,
    totalDocuments: snapshots[snapshots.length - 1]?.totalDocuments || 0,
  };
  return avg;
};

exports.getDashboardPerformanceOverview = async (req, res) => {
  try {
    const connectionQuery = req.user.role === 'admin'
      ? {}
      : {
          $or: [
            { user: req.user.id },
            { allowedUsers: req.user.id },
          ],
        };
    const connections = await Connection.find(connectionQuery)
      .select('_id name type cloudProvider')
      .lean();

    if (connections.length === 0) {
      return res.status(200).json({
        success: true,
        data: { connections: [], history: [], updatedAt: null },
      });
    }

    const connectionIds = connections.map((connection) => connection._id);
    const now = Date.now();
    const oneHourAgo = new Date(now - 60 * 60 * 1000);
    const currentSnapshotCutoff = new Date(now - 3 * 60 * 1000);
    const snapshots = await MonitoringSnapshot.find({
      connection: { $in: connectionIds },
      createdAt: { $gte: oneHourAgo },
    })
      .select('connection type activeConnections maxConnections queriesPerSecond slowQueries sizeMB createdAt')
      .sort({ createdAt: 1 })
      .lean();

    const latestByConnection = new Map();
    const buckets = new Map();
    const bucketDuration = 5 * 60 * 1000;

    snapshots.forEach((snapshot) => {
      const connectionId = snapshot.connection.toString();
      if (snapshot.createdAt >= currentSnapshotCutoff) {
        latestByConnection.set(connectionId, snapshot);
      }

      const bucketTime = Math.floor(new Date(snapshot.createdAt).getTime() / bucketDuration) * bucketDuration;
      if (!buckets.has(bucketTime)) buckets.set(bucketTime, new Map());
      buckets.get(bucketTime).set(connectionId, snapshot);
    });

    const overviewConnections = connections.map((connection) => {
      const snapshot = latestByConnection.get(connection._id.toString());
      return {
        id: connection._id,
        name: connection.name,
        type: connection.type,
        source: connection.cloudProvider ? 'cloud' : 'database',
        activeConnections: snapshot?.activeConnections ?? null,
        maxConnections: snapshot?.maxConnections ?? null,
        queriesPerSecond: snapshot?.queriesPerSecond ?? null,
        slowQueries: snapshot?.slowQueries ?? null,
        sizeMB: snapshot?.sizeMB ?? null,
        createdAt: snapshot?.createdAt ?? null,
      };
    });

    const history = [...buckets.entries()]
      .sort(([timeA], [timeB]) => timeA - timeB)
      .map(([bucketTime, connectionSnapshots]) => {
        const samples = [...connectionSnapshots.values()];
        return {
          timestamp: new Date(bucketTime),
          queriesPerSecond: Number(samples
            .reduce((total, snapshot) => total + (snapshot.queriesPerSecond || 0), 0)
            .toFixed(2)),
          activeConnections: samples.reduce(
            (total, snapshot) => total + (snapshot.activeConnections || 0),
            0
          ),
          connections: Object.fromEntries([...connectionSnapshots.entries()].map(([connectionId, snapshot]) => [
            connectionId,
            {
              queriesPerSecond: snapshot.queriesPerSecond || 0,
              activeConnections: snapshot.activeConnections || 0,
            },
          ])),
        };
      });

    const latestTimestamp = overviewConnections.reduce((latest, connection) => {
      if (!connection.createdAt) return latest;
      return !latest || connection.createdAt > latest ? connection.createdAt : latest;
    }, null);

    res.status(200).json({
      success: true,
      data: {
        connections: overviewConnections,
        history,
        updatedAt: latestTimestamp,
      },
    });
  } catch (err) {
    console.error('Dashboard performance overview error:', err);
    res.status(500).json({ message: 'Error fetching performance overview', error: err.message });
  }
};

exports.getMonitoringData = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    const database = req.query.database || connection.database;
    const { conn, type } = await getConnection(connection, database);
    let data = {};

    if (type === 'mysql') {
      // Active connections
      const [processes] = await conn.execute('SHOW PROCESSLIST');

      // Global status
      const [status] = await conn.execute('SHOW GLOBAL STATUS');
      const statusMap = {};
      status.forEach(s => { statusMap[s.Variable_name] = s.Value; });

      // Global variables
      const [variables] = await conn.execute('SHOW GLOBAL VARIABLES');
      const varMap = {};
      variables.forEach(v => { varMap[v.Variable_name] = v.Value; });

      let sizeMB = 0;
      let totalTables = 0;
      if (database) {
        const [sizeResult] = await conn.execute(`
          SELECT 
            ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS sizeMB
          FROM information_schema.tables
          WHERE table_schema = ?
        `, [database]);

        const [tables] = await conn.execute(
          `SELECT TABLE_NAME FROM information_schema.tables WHERE table_schema = ?`,
          [database]
        );

        sizeMB = parseFloat(sizeResult[0]?.sizeMB || 0);
        totalTables = tables.length;
      } else {
        const [sizeResult] = await conn.execute(`
          SELECT 
            ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS sizeMB
          FROM information_schema.tables
          WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys')
        `);

        const [tables] = await conn.execute(`
          SELECT TABLE_NAME FROM information_schema.tables
          WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys')
        `);

        sizeMB = parseFloat(sizeResult[0]?.sizeMB || 0);
        totalTables = tables.length;
      }

      const [slowQ] = await conn.execute(
        "SHOW GLOBAL STATUS LIKE 'Slow_queries'"
      );

      const [questions] = await conn.execute(
        "SHOW GLOBAL STATUS LIKE 'Questions'"
      );
      const [uptime] = await conn.execute(
        "SHOW GLOBAL STATUS LIKE 'Uptime'"
      );

      const uptimeSeconds = parseInt(uptime[0]?.Value || 1);
      const totalQueries = parseInt(questions[0]?.Value || 0);
      const qps = (totalQueries / Math.max(uptimeSeconds, 1)).toFixed(2);

      // Calculate cache hit rate
      const innodbHits = parseInt(statusMap['Innodb_buffer_pool_read_requests'] || 0);
      const innodbReads = parseInt(statusMap['Innodb_buffer_pool_reads'] || 0);
      const cacheHitRate = innodbHits > 0 ? (((innodbHits - innodbReads) / innodbHits) * 100).toFixed(2) : 0;

      data = {
        type: 'mysql',
        activeConnections: processes.length,
        maxConnections: parseInt(varMap['max_connections'] || 100),
        totalTables,
        sizeMB,
        slowQueries: parseInt(slowQ[0]?.Value || 0),
        queriesPerSecond: parseFloat(qps),
        uptime: uptimeSeconds,
        bytesSent: parseInt(statusMap['Bytes_sent'] || 0),
        bytesReceived: parseInt(statusMap['Bytes_received'] || 0),
        innodbHits,
        innodbReads,
        cacheHitRate: parseFloat(cacheHitRate),
      };
    }

    else if (type === 'postgresql') {
      const dbName = database || connection.database || 'postgres';
      const connCount = await conn.query('SELECT count(*) FROM pg_stat_activity');
      const maxConn = await conn.query('SHOW max_connections');
      // Cached size: an exact pg_database_size is measured in the background at most every 15 minutes
      const measuredSize = await pgCatalog.databaseSize(conn, dbName);
      const dbSize = { rows: [{ size: pgCatalog.formatBytes(measuredSize.bytes), size_bytes: measuredSize.bytes }] };
      const tables = await conn.query(`SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${pgCatalog.USER_SCHEMAS}`);
      const stats = await conn.query(`SELECT * FROM pg_stat_database WHERE datname = $1`, [dbName]);

      // Unknown values stay null (shown as "Not reported") rather than a made-up number
      let uptimeSeconds = null;
      try {
        const uptimeRes = await conn.query("SELECT floor(extract(epoch from (now() - pg_postmaster_start_time()))) as uptime");
        const value = parseInt(uptimeRes.rows[0]?.uptime, 10);
        uptimeSeconds = Number.isFinite(value) ? value : null;
      } catch (e) {}

      const commits = parseInt(stats.rows[0]?.xact_commit || 0);
      const rollbacks = parseInt(stats.rows[0]?.xact_rollback || 0);
      const totalTx = commits + rollbacks;
      const qps = uptimeSeconds ? parseFloat((totalTx / Math.max(uptimeSeconds, 1)).toFixed(2)) : null;

      const blocksHit = parseInt(stats.rows[0]?.blks_hit || 0);
      const blocksRead = parseInt(stats.rows[0]?.blks_read || 0);
      const totalBlocks = blocksHit + blocksRead;
      const cacheHitRate = totalBlocks > 0 ? parseFloat(((blocksHit / totalBlocks) * 100).toFixed(2)) : null;
      
      const sizeBytes = parseInt(dbSize.rows[0]?.size_bytes || 0);
      const sizeMB = parseFloat((sizeBytes / 1024 / 1024).toFixed(2));

      let slowQueries = 0;
      try {
        const slowRes = await conn.query("SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND (now() - query_start) > interval '1 second'");
        slowQueries = parseInt(slowRes.rows[0]?.count || 0);
      } catch (e) {}

      data = {
        type: 'postgresql',
        activeConnections: parseInt(connCount.rows[0]?.count || 0),
        maxConnections: parseInt(maxConn.rows[0]?.max_connections || 100),
        size: dbSize.rows[0]?.size || `${sizeMB} MB`,
        sizeMB,
        totalTables: parseInt(tables.rows[0]?.count || 0),
        queriesPerSecond: qps,
        slowQueries,
        uptime: uptimeSeconds,
        // PostgreSQL does not report network bytes (block counters are disk reads, kept below)
        bytesSent: null,
        bytesReceived: null,
        cacheHitRate,
        commits,
        rollbacks,
        blocksRead,
        blocksHit,
      };
    }

    else if (type === 'mongodb') {
      const dbName = database || connection.database || 'test';
      const db = conn.db(dbName);
      const serverStatus = await db.command({ serverStatus: 1 });
      const dbStats = await db.stats();

      // Unknown values stay null (shown as "Not reported") rather than a made-up number
      const uptimeSeconds = Number.isFinite(serverStatus.uptime) ? serverStatus.uptime : null;
      const ops = serverStatus.opcounters || {};
      const totalOps = (ops.insert || 0) + (ops.query || 0) + (ops.update || 0) + (ops.delete || 0);
      const qps = uptimeSeconds ? parseFloat((totalOps / Math.max(uptimeSeconds, 1)).toFixed(2)) : null;

      const sizeMB = parseFloat(((dbStats.dataSize || 0) / 1024 / 1024).toFixed(2));
      const toNumberOrNull = (value) => (value === undefined || value === null ? null : Number(value));
      const bytesSent = toNumberOrNull(serverStatus.network?.bytesOut);
      const bytesReceived = toNumberOrNull(serverStatus.network?.bytesIn);

      let cacheHitRate = null;
      const wtCache = serverStatus.wiredTiger?.cache;
      const wtRequested = wtCache?.['pages requested from the cache'];
      if (wtRequested > 0) {
        const wtMisses = wtCache['pages read into cache'] || 0;
        const rate = parseFloat((((wtRequested - wtMisses) / wtRequested) * 100).toFixed(2));
        cacheHitRate = Number.isFinite(rate) && rate >= 0 ? rate : null;
      }

      data = {
        type: 'mongodb',
        activeConnections: serverStatus.connections?.current || 0,
        maxConnections: (serverStatus.connections?.current || 0) + (serverStatus.connections?.available || 100),
        totalCollections: dbStats.collections || 0,
        totalTables: dbStats.collections || 0,
        totalDocuments: dbStats.objects || 0,
        sizeMB,
        queriesPerSecond: qps,
        // Not measured for MongoDB here (needs the profiler); null instead of a reassuring 0
        slowQueries: null,
        uptime: uptimeSeconds,
        bytesSent,
        bytesReceived,
        cacheHitRate,
        opCounters: {
          insert: ops.insert || 0,
          query: ops.query || 0,
          update: ops.update || 0,
          delete: ops.delete || 0,
        },
      };
    }

    else if (type === 'oracle') {
      data = await getOracleMonitoringMetrics(conn);
    }

    res.status(200).json({ success: true, data, timestamp: new Date() });
  } catch (err) {
    console.error('Monitoring error:', err);
    res.status(500).json({ message: 'Monitoring error', error: err.message });
  }
};

// ─── GET TABLE-WISE SIZE AND ROW COUNT ──────────────
exports.getTableDetails = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    const database = req.query.database || connection.database;
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 200) : 50;
    const requestedOffset = Number.parseInt(req.query.offset, 10);
    const offset = Number.isFinite(requestedOffset) ? Math.max(requestedOffset, 0) : 0;
    const { conn, type } = await getConnection(connection, database);

    let tableData = [];

    const targetDb = database || connection.database;

    if (type === 'mysql') {
      const dbQuery = targetDb ? 'WHERE TABLE_SCHEMA = ?' : "WHERE TABLE_SCHEMA NOT IN ('information_schema','performance_schema','mysql','sys')";
      const params = targetDb ? [targetDb] : [];
      const [tables] = await conn.execute(`
        SELECT 
          TABLE_NAME,
          TABLE_ROWS,
          ROUND((DATA_LENGTH + INDEX_LENGTH) / 1024 / 1024, 2) AS size_mb,
          DATA_LENGTH,
          INDEX_LENGTH
        FROM information_schema.TABLES
        ${dbQuery}
        ORDER BY (DATA_LENGTH + INDEX_LENGTH) DESC, TABLE_ROWS DESC
        LIMIT ${limit} OFFSET ${offset}
      `, params);

      tableData = tables.map(t => ({
        table: t.TABLE_NAME,
        rows: parseInt(t.TABLE_ROWS || 0),
        sizeMB: parseFloat(t.size_mb || 0),
        dataSize: parseInt(t.DATA_LENGTH || 0),
        indexSize: parseInt(t.INDEX_LENGTH || 0),
      }));
    } else if (type === 'postgresql') {
      // Largest first; sizes by oid so a schema this login cannot use does not fail the list
      const tables = { rows: await pgCatalog.listTables(conn, { limit, offset, order: 'size' }) };

      tableData = tables.rows.map((t) => {
          const schema = t.table_schema || 'public';
          const tableName = t.table_name;
          const displayName = schema === 'public' ? tableName : `${schema}.${tableName}`;
          const rowCount = Math.max(0, Math.round(parseFloat(t.row_estimate || 0)));

          const sizeBytes = parseInt(t.size_bytes || 0);
          const sizeMB = parseFloat((sizeBytes / 1024 / 1024).toFixed(4));

          return {
            table: displayName,
            rows: rowCount,
            size: formatBytes(sizeBytes),
            sizeMB,
            sizeBytes
          };
        });
    } else if (type === 'mongodb') {
      const mongoDbName = targetDb || 'test';
      const db = conn.db(mongoDbName);
      // Largest first across the whole database (like MySQL and PostgreSQL), then the requested page.
      // Views have no size; very large databases are measured on their first 500 collections.
      const collections = (await require('../utils/mongoCatalog').listCollections(db))
        .filter((col) => col.type !== 'view' && !col.name.startsWith('system.'))
        .slice(0, 500);
      const collData = [];
      for (let i = 0; i < collections.length; i += 20) {
        const batch = await Promise.all(collections.slice(i, i + 20).map(async (col) => {
          try {
            const stats = await db.command({ collStats: col.name }).catch(() => null);
            const count = stats?.count ?? await db.collection(col.name).estimatedDocumentCount().catch(() => 0);
            return { table: col.name, rows: Number(count) || 0, sizeMB: stats ? parseFloat((stats.size / 1024 / 1024).toFixed(4)) : 0 };
          } catch (e) {
            console.error(`Error loading stats for MongoDB collection ${col.name}:`, e.message);
            return null;
          }
        }));
        collData.push(...batch.filter(Boolean));
      }
      collData.sort((a, b) => b.sizeMB - a.sizeMB || b.rows - a.rows);
      tableData = collData.slice(offset, offset + limit);
    } else if (type === 'oracle') {
      // Exact counts scan table data, so keep them opt-in; estimates are fast for dashboard analysis.
      const EXACT_COUNT_BELOW = 64 * 1024 * 1024;
      const exactCounts = req.query.exactCounts === 'true';
      const rows = await require('../utils/oracleCatalog').listTables(conn, { limit, offset, order: 'size' });
      tableData = [];
      for (const row of rows) {
        let exact = null;
        if (exactCounts && row.sizeBytes < EXACT_COUNT_BELOW) {
          try {
            const countResult = await conn.execute(`SELECT COUNT(*) AS ROW_COUNT FROM "${String(row.tableName).replace(/"/g, '""')}"`);
            exact = Number(countResult.rows[0]?.ROW_COUNT ?? countResult.rows[0]?.row_count);
          } catch (countErr) {
            // External or otherwise unreadable tables keep the estimate
          }
        }
        const estimate = row.numRows === null || row.numRows === undefined ? null : Number(row.numRows);
        tableData.push({
          table: row.tableName,
          rows: exact ?? estimate ?? 0,
          rowsExact: exact !== null,
          estimatedRows: estimate,
          sizeMB: Number((row.sizeBytes / 1024 / 1024).toFixed(4)),
          sizeBytes: row.sizeBytes,
        });
      }
    }

    res.status(200).json({ success: true, tables: tableData, timestamp: new Date() });
  } catch (err) {
    console.error('Table details error:', err);
    res.status(500).json({ message: 'Table details error', error: err.message });
  }
};

// ─── GET HISTORICAL MONITORING DATA (5 HOURS) ────────
exports.getMonitoringHistory = async (req, res) => {
  try {
    const connection = await Connection.findById(req.params.id);
    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    const database = req.query.database || connection.database;
    const { conn, type } = await getConnection(connection, database);

    // Get current data
    let currentData = {};
    
    if (type === 'mysql') {
      const [processes] = await conn.execute('SHOW PROCESSLIST');
      const [status] = await conn.execute('SHOW GLOBAL STATUS');
      const statusMap = {};
      status.forEach(s => { statusMap[s.Variable_name] = s.Value; });
      const [variables] = await conn.execute('SHOW GLOBAL VARIABLES');
      const varMap = {};
      variables.forEach(v => { varMap[v.Variable_name] = v.Value; });

      let sizeMB = 0, totalTables = 0;
      if (database) {
        const [sizeResult] = await conn.execute(`
          SELECT ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS sizeMB
          FROM information_schema.tables WHERE table_schema = ?`, [database]);
        const [tables] = await conn.execute(
          `SELECT TABLE_NAME FROM information_schema.tables WHERE table_schema = ?`, [database]);
        sizeMB = parseFloat(sizeResult[0]?.sizeMB || 0);
        totalTables = tables.length;
      }

      const [slowQ] = await conn.execute("SHOW GLOBAL STATUS LIKE 'Slow_queries'");
      const [questions] = await conn.execute("SHOW GLOBAL STATUS LIKE 'Questions'");
      const [uptime] = await conn.execute("SHOW GLOBAL STATUS LIKE 'Uptime'");

      const uptimeSeconds = parseInt(uptime[0]?.Value || 1);
      const totalQueries = parseInt(questions[0]?.Value || 0);
      const qps = (totalQueries / Math.max(uptimeSeconds, 1)).toFixed(2);

      // Calculate cache hit rate
      const innodbHits = parseInt(statusMap['Innodb_buffer_pool_read_requests'] || 0);
      const innodbReads = parseInt(statusMap['Innodb_buffer_pool_reads'] || 0);
      const cacheHitRate = innodbHits > 0 ? (((innodbHits - innodbReads) / innodbHits) * 100).toFixed(2) : 0;

      currentData = {
        type: 'mysql',
        activeConnections: processes.length,
        maxConnections: parseInt(varMap['max_connections'] || 100),
        totalTables,
        sizeMB,
        slowQueries: parseInt(slowQ[0]?.Value || 0),
        queriesPerSecond: parseFloat(qps),
        uptime: uptimeSeconds,
        bytesSent: parseInt(statusMap['Bytes_sent'] || 0),
        bytesReceived: parseInt(statusMap['Bytes_received'] || 0),
        innodbHits,
        innodbReads,
        cacheHitRate: parseFloat(cacheHitRate),
      };
    } else if (type === 'postgresql') {
      const dbName = database || connection.database || 'postgres';
      const connCount = await conn.query('SELECT count(*) FROM pg_stat_activity');
      const maxConn = await conn.query('SHOW max_connections');
      // Cached size: an exact pg_database_size is measured in the background at most every 15 minutes
      const measuredSize = await pgCatalog.databaseSize(conn, dbName);
      const dbSize = { rows: [{ size: pgCatalog.formatBytes(measuredSize.bytes), size_bytes: measuredSize.bytes }] };
      const tables = await conn.query(`SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${pgCatalog.USER_SCHEMAS}`);
      const stats = await conn.query(`SELECT * FROM pg_stat_database WHERE datname = $1`, [dbName]);

      // Unknown values stay null (shown as "Not reported") rather than a made-up number
      let uptimeSeconds = null;
      try {
        const uptimeRes = await conn.query("SELECT floor(extract(epoch from (now() - pg_postmaster_start_time()))) as uptime");
        const value = parseInt(uptimeRes.rows[0]?.uptime, 10);
        uptimeSeconds = Number.isFinite(value) ? value : null;
      } catch (e) {}

      const commits = parseInt(stats.rows[0]?.xact_commit || 0);
      const rollbacks = parseInt(stats.rows[0]?.xact_rollback || 0);
      const totalTx = commits + rollbacks;
      const qps = uptimeSeconds ? parseFloat((totalTx / Math.max(uptimeSeconds, 1)).toFixed(2)) : null;

      const blocksHit = parseInt(stats.rows[0]?.blks_hit || 0);
      const blocksRead = parseInt(stats.rows[0]?.blks_read || 0);
      const totalBlocks = blocksHit + blocksRead;
      const cacheHitRate = totalBlocks > 0 ? parseFloat(((blocksHit / totalBlocks) * 100).toFixed(2)) : null;
      
      const sizeBytes = parseInt(dbSize.rows[0]?.size_bytes || 0);
      const sizeMB = parseFloat((sizeBytes / 1024 / 1024).toFixed(2));

      let slowQueries = 0;
      try {
        const slowRes = await conn.query("SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND (now() - query_start) > interval '1 second'");
        slowQueries = parseInt(slowRes.rows[0]?.count || 0);
      } catch (e) {}

      currentData = {
        type: 'postgresql',
        activeConnections: parseInt(connCount.rows[0]?.count || 0),
        maxConnections: parseInt(maxConn.rows[0]?.max_connections || 100),
        size: dbSize.rows[0]?.size || `${sizeMB} MB`,
        sizeMB,
        totalTables: parseInt(tables.rows[0]?.count || 0),
        queriesPerSecond: qps,
        slowQueries,
        uptime: uptimeSeconds,
        // PostgreSQL does not report network bytes (block counters are disk reads, kept below)
        bytesSent: null,
        bytesReceived: null,
        cacheHitRate,
        commits,
        rollbacks,
        blocksRead,
        blocksHit,
      };
    } else if (type === 'mongodb') {
      const dbName = database || connection.database || 'test';
      const db = conn.db(dbName);
      const serverStatus = await db.command({ serverStatus: 1 });
      const dbStats = await db.stats();
      const collections = await db.listCollections().toArray();

      // Unknown values stay null (shown as "Not reported") rather than a made-up number
      const uptimeSeconds = Number.isFinite(serverStatus.uptime) ? serverStatus.uptime : null;
      const ops = serverStatus.opcounters || {};
      const totalOps = (ops.insert || 0) + (ops.query || 0) + (ops.update || 0) + (ops.delete || 0);
      const qps = uptimeSeconds ? parseFloat((totalOps / Math.max(uptimeSeconds, 1)).toFixed(2)) : null;

      const sizeMB = parseFloat(((dbStats.dataSize || 0) / 1024 / 1024).toFixed(2));
      const toNumberOrNull = (value) => (value === undefined || value === null ? null : Number(value));
      const bytesSent = toNumberOrNull(serverStatus.network?.bytesOut);
      const bytesReceived = toNumberOrNull(serverStatus.network?.bytesIn);

      let cacheHitRate = null;
      const wtCache = serverStatus.wiredTiger?.cache;
      const wtRequested = wtCache?.['pages requested from the cache'];
      if (wtRequested > 0) {
        const wtMisses = wtCache['pages read into cache'] || 0;
        const rate = parseFloat((((wtRequested - wtMisses) / wtRequested) * 100).toFixed(2));
        cacheHitRate = Number.isFinite(rate) && rate >= 0 ? rate : null;
      }

      currentData = {
        type: 'mongodb',
        activeConnections: serverStatus.connections?.current || 0,
        maxConnections: (serverStatus.connections?.current || 0) + (serverStatus.connections?.available || 100),
        totalCollections: collections.length,
        totalTables: collections.length,
        totalDocuments: dbStats.objects || 0,
        sizeMB,
        queriesPerSecond: qps,
        // Not measured for MongoDB here (needs the profiler); null instead of a reassuring 0
        slowQueries: null,
        uptime: uptimeSeconds,
        bytesSent,
        bytesReceived,
        cacheHitRate,
        opCounters: {
          insert: ops.insert || 0,
          query: ops.query || 0,
          update: ops.update || 0,
          delete: ops.delete || 0,
        },
      };
    } else if (type === 'oracle') {
      currentData = await getOracleMonitoringMetrics(conn);
    }

    // Save current snapshot, but not more often than the background monitor (about once a
    // minute): a page on a 5-second auto-refresh would otherwise flood the history.
    try {
      const latest = await MonitoringSnapshot.findOne({ connection: connection._id }).sort({ createdAt: -1 }).select('createdAt').lean();
      if (!latest || Date.now() - new Date(latest.createdAt).getTime() > 50 * 1000) {
        await MonitoringSnapshot.create({
          connection: connection._id,
          database,
          ...currentData,
        });
      }
    } catch (e) {
      console.warn('Snapshot save failed:', e.message);
    }

    const range = req.query.range || 'current';
    const query = {
      connection: connection._id
    };

    if (database) {
      query.$or = [
        { database: database },
        { database: null },
        { database: { $exists: false } }
      ];
    }
    
    let timeAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
    let includeDate = false;

    if (range === '1day') {
      timeAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      includeDate = true;
      query.createdAt = { $gte: timeAgo };
    } else if (range === '2day') {
      timeAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
      includeDate = true;
      query.createdAt = { $gte: timeAgo };
    } else if (range === '3day') {
      timeAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      includeDate = true;
      query.createdAt = { $gte: timeAgo };
    } else if (range === '4day') {
      timeAgo = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);
      includeDate = true;
      query.createdAt = { $gte: timeAgo };
    } else if (range === '5day') {
      timeAgo = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
      includeDate = true;
      query.createdAt = { $gte: timeAgo };
    } else if (range === 'custom') {
      includeDate = true;
      const start = req.query.startDate ? new Date(req.query.startDate) : null;
      const end = req.query.endDate ? new Date(req.query.endDate) : null;
      if (start || end) {
        query.createdAt = {};
        if (start) query.createdAt.$gte = start;
        if (end) {
          const endOfDay = new Date(end.getTime() + 24 * 60 * 60 * 1000 - 1);
          query.createdAt.$lte = endOfDay;
        }
      }
    } else {
      query.createdAt = { $gte: timeAgo };
    }

    const snapshots = await MonitoringSnapshot.find(query).sort({ createdAt: 1 });

    // Group by hour
    const grouped = groupByHour(snapshots);
    const hourlyData = Object.entries(grouped)
      .map(([, snaps]) => getHourlyAverage(snaps, includeDate))
      .filter(Boolean);

    res.status(200).json({
      success: true,
      current: currentData,
      hourly: hourlyData,
      snapshots: snapshots,
      timestamp: new Date(),
    });
  } catch (err) {
    console.error('Monitoring history error:', err);
    res.status(500).json({ message: 'Monitoring history error', error: err.message });
  }
};

// ─── GET ALERT LOGS FOR CONNECTION ────────────────────
exports.getConnectionAlerts = async (req, res) => {
  try {
    const alerts = await Alert.find({ connection: req.params.id })
      .sort({ createdAt: -1 })
      .limit(50);
    res.status(200).json({ success: true, alerts });
  } catch (err) {
    res.status(500).json({ message: 'Error fetching alerts', error: err.message });
  }
};

// ─── MANUALLY RESOLVE AN ALERT ───────────────────────
exports.resolveAlert = async (req, res) => {
  try {
    // Only an alert of this connection (access to it is checked by the route)
    const alert = await Alert.findOne({ _id: req.params.alertId, connection: req.params.id });
    if (!alert) {
      return res.status(404).json({ message: 'Alert not found!' });
    }
    alert.resolved = true;
    alert.resolvedAt = new Date();
    await alert.save();
    const io = req.app.get('io');
    if (io) {
      io.emit('alert-resolved', alert.toJSON());
    }
    res.status(200).json({ success: true, message: 'Alert marked as resolved successfully!' });
  } catch (err) {
    res.status(500).json({ message: 'Error resolving alert', error: err.message });
  }
};

// ─── SAVE CONNECTION ALERT CONFIGURATIONS ────────────
exports.updateAlertSettings = async (req, res) => {
  try {
    const { alertsEnabled, alertEmail, alertSlackWebhook, alertDiscordWebhook, alertThreshold, slowQueryThreshold } = req.body;
    const connection = await Connection.findByIdAndUpdate(
      req.params.id,
      {
        alertsEnabled: !!alertsEnabled,
        alertEmail: alertEmail || null,
        alertSlackWebhook: alertSlackWebhook || null,
        alertDiscordWebhook: alertDiscordWebhook || null,
        alertThreshold: parseInt(alertThreshold) || 90,
        slowQueryThreshold: parseInt(slowQueryThreshold) || 100
      },
      { new: true }
    );

    if (!connection) {
      return res.status(404).json({ message: 'Connection not found!' });
    }

    res.status(200).json({
      success: true,
      message: 'Alert configurations saved successfully!',
      connection: {
        alertsEnabled: connection.alertsEnabled,
        alertEmail: connection.alertEmail,
        alertSlackWebhook: connection.alertSlackWebhook,
        alertDiscordWebhook: connection.alertDiscordWebhook,
        alertThreshold: connection.alertThreshold,
        slowQueryThreshold: connection.slowQueryThreshold
      }
    });
  } catch (err) {
    res.status(500).json({ message: 'Error saving settings', error: err.message });
  }
};