// Database sizes must never take one of the pool's connections for long: pg_database_size reads
// every file of a database, and while it ran on the shared pool people's own queries failed with
// "timeout exceeded when trying to connect".
//
// Needs a throwaway PostgreSQL: set TEST_PG_URL (for example postgresql://qe_admin@127.0.0.1:5499/postgres).
// Never point it at a real database.

const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const pgCatalog = require('../utils/pgCatalog');
const { connectionSize } = require('../utils/connectionSize');

const PG_URL = process.env.TEST_PG_URL;
const pgOnly = { skip: PG_URL ? false : 'set TEST_PG_URL to a throwaway PostgreSQL server' };
const pools = [];
const makePool = (options = {}) => {
  const pool = new Pool({ connectionString: PG_URL, ...options });
  pool.on('error', () => {});
  pools.push(pool);
  return pool;
};
after(async () => { await Promise.all(pools.map((p) => p.end().catch(() => {}))); });

const waitUntil = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};

test('sizes are written like pg_size_pretty', () => {
  assert.equal(pgCatalog.formatBytes(0), '0 bytes');
  assert.equal(pgCatalog.formatBytes(8192), '8192 bytes');
  assert.equal(pgCatalog.formatBytes(10240), '10 kB');
  assert.equal(pgCatalog.formatBytes(241 * 1024 * 1024), '241 MB');
  assert.equal(pgCatalog.formatBytes(12 * 1024 ** 3), '12 GB');
});

test('the exact database size is measured on its own connection, not the pool', pgOnly, async () => {
  const pool = makePool({ max: 1 });
  const database = new URL(PG_URL).pathname.slice(1) || 'postgres';
  const seen = [];
  const origQuery = pool.query.bind(pool);
  pool.query = (text, ...rest) => { seen.push(String(text)); return origQuery(text, ...rest); };

  const first = await pgCatalog.databaseSize(pool, database);
  assert.equal(first.exact, false, 'the quick estimate comes first');
  assert.ok(first.bytes > 0);
  // The pool's only connection is free straight away, while the exact size is still being read
  const { rows } = await pool.query('select 1 as ok');
  assert.equal(rows[0].ok, 1);

  assert.ok(await waitUntil(async () => (await pgCatalog.databaseSize(pool, database)).exact), 'exact size arrives');
  assert.ok(!seen.some((sql) => /pg_database_size/.test(sql)), 'pg_database_size never ran on the pool');
});

test('many pages asking for a connection size at once start only one measurement', pgOnly, async () => {
  const pool = makePool();
  let sideRuns = 0;
  // Count how often the slow all-databases query starts
  const { Client } = require('pg');
  const origQuery = Client.prototype.query;
  Client.prototype.query = function counted(text, ...rest) {
    if (/pg_database_size\(datname\)/.test(String(text))) sideRuns += 1;
    return origQuery.call(this, text, ...rest);
  };
  try {
    const connection = { _id: `size-test-${Date.now()}` };
    const results = await Promise.all(Array.from({ length: 8 }, () => connectionSize(pool, 'postgresql', connection)));
    assert.equal(sideRuns, 1);
    assert.ok(results.every((r) => r.sizeBytes > 0 && r.sizeBytes === results[0].sizeBytes));
  } finally {
    Client.prototype.query = origQuery;
  }
});
