// Slow-query alerts are persisted for the navbar and emitted live when enabled.
// Run from backend/: node --test tests/slowQueryAlerts.test.js
process.env.CONNECTION_ENCRYPTION_KEY = 'test-only-connection-key';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const User = require('../models/userModel');
const Connection = require('../models/connectionModel');
const Alert = require('../models/alertModel');
const { saveSlowQuery } = require('../controllers/slowQueryController');

const DB_NAME = 'dbmanager_slow_query_alert_test';
let user;
let connection;

before(async () => {
  await mongoose.connect(`mongodb://127.0.0.1:27017/${DB_NAME}`, { serverSelectionTimeoutMS: 3000 });
  assert.equal(mongoose.connection.name, DB_NAME);
  await mongoose.connection.db.dropDatabase();

  user = await User.create({
    name: 'Slow Query Test',
    email: 'slow-query-alert@test.local',
    role: 'developer',
    isFirstLogin: false,
    password: 'x'.repeat(60),
  });
  connection = await Connection.create({
    user: user._id,
    name: 'Test database',
    type: 'mysql',
    alertsEnabled: true,
    slowQueryThreshold: 100,
  });
});

after(async () => {
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

test('slow queries create a private, live in-app alert without including SQL text', async () => {
  const emitted = [];
  const query = 'SELECT secret_column FROM private_table';

  await saveSlowQuery(connection._id, user._id, query, 150, 1, {
    emit: (event, payload) => emitted.push({ event, payload }),
  });

  const alert = await Alert.findOne({ connection: connection._id, type: 'slow_queries' }).lean();
  assert.ok(alert);
  assert.equal(alert.severity, 'warning');
  assert.match(alert.message, /150ms/);
  assert.doesNotMatch(alert.message, /private_table|secret_column/);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].event, 'new-alert');
  assert.equal(emitted[0].payload.connectionName, connection.name);
});
