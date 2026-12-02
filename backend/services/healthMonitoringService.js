const Connection = require('../models/connectionModel');
const Alert = require('../models/alertModel');
const MonitoringSnapshot = require('../models/monitoringSnapshotModel');
const { getConnection } = require('../connections/connectionManager');
const { sendSlackNotification, sendEmailNotification, sendDiscordNotification } = require('./notificationService');
const { getOracleMonitoringMetrics } = require('../utils/oracleMonitoringUtils');
const { createHealthRunner, isUnreachableError } = require('./healthRound');
const { collectDatabaseStats } = require('../utils/databaseStatsCollector');
const { recordStatsSnapshot, BACKGROUND_GAP_MS } = require('../utils/databaseStatsHistory');
const pgCatalog = require('../utils/pgCatalog');

// Once an hour, keep the Overview card numbers of the connection's own database, so its
// "vs last week" and "vs last hour" lines have history even when nobody opens the page.
// Failures here are only logged: they must never turn a healthy connection into an alert.
const lastOverviewHistoryAt = new Map();
const recordOverviewHistory = async (connDoc) => {
  // Don't even query the database until an hour has passed for this connection
  const id = String(connDoc._id);
  if (Date.now() - (lastOverviewHistoryAt.get(id) || 0) < BACKGROUND_GAP_MS) return;
  lastOverviewHistoryAt.set(id, Date.now());
  try {
    const { conn, type } = await getConnection(connDoc, connDoc.database);
    const stats = await collectDatabaseStats(conn, type, connDoc.database);
    await recordStatsSnapshot({ connectionId: connDoc._id, database: stats.database, stats, minGapMs: BACKGROUND_GAP_MS });
  } catch (err) {
    console.warn(`Overview history skipped for connection "${connDoc.name}":`, err.message);
  }
};

const resolveRecipientEmails = async (connDoc) => {
  if (connDoc.alertEmail) return connDoc.alertEmail;
  try {
    const User = require('../models/userModel');
    const admins = await User.find({ role: 'admin' }, 'email');
    return admins.map(u => u.email).filter(Boolean).join(',');
  } catch (e) {
    console.error('Failed to resolve fallback admin emails:', e.message);
    return null;
  }
};

