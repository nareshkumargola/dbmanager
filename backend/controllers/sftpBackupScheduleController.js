const mongoose = require('mongoose');
const Connection = require('../models/connectionModel');
const SftpConnection = require('../models/sftpConnectionModel');
const SftpBackupSchedule = require('../models/sftpBackupScheduleModel');
const SftpBackupScheduleRun = require('../models/sftpBackupScheduleRunModel');
const { nextScheduleRun, validateScheduleInput } = require('../utils/sftpSchedule');

const publicSchedule = (schedule) => ({
  id: String(schedule._id),
  name: schedule.name,
  connectionId: String(schedule.connectionId),
  connectionName: schedule.connectionName || '',
  databaseName: schedule.databaseName,
  sftpConnectionId: String(schedule.sftpConnectionId),
  sftpConnectionName: schedule.sftpConnectionName || '',
  frequency: schedule.frequency,
  dayOfWeek: schedule.dayOfWeek,
  dayOfMonth: schedule.dayOfMonth,
  time: schedule.time,
  timeZone: schedule.timeZone,
  notifyOnCompletion: schedule.notifyOnCompletion,
  isEnabled: schedule.isEnabled,
  isDeleted: Boolean(schedule.isDeleted),
  nextRunAt: schedule.nextRunAt,
  lastRunAt: schedule.lastRunAt,
  lastRunStatus: schedule.lastRunStatus,
  createdAt: schedule.createdAt,
  updatedAt: schedule.updatedAt,
});

const findSchedule = async (id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  return SftpBackupSchedule.findById(id);
};

const validateTargets = async (input) => {
  if (!mongoose.Types.ObjectId.isValid(String(input.connectionId || ''))) {
    throw new Error('Choose a valid database connection.');
  }
  if (!mongoose.Types.ObjectId.isValid(String(input.sftpConnectionId || ''))) {
    throw new Error('Choose a valid SFTP connection.');
  }
  const [connection, sftpConnection] = await Promise.all([
    Connection.findById(input.connectionId),
    SftpConnection.findOne({
      _id: input.sftpConnectionId,
      isActive: true,
      deletedAt: null,
    }),
  ]);
  if (!connection) throw new Error('Database connection not found.');
  if (!sftpConnection) throw new Error('Active SFTP connection not found.');
  if (!sftpConnection.databaseConnectionIds.some(id => String(id) === String(connection._id))) {
    throw new Error('Map this SFTP connection to the selected database connection first.');
  }
  if (connection.type === 'oracle' && ![connection.database, connection.username].includes(input.databaseName)) {
    throw new Error('Oracle backups can only target the connected service and schema.');
  }
  return { connection, sftpConnection };
};

const responseError = (res, err) => {
  res.status(400).json({ message: err.message || 'Could not save the scheduled backup.' });
};

exports.listSchedules = async (req, res) => {
  try {
    const schedules = await SftpBackupSchedule.find().sort({ nextRunAt: 1 }).lean();
    const connectionIds = [...new Set(schedules.map(item => String(item.connectionId)))];
    const sftpConnectionIds = [...new Set(schedules.map(item => String(item.sftpConnectionId)))];
    const [connections, sftpConnections] = await Promise.all([
      Connection.find({ _id: { $in: connectionIds } }).select('name').lean(),
      SftpConnection.find({ _id: { $in: sftpConnectionIds } }).select('name').lean(),
    ]);
    const connectionNames = new Map(connections.map(item => [String(item._id), item.name]));
    const sftpNames = new Map(sftpConnections.map(item => [String(item._id), item.name]));
    res.status(200).json({
      success: true,
      schedules: schedules.map(item => publicSchedule({
        ...item,
        connectionName: connectionNames.get(String(item.connectionId)) || 'Unavailable connection',
        sftpConnectionName: sftpNames.get(String(item.sftpConnectionId)) || 'Unavailable SFTP',
      })),
    });
  } catch (err) {
    console.error('Could not load SFTP backup schedules:', err.message);
    res.status(500).json({ message: 'Could not load scheduled backups.' });
  }
};

exports.createSchedule = async (req, res) => {
  try {
    const normalized = validateScheduleInput(req.body);
    const { connection, sftpConnection } = await validateTargets({
      ...req.body,
      databaseName: normalized.databaseName,
    });
    const nextRunAt = nextScheduleRun(normalized);
    const schedule = await SftpBackupSchedule.create({
      ...normalized,
      connectionId: connection._id,
      sftpConnectionId: sftpConnection._id,
      nextRunAt,
      createdBy: req.user.id,
    });
    res.status(201).json({
      success: true,
      message: 'Scheduled backup created.',
      schedule: publicSchedule({
        ...schedule.toObject(),
        connectionName: connection.name,
        sftpConnectionName: sftpConnection.name,
      }),
    });
  } catch (err) {
    responseError(res, err);
  }
};

