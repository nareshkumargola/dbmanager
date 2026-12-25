const mongoose = require('mongoose');

const sftpConnectionSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  description: { type: String, trim: true, maxlength: 240, default: '' },
  host: { type: String, required: true, trim: true, maxlength: 253 },
  port: { type: Number, required: true, default: 22, min: 1, max: 65535 },
  username: { type: String, required: true, trim: true, maxlength: 128 },
  authType: { type: String, enum: ['password', 'privateKey'], required: true },
  passwordEncrypted: { type: String, select: false, default: null },
  privateKeyEncrypted: { type: String, select: false, default: null },
  passphraseEncrypted: { type: String, select: false, default: null },
  hostKeySha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  remoteDirectory: { type: String, required: true, default: '/backups', maxlength: 512 },
  databaseConnectionIds: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Connection',
  }],
  legacyDestinationId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SftpDestination',
    unique: true,
    sparse: true,
  },
  isActive: { type: Boolean, default: true, index: true },
  deletedAt: { type: Date, default: null },
  lastTestAt: { type: Date, default: null },
  lastTestStatus: { type: String, enum: ['success', 'failed', null], default: null },
  lastConnectedAt: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

sftpConnectionSchema.index({ isActive: 1, name: 1 });
sftpConnectionSchema.index({ databaseConnectionIds: 1 });

module.exports = mongoose.model('SftpConnection', sftpConnectionSchema);
