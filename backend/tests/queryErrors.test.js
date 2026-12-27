// Query Editor errors: a plain "why" and "what to do" for each, and a time limit on PostgreSQL
// queries so one heavy query cannot keep a shared connection busy.
//
// The PostgreSQL tests need a throwaway server: set TEST_PG_URL, for example
//   TEST_PG_URL=postgresql://qe_admin@127.0.0.1:5499/postgres
// Without it they are skipped. Never point it at a real database.

process.env.JWT_SECRET = 'test-only-jwt-secret';
process.env.MFA_ENCRYPTION_KEY = 'test-only-mfa-key';
process.env.CONNECTION_ENCRYPTION_KEY = 'test-only-connection-key';
process.env.NODE_ENV = 'test';

const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const bcrypt = require('bcryptjs');
const express = require('express');
const mongoose = require('mongoose');
const { Pool } = require('pg');
const { describeQueryError, lineAndColumn } = require('../utils/queryErrors');
const {
  addDefaultRowLimit,
  runPgEditorQuery,
  runPgEditorQueryDetailed,
  toEditorResult,
  MAX_RESULT_ROWS,
} = require('../utils/pgEditorQuery');

const PG_URL = process.env.TEST_PG_URL;
const pgOnly = { skip: PG_URL ? false : 'set TEST_PG_URL to a throwaway PostgreSQL server' };
const DB_NAME = 'dbmanager_queryerrors_test';
// The exact query from the bug report: line 1 has no ";"
const REPORTED_QUERY = "SELECT * from tbl_pannoverification order by 1 desc\nselect tp.transactionid,number as panno,name,panstatus,tp.aadhaarseedingstatus from tbl_pannoverification tp where\n tp.panstatus ilike 'true' and tp.aadhaarseedingstatus ilike 'False';";

const pools = [];
const makePool = (options = {}) => {
  const pool = new Pool({ connectionString: PG_URL, ...options });
  pool.on('error', () => {});
  pools.push(pool);
  return pool;
};

after(async () => {
  await Promise.all(pools.map((p) => p.end().catch(() => {})));
});

// ── Plain explanations, no database needed ──

test('line and column of a character position', () => {
  assert.deepEqual(lineAndColumn('select 1\nselect 2', 10), { line: 2, column: 1 });
  assert.deepEqual(lineAndColumn('select 1', 1), { line: 1, column: 1 });
});

test('a busy pool and an unreachable server get different reasons', () => {
  const timeout = new Error('timeout exceeded when trying to connect');
  timeout.poolState = { total: 10, idle: 0, waiting: 3, max: 10 };
  const busy = describeQueryError(timeout, { type: 'postgresql', host: '10.0.0.5', port: 5432, connectSeconds: 10 });
  assert.match(busy.reason, /all busy: 10 of 10/);
  assert.match(busy.reason, /3 more requests are waiting/);
  assert.match(busy.hint, /Wait a few seconds/);

  const quiet = new Error('timeout exceeded when trying to connect');
  quiet.poolState = { total: 1, idle: 0, waiting: 0, max: 10 };
  const down = describeQueryError(quiet, { type: 'postgresql', host: '10.0.0.5', port: 5432, connectSeconds: 10 });
  assert.match(down.reason, /PostgreSQL server at 10\.0\.0\.5:5432 did not answer within 10 seconds/);
  assert.match(down.hint, /network, VPN or firewall/);

  // A brand new connection that timed out has no pool state: the server did not answer
  assert.match(describeQueryError(new Error('Connection terminated due to connection timeout'), { type: 'postgresql', host: 'db' }).reason, /did not answer/);
});

test('network errors say what is wrong', () => {
  const err = (code) => Object.assign(new Error(code), { code });
  assert.match(describeQueryError(err('ECONNREFUSED'), { host: 'h', port: 1 }).reason, /Nothing is accepting connections at h:1/);
  assert.match(describeQueryError(err('ENOTFOUND'), { host: 'nohost' }).reason, /"nohost" could not be found/);
  assert.match(describeQueryError(err('EHOSTUNREACH'), { host: 'h' }).reason, /no route/);
  assert.match(describeQueryError(new Error('Connection terminated unexpectedly'), {}).reason, /closed the connection/);
});

test('MySQL syntax errors find a missing ";" too', () => {
  const query = 'select * from a\nselect * from b';
  const err = Object.assign(new Error("You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near 'select * from b' at line 2"), { code: 'ER_PARSE_ERROR', errno: 1064 });
  const out = describeQueryError(err, { type: 'mysql', query });
  assert.match(out.reason, /line 2/);
  assert.match(out.hint, /Line 1 does not end with ";"/);
});

