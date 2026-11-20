// Change log monitor: log parsers, and the history/summary/capture routes on a throwaway database.
// Run from backend/: node --test tests/changeLog.test.js
process.env.JWT_SECRET = 'test-only-jwt-secret';
process.env.MFA_ENCRYPTION_KEY = 'test-only-mfa-key';
process.env.CONNECTION_ENCRYPTION_KEY = 'test-only-connection-key';
process.env.NODE_ENV = 'test';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const express = require('express');
const mongoose = require('mongoose');
const { Timestamp } = require('mongodb');

const { parseBinlogRows, splitUse } = require('../services/changeLog/mysql');
const { diffCounters } = require('../services/changeLog/postgres');
const { fromOplog, diffTop } = require('../services/changeLog/mongodb');
const { classifySql, sqlTarget, mongoCommand, compact } = require('../services/changeLog/common');

const DB_NAME = 'dbmanager_changelog_test';
const PASSWORD = 'Correct-Horse-1';

// SHOW BINLOG EVENTS output from MySQL 8.4 with ROW format
const row = (Pos, Event_type, End_log_pos, Info) => ({ Log_name: 'binlog.000001', Pos, Event_type, Server_id: 1, End_log_pos, Info });
const BINLOG = [
  row(158, 'Anonymous_Gtid', 235, "SET @@SESSION.GTID_NEXT= 'ANONYMOUS'"),
  row(235, 'Query', 343, 'CREATE DATABASE shop /* xid=9 */'),
  row(343, 'Anonymous_Gtid', 420, "SET @@SESSION.GTID_NEXT= 'ANONYMOUS'"),
  row(420, 'Query', 589, 'use `shop`; CREATE TABLE orders(id INT PRIMARY KEY, item VARCHAR(40)) /* xid=12 */'),
  row(589, 'Gtid', 668, "SET @@SESSION.GTID_NEXT= '3e11fa47-71ca-11e1-9e33-c80aa9429562:23'"),
  row(668, 'Query', 743, 'BEGIN'),
  row(743, 'Table_map', 804, 'table_id: 106 (shop.orders)'),
  row(804, 'Write_rows', 866, 'table_id: 106 flags: STMT_END_F'),
  row(866, 'Xid', 897, 'COMMIT /* xid=13 */'),
  row(976, 'Query', 1060, 'BEGIN'),
  row(1060, 'Rows_query', 1121, "# UPDATE orders SET item = 'ink' WHERE id = 1"),
  row(1121, 'Table_map', 1180, 'table_id: 106 (shop.orders)'),
  row(1180, 'Update_rows', 1240, 'table_id: 106'),
  row(1240, 'Update_rows', 1300, 'table_id: 106 flags: STMT_END_F'),
  row(1300, 'Xid', 1331, 'COMMIT /* xid=14 */'),
];

test('binlog rows become one change per statement, with table names and SQL where the log has it', () => {
  const { events, nextFile, nextPosition } = parseBinlogRows(BINLOG, 'binlog.000001', 158, {});
  assert.deepEqual(events.map((e) => [e.eventType, e.database, e.table]), [
    ['DDL', 'shop', ''],
    ['DDL', 'shop', 'orders'],
    ['INSERT', 'shop', 'orders'],
    ['UPDATE', 'shop', 'orders'],
  ]);
  assert.equal(events[1].statement, 'CREATE TABLE orders(id INT PRIMARY KEY, item VARCHAR(40))');
  assert.equal(events[2].statement, 'Rows inserted into shop.orders');
  assert.equal(events[2].txnId, '3e11fa47-71ca-11e1-9e33-c80aa9429562:23');
  assert.equal(events[3].statement, "UPDATE orders SET item = 'ink' WHERE id = 1");
  assert.equal(events[3].rowEvents, 2, 'two row events of one statement are one change');
  assert.equal(events[2].position, 'binlog.000001:804');
  assert.equal(nextFile, 'binlog.000001');
  assert.equal(nextPosition, 1331);
});