const evaluateConnectionHealth = async (connDoc, io) => {
  let dbConnection = null;
  const recipientEmail = await resolveRecipientEmails(connDoc);
  try {
    const { conn, type } = await getConnection(connDoc);
    dbConnection = conn;

    // ─── IF REACHABLE: Resolve database down alerts ───
    const activeDownAlert = await Alert.findOne({ connection: connDoc._id, type: 'down', resolved: false });
    if (activeDownAlert) {
      activeDownAlert.resolved = true;
      activeDownAlert.resolvedAt = new Date();
      await activeDownAlert.save();

      const alertPayload = {
        connectionName: connDoc.name,
        type: 'down',
        message: `Database server connection recovered and is back online!`,
        severity: 'critical',
        resolved: true
      };

      await sendSlackNotification(connDoc.alertSlackWebhook, alertPayload);
      await sendDiscordNotification(connDoc.alertDiscordWebhook, alertPayload);
      await sendEmailNotification(recipientEmail, alertPayload);
      io.emit('alert-resolved', { ...activeDownAlert.toJSON(), connectionName: connDoc.name });
    }

    if (type === 'oracle') return;

    // ─── EVALUATE CAPACITY METRICS ───────────────────
    let activeConn = 0;
    let maxConn = 100;

    if (type === 'mysql') {
      const [processes] = await conn.execute('SHOW PROCESSLIST');
      const [variables] = await conn.execute("SHOW GLOBAL VARIABLES LIKE 'max_connections'");
      activeConn = processes.length;
      maxConn = parseInt(variables[0]?.Value || 100);
    } 
    
    else if (type === 'mongodb') {
      const db = conn.db('admin');
      const serverStatus = await db.command({ serverStatus: 1 });
      activeConn = serverStatus.connections?.current || 0;
      maxConn = (serverStatus.connections?.available || 0) + activeConn || 100;
    } 
    
    else if (type === 'postgresql') {
      const connCount = await conn.query('SELECT count(*) FROM pg_stat_activity');
      const maxConnRes = await conn.query('SHOW max_connections');
      activeConn = parseInt(connCount.rows[0]?.count || 0);
      maxConn = parseInt(maxConnRes.rows[0]?.max_connections || 100);
    }

    const ratio = (activeConn / maxConn) * 100;
    const threshold = connDoc.alertThreshold || 90;

    if (ratio >= threshold) {
      const activeResourceAlert = await Alert.findOne({ connection: connDoc._id, type: 'high_resource', resolved: false });
      if (!activeResourceAlert) {
        const message = `Active connection count (${activeConn}/${maxConn}) has reached ${ratio.toFixed(1)}% which exceeds the threshold of ${threshold}%.`;
        const severity = ratio >= 95 ? 'critical' : 'warning';
        
        const alert = await Alert.create({
          connection: connDoc._id,
          type: 'high_resource',
          message,
          severity
        });

        const alertPayload = {
          connectionName: connDoc.name,
          type: 'high_resource',
          message: alert.message,
          severity: alert.severity,
          resolved: false
        };

        await sendSlackNotification(connDoc.alertSlackWebhook, alertPayload);
        await sendDiscordNotification(connDoc.alertDiscordWebhook, alertPayload);
        await sendEmailNotification(recipientEmail, alertPayload);
        io.emit('new-alert', { ...alert.toJSON(), connectionName: connDoc.name });
      }
    } else {
      const activeResourceAlert = await Alert.findOne({ connection: connDoc._id, type: 'high_resource', resolved: false });
      if (activeResourceAlert) {
        activeResourceAlert.resolved = true;
        activeResourceAlert.resolvedAt = new Date();
        await activeResourceAlert.save();

        const alertPayload = {
          connectionName: connDoc.name,
          type: 'high_resource',
          message: `Connection utilization usage has recovered to normal levels (${activeConn}/${maxConn} - ${ratio.toFixed(1)}%).`,
          severity: activeResourceAlert.severity,
          resolved: true
        };

        await sendSlackNotification(connDoc.alertSlackWebhook, alertPayload);
        await sendDiscordNotification(connDoc.alertDiscordWebhook, alertPayload);
        await sendEmailNotification(recipientEmail, alertPayload);
        io.emit('alert-resolved', { ...activeResourceAlert.toJSON(), connectionName: connDoc.name });
      }
    }

  } catch (err) {
    console.error(`Health evaluation failed for connection "${connDoc.name}":`, err.message);
    if (connDoc.type === 'oracle' && dbConnection) {
      return;
    }
    
    // ─── IF UNREACHABLE: Create database down alert ───
    const activeDownAlert = await Alert.findOne({ connection: connDoc._id, type: 'down', resolved: false });
    if (!activeDownAlert) {
      const alert = await Alert.create({
        connection: connDoc._id,
        type: 'down',
        message: `Database server is unreachable: ${err.message}`,
        severity: 'critical'
      });

      const alertPayload = {
        connectionName: connDoc.name,
        type: 'down',
        message: alert.message,
        severity: alert.severity,
        resolved: false
      };

      await sendSlackNotification(connDoc.alertSlackWebhook, alertPayload);
      await sendDiscordNotification(connDoc.alertDiscordWebhook, alertPayload);
      await sendEmailNotification(recipientEmail, alertPayload);
      io.emit('new-alert', { ...alert.toJSON(), connectionName: connDoc.name });
    }
    return err;
  }
  return undefined;
};