test('MySQL oversized or malformed result packets get a usable fix', () => {
  const err = new RangeError('The value of "offset" is out of range. It must be >= 0 && <= 17825792. Received 17825798');
  const out = describeQueryError(err, { type: 'mysql', host: '10.0.0.5', port: 3306 });
  assert.match(out.reason, /too large or malformed/);
  assert.match(out.hint, /WHERE|LIMIT/);
  assert.match(out.hint, /restart the Allatone DMS Agent/i);
});

test('an error the helper does not know gives no reason, so only the database message shows', () => {
  assert.deepEqual(describeQueryError(new Error('something odd'), {}), { reason: null, hint: null });
});

test('editor results: last result with columns, or rows changed', () => {
  assert.deepEqual(toEditorResult([{ command: 'SELECT', fields: [{}], rows: [{ a: 1 }] }, { command: 'SELECT', fields: [{}], rows: [{ b: 2 }] }]), [{ b: 2 }]);
  assert.deepEqual(toEditorResult({ command: 'UPDATE', fields: [], rows: [], rowCount: 4 }), { affectedRows: 4 });
  assert.deepEqual(toEditorResult({ command: 'CREATE', fields: [], rows: [] }), []);
});

test('unbounded PostgreSQL SELECTs have a safe default row limit', () => {
  assert.deepEqual(addDefaultRowLimit('SELECT * FROM ledgermaster;'), {
    query: `SELECT * FROM ledgermaster LIMIT ${MAX_RESULT_ROWS + 1};`,
    limited: true,
  });
  assert.deepEqual(addDefaultRowLimit('WITH ledger AS (SELECT * FROM ledgermaster) SELECT * FROM ledger'), {
    query: `WITH ledger AS (SELECT * FROM ledgermaster) SELECT * FROM ledger LIMIT ${MAX_RESULT_ROWS + 1}`,
    limited: true,
  });
  assert.equal(addDefaultRowLimit("SELECT 'limit' AS note -- LIMIT 2\n;").limited, true);
  assert.equal(addDefaultRowLimit('SELECT * FROM ledgermaster LIMIT 500').limited, false);
  assert.equal(addDefaultRowLimit('SELECT 1; SELECT 2').limited, false);
});

test('the editor runner returns a truncated marker for results beyond its default limit', async () => {
  let submittedQuery;
  const fakePool = {
    connect: async () => ({
      query: async (query) => {
        if (/^(SET|RESET) statement_timeout/.test(query)) return { rows: [] };
        submittedQuery = query;
        return {
          command: 'SELECT',
          fields: [{}],
          rows: Array.from({ length: MAX_RESULT_ROWS + 1 }, (_, index) => ({ n: index + 1 })),
        };
      },
      release: () => {},
    }),
  };

  const result = await runPgEditorQueryDetailed(fakePool, 'SELECT generate_series(1, 1100) AS n');
  assert.equal(submittedQuery, `SELECT generate_series(1, 1100) AS n LIMIT ${MAX_RESULT_ROWS + 1}`);
  assert.equal(result.results.length, MAX_RESULT_ROWS);
  assert.equal(result.truncated, true);
});

// ── Against a real (throwaway) PostgreSQL ──

test('the reported query: missing ";" after line 1 is explained', pgOnly, async () => {
  const pool = makePool();
  await pool.query('CREATE TABLE IF NOT EXISTS tbl_pannoverification (transactionid int, number text, name text, panstatus text, aadhaarseedingstatus text)');
  const err = await runPgEditorQuery(pool, REPORTED_QUERY).catch((e) => e);
  assert.equal(err.code, '42601');
  const out = describeQueryError(err, { type: 'postgresql', query: REPORTED_QUERY });
  assert.equal(out.reason, 'Syntax error near "select" on line 2, column 1.');
  assert.match(out.hint, /Line 1 does not end with ";"/);
  assert.match(out.hint, /Run Selection/);
});

test('ILIKE on a true/false column gets a clear fix', pgOnly, async () => {
  const pool = makePool();
  await pool.query('CREATE TABLE IF NOT EXISTS qe_flags (ok boolean)');
  const err = await runPgEditorQuery(pool, "select * from qe_flags where ok ilike 'true'").catch((e) => e);
  assert.equal(err.code, '42883');
  assert.match(describeQueryError(err, { type: 'postgresql' }).hint, /= true/);
});

test('a long query stops at the time limit and the connection comes back clean', pgOnly, async () => {
  const pool = makePool({ max: 1 });
  const started = Date.now();
  const err = await runPgEditorQuery(pool, 'select pg_sleep(5)', { timeoutSeconds: 1 }).catch((e) => e);
  assert.ok(Date.now() - started < 4000, 'stopped early');
  assert.equal(err.code, '57014');
  assert.match(describeQueryError(err, { type: 'postgresql' }).reason, /stopped after 1 seconds/);
  // The only connection is free again and has no time limit left on it
  const { rows } = await pool.query('show statement_timeout');
  assert.equal(rows[0].statement_timeout, '0');
});

