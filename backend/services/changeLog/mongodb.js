// MongoDB: reads the oplog on replica sets (real documents and times). A standalone server has no
// oplog, so operations per collection are counted with the top command instead.
const mongoose = require('mongoose');
const { Timestamp } = require('mongodb');
const { compact, formatBytes, formatDuration, plural } = require('./common');

const BATCH = 500;
const SYSTEM_DBS = new Set(['admin', 'config', 'local']);
const DDL_COMMANDS = ['create', 'drop', 'renameCollection', 'dropDatabase', 'createIndexes', 'dropIndexes', 'collMod', 'convertToCapped', 'commitIndexBuild', 'createView'];
const READ_LOCAL = "db.getSiblingDB('admin').grantRolesToUser('your_user', [{ role: 'read', db: 'local' }, 'clusterMonitor'])";

// The app's own database holds users and sessions; its changes are never shown
const appDatabase = () => mongoose.connection?.name || '';

const skipNamespace = (ns) => {
  const [db, ...rest] = String(ns || '').split('.');
  const coll = rest.join('.');
  return !db || SYSTEM_DBS.has(db) || db === appDatabase() || coll.startsWith('system.');
};

const tsOf = (value) => (value ? { t: value.t ?? value.high, i: value.i ?? value.low } : null);
const toTimestamp = (cursorTs) => new Timestamp({ t: Number(cursorTs.t), i: Number(cursorTs.i) });

const idText = (doc) => {
  const id = doc?._id;
  if (id === undefined) return '';
  const plain = compact(id);
  return typeof plain === 'string' ? plain : JSON.stringify(plain);
};

// Oplog update: a $v:2 diff, an old-style {$set, $unset} update, or a whole replacement document
const describeUpdate = (o) => {
  if (o?.$v === 2 && o.diff) {
    const out = {};
    if (o.diff.u) out.set = o.diff.u;
    if (o.diff.i) out.set = { ...(out.set || {}), ...o.diff.i };
    if (o.diff.d) out.unset = Object.keys(o.diff.d);
    Object.keys(o.diff).filter((key) => key.startsWith('s')).forEach((key) => {
      out.changedInside = [...(out.changedInside || []), key.slice(1)];
    });
    return { kind: 'fields', after: out };
  }
  if (o && (o.$set || o.$unset)) {
    const out = {};
    if (o.$set) out.set = o.$set;
    if (o.$unset) out.unset = Object.keys(o.$unset);
    return { kind: 'fields', after: out };
  }
  return { kind: 'replace', after: o };
};

/** Turns one oplog entry (and the operations inside a transaction) into change events. */
const fromOplog = (entry) => {
  const occurredAt = entry.wall ? new Date(entry.wall) : new Date((entry.ts?.t ?? entry.ts?.high ?? 0) * 1000);
  const ts = tsOf(entry.ts);
  const position = ts ? `${ts.t}:${ts.i}` : '';
  const txnId = entry.txnNumber !== undefined ? `txn ${entry.txnNumber}` : '';
  const list = entry.op === 'c' && Array.isArray(entry.o?.applyOps) ? entry.o.applyOps : [entry];
  const events = [];

  for (const op of list) {
    const [database, ...rest] = String(op.ns || '').split('.');
    const collection = rest.join('.');
    const base = { database, table: collection, position, txnId, occurredAt, timeExact: true, rowCount: 1 };

    if (op.op === 'c') {
      const [command, value] = Object.entries(op.o || {})[0] || [];
      if (!command || DDL_COMMANDS.indexOf(command) === -1 || database === appDatabase() || SYSTEM_DBS.has(database)) continue;
      const target = command === 'renameCollection' ? String(value).split('.').slice(1).join('.') : (command === 'dropDatabase' ? '' : String(value));
      const detail = command === 'commitIndexBuild' || command === 'createIndexes'
        ? ` (${(op.o.indexes || [op.o]).map((ix) => ix.name).filter(Boolean).join(', ')})`
        : command === 'renameCollection' ? ` to ${String(op.o.to || '').split('.').slice(1).join('.')}` : '';
      events.push({ ...base, eventType: 'DDL', table: target, rowCount: null, statement: `${command} ${target}${detail}`.trim(), after: null, before: null });
      continue;
    }
    if (skipNamespace(op.ns)) continue;

    if (op.op === 'i') {
      events.push({ ...base, eventType: 'INSERT', statement: `Inserted document ${idText(op.o)}`.trim(), after: compact(op.o), before: null });
    } else if (op.op === 'u') {
      const update = describeUpdate(op.o);
      events.push({
        ...base,
        eventType: 'UPDATE',
        statement: `${update.kind === 'replace' ? 'Replaced' : 'Updated'} document ${idText(op.o2)}`.trim(),
        before: compact(op.o2),
        after: compact(update.after),
      });
    } else if (op.op === 'd') {
      events.push({ ...base, eventType: 'DELETE', statement: `Deleted document ${idText(op.o)}`.trim(), before: compact(op.o), after: null });
    }
  }
  return events;
};

