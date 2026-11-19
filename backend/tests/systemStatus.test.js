// GET /api/monitor/system-status, run against a throwaway database.
// Run from backend/: node --test tests/systemStatus.test.js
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

const DB_NAME = 'dbmanager_systemstatus_test';
const PASSWORD = 'Correct-Horse-1';
const User = require('../models/userModel');
const Connection = require('../models/connectionModel');
const MonitoringSnapshot = require('../models/monitoringSnapshotModel');

let server;
let base;
let adminToken;
let devToken;
let fakeIo;

const get = async (token) => {
  const res = await fetch(`${base}/api/monitor/system-status`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  return { status: res.status, data: await res.json() };
};

before(async () => {
  await mongoose.connect(`mongodb://127.0.0.1:27017/${DB_NAME}`, { serverSelectionTimeoutMS: 3000 });
  assert.equal(mongoose.connection.name, DB_NAME);
  await mongoose.connection.db.dropDatabase();

  const app = express();
  app.use(express.json());
  fakeIo = { engine: { clientsCount: 4 } };
  app.set('io', fakeIo);
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/monitor', require('../routes/monitorRoutes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const makeUser = (email, role) => User.create({ name: email.split('@')[0], email, role, isFirstLogin: false, password: bcrypt.hashSync(PASSWORD, 4), mfa: { optedOut: true } });
  const admin = await makeUser('status-admin@test.local', 'admin');
  const dev = await makeUser('status-dev@test.local', 'developer');
  const login = async (email) => (await (await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: PASSWORD }) })).json()).token;
  adminToken = await login(admin.email);
  devToken = await login(dev.email);

  const make = (name, owner, extra = {}) => Connection.create({ user: owner._id, name, type: 'mysql', host: '10.9.8.7', port: 3306, username: 'u', password: 'Secret-Password-9', database: 'x', ...extra });
  const online = await make('Online DB', admin);
  const offline = await make('Offline DB', admin);
  await make('Never Checked', admin);
  await make('Dev Own', dev);
  await make('Shared With Dev', admin, { allowedUsers: [dev._id] });

  await MonitoringSnapshot.collection.insertMany([
    { connection: online._id, type: 'mysql', createdAt: new Date(Date.now() - 30 * 1000) },
    { connection: offline._id, type: 'mysql', createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) },
  ]);
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

test('needs a signed-in user', async () => {
  assert.equal((await get()).status, 401);
});

test('admin sees live server, database and connection health', async () => {
  const { status, data } = await get(adminToken);
  assert.equal(status, 200);
  const s = data.status;
  assert.equal(s.appDatabase.connected, true);
  assert.equal(typeof s.appDatabase.pingMs, 'number');
  assert.ok(s.server.uptimeSeconds >= 0);
  assert.ok(s.server.memoryPercent > 0 && s.server.memoryPercent <= 100);
  assert.ok(s.server.cpuCores >= 1);
  assert.equal(s.liveClients, 4);
  assert.ok(s.healthMonitor.lastCheckAt, 'latest snapshot time');
  assert.equal(s.healthMonitor.late, false);

  const byName = Object.fromEntries(s.connections.map((conn) => [conn.name, conn.state]));
  assert.deepEqual(byName, { 'Online DB': 'online', 'Offline DB': 'offline', 'Never Checked': 'unknown', 'Dev Own': 'unknown', 'Shared With Dev': 'unknown' });
  assert.equal(s.overall, 'degraded');
  assert.ok(s.problems.includes('1 connection is not responding.'));
});

test('a developer only sees their own and shared connections', async () => {
  const { data } = await get(devToken);
  assert.deepEqual(data.status.connections.map((conn) => conn.name).sort(), ['Dev Own', 'Shared With Dev']);
  assert.equal(data.status.overall, 'operational');
});

test('no hosts, users or passwords in the answer', async () => {
  const text = JSON.stringify((await get(adminToken)).data);
  for (const secret of ['10.9.8.7', 'Secret-Password-9', 'enc:v1:', '"username"', '"host"']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
});

test('the route is not taken for a connection id', async () => {
  const res = await get(adminToken);
  assert.ok(res.data.status, 'system-status answered by its own handler');
});