test('a failed transaction does not poison the pool', pgOnly, async () => {
  const pool = makePool({ max: 1 });
  await assert.rejects(runPgEditorQuery(pool, 'begin; select 1/0;'));
  assert.deepEqual(await runPgEditorQuery(pool, 'select 1 as ok'), [{ ok: 1 }]);
});

test('several statements show the last result, and updates report rows changed', pgOnly, async () => {
  const pool = makePool();
  assert.deepEqual(await runPgEditorQuery(pool, 'select 1 as a; select 2 as b;'), [{ b: 2 }]);
  await pool.query('CREATE TABLE IF NOT EXISTS qe_rows (n int)');
  await pool.query('TRUNCATE qe_rows; INSERT INTO qe_rows VALUES (1),(2),(3)');
  assert.deepEqual(await runPgEditorQuery(pool, 'update qe_rows set n = n + 1'), { affectedRows: 3 });
});

test('an unbounded SELECT returns at most 1,000 rows and reports truncation', pgOnly, async () => {
  const pool = makePool();
  const result = await runPgEditorQueryDetailed(pool, 'SELECT generate_series(1, 1100) AS n');
  assert.equal(result.results.length, MAX_RESULT_ROWS);
  assert.equal(result.results[0].n, 1);
  assert.equal(result.results[MAX_RESULT_ROWS - 1].n, MAX_RESULT_ROWS);
  assert.equal(result.truncated, true);
});

test('a full pool is reported as busy, not as a dead server', pgOnly, async () => {
  const pool = makePool({ max: 2, connectionTimeoutMillis: 800 });
  const holders = [pool.query('select pg_sleep(3)'), pool.query('select pg_sleep(3)')];
  await new Promise((r) => setTimeout(r, 300));
  const err = await runPgEditorQuery(pool, 'select 1').catch((e) => e);
  assert.match(err.message, /timeout exceeded when trying to connect/);
  assert.equal(err.poolState.total, 2);
  assert.equal(err.poolState.idle, 0);
  assert.match(describeQueryError(err, { type: 'postgresql', connectSeconds: 0.8 }).reason, /all busy: 2 of 2/);
  await Promise.allSettled(holders);
});

test('a server that accepts but never answers is reported as not answering', async () => {
  // A plain TCP socket that never speaks PostgreSQL
  const silent = net.createServer(() => {});
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  const pool = new Pool({ host: '127.0.0.1', port: silent.address().port, user: 'x', database: 'x', connectionTimeoutMillis: 500, max: 1 });
  pool.on('error', () => {});
  const err = await runPgEditorQuery(pool, 'select 1').catch((e) => e);
  const out = describeQueryError(err, { type: 'postgresql', host: '127.0.0.1', port: silent.address().port, connectSeconds: 0.5 });
  assert.match(out.reason, /did not answer within 0\.5 seconds/);
  await pool.end().catch(() => {});
  silent.close();
});

// ── Through the real /query endpoint ──

let base;
let token;
let connectionId;
let server;

before(async () => {
  if (!PG_URL) return;
  await mongoose.connect(`mongodb://127.0.0.1:27017/${DB_NAME}`, { serverSelectionTimeoutMS: 3000 });
  assert.match(mongoose.connection.name, /_test$/);
  await mongoose.connection.dropDatabase();
  const User = require('../models/userModel');
  const Connection = require('../models/connectionModel');
  const admin = await User.create({ name: 'QE Admin', email: 'qe@test.local', role: 'admin', isFirstLogin: false, password: bcrypt.hashSync('Correct-Horse-1', 4), mfa: { optedOut: true } });
  const url = new URL(PG_URL);
  const conn = await Connection.create({ user: admin._id, name: 'QE PG', type: 'postgresql', host: url.hostname, port: Number(url.port), username: decodeURIComponent(url.username), password: decodeURIComponent(url.password || ''), database: url.pathname.slice(1) || 'postgres' });
  connectionId = String(conn._id);

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/connections', require('../routes/connectionRoutes'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'qe@test.local', password: 'Correct-Horse-1' }) });
  token = (await login.json()).token;
});

after(async () => {
  if (!PG_URL) return;
  server?.close();
  const { closeConnection } = require('../connections/connectionManager');
  await closeConnection(connectionId).catch(() => {});
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

test('the editor endpoint returns the database message, why, and what to do', pgOnly, async () => {
  const res = await fetch(`${base}/api/connections/${connectionId}/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: REPORTED_QUERY }),
  });
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.match(body.error, /syntax error at or near "select"/);
  assert.equal(body.reason, 'Syntax error near "select" on line 2, column 1.');
  assert.match(body.hint, /Line 1 does not end with ";"/);

  const ok = await fetch(`${base}/api/connections/${connectionId}/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query: "select tp.transactionid, tp.number as panno from tbl_pannoverification tp where tp.panstatus ilike 'true' limit 10;" }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual((await ok.json()).results, []);
});