const oplog = (client) => client.db('local').collection('oplog.rs');

const helloOf = async (client) => client.db('admin').command({ hello: 1 }).catch(() => client.db('admin').command({ isMaster: 1 }));

const latestEntry = (client, direction) => oplog(client).find({}, { projection: { ts: 1, wall: 1 } }).sort({ $natural: direction }).limit(1).next();

const readTop = async (client) => {
  const result = await client.db('admin').command({ top: 1 });
  const rows = [];
  for (const [ns, stats] of Object.entries(result.totals || {})) {
    if (ns === 'note' || skipNamespace(ns)) continue;
    rows.push([ns, Number(stats.insert?.count) || 0, Number(stats.update?.count) || 0, Number(stats.remove?.count) || 0]);
  }
  return rows;
};

const diffTop = (previousRows, currentRows) => {
  const previous = Object.fromEntries((previousRows || []).map(([ns, ...counts]) => [ns, counts]));
  const events = [];
  const words = [['INSERT', 'insert'], ['UPDATE', 'update'], ['DELETE', 'delete']];
  for (const [ns, ...counts] of currentRows) {
    const before = previous[ns] || [0, 0, 0];
    const [database, ...rest] = ns.split('.');
    words.forEach(([eventType, word], index) => {
      const delta = counts[index] - before[index];
      if (delta > 0) events.push({ eventType, database, table: rest.join('.'), statement: `${plural(delta, `${word} operation`)}`, rowCount: delta });
    });
  }
  return events;
};

