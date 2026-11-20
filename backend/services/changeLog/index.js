// Change capture: one reader per engine, a saved read position per connection, and the
// ChangeEvent collection the monitor page reads from.
const BinlogState = require('../../models/binlogStateModel');
const ChangeEvent = require('../../models/changeEventModel');
const { getConnection } = require('../../connections/connectionManager');
const { classifySql, sqlTarget, mongoCommand, shorten, compact } = require('./common');

const ADAPTERS = {
  mysql: require('./mysql'),
  postgresql: require('./postgres'),
  mongodb: require('./mongodb'),
  oracle: require('./oracle'),
};

// How often each engine is read while capture is on
const POLL_EVERY_MS = { mysql: 5000, mongodb: 5000, postgresql: 15000, oracle: 30000 };
const LOG_NAMES = { mysql: 'Binlog', postgresql: 'WAL', mongodb: 'Oplog', oracle: 'Redo log' };
const SOURCE_LABELS = { binlog: 'MySQL binary log', oplog: 'MongoDB oplog', 'table-stats': 'PostgreSQL table statistics', 'mongo-top': 'MongoDB top command', logminer: 'Oracle LogMiner', 'query-editor': 'Allatone query editor' };

const isSupported = (type) => Boolean(ADAPTERS[type]);

// States from older versions ran in a simulation mode that made up events; they start fresh
const isLegacyState = (state) => !state || state.mode === 'simulation' || String(state.logFile || '').startsWith('mock-') || !state.method;

const allowed = (connection, eventType) => connection.binlogFilterSettings?.[eventType] !== false;

const toDocument = (event, connection, extra) => ({
  connectionId: connection._id,
  source: extra.source,
  method: extra.method,
  eventType: event.eventType || 'OTHER',
  database: String(event.database || ''),
  table: String(event.table || ''),
  statement: shorten(event.statement || ''),
  rowCount: Number.isFinite(event.rowCount) ? event.rowCount : null,
  before: event.before === undefined ? null : compact(event.before),
  after: event.after === undefined ? null : compact(event.after),
  position: String(event.position || ''),
  txnId: String(event.txnId || ''),
  dbUser: String(event.dbUser || ''),
  user: extra.user || null,
  occurredAt: event.occurredAt instanceof Date && !Number.isNaN(event.occurredAt.getTime()) ? event.occurredAt : extra.now,
  timeExact: Boolean(event.timeExact),
});

// Values were stored with a full-width dollar for keys starting with $; show them as typed
const restoreKeys = (value) => {
  if (Array.isArray(value)) return value.map(restoreKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key.startsWith('＄') ? `$${key.slice(1)}` : key, restoreKeys(item)]));
  }
  return value;
};

const serializeEvent = (doc) => {
  const e = doc.toObject ? doc.toObject() : doc;
  return {
    _id: e._id,
    source: e.source,
    method: e.method,
    sourceLabel: SOURCE_LABELS[e.method] || e.method,
    eventType: e.eventType,
    database: e.database,
    table: e.table,
    statement: e.statement,
    rowCount: e.rowCount,
    before: restoreKeys(e.before),
    after: restoreKeys(e.after),
    position: e.position,
    txnId: e.txnId,
    dbUser: e.dbUser,
    user: e.user && typeof e.user === 'object' && e.user.name ? { name: e.user.name, email: e.user.email } : null,
    occurredAt: e.occurredAt,
    timeExact: e.timeExact,
  };
};

const saveEvents = async (connection, events, extra, io) => {
  const now = new Date();
  const docs = events.filter((event) => allowed(connection, event.eventType)).map((event) => toDocument(event, connection, { ...extra, now }));
  if (!docs.length) return [];
  const saved = await ChangeEvent.insertMany(docs, { ordered: true });
  if (io) {
    io.to(`connection_${connection._id}`).emit('binlog_events', {
      connectionId: String(connection._id),
      events: saved.slice(-50).map(serializeEvent),
      count: saved.length,
    });
  }
  return saved;
};

const captureView = (state) => {
  if (isLegacyState(state)) return { active: false, started: false };
  return {
    active: Boolean(state.active),
    started: true,
    method: state.method,
    sourceLabel: SOURCE_LABELS[state.method] || state.method,
    position: state.method === 'binlog' ? `${state.logFile}:${state.position}` : (state.method === 'logminer' ? `SCN ${state.position}` : (state.cursor?.ts ? `${state.cursor.ts.t}:${state.cursor.ts.i}` : (state.cursor?.lsn ? `LSN ${state.cursor.lsn}` : ''))),
    lastPolledAt: state.lastPolledAt,
    lastEventAt: state.lastEventAt,
    lastError: state.lastError,
    notice: state.notice,
    startedAt: state.startedAt,
  };
};

