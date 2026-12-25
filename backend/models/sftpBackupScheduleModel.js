const mongoose = require('mongoose');

const sftpBackupScheduleSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  connectionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Connection',
    required: true,
    index: true,
  },
  databaseName: { type: String, required: true, trim: true, maxlength: 128 },
  sftpConnectionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SftpConnection',
    required: true,
    index: true,
  },
  frequency: { type: String, enum: ['daily', 'weekly', 'monthly'], required: true },
  dayOfWeek: { type: Number, min: 0, max: 6, default: null },
  dayOfMonth: { type: Number, min: 1, max: 28, default: null },
  time: { type: String, required: true, match: /^(?:[01]\d|2[0-3]):[0-5]\d$/ },
  timeZone: { type: String, required: true, maxlength: 80 },
  notifyOnCompletion: { type: Boolean, default: true },
  isEnabled: { type: Boolean, default: true, index: true },
  isDeleted: { type: Boolean, default: false, index: true },
  nextRunAt: { type: Date, required: true, index: true },
  lastRunAt: { type: Date, default: null },
  lastRunStatus: { type: String, enum: ['success', 'failed', null], default: null },
  leaseUntil: { type: Date, default: null },
  leaseOwner: { type: String, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

sftpBackupScheduleSchema.index({ isEnabled: 1, nextRunAt: 1, leaseUntil: 1 });

module.exports = mongoose.model('SftpBackupSchedule', sftpBackupScheduleSchema);
