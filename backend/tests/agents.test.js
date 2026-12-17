// DMS Agent end to end: an invite link, the real agent program joining with it, database
// traffic through the agent's tunnel, the allow-list, revoking, and deleting.
//
// Needs a throwaway PostgreSQL: set TEST_PG_URL (for example postgresql://qe_admin@127.0.0.1:5499/postgres).
// Without it these tests are skipped. Never point it at a real database.

process.env.JWT_SECRET = 'test-only-jwt-secret';
process.env.MFA_ENCRYPTION_KEY = 'test-only-mfa-key';
process.env.CONNECTION_ENCRYPTION_KEY = 'test-only-connection-key';
process.env.NODE_ENV = 'test';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const bcrypt = require('bcryptjs');
const express = require('express');
const mongoose = require('mongoose');

const PG_URL = process.env.TEST_PG_URL;
const skip = PG_URL ? false : 'set TEST_PG_URL to a throwaway PostgreSQL server';
const DB_NAME = 'dbmanager_agents_test';
const AGENT_FILE = path.join(__dirname, '..', 'agent', 'allatone-agent.js');
// Ports with nothing listening, used for the refused and not-allowed cases
const CLOSED_ALLOWED = 5497;
const CLOSED_NOT_ALLOWED = 5498;

let base;
let server;
let adminToken;
let devToken;
let agentId;
let inviteCode;
let agentProcess;
let agentLog = '';
let tmpDir;
let pg;
let connectionId;

const call = async (method, url, body, token) => {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
};

const waitFor = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

before(async () => {
  if (!PG_URL) return;
  const url = new URL(PG_URL);
  pg = { host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password || ''), database: url.pathname.slice(1) || 'postgres' };

  await mongoose.connect(`mongodb://127.0.0.1:27017/${DB_NAME}`, { serverSelectionTimeoutMS: 3000 });
  assert.match(mongoose.connection.name, /_test$/);
  await mongoose.connection.dropDatabase();
  const User = require('../models/userModel');
  const password = bcrypt.hashSync('Correct-Horse-1', 4);
  await User.create({ name: 'QE Admin', email: 'admin@test.local', role: 'admin', isFirstLogin: false, password, mfa: { optedOut: true } });
  await User.create({ name: 'QE Dev', email: 'dev@test.local', role: 'developer', isFirstLogin: false, password, mfa: { optedOut: true } });

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/connections', require('../routes/connectionRoutes'));
  app.use('/api/agents', require('../routes/agentRoutes'));
  server = http.createServer(app);
  require('../services/agentHub').attachAgentHub(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;

  const login = async (email) => (await call('POST', '/api/auth/login', { email, password: 'Correct-Horse-1' })).data.token;
  adminToken = await login('admin@test.local');
  devToken = await login('dev@test.local');
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dms-agent-test-'));
});

after(async () => {
  if (!PG_URL) return;
  if (agentProcess && agentProcess.exitCode === null) agentProcess.kill();
  const { closeConnection } = require('../connections/connectionManager');
  if (connectionId) await closeConnection(connectionId).catch(() => {});
  server?.close();
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* in use */ }
});

test('only admins create agents and see the list; anyone signed in sees the names', { skip }, async () => {
  assert.equal((await call('POST', '/api/agents', { name: 'Mumbai Office' }, devToken)).status, 403);
  assert.equal((await call('GET', '/api/agents', null, devToken)).status, 403);
  assert.equal((await call('POST', '/api/agents', { name: '' }, adminToken)).status, 400);

  const made = await call('POST', '/api/agents', { name: 'Mumbai Office' }, adminToken);
  assert.equal(made.status, 201);
  assert.match(made.data.code, /^[A-Za-z0-9_-]{20,}$/);
  assert.equal(made.data.agent.state, 'waiting');
  agentId = made.data.agent._id;
  inviteCode = made.data.code;

  const stored = await mongoose.connection.db.collection('agents').findOne({});
  assert.notEqual(stored.inviteCodeHash, inviteCode, 'only a hash of the code is stored');
  assert.equal((await call('GET', '/api/agents/options', null, devToken)).status, 200);
});

