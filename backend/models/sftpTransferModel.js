const mongoose = require('mongoose');

const sftpTransferSchema = new mongoose.Schema({
  destinationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SftpDestination',
    default: null,
    index: true,
  },
  sftpConnectionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SftpConnection',
    default: null,
    index: true,
  },
  destinationName: { type: String, required: true, maxlength: 80 },
  connectionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Connection',
    default: null,
    index: true,
  },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  operation: { type: String, enum: ['upload', 'download', 'restore'], required: true },
  fileName: { type: String, required: true, maxlength: 255 },
  targetDatabase: { type: String, maxlength: 128, default: '' },
  bytes: { type: Number, min: 0, default: 0 },
  durationMs: { type: Number, min: 0, default: null },
  sha256: { type: String, match: /^[a-f0-9]{64}$/, default: null },
  status: { type: String, enum: ['running', 'success', 'failed'], default: 'running', index: true },
  errorCode: {
    type: String,
    enum: ['SFTP_TRANSFER_FAILED', 'SFTP_RESTORE_FAILED', 'SFTP_FILE_TRANSFER_FAILED'],
    default: null,
  },
  finishedAt: { type: Date, default: null },
}, { timestamps: true });

sftpTransferSchema.index({ connectionId: 1, createdAt: -1 });
sftpTransferSchema.index({ sftpConnectionId: 1, createdAt: -1 });
sftpTransferSchema.index({ destinationId: 1, operation: 1, status: 1, fileName: 1 });

module.exports = mongoose.model('SftpTransfer', sftpTransferSchema);