test('a statement split across two batches keeps its table and SQL', () => {
  const first = parseBinlogRows(BINLOG.slice(9, 13), 'binlog.000001', 976, {});
  assert.equal(first.events.length, 0);
  const second = parseBinlogRows(BINLOG.slice(13), 'binlog.000001', first.nextPosition, first.cursor);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].table, 'orders');
  assert.match(second.events[0].statement, /^UPDATE orders/);
});

test('a Rotate event moves to the next binlog file', () => {
  const rows = [row(4, 'Format_desc', 126, 'Server ver: 8.4.8'), row(126, 'Rotate', 172, 'binlog.000002;pos=4')];
  const result = parseBinlogRows(rows, 'binlog.000001', 4, {});
  assert.equal(result.nextFile, 'binlog.000002');
  assert.equal(result.nextPosition, 4);
  assert.equal(result.rotated, true);
  assert.deepEqual(splitUse('use `a b`; DROP TABLE t /* xid=3 */'), { database: 'a b', statement: 'DROP TABLE t' });
});

test('oplog entries keep real documents, times and transactions', () => {
  const wall = new Date('2026-11-20T07:54:19.084Z');
  const ts = new Timestamp({ t: 1795161259, i: 2 });
  const insert = fromOplog({ op: 'i', ns: 'shop.orders', o: { _id: 1, item: 'pen', secret: { $x: 1 } }, ts, wall });
  assert.equal(insert[0].eventType, 'INSERT');
  assert.equal(insert[0].table, 'orders');
  assert.equal(insert[0].timeExact, true);
  assert.equal(insert[0].occurredAt.toISOString(), wall.toISOString());
  assert.equal(insert[0].position, '1795161259:2');
  assert.equal(insert[0].after.secret['＄x'], 1, '$ keys are stored safely');

  const update = fromOplog({ op: 'u', ns: 'shop.orders', o: { $v: 2, diff: { u: { qty: 5 }, d: { item: false } } }, o2: { _id: 1 }, ts, wall });
  assert.deepEqual(update[0].after, { set: { qty: 5 }, unset: ['item'] });
  assert.equal(update[0].statement, 'Updated document 1');

  const txn = fromOplog({ op: 'c', ns: 'admin.$cmd', txnNumber: 5, o: { applyOps: [{ op: 'i', ns: 'shop.orders', o: { _id: 7 } }, { op: 'd', ns: 'shop.orders', o: { _id: 8 } }] }, ts, wall });
  assert.deepEqual(txn.map((e) => e.eventType), ['INSERT', 'DELETE']);
  assert.equal(txn[0].txnId, 'txn 5');

  const ddl = fromOplog({ op: 'c', ns: 'shop.$cmd', o: { drop: 'tmp' }, ts, wall });
  assert.equal(ddl[0].eventType, 'DDL');
  assert.equal(ddl[0].statement, 'drop tmp');

  assert.equal(fromOplog({ op: 'i', ns: 'admin.system.users', o: {}, ts, wall }).length, 0, 'system databases are skipped');
});

test('table statistics give row counts per table, and created or dropped tables', () => {
  const events = diffCounters({ orders: [10, 2, 0], old: [1, 0, 0] }, { orders: [13, 2, 1], fresh: [0, 0, 0] }, 'shop');
  assert.deepEqual(events.map((e) => [e.eventType, e.table, e.rowCount]), [
    ['INSERT', 'orders', 3],
    ['DELETE', 'orders', 1],
    ['DDL', 'fresh', null],
    ['DDL', 'old', null],
  ]);
  assert.equal(events[0].statement, '3 rows inserted');
  assert.equal(diffCounters({ orders: [10, 5, 5] }, { orders: [0, 0, 0] }, 'shop').length, 0, 'a statistics reset is not a change');
  assert.deepEqual(diffTop([['shop.orders', 1, 0, 0]], [['shop.orders', 4, 0, 2]]).map((e) => [e.eventType, e.rowCount]), [['INSERT', 3], ['DELETE', 2]]);
});