test('the setup link shows the agent and gives install scripts', { skip }, async () => {
  const status = await call('GET', `/api/agents/invite/${inviteCode}`);
  assert.equal(status.status, 200);
  assert.equal(status.data.name, 'Mumbai Office');
  assert.equal(status.data.state, 'waiting');
  assert.equal((await call('GET', '/api/agents/invite/not-a-real-code-1234567')).status, 404);

  const linux = await call('GET', `/api/agents/install/${inviteCode}/linux?server=${encodeURIComponent(`${base}/api`)}`);
  assert.match(linux.data, /^#!\/bin\/sh/);
  assert.ok(linux.data.includes(`CODE='${inviteCode}'`));
  assert.ok(linux.data.includes(`SERVER='${base}/api'`));
  assert.match(linux.data, /systemctl enable --now allatone-agent/);
  const windows = await call('GET', `/api/agents/install/${inviteCode}/windows?server=${encodeURIComponent(`${base}/api`)}`);
  assert.match(windows.data, /Register-ScheduledTask -TaskName 'AllatoneAgent'/);
  assert.equal((await call('GET', `/api/agents/install/${inviteCode}/macos`)).status, 404);
  // A server address or allow-list with shell characters is not put in the script
  const sneaky = await call('GET', `/api/agents/install/${inviteCode}/linux?server=${encodeURIComponent("http://x/'; rm -rf / #")}&allow=${encodeURIComponent("a'; rm -rf /")}`);
  assert.ok(!sneaky.data.includes('rm -rf'));
  assert.ok(sneaky.data.includes("ALLOW=''"));

  // The allow-list chosen on the setup page goes into the command, and both scripts parse
  const allow = '192.168.1.20:5432,dbserver:3306';
  const withAllow = await call('GET', `/api/agents/install/${inviteCode}/linux?server=${encodeURIComponent(`${base}/api`)}&allow=${encodeURIComponent(allow)}`);
  assert.ok(withAllow.data.includes(`ALLOW='${allow}'`));
  const winAllow = await call('GET', `/api/agents/install/${inviteCode}/windows?server=${encodeURIComponent(`${base}/api`)}&allow=${encodeURIComponent(allow)}`);
  assert.ok(winAllow.data.includes(`$Allow = '${allow}'`));
  const { execFileSync } = require('node:child_process');
  const shFile = path.join(tmpDir, 'install.sh');
  fs.writeFileSync(shFile, withAllow.data);
  execFileSync('sh', ['-n', shFile]); // syntax check only, nothing runs
  if (process.platform === 'win32') {
    const psFile = path.join(tmpDir, 'install.ps1');
    fs.writeFileSync(psFile, winAllow.data);
    const parse = `$e = $null; [System.Management.Automation.Language.Parser]::ParseFile('${psFile}', [ref]$null, [ref]$e) | Out-Null; if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }`;
    execFileSync('powershell', ['-NoProfile', '-Command', parse]); // parse only, nothing runs
  }

  const file = await fetch(`${base}/api/agents/download/allatone-agent.js`);
  assert.equal(file.status, 200);
  assert.match(await file.text(), /Allatone DMS Agent/);
});

test('the real agent joins with the link, once, and comes online', { skip }, async () => {
  const configFile = path.join(tmpDir, 'agent-config.json');
  agentProcess = spawn(process.execPath, [AGENT_FILE, '--join', inviteCode, '--server', `${base}/api`, '--config', configFile,
    '--allow', `${pg.host}:${pg.port},127.0.0.1:${CLOSED_ALLOWED}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  agentProcess.stdout.on('data', (d) => { agentLog += d; });
  agentProcess.stderr.on('data', (d) => { agentLog += d; });

  assert.ok(await waitFor(() => /Connected as "Mumbai Office"/.test(agentLog)), agentLog);
  const status = await call('GET', `/api/agents/invite/${inviteCode}`);
  assert.equal(status.data.state, 'online');
  assert.equal(status.data.used, true);

  // The token is saved on the agent's side and only its hash in the DMS
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.ok(config.token.length > 30);
  const stored = await mongoose.connection.db.collection('agents').findOne({});
  assert.ok(!JSON.stringify(stored).includes(config.token));
  assert.deepEqual(stored.allow, [`${pg.host}:${pg.port}`, `127.0.0.1:${CLOSED_ALLOWED}`]);
  assert.ok(stored.hostname);

  // The same link cannot be used again
  assert.equal((await call('POST', '/api/agents/join', { code: inviteCode, hostname: 'other' })).status, 410);

  const list = await call('GET', '/api/agents', null, adminToken);
  assert.equal(list.data.agents[0].state, 'online');
});

test('the allow-list can be changed later without starting a second copy, with a log file', { skip }, async () => {
  const { execFileSync } = require('node:child_process');
  // A copy of the settings, so the running agent is not touched
  const copy = path.join(tmpDir, 'copy-config.json');
  fs.copyFileSync(path.join(tmpDir, 'agent-config.json'), copy);
  const logFile = path.join(tmpDir, 'agent.log');
  execFileSync(process.execPath, [AGENT_FILE, '--config', copy, '--allow', '10.1.1.1:5432, db2:3306', '--save-only', '--log', logFile], { timeout: 10000 });
  assert.deepEqual(JSON.parse(fs.readFileSync(copy, 'utf8')).allow, ['10.1.1.1:5432', 'db2:3306']);
  assert.match(fs.readFileSync(logFile, 'utf8'), /Saved\. Allowed: 10\.1\.1\.1:5432, db2:3306\. Restart the agent/);
  assert.equal(execFileSync(process.execPath, [AGENT_FILE, '--version']).toString().trim(), '1.0.0');
});

test('a second copy with the same settings takes over and the first one stops (no tug of war)', { skip }, async () => {
  const first = agentProcess;
  let secondLog = '';
  const second = spawn(process.execPath, [AGENT_FILE, '--config', path.join(tmpDir, 'agent-config.json')], { stdio: ['ignore', 'pipe', 'pipe'] });
  second.stdout.on('data', (d) => { secondLog += d; });
  second.stderr.on('data', (d) => { secondLog += d; });
  assert.ok(await waitFor(() => /Connected as "Mumbai Office"/.test(secondLog)), secondLog);
  assert.ok(await waitFor(() => first.exitCode !== null, 10000), agentLog);
  assert.match(agentLog, /Another copy of this agent connected/);
  // Still online a few seconds later, through the new copy only
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(second.exitCode, null);
  assert.equal((await call('GET', '/api/agents', null, adminToken)).data.agents[0].state, 'online');
  agentProcess = second;
  agentLog = secondLog;
  second.stdout.on('data', (d) => { agentLog += d; });
  second.stderr.on('data', (d) => { agentLog += d; });
});

test('a database on the agent\'s network is used through the tunnel', { skip }, async () => {
  const made = await call('POST', '/api/connections', {
    // The throwaway server trusts local logins; a password is saved so the "changed agent" rule applies
    name: 'Client PG via agent', type: 'postgresql', host: pg.host, port: pg.port,
    username: pg.user, password: pg.password || 'saved-secret', database: pg.database, agent: agentId,
  }, adminToken);
  assert.equal(made.status, 201, JSON.stringify(made.data));
  connectionId = made.data.connection._id;
  assert.equal(String(made.data.connection.agent), agentId);

  const ran = await call('POST', `/api/connections/${connectionId}/query`, { query: 'select 40 + 2 as answer' }, adminToken);
  assert.equal(ran.status, 200, JSON.stringify(ran.data));
  assert.deepEqual(ran.data.results, [{ answer: 42 }]);
  // The pool's connection is a stream inside the agent's tunnel
  assert.ok(require('../services/agentHub').onlineInfo(agentId).streams >= 1);

  const list = await call('GET', '/api/agents', null, adminToken);
  assert.equal(list.data.agents[0].connections, 1);
});

test('the allow-list and unreachable targets give clear messages', { skip }, async () => {
  const notAllowed = await call('POST', '/api/connections/test', {
    type: 'postgresql', host: '127.0.0.1', port: CLOSED_NOT_ALLOWED, username: 'x', password: 'x', database: 'x', agent: agentId,
  }, adminToken);
  assert.equal(notAllowed.status, 400);
  assert.match(notAllowed.data.message, /not in this agent's allow-list/);
  assert.match(agentLog, new RegExp(`Refused 127.0.0.1:${CLOSED_NOT_ALLOWED}`));

  const refused = await call('POST', '/api/connections/test', {
    type: 'postgresql', host: '127.0.0.1', port: CLOSED_ALLOWED, username: 'x', password: 'x', database: 'x', agent: agentId,
  }, adminToken);
  assert.equal(refused.status, 400);
  assert.match(refused.data.message, /could not reach 127\.0\.0\.1:5497: ECONNREFUSED/);

  // Agents are for MySQL and PostgreSQL only, and an unknown agent is refused
  const mongo = await call('POST', '/api/connections/test', { type: 'mongodb', connectionString: 'mongodb://127.0.0.1:1/x', agent: agentId }, adminToken);
  assert.match(mongo.data.message, /MySQL and PostgreSQL/);
  const unknown = await call('POST', '/api/connections/test', { type: 'postgresql', host: 'h', port: 1, agent: new mongoose.Types.ObjectId().toString() }, adminToken);
  assert.match(unknown.data.message, /not installed yet, or it was removed/);
});

test('changing the agent of a saved connection needs the password again', { skip }, async () => {
  const res = await call('PUT', `/api/connections/${connectionId}`, { agent: null }, adminToken);
  assert.equal(res.status, 400);
  assert.match(res.data.message, /enter the password again when changing the agent/);
});

test('revoking stops the agent and its connections say why', { skip }, async () => {
  assert.equal((await call('POST', `/api/agents/${agentId}/revoke`, null, devToken)).status, 403);
  const revoked = await call('POST', `/api/agents/${agentId}/revoke`, null, adminToken);
  assert.equal(revoked.status, 200);

  // The agent is told it is no longer accepted and stops (it does not retry forever)
  assert.ok(await waitFor(() => agentProcess.exitCode !== null, 20000), agentLog);
  assert.equal(agentProcess.exitCode, 2);
  assert.match(agentLog, /no longer accepts this agent/);

  const ran = await call('POST', `/api/connections/${connectionId}/query`, { query: 'select 1' }, adminToken);
  assert.equal(ran.status, 400);
  assert.match(ran.data.error, /agent "Mumbai Office" that reaches this database is offline/);
  assert.match(ran.data.hint, /Start the agent/);

  const list = await call('GET', '/api/agents', null, adminToken);
  assert.equal(list.data.agents[0].state, 'revoked');
  assert.equal((await call('POST', `/api/agents/${agentId}/invite`, null, adminToken)).status, 400);
});

test('an agent in use cannot be deleted; once free it can', { skip }, async () => {
  const blocked = await call('DELETE', `/api/agents/${agentId}`, null, adminToken);
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.message, /1 connection uses this agent/);

  assert.equal((await call('DELETE', `/api/connections/${connectionId}`, null, adminToken)).status, 200);
  connectionId = null;
  assert.equal((await call('DELETE', `/api/agents/${agentId}`, null, adminToken)).status, 200);
  assert.equal((await call('GET', '/api/agents', null, adminToken)).data.agents.length, 0);

  const AuditLog = require('../models/auditLogModel');
  for (const action of ['AGENT_INVITE', 'AGENT_JOINED', 'AGENT_REVOKED', 'AGENT_DELETED']) {
    assert.equal(await AuditLog.countDocuments({ action }), 1, action);
  }
});

test('an expired link cannot be used', { skip }, async () => {
  const made = await call('POST', '/api/agents', { name: 'Old link' }, adminToken);
  const Agent = require('../models/agentModel');
  await Agent.updateOne({ _id: made.data.agent._id }, { $set: { inviteExpiresAt: new Date(Date.now() - 1000) } });
  const join = await call('POST', '/api/agents/join', { code: made.data.code, hostname: 'h' });
  assert.equal(join.status, 410);
  assert.match(join.data.message, /expired/);
  const script = await call('GET', `/api/agents/install/${made.data.code}/linux`);
  assert.match(script.data, /expired/);
  assert.match(script.data, /exit 1/);
});