exports.updateSchedule = async (req, res) => {
  try {
    const schedule = await findSchedule(req.params.id);
    if (!schedule) return res.status(404).json({ message: 'Scheduled backup not found.' });
    if (schedule.isDeleted) return res.status(404).json({ message: 'Scheduled backup not found.' });
    if (schedule.leaseUntil && schedule.leaseUntil > new Date()) {
      return res.status(409).json({ message: 'This scheduled backup is running and cannot be edited right now.' });
    }
    const normalized = validateScheduleInput(req.body);
    const { connection, sftpConnection } = await validateTargets({
      ...req.body,
      databaseName: normalized.databaseName,
    });
    Object.assign(schedule, normalized, {
      connectionId: connection._id,
      sftpConnectionId: sftpConnection._id,
      nextRunAt: nextScheduleRun(normalized),
      leaseUntil: null,
      leaseOwner: null,
    });
    await schedule.save();
    res.status(200).json({
      success: true,
      message: 'Scheduled backup updated.',
      schedule: publicSchedule({
        ...schedule.toObject(),
        connectionName: connection.name,
        sftpConnectionName: sftpConnection.name,
      }),
    });
  } catch (err) {
    responseError(res, err);
  }
};

exports.setScheduleStatus = async (req, res) => {
  try {
    if (typeof req.body.isEnabled !== 'boolean') {
      return res.status(400).json({ message: 'isEnabled must be true or false.' });
    }
    const schedule = await findSchedule(req.params.id);
    if (!schedule) return res.status(404).json({ message: 'Scheduled backup not found.' });
    if (schedule.isDeleted) return res.status(404).json({ message: 'Scheduled backup not found.' });
    schedule.isEnabled = req.body.isEnabled;
    await schedule.save();
    res.status(200).json({ success: true, schedule: publicSchedule(schedule) });
  } catch (err) {
    console.error('Could not update scheduled backup status:', err.message);
    res.status(500).json({ message: 'Could not update scheduled backup status.' });
  }
};

exports.deleteSchedule = async (req, res) => {
  try {
    const schedule = await findSchedule(req.params.id);
    if (!schedule) return res.status(404).json({ message: 'Scheduled backup not found.' });
    if (schedule.leaseUntil && schedule.leaseUntil > new Date()) {
      return res.status(409).json({ message: 'This scheduled backup is running and cannot be deleted right now.' });
    }
    schedule.isEnabled = false;
    schedule.isDeleted = true;
    schedule.leaseUntil = null;
    schedule.leaseOwner = null;
    await schedule.save();
    res.status(200).json({ success: true, message: 'Scheduled backup deleted. Run history is retained.' });
  } catch (err) {
    console.error('Could not delete scheduled backup:', err.message);
    res.status(500).json({ message: 'Could not delete the scheduled backup.' });
  }
};

exports.runNow = async (req, res) => {
  try {
    const schedule = await findSchedule(req.params.id);
    if (!schedule) return res.status(404).json({ message: 'Scheduled backup not found.' });
    if (schedule.isDeleted) return res.status(404).json({ message: 'Scheduled backup not found.' });
    if (!schedule.isEnabled) return res.status(409).json({ message: 'Enable this schedule before running it now.' });
    if (schedule.leaseUntil && schedule.leaseUntil > new Date()) {
      return res.status(409).json({ message: 'This scheduled backup is already running.' });
    }
    schedule.nextRunAt = new Date();
    await schedule.save();
    res.status(202).json({ success: true, message: 'Backup queued. The worker will start it shortly.' });
  } catch (err) {
    console.error('Could not queue scheduled backup:', err.message);
    res.status(500).json({ message: 'Could not queue the scheduled backup.' });
  }
};

exports.listRuns = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ message: 'A valid schedule ID is required.' });
    }
    const runs = await SftpBackupScheduleRun.find({ scheduleId: req.params.id })
      .sort({ startedAt: -1 })
      .limit(50)
      .select('scheduledFor startedAt finishedAt status attempt fileName bytes errorMessage');
    res.status(200).json({ success: true, runs });
  } catch (err) {
    console.error('Could not load scheduled backup history:', err.message);
    res.status(500).json({ message: 'Could not load scheduled backup history.' });
  }
};
