const crypto = require('crypto');
const fs = require('fs');
const SftpBackupSchedule = require('../models/sftpBackupScheduleModel');
const SftpBackupScheduleRun = require('../models/sftpBackupScheduleRunModel');
const { nextScheduleRun } = require('../utils/sftpSchedule');

const POLL_INTERVAL_MS = 30 * 1000;
const LEASE_DURATION_MS = 15 * 60 * 1000;
const LEASE_RENEWAL_MS = 60 * 1000;
const MAX_SCHEDULES_PER_TICK = 4;

let workerStarted = false;
let workerBusy = false;

const createBackupResponse = () => ({
  statusCode: 200,
  headers: {},
  downloadInfo: null,
  body: null,
  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
    return this;
  },
  status(code) {
    this.statusCode = code;
    return this;
  },
  json(body) {
    this.body = body;
    return this;
  },
  download(filePath, fileName, callback) {
    let bytes = 0;
    try {
      bytes = fs.statSync(filePath).size;
    } catch (err) {
      this.statusCode = 500;
      this.body = { message: 'Generated backup file is unavailable.' };
      callback(err);
      return this;
    }
    this.downloadInfo = { fileName, bytes };
    callback(null);
    return this;
  },
});

const writeAudit = async (schedule, run, action, details) => {
  try {
    const { logAuditTrail } = require('../utils/auditLogger');
    await logAuditTrail(schedule.connectionId, schedule.createdBy, action, details);
  } catch (err) {
    console.warn(`Could not write scheduled backup audit entry "${run._id}":`, err.message);
  }
};

const notifyScheduleOwner = async (schedule, run) => {
  if (!schedule.notifyOnCompletion) return;
  try {
    const User = require('../models/userModel');
    const owner = await User.findById(schedule.createdBy).select('email role').lean();
    if (!owner?.email || owner.role !== 'admin') return;
    const { sendGenericEmail } = require('./notificationService');
    const succeeded = run.status === 'success';
    const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[character]);
    await sendGenericEmail(
      owner.email,
      `${succeeded ? 'Backup completed' : 'Backup failed'}: ${schedule.name}`,
      `<p>The scheduled backup <strong>${escapeHtml(schedule.name)}</strong> for `
        + `<strong>${escapeHtml(schedule.databaseName)}</strong> ${succeeded ? 'completed successfully' : 'failed'}.</p>`
        + `<p>Started: ${escapeHtml(run.startedAt.toISOString())}</p>`
        + (succeeded
          ? `<p>File: ${escapeHtml(run.fileName)} (${run.bytes} bytes)</p>`
          : `<p>${escapeHtml(run.errorMessage || 'Review the SFTP Management run history and server logs.')}</p>`),
    );
  } catch (err) {
    console.error('Scheduled backup notification failed:', err.message);
  }
};

const renewLease = (scheduleId, leaseOwner) => setInterval(() => {
  const now = new Date();
  SftpBackupSchedule.updateOne(
    { _id: scheduleId, leaseOwner, leaseUntil: { $gt: now } },
    { $set: { leaseUntil: new Date(now.getTime() + LEASE_DURATION_MS) } },
  ).catch(err => console.error('Could not renew scheduled backup lease:', err.message));
}, LEASE_RENEWAL_MS);

const claimSchedule = async () => {
  const now = new Date();
  return SftpBackupSchedule.findOneAndUpdate(
    {
      isEnabled: true,
      isDeleted: false,
      nextRunAt: { $lte: now },
      $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
    },
    {
      $set: {
        leaseOwner: `${process.pid}:${crypto.randomUUID()}`,
        leaseUntil: new Date(now.getTime() + LEASE_DURATION_MS),
      },
    },
    { new: true, sort: { nextRunAt: 1 } },
  );
};

const prepareRun = async (schedule) => {
  let run = await SftpBackupScheduleRun.findOne({
    scheduleId: schedule._id,
    scheduledFor: schedule.nextRunAt,
  });
  if (run?.status === 'success') return run;
  if (!run) {
    run = new SftpBackupScheduleRun({
      scheduleId: schedule._id,
      scheduledFor: schedule.nextRunAt,
      status: 'running',
      attempt: 1,
    });
  } else {
    run.status = 'running';
    run.attempt += 1;
    run.startedAt = new Date();
    run.finishedAt = null;
    run.errorMessage = '';
  }
  await run.save();
  return run;
};