test('SQL and Mongo shell commands are classified', () => {
  assert.equal(classifySql('CREATE USER bob'), 'OTHER');
  assert.equal(classifySql('replace into t values (1)'), 'INSERT');
  assert.deepEqual(sqlTarget('DELETE FROM `shop`.`orders` WHERE id = 1'), { database: 'shop', table: 'orders' });
  assert.deepEqual(mongoCommand('db.orders.updateMany({}, {$set: {a: 1}})'), { eventType: 'UPDATE', table: 'orders' });
  assert.equal(mongoCommand('db.orders.find({})'), null);
  assert.equal(compact({ big: 'x'.repeat(40000) })._truncated, true);
});

// ---- Routes ----
let server;
let base;
const tokens = {};
let ownerConn;
const ChangeEvent = require('../models/changeEventModel');

const call = async (method, url, who, body) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokens[who]}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
};

before(async () => {
  await mongoose.connect(`mongodb://127.0.0.1:27017/${DB_NAME}`, { serverSelectionTimeoutMS: 3000 });
  assert.equal(mongoose.connection.name, DB_NAME);
  await mongoose.connection.db.dropDatabase();
  await ChangeEvent.init();

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/connections', require('../routes/connectionRoutes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const all = { query: true, history: true, slowQuery: true, monitor: true, binlog: true, auditLogs: true, connections: true };
  const User = require('../models/userModel');
  const Connection = require('../models/connectionModel');
  const mk = (email, role, permissions = all) => User.create({ name: email.split('@')[0], email, role, isFirstLogin: false, password: bcrypt.hashSync(PASSWORD, 4), mfa: { optedOut: true }, permissions });
  const owner = await mk('cl-owner@test.local', 'developer');
  const shared = await mk('cl-shared@test.local', 'developer');
  await mk('cl-outsider@test.local', 'developer');
  await mk('cl-nobinlog@test.local', 'developer', { ...all, binlog: false });
  for (const who of ['owner', 'shared', 'outsider', 'nobinlog']) {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `cl-${who}@test.local`, password: PASSWORD }) });
    tokens[who] = (await res.json()).token;
  }
  // Port 1 is never open, so nothing real is contacted
  ownerConn = await Connection.create({ user: owner._id, name: 'Shop DB', allowedUsers: [shared._id], type: 'mysql', host: '127.0.0.1', port: 1, username: 'u', password: 'p', database: 'shop' });

  const now = Date.now();
  const mkEvent = (minutesAgo, eventType, table, extra = {}) => ({ connectionId: ownerConn._id, source: 'log', method: 'binlog', eventType, database: 'shop', table, statement: `${eventType} on ${table}`, occurredAt: new Date(now - minutesAgo * 60000), ...extra });
  await ChangeEvent.insertMany([
    mkEvent(1, 'INSERT', 'orders'),
    mkEvent(2, 'INSERT', 'orders'),
    mkEvent(3, 'UPDATE', 'orders', { statement: 'UPDATE orders SET note = "a(b"' }),
    mkEvent(5, 'DELETE', 'carts', { source: 'stats', method: 'table-stats', rowCount: 7 }),
    mkEvent(30, 'DDL', 'carts', { database: 'archive' }),
    mkEvent(60 * 30, 'INSERT', 'orders'),
  ]);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

