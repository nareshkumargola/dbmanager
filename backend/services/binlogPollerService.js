// Background change capture: reads every connection whose capture is on, at its engine's interval,
// whether or not anyone has the monitor page open.
const Connection = require('../models/connectionModel');
const BinlogState = require('../models/binlogStateModel');
const { pollOnce, POLL_EVERY_MS, isLegacyState } = require('./changeLog');

const TICK_MS = 2500;
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const running = new Set();
const nextRunAt = new Map();

const delayAfterFailure = (type, failures) => Math.min(MAX_BACKOFF_MS, (POLL_EVERY_MS[type] || 10000) * 2 ** Math.min(failures, 8));

const pollState = async (state, io) => {
  const key = String(state.connectionId);
  running.add(key);
  let connectionType = '';
  try {
    const connection = await Connection.findById(state.connectionId);
    if (!connection) {
      await BinlogState.deleteOne({ _id: state._id });
      return;
    }
    connectionType = connection.type;
    const result = await pollOnce(connection, state, io);
    // A full batch means more is waiting: read again on the next tick
    nextRunAt.set(key, Date.now() + (result.more ? 0 : POLL_EVERY_MS[connection.type] || 10000));
  } catch (err) {
    state.failures = (state.failures || 0) + 1;
    state.lastError = err.message || String(err);
    state.lastPolledAt = new Date();
    try { await state.save(); } catch { /* the next tick tries again */ }
    nextRunAt.set(key, Date.now() + delayAfterFailure(connectionType, state.failures));
    io?.to(`connection_${key}`).emit('binlog_status', { connectionId: key, lastError: state.lastError });
  } finally {
    running.delete(key);
  }
};

const tick = async (io) => {
  let states;
  try {
    states = await BinlogState.find({ active: true });
  } catch (err) {
    console.error('Change capture: could not load capture states:', err.message);
    return;
  }
  const now = Date.now();
  const due = states.filter((state) => {
    const key = String(state.connectionId);
    return !isLegacyState(state) && !running.has(key) && (nextRunAt.get(key) || 0) <= now;
  });
  await Promise.allSettled(due.map((state) => pollState(state, io)));
};

const startBackgroundBinlogPoller = (io) => {
  console.log('📡 Starting background change capture...');
  setInterval(() => { tick(io); }, TICK_MS);
};

module.exports = { startBackgroundBinlogPoller, tick };
