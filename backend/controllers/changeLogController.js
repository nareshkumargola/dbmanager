// Change log monitor (binlog, WAL, oplog, redo): status, capture on/off, history and summary.
const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');
const ChangeEvent = require('../models/changeEventModel');
const changeLog = require('../services/changeLog');
const { logAuditTrail } = require('../utils/auditLogger');

const RANGES = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};
// Chart bar size for each range
const BUCKETS = { '15m': 30 * 1000, '1h': 60 * 1000, '6h': 5 * 60 * 1000, '24h': 15 * 60 * 1000, '7d': 2 * 60 * 60 * 1000, '30d': 12 * 60 * 60 * 1000 };
const NICE_BUCKETS = [30, 60, 300, 900, 1800, 3600, 7200, 21600, 43200, 86400].map((s) => s * 1000);

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const hasAccess = (connection, user) => user.role === 'admin'
  || String(connection.user) === String(user.id)
  || (connection.allowedUsers || []).some((u) => String(u) === String(user.id));

const loadConnection = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(404).json({ message: 'Connection not found!' });
    return null;
  }
  const connection = await Connection.findById(req.params.id);
  if (!connection) {
    res.status(404).json({ message: 'Connection not found!' });
    return null;
  }
  if (!hasAccess(connection, req.user)) {
    res.status(403).json({ message: 'You do not have access to this connection!' });
    return null;
  }
  return connection;
};

// Time window and filters shared by history and summary
const buildFilter = (connection, query) => {
  const filter = { connectionId: connection._id };
  const range = RANGES[query.range] ? query.range : (query.range === 'custom' ? 'custom' : '24h');
  let from;
  let to = new Date();
  if (range === 'custom') {
    from = query.from ? new Date(query.from) : new Date(Date.now() - RANGES['24h']);
    to = query.to ? new Date(query.to) : new Date();
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) {
      throw Object.assign(new Error('Pick a valid start and end time.'), { status: 400 });
    }
  } else {
    from = new Date(Date.now() - RANGES[range]);
  }
  filter.occurredAt = { $gte: from, $lte: to };

  const types = String(query.types || '').split(',').filter((t) => ChangeEvent.OPERATIONS.includes(t));
  if (types.length) filter.eventType = { $in: types };
  if (query.database) filter.database = String(query.database);
  if (query.table) filter.table = String(query.table);
  if (['log', 'stats', 'app'].includes(query.source)) filter.source = query.source;
  if (query.q && String(query.q).trim()) {
    const search = new RegExp(escapeRegex(String(query.q).trim().slice(0, 200)), 'i');
    filter.$or = [{ statement: search }, { table: search }, { database: search }, { dbUser: search }, { position: search }];
  }
  return { filter, range, from, to };
};

const sendError = (res, err, fallback) => {
  res.status(err.status || 500).json({ message: err.status ? err.message : fallback, error: err.status ? undefined : err.message });
};

exports.getStatus = async (req, res) => {
  try {
    const connection = await loadConnection(req, res);
    if (!connection) return;
    res.json({ success: true, ...(await changeLog.getStatus(connection)) });
  } catch (err) {
    sendError(res, err, 'Could not read the change log status.');
  }
};

exports.startCapture = async (req, res) => {
  try {
    const connection = await loadConnection(req, res);
    if (!connection) return;
    await changeLog.startCapture(connection, { fresh: req.body?.fresh === true });
    await logAuditTrail(connection._id, req.user.id, 'UPDATE_CONNECTION', `Started change capture (${changeLog.LOG_NAMES[connection.type] || 'change log'}) on "${connection.name}"`);
    res.json({ success: true, ...(await changeLog.getStatus(connection)) });
  } catch (err) {
    sendError(res, err, 'Could not start change capture.');
  }
};

exports.stopCapture = async (req, res) => {
  try {
    const connection = await loadConnection(req, res);
    if (!connection) return;
    await changeLog.stopCapture(connection);
    await logAuditTrail(connection._id, req.user.id, 'UPDATE_CONNECTION', `Paused change capture on "${connection.name}"`);
    res.json({ success: true, ...(await changeLog.getStatus(connection)) });
  } catch (err) {
    sendError(res, err, 'Could not pause change capture.');
  }
};