test('outsiders and users without the binlog permission are refused', async () => {
  const id = ownerConn._id;
  for (const [method, url] of [
    ['GET', `/api/connections/${id}/binlog/status`],
    ['GET', `/api/connections/${id}/binlog/history`],
    ['GET', `/api/connections/${id}/binlog/summary`],
    ['POST', `/api/connections/${id}/binlog/start`],
    ['POST', `/api/connections/${id}/binlog/stop`],
    ['DELETE', `/api/connections/${id}/binlog/history`],
  ]) {
    assert.equal((await call(method, url, 'outsider')).status, 403, `outsider ${method} ${url}`);
    assert.equal((await call(method, url, 'nobinlog')).status, 403, `no permission ${method} ${url}`);
  }
  assert.equal((await call('GET', '/api/connections/not-an-id/binlog/status', 'owner')).status, 404);
});

test('history filters by time, operation, database, source and text', async () => {
  const id = ownerConn._id;
  const day = await call('GET', `/api/connections/${id}/binlog/history?range=24h`, 'shared');
  assert.equal(day.status, 200);
  assert.equal(day.data.total, 5, 'the event from 30 hours ago is outside 24h');
  assert.deepEqual(day.data.events.map((e) => e.eventType), ['INSERT', 'INSERT', 'UPDATE', 'DELETE', 'DDL'], 'newest first');

  const types = await call('GET', `/api/connections/${id}/binlog/history?range=24h&types=DELETE,DDL`, 'owner');
  assert.equal(types.data.total, 2);
  assert.equal((await call('GET', `/api/connections/${id}/binlog/history?range=24h&database=archive`, 'owner')).data.total, 1);
  assert.equal((await call('GET', `/api/connections/${id}/binlog/history?range=24h&source=stats`, 'owner')).data.total, 1);
  const search = await call('GET', `/api/connections/${id}/binlog/history?range=24h&q=${encodeURIComponent('a(b')}`, 'owner');
  assert.equal(search.status, 200, 'regex characters in the search are plain text');
  assert.equal(search.data.total, 1);
  const page = await call('GET', `/api/connections/${id}/binlog/history?range=7d&limit=2&page=3`, 'owner');
  assert.equal(page.data.events.length, 2);
  assert.equal(page.data.total, 6);
  assert.equal((await call('GET', `/api/connections/${id}/binlog/history?range=custom&from=2026-02-01&to=2026-01-01`, 'owner')).status, 400);
});

test('summary counts rows where known and lists busy tables', async () => {
  const res = await call('GET', `/api/connections/${ownerConn._id}/binlog/summary?range=1h`, 'owner');
  assert.equal(res.status, 200);
  assert.deepEqual(res.data.totals.INSERT, { events: 2, rows: 2 });
  assert.deepEqual(res.data.totals.DELETE, { events: 1, rows: 7 });
  assert.equal(res.data.bucketMs, 60000);
  assert.ok(res.data.buckets.length >= 60 && res.data.buckets.length <= 62, `one bar per minute (${res.data.buckets.length})`);
  const filled = res.data.buckets.reduce((sum, b) => sum + (b.INSERT || 0) + (b.UPDATE || 0) + (b.DELETE || 0) + (b.DDL || 0), 0);
  assert.equal(filled, 2 + 1 + 7 + 1);
  assert.deepEqual(res.data.topTables.map((t) => [t.table, t.rows]), [['carts', 7], ['orders', 3], ['carts', 1]]);
  assert.deepEqual(res.data.databases, ['archive', 'shop']);
});

test('only the owner or an admin can clear the history', async () => {
  const id = ownerConn._id;
  assert.equal((await call('DELETE', `/api/connections/${id}/binlog/history`, 'shared')).status, 403);
  const cleared = await call('DELETE', `/api/connections/${id}/binlog/history`, 'owner');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.deleted, 6);
  assert.equal(await ChangeEvent.countDocuments({ connectionId: id }), 0);
});

test('capture cannot start on a database that is not reachable, and says why', async () => {
  const res = await call('POST', `/api/connections/${ownerConn._id}/binlog/start`, 'owner');
  assert.ok(res.status >= 400, `got ${res.status}`);
  const status = await call('GET', `/api/connections/${ownerConn._id}/binlog/status`, 'owner');
  assert.equal(status.status, 200);
  assert.equal(status.data.logName, 'Binlog');
  assert.equal(status.data.capture.active, false);
  assert.equal(status.data.server.ready, false);
  assert.equal(status.data.server.issues[0].title, 'Could not reach the database');
});

