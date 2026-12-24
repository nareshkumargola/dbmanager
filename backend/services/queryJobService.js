const crypto = require('crypto');
const mongoose = require('mongoose');
const QueryJob = require('../models/queryJobModel');
const { cancelQueryExecution } = require('../utils/queryExecutionRegistry');

const WORKER_ID = `${process.pid}:${crypto.randomUUID()}`;
const MAX_ACTIVE_JOBS_PER_USER = 20;
const MAX_WORKERS = 2;
const LEASE_MS = 60 * 1000;
const HEARTBEAT_MS = 5 * 1000;
const RESULT_SIZE_LIMIT = 8 * 1024 * 1024;
const JOB_RETENTION_MS = 24 * 60 * 60 * 1000;

let app;
let workerTimer;
let draining = false;
let activeWorkers = 0;

const toStoredResponse = (body) => {
  let response = JSON.parse(JSON.stringify(body));
  const byteSize = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (byteSize(response) <= RESULT_SIZE_LIMIT) return response;

  if (Array.isArray(response.results)) {
    let low = 0;
    let high = response.results.length;
    let best = null;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = {
        ...response,
        results: response.results.slice(0, middle),
        truncated: true,
      };
      if (byteSize(candidate) <= RESULT_SIZE_LIMIT) {
        best = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (best) return best;
  }

  throw new Error('The query result is too large to keep safely. Select fewer columns or add a WHERE/LIMIT clause.');
};

const handlerFor = (target) => {
  if (target === 'connection') return require('../controllers/connectionController').runQuery;
  if (target === 'mysql') return require('../controllers/dbController').runMysqlQuery;
  if (target === 'postgresql') return require('../controllers/dbController').runPostgresQuery;
  throw new Error('Unsupported query job target.');
};

const buildRequest = (job) => {
  const connectionId = job.connectionId ? String(job.connectionId) : null;
  return {
    params: connectionId && job.target === 'connection' ? { id: connectionId } : {},
    query: {
      ...(job.requestQuery || {}),
      ...(job.database ? { database: job.database } : {}),
      ...(connectionId && job.target !== 'connection' ? { connectionId } : {}),
    },
    body: { query: job.query, queryExecutionId: job.queryExecutionId, database: job.database },
    backgroundQuery: true,
    backgroundQueryAccessMode: job.queryAccessMode || 'read',
    user: { ...job.user, id: String(job.createdBy) },
    app,
    ip: 'background-query-worker',
    socket: { remoteAddress: 'background-query-worker' },
  };
};

const executeJob = async (job) => {
  let response = { statusCode: 200, body: null };
  const fakeResponse = {
    status(code) {
      response.statusCode = code;
      return this;
    },
    json(body) {
      response.body = body;
      return this;
    },
  };
  const heartbeat = setInterval(async () => {
    try {
      const current = await QueryJob.findOne({ _id: job._id, status: 'running', workerId: WORKER_ID })
        .select('cancelRequested')
        .lean();
      if (current?.cancelRequested) {
        await cancelQueryExecution(job.queryExecutionId, job.createdBy, job.connectionId);
      }
      await QueryJob.updateOne(
        { _id: job._id, status: 'running', workerId: WORKER_ID },
        { $set: { leaseUntil: new Date(Date.now() + LEASE_MS) } },
      );
    } catch (err) {
      console.error(`Query job heartbeat failed (${job._id}):`, err.message);
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  try {
    await handlerFor(job.target)(buildRequest(job), fakeResponse);
    if (!response.body) throw new Error('The query handler returned no result.');
    const current = await QueryJob.findById(job._id).select('cancelRequested').lean();
    if (current?.cancelRequested) {
      await QueryJob.updateOne(
        { _id: job._id, status: 'running', workerId: WORKER_ID },
        { $set: { status: 'cancelled', finishedAt: new Date(), leaseUntil: null } },
      );
      return;
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      await QueryJob.updateOne(
        { _id: job._id, status: 'running', workerId: WORKER_ID },
        {
          $set: {
            status: 'failed',
            error: response.body,
            finishedAt: new Date(),
            leaseUntil: null,
          },
        },
      );
      return;
    }
    await QueryJob.updateOne(
      { _id: job._id, status: 'running', workerId: WORKER_ID },
      {
        $set: {
          status: 'succeeded',
          result: toStoredResponse(response.body),
          finishedAt: new Date(),
          leaseUntil: null,
        },
      },
    );
  } catch (err) {
    await QueryJob.updateOne(
      { _id: job._id, status: 'running', workerId: WORKER_ID },
      {
        $set: {
          status: 'failed',
          error: { message: err.message || 'Query job failed.' },
          finishedAt: new Date(),
          leaseUntil: null,
        },
      },
    );
  } finally {
    clearInterval(heartbeat);
  }
};

const claimJob = async () => QueryJob.findOneAndUpdate(
  { status: 'queued', expiresAt: { $gt: new Date() } },
  {
    $set: {
      status: 'running',
      workerId: WORKER_ID,
      leaseUntil: new Date(Date.now() + LEASE_MS),
      startedAt: new Date(),
    },
  },
  { new: true, sort: { createdAt: 1 } },
);

const drainQueue = async () => {
  if (draining || !app || mongoose.connection.readyState !== 1) return;
  draining = true;
  try {
    while (activeWorkers < MAX_WORKERS) {
      const job = await claimJob();
      if (!job) break;
      activeWorkers += 1;
      executeJob(job)
        .catch((err) => console.error(`Query job failed (${job._id}):`, err.message))
        .finally(() => {
          activeWorkers -= 1;
          drainQueue();
        });
    }
  } catch (err) {
    console.error('Could not drain the query job queue:', err.message);
  } finally {
    draining = false;
  }
};

const startQueryJobWorker = (expressApp) => {
  app = expressApp;
  if (workerTimer) return;
  workerTimer = setInterval(() => {
    drainQueue();
    if (mongoose.connection.readyState === 1) {
      QueryJob.updateMany(
        { status: 'running', leaseUntil: { $lt: new Date() } },
        {
          $set: {
            status: 'failed',
            error: { message: 'The query worker stopped unexpectedly. Please run the query again.' },
            finishedAt: new Date(),
            leaseUntil: null,
          },
        },
      ).catch((err) => console.error('Could not expire abandoned query jobs:', err.message));
    }
  }, 1000);
  workerTimer.unref();
};

const createQueryJob = async (data) => {
  if (mongoose.connection.readyState !== 1) {
    const err = new Error('Background query storage is unavailable. Please try again.');
    err.statusCode = 503;
    throw err;
  }
  const activeCount = await QueryJob.countDocuments({
    createdBy: data.createdBy,
    status: { $in: ['queued', 'running'] },
    expiresAt: { $gt: new Date() },
  });
  if (activeCount >= MAX_ACTIVE_JOBS_PER_USER) {
    const err = new Error('You already have several queries queued or running. Wait for one to finish.');
    err.statusCode = 429;
    throw err;
  }
  const job = await QueryJob.create({
    ...data,
    status: 'queued',
    expiresAt: new Date(Date.now() + JOB_RETENTION_MS),
  });
  drainQueue();
  return job;
};

module.exports = { createQueryJob, startQueryJobWorker, toStoredResponse };