const getStatus = async (client, state) => {
  const facts = [];
  const issues = [];
  const hello = await helloOf(client);

  if (hello.msg === 'isdbgrid') {
    facts.push({ key: 'mode', label: 'Server', value: 'mongos router' });
    issues.push({ level: 'error', title: 'Connected through mongos', text: 'A sharded cluster keeps one oplog per shard. Add a connection to each shard\'s replica set to read its changes.' });
    return { ready: false, method: 'oplog', facts, issues, sample: null };
  }

  if (hello.setName) {
    facts.push({ key: 'mode', label: 'Replica set', value: hello.setName, tone: 'ok' });
    facts.push({ key: 'role', label: 'This node', value: hello.isWritablePrimary || hello.ismaster ? 'Primary' : (hello.secondary ? 'Secondary' : 'Other') });
    let readable = true;
    try {
      const [first, last] = await Promise.all([latestEntry(client, 1), latestEntry(client, -1)]);
      const window = first && last ? (last.ts.t ?? last.ts.high) - (first.ts.t ?? first.ts.high) : null;
      facts.push({ key: 'window', label: 'Oplog covers', value: window !== null ? formatDuration(window) : null, hint: 'How far back the oplog goes. Changes older than this cannot be read.' });
      facts.push({ key: 'last', label: 'Last write', value: last?.wall ? new Date(last.wall).toLocaleString('en-IN') : null });
    } catch {
      readable = false;
      issues.push({ level: 'error', title: 'This login cannot read the oplog', text: 'Reading the oplog needs read access to the local database.', fix: READ_LOCAL });
    }
    try {
      const [stats] = await oplog(client).aggregate([{ $collStats: { storageStats: {} } }]).toArray();
      const s = stats?.storageStats;
      if (s) facts.push({ key: 'size', label: 'Oplog size', value: `${formatBytes(s.size)} of ${formatBytes(s.maxSize || s.size)}` });
    } catch {
      // Needs clusterMonitor; the rest still works
    }
    try {
      const status = await client.db('admin').command({ replSetGetStatus: 1 });
      const primary = status.members.find((m) => m.stateStr === 'PRIMARY');
      const lag = primary
        ? Math.max(0, ...status.members.filter((m) => m.stateStr === 'SECONDARY').map((m) => (new Date(primary.optimeDate) - new Date(m.optimeDate)) / 1000))
        : 0;
      facts.push({ key: 'members', label: 'Members', value: `${status.members.length}${status.members.length > 1 ? ` · lag ${lag.toFixed(0)} s` : ''}`, tone: lag > 30 ? 'warn' : undefined });
    } catch {
      // Needs clusterMonitor
    }
    return { ready: readable, method: 'oplog', facts, issues, sample: null };
  }

  facts.push({ key: 'mode', label: 'Server', value: 'Standalone (no oplog)', tone: 'warn' });
  let ready = true;
  try {
    const rows = await readTop(client);
    facts.push({ key: 'collections', label: 'Collections seen', value: String(rows.length) });
  } catch {
    ready = false;
    issues.push({ level: 'error', title: 'Operations cannot be counted', text: 'The top command needs the clusterMonitor role.', fix: "db.getSiblingDB('admin').grantRolesToUser('your_user', ['clusterMonitor'])" });
  }
  issues.push({
    level: 'info',
    title: 'This server has no oplog',
    text: 'Only replica set members keep an oplog. Until then Allatone counts insert, update and delete operations per collection, without the documents. A single server can run as a one-member replica set.',
    fix: '# start mongod with: --replSet rs0\nrs.initiate()',
  });
  return { ready, method: 'mongo-top', facts, issues, sample: null };
};

const init = async (client) => {
  const hello = await helloOf(client);
  if (hello.setName) {
    const last = await latestEntry(client, -1);
    return { method: 'oplog', logFile: 'local.oplog.rs', position: 0, cursor: { ts: tsOf(last?.ts) || { t: Math.floor(Date.now() / 1000), i: 0 } } };
  }
  return { method: 'mongo-top', logFile: 'top', position: 0, cursor: { counts: await readTop(client) } };
};

const poll = async (client, state) => {
  if (state.method === 'mongo-top') {
    const current = await readTop(client);
    const events = state.cursor?.counts ? diffTop(state.cursor.counts, current) : [];
    return { events, logFile: 'top', position: 0, cursor: { counts: current } };
  }

  const since = state.cursor?.ts;
  if (!since) return { ...(await init(client)), events: [] };

  // If the oldest entry is newer than where capture stopped, part of the history is gone
  let notice = '';
  const first = await latestEntry(client, 1);
  if (first && ((first.ts.t ?? first.ts.high) > since.t)) {
    notice = 'The oplog was overwritten while capture was not running, so some changes were missed.';
  }

  const entries = await oplog(client).find({
    ts: { $gt: toTimestamp(since) },
    op: { $in: ['i', 'u', 'd', 'c'] },
    fromMigrate: { $ne: true },
  }).sort({ $natural: 1 }).limit(BATCH).toArray();

  const events = [];
  for (const entry of entries) {
    if (entry.op !== 'c' && skipNamespace(entry.ns)) continue;
    events.push(...fromOplog(entry));
  }
  const lastTs = entries.length ? tsOf(entries[entries.length - 1].ts) : (notice ? tsOf(first.ts) : since);
  return { events, logFile: 'local.oplog.rs', position: 0, cursor: { ts: lastTs }, notice, more: entries.length >= BATCH };
};

module.exports = { getStatus, init, poll, fromOplog, diffTop, describeUpdate };
