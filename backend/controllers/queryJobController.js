const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');
const QueryJob = require('../models/queryJobModel');
const { validateQueryPermissions, getEffectiveAccessMode } = require('../utils/readOnlyQueryValidator');
const { cancelQueryExecution } = require('../utils/queryExecutionRegistry');
const { createQueryJob } = require('../services/queryJobService');
const connectionController = require('./connectionController');

const submit = async (req, res, target) => {
  try {
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query) return res.status(400).json({ message: 'Query string cannot be empty.' });
    if (query.length > 100000) return res.status(413).json({ message: 'Query is too large for background execution.' });

    const connectionId = target === 'connection'
      ? req.params.id
      : req.query.connectionId || null;
    let connection = null;
    let type = target;
    if (target === 'connection' || connectionId) {
      if (!mongoose.isValidObjectId(connectionId)) {
        return res.status(404).json({ message: 'Connection not found!' });
      }
      connection = await Connection.findById(connectionId);
      if (!connection) return res.status(404).json({ message: 'Connection not found!' });
      if (!connectionController.checkAccess(connection, req.user)) {
        return res.status(403).json({ message: 'You do not have access to this connection!' });
      }
      if (target !== 'connection' && connection.type !== target) {
        return res.status(400).json({ message: `This query route only supports ${target} connections.` });
      }
      type = connection.type;
    }

    const database = req.body.database || req.query.database || connection?.database || null;
    const validation = validateQueryPermissions(
      query,
      req.user,
      type,
      database,
      connection?._id || connectionId,
      connection?.accessMode,
    );
    if (!validation.isAllowed) {
      return res.status(400).json({ message: 'Background execution is not allowed for this query.', hint: validation.error });
    }
    const queryAccessMode = getEffectiveAccessMode(
      req.user,
      database,
      connection?._id || connectionId,
      connection?.accessMode,
    );

    const queryExecutionId = req.body.queryExecutionId || require('crypto').randomUUID();
    const job = await createQueryJob({
      createdBy: req.user.id,
      connectionId: connection?._id || null,
      target,
      database,
      query,
      queryAccessMode,
      queryExecutionId,
      user: { id: String(req.user.id), role: req.user.role, email: req.user.email || '' },
      requestQuery: target === 'connection' ? {} : {
        ...(req.query.connectionId ? { connectionId: req.query.connectionId } : {}),
      },
    });
    return res.status(202).json({ jobId: String(job._id), queryExecutionId, status: job.status });
  } catch (err) {
    console.error('Could not submit background query:', err.message);
    return res.status(err.statusCode || 500).json({ message: err.message || 'Could not queue the query.' });
  }
};

exports.submitConnectionQuery = (req, res) => submit(req, res, 'connection');
exports.submitMysqlQuery = (req, res) => submit(req, res, 'mysql');
exports.submitPostgresqlQuery = (req, res) => submit(req, res, 'postgresql');

const findAccessibleJob = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.jobId)) {
    res.status(404).json({ message: 'Query job not found.' });
    return null;
  }
  const job = await QueryJob.findById(req.params.jobId);
  if (!job) {
    res.status(404).json({ message: 'Query job not found.' });
    return null;
  }
  if (String(job.createdBy) !== String(req.user.id) && req.user.role !== 'admin') {
    res.status(404).json({ message: 'Query job not found.' });
    return null;
  }
  if (job.connectionId) {
    const connection = await Connection.findById(job.connectionId);
    if (!connection || !connectionController.checkAccess(connection, req.user)) {
      res.status(403).json({ message: 'You no longer have access to this connection.' });
      return null;
    }
  }
  return job;
};

exports.getQueryJob = async (req, res) => {
  try {
    const job = await findAccessibleJob(req, res);
    if (!job) return;
    if (job.status === 'running' && job.leaseUntil && job.leaseUntil < new Date()) {
      const expiredJob = await QueryJob.findOneAndUpdate(
        { _id: job._id, status: 'running', leaseUntil: job.leaseUntil },
        {
          $set: {
            status: 'failed',
            error: { message: 'The query worker stopped unexpectedly. Please run the query again.' },
            finishedAt: new Date(),
            leaseUntil: null,
          },
        },
        { new: true },
      );
      if (expiredJob) {
        return res.status(200).json({
          jobId: String(expiredJob._id),
          status: 'failed',
          error: expiredJob.error,
        });
      }
      const refreshedJob = await QueryJob.findById(job._id);
      if (!refreshedJob) return res.status(404).json({ message: 'Query job not found.' });
      return res.status(200).json({
        jobId: String(refreshedJob._id),
        status: refreshedJob.status,
        result: refreshedJob.status === 'succeeded' ? refreshedJob.result : undefined,
        error: refreshedJob.status === 'failed' ? refreshedJob.error : undefined,
        createdAt: refreshedJob.createdAt,
        startedAt: refreshedJob.startedAt,
        finishedAt: refreshedJob.finishedAt,
      });
    }
    return res.status(200).json({
      jobId: String(job._id),
      status: job.status,
      result: job.status === 'succeeded' ? job.result : undefined,
      error: job.status === 'failed' ? job.error : undefined,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    });
  } catch (err) {
    console.error('Could not read background query status:', err.message);
    return res.status(500).json({ message: 'Could not read query status.' });
  }
};

exports.cancelQueryJob = async (req, res) => {
  try {
    const job = await findAccessibleJob(req, res);
    if (!job) return;
    if (job.status === 'queued') {
      const queuedJob = await QueryJob.findOneAndUpdate(
        { _id: job._id, status: 'queued' },
        { $set: { status: 'cancelled', finishedAt: new Date() } },
        { new: true },
      );
      if (queuedJob) return res.status(200).json({ cancelled: true });
    }

    const runningJob = await QueryJob.findOneAndUpdate(
      { _id: job._id, status: 'running' },
      { $set: { cancelRequested: true } },
      { new: true },
    );
    if (!runningJob) return res.status(200).json({ cancelled: false });

    await cancelQueryExecution(runningJob.queryExecutionId, runningJob.createdBy, runningJob.connectionId);
    return res.status(200).json({ cancelled: true });
  } catch (err) {
    console.error('Could not cancel background query:', err.message);
    return res.status(500).json({ message: 'Could not cancel the query.' });
  }
};

exports.cancelQueryExecution = async (req, res) => {
  try {
    const cancelled = await cancelQueryExecution(req.params.executionId, req.user.id);
    return res.status(cancelled ? 200 : 409).json({
      cancelled,
      ...(!cancelled ? { message: 'The query is no longer running or cannot be cancelled.' } : {}),
    });
  } catch (err) {
    console.error('Could not cancel query execution:', err.message);
    return res.status(500).json({ message: 'Could not cancel the query.' });
  }
};
