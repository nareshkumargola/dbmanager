const os = require('os');
const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');
const MonitoringSnapshot = require('../models/monitoringSnapshotModel');
const AuditLog = require('../models/auditLogModel');

// The health monitor checks every connection once a minute
const RECENT_CHECK_MS = 5 * 60 * 1000;
const MONITOR_LATE_MS = 3 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const cpuTimes = () => os.cpus().reduce((sum, cpu) => {
  const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
  return { idle: sum.idle + cpu.times.idle, total: sum.total + total };
}, { idle: 0, total: 0 });

// Busy share of all CPU cores over a short sample
const sampleCpuPercent = async () => {
  const before = cpuTimes();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const after = cpuTimes();
  const total = after.total - before.total;
  if (total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((1 - (after.idle - before.idle) / total) * 100)));
};

const megabytes = (bytes) => Math.round(bytes / (1024 * 1024));

/**
 * Live health of the DMS itself, for the System Status page. Everything here is measured now:
 * the server process and machine, the app's own MongoDB, the background health monitor, live
 * socket users, the audit log, and the connections this user can see.
 */
exports.getSystemStatus = async (req, res) => {
  try {
    const checkedAt = new Date();

    const appDatabase = { connected: mongoose.connection.readyState === 1, pingMs: null };
    if (appDatabase.connected) {
      const started = process.hrtime.bigint();
      try {
        await mongoose.connection.db.admin().ping();
        appDatabase.pingMs = Math.round(Number(process.hrtime.bigint() - started) / 1e5) / 10;
      } catch {
        appDatabase.connected = false;
      }
    }

    const totalMemory = os.totalmem();
    const usedMemory = totalMemory - os.freemem();
    const server = {
      uptimeSeconds: Math.round(process.uptime()),
      cpuPercent: await sampleCpuPercent(),
      cpuCores: os.cpus().length,
      memoryPercent: Math.round((usedMemory / totalMemory) * 100),
      memoryUsedMB: megabytes(usedMemory),
      memoryTotalMB: megabytes(totalMemory),
      appMemoryMB: megabytes(process.memoryUsage().rss),
    };

    const io = req.app.get('io');
    const liveClients = io?.engine ? io.engine.clientsCount : null;

    let connections = [];
    let healthMonitor = { lastCheckAt: null, late: true };
    let auditLog = { lastRecordAt: null };

    if (appDatabase.connected) {
      const scope = req.user.role === 'admin'
        ? {}
        : { $or: [{ user: req.user.id }, { allowedUsers: req.user.id }] };
      const visible = await Connection.find(scope).select('_id name type cloudProvider').lean();

      const lastChecks = visible.length === 0 ? [] : await MonitoringSnapshot.aggregate([
        { $match: { connection: { $in: visible.map((conn) => conn._id) }, createdAt: { $gte: new Date(checkedAt - DAY_MS) } } },
        { $group: { _id: '$connection', lastCheckAt: { $max: '$createdAt' } } },
      ]);
      const lastCheckById = new Map(lastChecks.map((row) => [String(row._id), row.lastCheckAt]));

      connections = visible.map((conn) => {
        const lastCheckAt = lastCheckById.get(String(conn._id)) || null;
        let state = 'unknown';
        if (lastCheckAt) state = checkedAt - lastCheckAt <= RECENT_CHECK_MS ? 'online' : 'offline';
        return { id: conn._id, name: conn.name, type: conn.type, cloudProvider: conn.cloudProvider || '', lastCheckAt, state };
      });

      const [latestSnapshot, latestAudit] = await Promise.all([
        MonitoringSnapshot.findOne().sort({ createdAt: -1 }).select('createdAt').lean(),
        AuditLog.findOne().sort({ createdAt: -1 }).select('createdAt').lean(),
      ]);
      healthMonitor = {
        lastCheckAt: latestSnapshot?.createdAt || null,
        late: !latestSnapshot || checkedAt - latestSnapshot.createdAt > MONITOR_LATE_MS,
      };
      auditLog = { lastRecordAt: latestAudit?.createdAt || null };
    }

    const offline = connections.filter((conn) => conn.state === 'offline').length;
    const problems = [];
    if (!appDatabase.connected) problems.push('The app database is not reachable.');
    if (appDatabase.connected && connections.length > 0 && healthMonitor.late) problems.push('The health monitor has not checked anything in the last 3 minutes.');
    if (offline > 0) problems.push(`${offline} ${offline === 1 ? 'connection is' : 'connections are'} not responding.`);

    let overall = 'operational';
    if (!appDatabase.connected) overall = 'outage';
    else if (problems.length > 0) overall = 'degraded';

    res.status(200).json({
      success: true,
      status: { overall, problems, checkedAt, server, appDatabase, liveClients, healthMonitor, auditLog, connections },
    });
  } catch (err) {
    console.error('System status error:', err);
    res.status(500).json({ message: 'Could not read the system status.' });
  }
};
