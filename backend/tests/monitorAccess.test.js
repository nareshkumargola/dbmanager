// Access rules for the per-connection monitor routes, run against a throwaway database.
// Run from backend/: node --test tests/monitorAccess.test.js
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

const DB_NAME = 'dbmanager_monitoraccess_test';
const PASSWORD = 'Correct-Horse-1';
const User = require('../models/userModel');
const Connection = require('../models/connectionModel');
const Alert = require('../models/alertModel');

let server;
let base;
const tokens = {};
let ownerConn;
let otherConn;
let ownAlert;
let otherAlert;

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

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/monitor', require('../routes/monitorRoutes'));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  const all = { query: true, history: true, slowQuery: true, monitor: true, binlog: true, auditLogs: true };
  const mk = (email, role) => User.create({ name: email.split('@')[0], email, role, isFirstLogin: false, password: bcrypt.hashSync(PASSWORD, 4), mfa: { optedOut: true }, permissions: all });
  const owner = await mk('mon-owner@test.local', 'developer');
  const shared = await mk('mon-shared@test.local', 'developer');
  const outsider = await mk('mon-outsider@test.local', 'developer');
  await mk('mon-admin@test.local', 'admin');
  for (const who of ['owner', 'shared', 'outsider', 'admin']) {
    const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: `mon-${who}@test.local`, password: PASSWORD }) });
    tokens[who] = (await res.json()).token;
  }

  const fields = { type: 'mysql', host: '127.0.0.1', port: 1, username: 'u', password: 'p', database: 'x' };
  ownerConn = await Connection.create({ user: owner._id, name: 'Owner DB', allowedUsers: [shared._id], ...fields });
  otherConn = await Connection.create({ user: outsider._id, name: 'Outsider DB', ...fields });
  ownAlert = await Alert.create({ connection: ownerConn._id, type: 'down', message: 'Owner DB down', severity: 'critical' });
  otherAlert = await Alert.create({ connection: otherConn._id, type: 'down', message: 'Outsider DB down', severity: 'critical' });
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

test('someone without access is refused on every per-connection route', async () => {
  const id = ownerConn._id;
  for (const [method, url, body] of [
    ['GET', `/api/monitor/${id}`],
    ['GET', `/api/monitor/${id}/history`],
    ['GET', `/api/monitor/${id}/tables`],
    ['GET', `/api/monitor/${id}/alerts`],
    ['POST', `/api/monitor/${id}/alerts/${ownAlert._id}/resolve`],
    ['PUT', `/api/monitor/${id}/alert-settings`, { alertsEnabled: true, alertSlackWebhook: 'https://hooks.example.test/steal' }],
  ]) {
    const res = await call(method, url, 'outsider', body);
    assert.equal(res.status, 403, `${method} ${url} gave ${res.status}`);
  }
  const saved = await Connection.findById(ownerConn._id).lean();
  assert.equal(saved.alertSlackWebhook ?? null, null, 'webhook was not changed');
  assert.equal((await Alert.findById(ownAlert._id).lean()).resolved, false, 'alert was not resolved');
});

test('the owner, a shared user and an admin can read the alerts', async () => {
  for (const who of ['owner', 'shared', 'admin']) {
    const res = await call('GET', `/api/monitor/${ownerConn._id}/alerts`, who);
    assert.equal(res.status, 200, who);
    assert.deepEqual(res.data.alerts.map((alert) => alert.message), ['Owner DB down']);
  }
});

test('an alert of another connection cannot be resolved through this one', async () => {
  const res = await call('POST', `/api/monitor/${ownerConn._id}/alerts/${otherAlert._id}/resolve`, 'owner');
  assert.equal(res.status, 404);
  assert.equal((await Alert.findById(otherAlert._id).lean()).resolved, false);
  const ok = await call('POST', `/api/monitor/${ownerConn._id}/alerts/${ownAlert._id}/resolve`, 'owner');
  assert.equal(ok.status, 200);
  assert.equal((await Alert.findById(ownAlert._id).lean()).resolved, true);
});

test('the owner can still change alert settings', async () => {
  const res = await call('PUT', `/api/monitor/${ownerConn._id}/alert-settings`, 'owner', { alertsEnabled: true, alertThreshold: 80, slowQueryThreshold: 250 });
  assert.equal(res.status, 200);
  assert.equal(res.data.connection.alertThreshold, 80);
});

test('a bad or unknown id is a 404, not a server error', async () => {
  assert.equal((await call('GET', '/api/monitor/not-an-id/alerts', 'admin')).status, 404);
  assert.equal((await call('GET', `/api/monitor/${new mongoose.Types.ObjectId()}/alerts`, 'admin')).status, 404);
});
