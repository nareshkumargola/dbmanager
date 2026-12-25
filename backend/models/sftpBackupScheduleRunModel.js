const mongoose = require('mongoose');

const sftpBackupScheduleRunSchema = new mongoose.Schema({
  scheduleId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SftpBackupSchedule',
    required: true,
    index: true,
  },
  scheduledFor: { type: Date, required: true },
  startedAt: { type: Date, required: true, default: Date.now },
  finishedAt: { type: Date, default: null },
  status: { type: String, enum: ['running', 'success', 'failed'], default: 'running', index: true },
  attempt: { type: Number, min: 1, default: 1 },
  fileName: { type: String, maxlength: 255, default: '' },
  bytes: { type: Number, min: 0, default: 0 },
  errorMessage: { type: String, maxlength: 500, default: '' },
}, { timestamps: true });

sftpBackupScheduleRunSchema.index({ scheduleId: 1, scheduledFor: 1 }, { unique: true });
sftpBackupScheduleRunSchema.index({ scheduleId: 1, startedAt: -1 });

module.exports = mongoose.model('SftpBackupScheduleRun', sftpBackupScheduleRunSchema);