/** Server-side log facts and setup problems, plus where capture stands. */
const getStatus = async (connection) => {
  const adapter = ADAPTERS[connection.type];
  const state = await BinlogState.findOne({ connectionId: connection._id });
  const base = {
    engine: connection.type,
    logName: LOG_NAMES[connection.type] || 'Change log',
    supported: Boolean(adapter),
    pollEverySeconds: (POLL_EVERY_MS[connection.type] || 0) / 1000,
    keepDays: ChangeEvent.KEEP_DAYS,
    capture: captureView(state),
  };
  if (!adapter) return { ...base, server: { ready: false, facts: [], issues: [{ level: 'error', title: 'Not supported', text: 'Change capture works with MySQL, PostgreSQL, MongoDB and Oracle connections.' }] } };

  try {
    const { conn } = await getConnection(connection);
    const server = await adapter.getStatus(conn, state, connection);
    if (state && server.sample) {
      state.sample = server.sample;
      await state.save();
    }
    return { ...base, server: { ready: server.ready, method: server.method, facts: server.facts, issues: server.issues } };
  } catch (err) {
    return { ...base, server: { ready: false, facts: [], issues: [{ level: 'error', title: 'Could not reach the database', text: err.message }] } };
  }
};

/** Turns capture on. It continues from the saved position unless fresh is set or nothing was saved. */
const startCapture = async (connection, { fresh = false } = {}) => {
  const adapter = ADAPTERS[connection.type];
  if (!adapter) throw Object.assign(new Error('Change capture is not available for this database type.'), { status: 400 });
  const { conn } = await getConnection(connection);
  const server = await adapter.getStatus(conn, null, connection);
  if (!server.ready) {
    const problem = server.issues.find((issue) => issue.level === 'error');
    throw Object.assign(new Error(problem ? `${problem.title}. ${problem.text}` : 'The database is not ready for change capture.'), { status: 409 });
  }

  let state = await BinlogState.findOne({ connectionId: connection._id });
  const resume = !fresh && state && !isLegacyState(state) && state.method === server.method;
  if (!resume) {
    const start = await adapter.init(conn, connection);
    if (!state) state = new BinlogState({ connectionId: connection._id });
    Object.assign(state, start, { mode: '', notice: '', startedAt: new Date(), lastEventAt: null });
  }
  Object.assign(state, { active: true, lastError: '', failures: 0, updatedAt: new Date() });
  await state.save();
  return state;
};

const stopCapture = async (connection) => {
  const state = await BinlogState.findOne({ connectionId: connection._id });
  if (state) {
    state.active = false;
    state.updatedAt = new Date();
    await state.save();
  }
  return state;
};

/** Reads the next batch of changes for one connection and saves them. */
const pollOnce = async (connection, state, io) => {
  const adapter = ADAPTERS[connection.type];
  const { conn } = await getConnection(connection);
  const result = await adapter.poll(conn, state, connection);
  const saved = await saveEvents(connection, result.events || [], { source: state.method === 'table-stats' || state.method === 'mongo-top' ? 'stats' : 'log', method: state.method }, io);

  state.method = result.method || state.method;
  state.logFile = result.logFile ?? state.logFile;
  state.position = result.position ?? state.position;
  state.cursor = result.cursor ?? state.cursor;
  state.markModified('cursor');
  state.lastPolledAt = new Date();
  if (saved.length) state.lastEventAt = new Date();
  if (result.notice) state.notice = result.notice;
  state.lastError = '';
  state.failures = 0;
  state.updatedAt = new Date();
  await state.save();
  return { saved: saved.length, more: Boolean(result.more) };
};

/** Writes run from the Allatone query editor, with the person who ran them. */
const recordAppChange = async ({ connection, statement, database, userId, io }) => {
  const clean = String(statement || '').replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
  const mongo = connection.type === 'mongodb' ? mongoCommand(clean) : null;
  const eventType = mongo ? mongo.eventType : (connection.type === 'mongodb' ? 'OTHER' : classifySql(clean));
  if (eventType === 'OTHER' || !allowed(connection, eventType)) return null;
  const target = mongo ? { database: '', table: mongo.table } : sqlTarget(clean);
  const [saved] = await saveEvents(connection, [{
    eventType,
    database: target.database || database || connection.database || '',
    table: target.table,
    statement: clean,
    dbUser: connection.username || '',
    occurredAt: new Date(),
    timeExact: true,
  }], { source: 'app', method: 'query-editor', user: userId || null }, null);
  if (saved && io) {
    const populated = await ChangeEvent.findById(saved._id).populate('user', 'name email');
    io.to(`connection_${connection._id}`).emit('binlog_events', { connectionId: String(connection._id), events: [serializeEvent(populated)], count: 1 });
  }
  return saved;
};

module.exports = {
  ADAPTERS,
  POLL_EVERY_MS,
  LOG_NAMES,
  isSupported,
  isLegacyState,
  getStatus,
  startCapture,
  stopCapture,
  pollOnce,
  recordAppChange,
  serializeEvent,
  saveEvents,
};