const recordConnectionSnapshot = async (connDoc) => {
  let conn;
  try {
    const connInfo = await getConnection(connDoc);
    conn = connInfo.conn;
    const type = connInfo.type;

    if (type === 'mysql') {
      const [processes] = await conn.execute('SHOW PROCESSLIST');
      const [status] = await conn.execute('SHOW GLOBAL STATUS');
      const statusMap = {};
      status.forEach(s => { statusMap[s.Variable_name] = s.Value; });
      const [variables] = await conn.execute('SHOW GLOBAL VARIABLES');
      const varMap = {};
      variables.forEach(v => { varMap[v.Variable_name] = v.Value; });

      let sizeMB = 0;
      try {
        const [sizeResult] = await conn.execute(`
          SELECT ROUND(SUM(data_length + index_length) / 1024 / 1024, 2) AS sizeMB
          FROM information_schema.tables
          WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys')
        `);
        sizeMB = parseFloat(sizeResult[0]?.sizeMB || 0);
      } catch (sizeErr) {
        console.warn('MySQL size read failed in background:', sizeErr.message);
      }

      let totalTables = 0;
      try {
        const [tables] = await conn.execute(`
          SELECT TABLE_NAME FROM information_schema.tables
          WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys')
        `);
        totalTables = tables.length;
      } catch (tablesErr) {
        console.warn('MySQL tables read failed in background:', tablesErr.message);
      }

      const [slowQ] = await conn.execute("SHOW GLOBAL STATUS LIKE 'Slow_queries'");
      const [questions] = await conn.execute("SHOW GLOBAL STATUS LIKE 'Questions'");
      const [uptime] = await conn.execute("SHOW GLOBAL STATUS LIKE 'Uptime'");

      const uptimeSeconds = parseInt(uptime[0]?.Value || 1);
      const totalQueries = parseInt(questions[0]?.Value || 0);
      const qps = parseFloat((totalQueries / Math.max(uptimeSeconds, 1)).toFixed(2));

      const innodbHits = parseInt(statusMap['Innodb_buffer_pool_read_requests'] || 0);
      const innodbReads = parseInt(statusMap['Innodb_buffer_pool_reads'] || 0);
      const cacheHitRate = innodbHits > 0 ? parseFloat((((innodbHits - innodbReads) / innodbHits) * 100).toFixed(2)) : 0;

      await MonitoringSnapshot.create({
        connection: connDoc._id,
        database: connDoc.database || null,
        type: 'mysql',
        activeConnections: processes.length,
        maxConnections: parseInt(varMap['max_connections'] || 100),
        queriesPerSecond: qps,
        slowQueries: parseInt(slowQ[0]?.Value || 0),
        sizeMB,
        totalTables,
        bytesSent: parseInt(statusMap['Bytes_sent'] || 0),
        bytesReceived: parseInt(statusMap['Bytes_received'] || 0),
        innodbHits,
        innodbReads,
        cacheHitRate,
        uptime: uptimeSeconds
      });
    }

    else if (type === 'postgresql') {
      const dbName = connDoc.database || 'postgres';
      const connCount = await conn.query('SELECT count(*) FROM pg_stat_activity');
      const maxConn = await conn.query('SHOW max_connections');
      // Cached size: the exact one is measured in the background at most every 15 minutes
      const dbSize = { rows: [{ size_bytes: (await pgCatalog.databaseSize(conn, dbName)).bytes }] };
      const tables = await conn.query(`SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'public'`);
      const stats = await conn.query(`SELECT * FROM pg_stat_database WHERE datname = $1`, [dbName]);
      const uptimeResult = await conn.query(
        'SELECT floor(extract(epoch from (now() - pg_postmaster_start_time()))) AS uptime'
      );
      const uptimeSeconds = Math.max(parseInt(uptimeResult.rows[0]?.uptime || 1), 1);
      const commits = parseInt(stats.rows[0]?.xact_commit || 0);
      const rollbacks = parseInt(stats.rows[0]?.xact_rollback || 0);
      let slowQueryCount = 0;
      try {
        const slowQueries = await conn.query(
          "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND (now() - query_start) > interval '1 second'"
        );
        slowQueryCount = parseInt(slowQueries.rows[0]?.count || 0);
      } catch (slowQueryError) {
        console.warn(`PostgreSQL slow query metric unavailable for "${connDoc.name}":`, slowQueryError.message);
      }

      const sizeMB = parseFloat((parseInt(dbSize.rows[0]?.size_bytes || 0) / 1024 / 1024).toFixed(2));

      await MonitoringSnapshot.create({
        connection: connDoc._id,
        database: dbName,
        type: 'postgresql',
        activeConnections: parseInt(connCount.rows[0]?.count || 0),
        maxConnections: parseInt(maxConn.rows[0]?.max_connections || 100),
        queriesPerSecond: parseFloat(((commits + rollbacks) / uptimeSeconds).toFixed(2)),
        slowQueries: slowQueryCount,
        sizeMB,
        size: `${sizeMB.toFixed(2)} MB`,
        totalTables: parseInt(tables.rows[0]?.count || 0),
        commits,
        rollbacks,
        blocksRead: stats.rows[0]?.blks_read || 0,
        blocksHit: stats.rows[0]?.blks_hit || 0,
        uptime: uptimeSeconds,
      });
    }

    else if (type === 'mongodb') {
      const dbName = connDoc.database || 'test';
      const db = conn.db(dbName);
      const serverStatus = await db.command({ serverStatus: 1 });
      const dbStats = await db.stats();
      const collections = await db.listCollections().toArray();
      const opCounters = serverStatus.opcounters || {};
      const totalOperations = (opCounters.insert || 0) + (opCounters.query || 0)
        + (opCounters.update || 0) + (opCounters.delete || 0);
      const uptimeSeconds = Math.max(serverStatus.uptime || 1, 1);

      await MonitoringSnapshot.create({
        connection: connDoc._id,
        database: dbName,
        type: 'mongodb',
        activeConnections: serverStatus.connections?.current || 0,
        maxConnections: (serverStatus.connections?.current || 0) + (serverStatus.connections?.available || 0),
        queriesPerSecond: parseFloat((totalOperations / uptimeSeconds).toFixed(2)),
        totalCollections: collections.length,
        totalDocuments: dbStats.objects || 0,
        sizeMB: parseFloat(((dbStats.dataSize || 0) / 1024 / 1024).toFixed(2)),
        opCounters: {
          insert: opCounters.insert || 0,
          query: opCounters.query || 0,
          update: opCounters.update || 0,
          delete: opCounters.delete || 0,
        },
        uptime: uptimeSeconds,
      });
    } else if (type === 'oracle') {
      const metrics = await getOracleMonitoringMetrics(conn);
      await MonitoringSnapshot.create({
        connection: connDoc._id,
        database: connDoc.username || connDoc.database || null,
        type: 'oracle',
        ...metrics,
      });
    }
  } catch (err) {
    console.error(`Snapshot collection failed for connection "${connDoc.name}":`, err.message);
    return err;
  }
  return undefined;
};

// Returns the error that stopped the checks, if any
const checkConnection = async (connDoc, io) => {
  if (connDoc.alertsEnabled) {
    try {
      const problem = await evaluateConnectionHealth(connDoc, io);
      // Don't wait for the same timeout again in the snapshot
      if (isUnreachableError(problem)) return problem;
    } catch (err) {
      console.error(`Health evaluation failed for connection "${connDoc.name}":`, err.message);
    }
  }
  const snapshotError = await recordConnectionSnapshot(connDoc);
  if (!snapshotError) await recordOverviewHistory(connDoc);
  return snapshotError;
};

exports.checkConnection = checkConnection;

exports.startBackgroundHealthMonitor = (io) => {
  console.log('📡 Starting background Health Monitoring Daemon...');
  
  const runner = createHealthRunner({ check: (connDoc) => checkConnection(connDoc, io) });

  // Run checks every 1 minute
  setInterval(async () => {
    try {
      await runner.runRound(await Connection.find({}));
    } catch (err) {
      console.error('Health monitoring polling loop error:', err.message);
    }
  }, 60000);
};