const executeSchedule = async (schedule, run) => {
  if (run.status === 'success') return run;
  const request = {
    body: {
      connectionId: String(schedule.connectionId),
      database: schedule.databaseName,
      sftpConnectionId: String(schedule.sftpConnectionId),
    },
    query: {},
    user: { id: String(schedule.createdBy), role: 'admin' },
  };
  const response = createBackupResponse();
  await require('../controllers/backupController').takeBackup(request, response);
  const uploadStatus = response.headers['x-sftp-upload-status'];
  if (response.statusCode >= 400) {
    throw new Error(response.body?.message || 'Database backup generation failed.');
  }
  if (!response.downloadInfo || uploadStatus !== 'success') {
    throw new Error('Backup generation or SFTP upload failed. Review database/SFTP settings and server logs.');
  }

  run.status = 'success';
  run.finishedAt = new Date();
  run.fileName = response.headers['x-sftp-remote-filename'] || response.downloadInfo.fileName;
  run.bytes = response.downloadInfo.bytes;
  run.errorMessage = '';
  await run.save();
  return run;
};

const finishSchedule = async (schedule, run, leaseOwner) => {
  const completedAt = new Date();
  const update = {
    lastRunAt: run.finishedAt || completedAt,
    lastRunStatus: run.status,
    leaseOwner: null,
    leaseUntil: null,
  };
  try {
    update.nextRunAt = nextScheduleRun(schedule, completedAt);
  } catch (err) {
    console.error(`Could not calculate next run for schedule "${schedule.name}":`, err.message);
    update.isEnabled = false;
  }
  await SftpBackupSchedule.updateOne({ _id: schedule._id, leaseOwner }, { $set: update });
};

const runClaimedSchedule = async (schedule) => {
  const leaseOwner = schedule.leaseOwner;
  const leaseTimer = renewLease(schedule._id, leaseOwner);
  let run;
  try {
    run = await prepareRun(schedule);
    if (run.status === 'success') {
      await finishSchedule(schedule, run, leaseOwner);
      return;
    }
    try {
      await executeSchedule(schedule, run);
    } catch (err) {
      run.status = 'failed';
      run.finishedAt = new Date();
      run.errorMessage = 'Backup or SFTP upload failed. Review server logs and verify both connections.';
      await run.save();
      console.error(`Scheduled backup "${schedule.name}" failed:`, err.message);
      await writeAudit(schedule, run, 'SFTP_BACKUP_UPLOAD_FAILED', `Scheduled backup "${schedule.name}" failed.`);
    }
    await finishSchedule(schedule, run, leaseOwner);
    await notifyScheduleOwner(schedule, run);
  } catch (err) {
    console.error(`Could not process scheduled backup "${schedule.name}":`, err.message);
    if (run && run.status === 'running') {
      run.status = 'failed';
      run.finishedAt = new Date();
      run.errorMessage = 'Backup processing failed. Review server logs.';
      await run.save().catch(saveErr => console.error('Could not save scheduled backup failure:', saveErr.message));
      await finishSchedule(schedule, run, leaseOwner).catch(finishErr => {
        console.error('Could not release scheduled backup lease:', finishErr.message);
      });
      await notifyScheduleOwner(schedule, run);
    } else {
      await SftpBackupSchedule.updateOne(
        { _id: schedule._id, leaseOwner },
        { $set: { leaseOwner: null, leaseUntil: null } },
      ).catch(releaseErr => console.error('Could not release scheduled backup lease:', releaseErr.message));
    }
  } finally {
    clearInterval(leaseTimer);
  }
};

const processDueSchedules = async () => {
  if (workerBusy || SftpBackupSchedule.db.readyState !== 1) return;
  workerBusy = true;
  try {
    for (let count = 0; count < MAX_SCHEDULES_PER_TICK; count += 1) {
      const schedule = await claimSchedule();
      if (!schedule) break;
      await runClaimedSchedule(schedule);
    }
  } catch (err) {
    console.error('Scheduled backup worker tick failed:', err.message);
  } finally {
    workerBusy = false;
  }
};

exports.startScheduledBackupWorker = () => {
  if (workerStarted) return;
  workerStarted = true;
  console.log('🗓️ Starting persistent SFTP backup scheduler...');
  processDueSchedules().catch(err => console.error('Initial scheduled backup poll failed:', err.message));
  setInterval(() => {
    processDueSchedules().catch(err => console.error('Scheduled backup poll failed:', err.message));
  }, POLL_INTERVAL_MS);
};

exports.processDueSchedules = processDueSchedules;