test('saving capture settings keeps the other saved keys and the query editor respects them', async () => {
  const Connection = require('../models/connectionModel');
  const res = await call('PUT', `/api/connections/${ownerConn._id}/settings`, 'owner', { binlogFilterSettings: { INSERT: true, UPDATE: true, DELETE: false, DDL: true, SP: true, OTHER: true } });
  assert.equal(res.status, 200);
  const saved = await Connection.findById(ownerConn._id);
  assert.equal(saved.binlogFilterSettings.DELETE, false);
  assert.equal(saved.binlogFilterSettings.QueryEvent, true, 'older detailed keys are kept');

  const { recordAppChange } = require('../services/changeLog');
  assert.equal(await recordAppChange({ connection: saved, statement: 'DELETE FROM orders WHERE id = 1', userId: null }), null, 'deletes are not recorded when switched off');
  const kept = await recordAppChange({ connection: saved, statement: 'INSERT INTO shop.orders (id) VALUES (9)', userId: null });
  assert.equal(kept.source, 'app');
  assert.equal(kept.table, 'orders');
  assert.equal(await recordAppChange({ connection: saved, statement: 'SELECT * FROM orders', userId: null }), null, 'reads are not changes');
});

test('raw log helpers: WAL names and LSNs, hidden credentials, oplog timestamps', () => {
  const { lsnToBytes, bytesToLsn, segmentStart, redact, parseTs } = require('../services/changeLog/rawLogs');
  assert.equal(bytesToLsn(lsnToBytes('0/1A854D8')), '0/1A854D8');
  assert.equal(bytesToLsn(lsnToBytes('2/FF000028')), '2/FF000028');
  assert.equal(lsnToBytes('nonsense'), null);
  assert.equal(bytesToLsn(segmentStart('000000010000000000000001', 16 * 1024 * 1024)), '0/1000000');
  assert.equal(bytesToLsn(segmentStart('0000000100000003000000A0', 16 * 1024 * 1024)), '3/A0000000');

  const hidden = redact({ op: 'i', ns: 'admin.system.users', o: { credentials: { 'SCRAM-SHA-256': 'x' } } });
  assert.match(String(hidden.o), /hidden/);
  const appDb = redact({ op: 'i', ns: `${mongoose.connection.name}.users`, o: { password: 'hash' } });
  assert.match(String(appDb.o), /hidden/);
  const txn = redact({ op: 'c', ns: 'admin.$cmd', o: { applyOps: [{ op: 'i', ns: 'admin.system.users', o: { pwd: 1 } }, { op: 'i', ns: 'shop.orders', o: { _id: 1 } }] } });
  assert.equal(txn.o.applyOps[0].o, '(hidden)');
  assert.deepEqual(txn.o.applyOps[1].o, { _id: 1 });
  assert.equal(redact({ op: 'i', ns: 'shop.orders', o: { a: 1 } }).o.a, 1);

  assert.equal(parseTs('1795162808:2').t, 1795162808);
  assert.equal(parseTs('2026-11-20T00:00:00Z').t, Math.floor(Date.parse('2026-11-20T00:00:00Z') / 1000));
  assert.equal(parseTs(''), null);
  assert.throws(() => parseTs('not a time'), /timestamp/);
});

test('the log file routes refuse outsiders and unsupported engines', async () => {
  const id = ownerConn._id;
  assert.equal((await call('GET', `/api/connections/${id}/binlog/files`, 'outsider')).status, 403);
  assert.equal((await call('GET', `/api/connections/${id}/binlog/raw?file=x`, 'nobinlog')).status, 403);
});