exports.getHistory = async (req, res) => {
  try {
    const connection = await loadConnection(req, res);
    if (!connection) return;
    const { filter } = buildFilter(connection, req.query);
    const maxLimit = req.query.export === '1' ? 5000 : 200;
    const limit = Math.min(maxLimit, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const [events, total] = await Promise.all([
      ChangeEvent.find(filter).sort({ occurredAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).populate('user', 'name email'),
      ChangeEvent.countDocuments(filter),
    ]);
    res.json({ success: true, events: events.map(changeLog.serializeEvent), total, page, limit });
  } catch (err) {
    sendError(res, err, 'Could not load the change history.');
  }
};

exports.getSummary = async (req, res) => {
  try {
    const connection = await loadConnection(req, res);
    if (!connection) return;
    const { filter, range, from, to } = buildFilter(connection, { ...req.query, types: '' });
    const span = to - from;
    const bucketMs = BUCKETS[range] || NICE_BUCKETS.find((ms) => span / ms <= 72) || NICE_BUCKETS[NICE_BUCKETS.length - 1];
    const weight = { $ifNull: ['$rowCount', 1] };

    const [result] = await ChangeEvent.aggregate([
      { $match: filter },
      {
        $facet: {
          totals: [{ $group: { _id: '$eventType', events: { $sum: 1 }, rows: { $sum: weight } } }],
          buckets: [
            { $group: { _id: { t: { $subtract: [{ $toLong: '$occurredAt' }, { $mod: [{ $toLong: '$occurredAt' }, bucketMs] }] }, type: '$eventType' }, n: { $sum: weight } } },
          ],
          tables: [
            { $match: { table: { $ne: '' } } },
            { $group: { _id: { database: '$database', table: '$table' }, events: { $sum: 1 }, rows: { $sum: weight }, last: { $max: '$occurredAt' }, types: { $addToSet: '$eventType' } } },
            { $sort: { rows: -1 } },
            { $limit: 10 },
          ],
          sources: [{ $group: { _id: '$source', events: { $sum: 1 } } }],
          last: [{ $sort: { occurredAt: -1 } }, { $limit: 1 }, { $project: { occurredAt: 1 } }],
        },
      },
    ]);

    // Every bar in the window, empty ones included, so the chart has a steady time axis
    const byTime = new Map();
    for (const row of result.buckets) {
      const entry = byTime.get(row._id.t) || {};
      entry[row._id.type] = row.n;
      byTime.set(row._id.t, entry);
    }
    const buckets = [];
    for (let t = Math.floor(from.getTime() / bucketMs) * bucketMs; t <= to.getTime(); t += bucketMs) {
      buckets.push({ t, ...(byTime.get(t) || {}) });
    }

    const databases = await ChangeEvent.distinct('database', { connectionId: connection._id, database: { $ne: '' } });

    res.json({
      success: true,
      range,
      from,
      to,
      bucketMs,
      totals: Object.fromEntries(result.totals.map((row) => [row._id, { events: row.events, rows: row.rows }])),
      buckets,
      topTables: result.tables.map((row) => ({ database: row._id.database, table: row._id.table, events: row.events, rows: row.rows, last: row.last, types: row.types })),
      sources: Object.fromEntries(result.sources.map((row) => [row._id, row.events])),
      lastEventAt: result.last[0]?.occurredAt || null,
      databases: databases.sort(),
    });
  } catch (err) {
    sendError(res, err, 'Could not summarise the change history.');
  }
};

// ---- The database's own log file, record by record (binlog, WAL, oplog, redo) ----
const mysqlLog = require('../services/changeLog/mysql');
const { READERS } = require('../services/changeLog/rawLogs');
const { getConnection } = require('../connections/connectionManager');

const logProblem = (err) => {
  if (err.status) return err;
  if (mysqlLog.isAccessError(err)) {
    return Object.assign(new Error('This login cannot read the binary log. It needs REPLICATION SLAVE and REPLICATION CLIENT.'), { status: 403 });
  }
  if (/not authorized|unauthorized/i.test(err.message || '')) {
    return Object.assign(new Error('This login cannot read the oplog. It needs read access to the local database.'), { status: 403 });
  }
  if (/permission denied|ORA-01031|ORA-00942/i.test(err.message || '')) {
    return Object.assign(new Error(err.message), { status: 403 });
  }
  return err;
};

const logConnection = async (req, res) => {
  const connection = await loadConnection(req, res);
  if (!connection) return null;
  if (!READERS[connection.type]) {
    res.status(400).json({ message: 'The log file view works with MySQL, PostgreSQL, MongoDB and Oracle connections.' });
    return null;
  }
  return connection;
};

exports.getBinlogFiles = async (req, res) => {
  try {
    const connection = await logConnection(req, res);
    if (!connection) return;
    const { conn } = await getConnection(connection);
    res.json({ success: true, engine: connection.type, ...(await READERS[connection.type].files(conn, connection)) });
  } catch (err) {
    sendError(res, logProblem(err), 'Could not list the log files.');
  }
};

exports.getBinlogRaw = async (req, res) => {
  try {
    const connection = await logConnection(req, res);
    if (!connection) return;
    const { conn } = await getConnection(connection);
    const page = await READERS[connection.type].read(conn, connection, {
      file: String(req.query.file || ''),
      from: req.query.from ? String(req.query.from) : '',
      exclusive: req.query.exclusive === '1',
      limit: req.query.limit,
      follow: req.query.follow === '1',
    });
    res.json({ success: true, file: String(req.query.file || ''), ...page });
  } catch (err) {
    sendError(res, logProblem(err), 'Could not read the log file.');
  }
};

exports.clearHistory = async (req, res) => {
  try {
    const connection = await loadConnection(req, res);
    if (!connection) return;
    // Only the owner or an admin can wipe the history of a shared connection
    if (req.user.role !== 'admin' && String(connection.user) !== String(req.user.id)) {
      return res.status(403).json({ message: 'Only the owner of this connection or an admin can clear its change history.' });
    }
    const { deletedCount } = await ChangeEvent.deleteMany({ connectionId: connection._id });
    await logAuditTrail(connection._id, req.user.id, 'UPDATE_CONNECTION', `Cleared ${deletedCount} captured changes on "${connection.name}"`);
    return res.json({ success: true, deleted: deletedCount, message: `Cleared ${deletedCount} saved changes.` });
  } catch (err) {
    return sendError(res, err, 'Could not clear the change history.');
  }
};
