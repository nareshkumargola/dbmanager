// History behind the connection Overview cards, run against a throwaway database.
// Run from backend/: node --test tests/statsTrends.test.js
process.env.JWT_SECRET = 'test-only-jwt-secret';
process.env.MFA_ENCRYPTION_KEY = 'test-only-mfa-key';
process.env.CONNECTION_ENCRYPTION_KEY = 'test-only-connection-key';
process.env.NODE_ENV = 'test';

const { after, before, beforeEach, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const bcrypt = require('bcryptjs');
const express = require('express');
const mongoose = require('mongoose');

const DB_NAME = 'dbmanager_statstrends_test';
const MONGO_SECRET = 'Trend-Pass-1';
const PASSWORD = 'Correct-Horse-1';
const User = require('../models/userModel');
const Connection = require('../models/connectionModel');
const DatabaseStatSnapshot = require('../models/databaseStatSnapshotModel');
const { recordStatsSnapshot, getStatsTrends } = require('../utils/databaseStatsHistory');
const { closeConnection } = require('../connections/connectionManager');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const connectionId = new mongoose.Types.ObjectId();
const put = (agoMs, values, database = 'shop') => DatabaseStatSnapshot.create({ connection: connectionId, database, createdAt: new Date(Date.now() - agoMs), ...values });

let server;
let base;
let token;
let mongoConn;

before(async () => {
  await mongoose.connect(`mongodb://127.0.0.1:27017/${DB_NAME}`, { serverSelectionTimeoutMS: 3000 });
  assert.equal(mongoose.connection.name, DB_NAME);
  const db = mongoose.connection.db;
  await db.dropDatabase();
  await db.command({ dropAllUsersFromDatabase: 1 });
  await db.command({ createUser: 'trend_tester', pwd: MONGO_SECRET, roles: [{ role: 'readWrite', db: DB_NAME }] });

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/connections', require('../routes/connectionRoutes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const admin = await User.create({ name: 'Trend Admin', email: 'trend-admin@test.local', role: 'admin', isFirstLogin: false, password: bcrypt.hashSync(PASSWORD, 4), mfa: { optedOut: true } });
  token = (await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: admin.email, password: PASSWORD }) })).json()).token;
  mongoConn = await Connection.create({ user: admin._id, name: 'Trend Mongo', type: 'mongodb', database: DB_NAME, connectionString: `mongodb://trend_tester:${MONGO_SECRET}@127.0.0.1:27017/${DB_NAME}` });
});

beforeEach(() => DatabaseStatSnapshot.deleteMany({}));

after(async () => {
  await closeConnection(String(mongoConn._id)).catch(() => {});
  await new Promise((resolve) => server.close(resolve));
  await mongoose.connection.db.dropDatabase();
  await mongoose.connection.db.command({ dropAllUsersFromDatabase: 1 }).catch(() => {});
  await mongoose.disconnect();
});

test('a visit saves a point at most every 15 minutes', async () => {
  const stats = { sizeMB: '1.50', totalTables: 4, activeConnections: 3, triggers: 1 };
  assert.equal(await recordStatsSnapshot({ connectionId, database: 'shop', stats }), true);
  assert.equal(await recordStatsSnapshot({ connectionId, database: 'shop', stats }), false);
  assert.equal(await recordStatsSnapshot({ connectionId, database: 'shop', stats, now: new Date(Date.now() + 16 * 60 * 1000) }), true);
  const saved = await DatabaseStatSnapshot.find({ connection: connectionId }).lean();
  assert.equal(saved.length, 2);
  assert.equal(saved[0].sizeMB, 1.5, 'size text is stored as a number');
});

test('each database keeps its own history', async () => {
  const stats = { sizeMB: 2, totalTables: 1 };
  assert.equal(await recordStatsSnapshot({ connectionId, database: 'shop', stats }), true);
  assert.equal(await recordStatsSnapshot({ connectionId, database: 'billing', stats }), true);
  await put(8 * DAY, { sizeMB: 50 }, 'billing');
  assert.equal((await getStatsTrends({ connectionId, database: 'shop' })).sizeMB, null);
  assert.equal((await getStatsTrends({ connectionId, database: 'billing' })).sizeMB.value, 50);
});

test('week compares with the point closest to 7 days ago, hour with ~1 hour ago', async () => {
  await put(10 * DAY, { sizeMB: 80, totalTables: 8, triggers: 0 });
  await put(7.2 * DAY, { sizeMB: 100, totalTables: 10, triggers: 2 });
  await put(2 * DAY, { sizeMB: 110, totalTables: 11 });
  await put(70 * 60 * 1000, { activeConnections: 5 });
  await put(10 * 60 * 1000, { activeConnections: 9 });
  const trends = await getStatsTrends({ connectionId, database: 'shop' });
  assert.equal(trends.sizeMB.value, 100);
  assert.equal(trends.totalTables.value, 10);
  assert.equal(trends.triggers.value, 2);
  assert.ok(Math.abs(trends.sizeMB.ageHours - 7.2 * 24) < 0.2, `${trends.sizeMB.ageHours}`);
  assert.equal(trends.activeConnections.value, 5);
  assert.ok(Math.abs(trends.activeConnections.ageHours - 1.2) < 0.1);
});

test('with less than a week of history, the oldest point a day or more old is used', async () => {
  await put(3 * DAY, { sizeMB: 40, totalTables: 2 });
  await put(1 * HOUR, { sizeMB: 45 });
  const trends = await getStatsTrends({ connectionId, database: 'shop' });
  assert.equal(trends.sizeMB.value, 40);
  assert.ok(Math.round(trends.sizeMB.ageHours / 24) === 3);
});

test('no history yet means no comparison, not a made-up one', async () => {
  await put(2 * HOUR, { sizeMB: 40 });
  await put(5 * HOUR, { activeConnections: 2 });
  const trends = await getStatsTrends({ connectionId, database: 'shop' });
  assert.equal(trends.sizeMB, null, 'nothing a day old yet');
  assert.equal(trends.activeConnections, null, 'the ~1 hour point has no active-connections number');
});

test('an hour point older than 3 hours is not used', async () => {
  await put(4 * HOUR, { activeConnections: 2 });
  assert.equal((await getStatsTrends({ connectionId, database: 'shop' })).activeConnections, null);
});

test('GET /stats returns the cards, their trends, and saves a point', async () => {
  const call = async () => {
    const res = await fetch(`${base}/api/connections/${mongoConn._id}/stats?database=${DB_NAME}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, data: await res.json() };
  };
  await DatabaseStatSnapshot.create({ connection: mongoConn._id, database: DB_NAME, sizeMB: 0, totalTables: 0, createdAt: new Date(Date.now() - 7 * DAY) });
  await mongoose.connection.db.collection('orders').insertOne({ item: 'pen' });

  const first = await call();
  assert.equal(first.status, 200);
  assert.equal(first.data.stats.totalTables >= 1, true);
  assert.equal(first.data.stats.trends.totalTables.value, 0);
  assert.ok(first.data.stats.trends.totalTables.ageHours >= 167);
  assert.equal(await DatabaseStatSnapshot.countDocuments({ connection: mongoConn._id }), 2);

  await call();
  assert.equal(await DatabaseStatSnapshot.countDocuments({ connection: mongoConn._id }), 2, 'second visit within 15 minutes adds nothing');
});
