const mongoose = require('mongoose');

const sftpDestinationSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  connectionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Connection',
    required: true,
    index: true,
  },
  sftpConnectionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'SftpConnection',
    default: null,
  },
  host: { type: String, required: true, trim: true, maxlength: 253 },
  port: { type: Number, required: true, default: 22, min: 1, max: 65535 },
  username: { type: String, required: true, trim: true, maxlength: 128 },
  authType: { type: String, enum: ['password', 'privateKey'], required: true },
  passwordEncrypted: { type: String, select: false, default: null },
  privateKeyEncrypted: { type: String, select: false, default: null },
  passphraseEncrypted: { type: String, select: false, default: null },
  hostKeySha256: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  remoteDirectory: { type: String, required: true, default: '/backups', maxlength: 512 },
  isActive: { type: Boolean, default: true, index: true },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
}, { timestamps: true });

sftpDestinationSchema.index({ connectionId: 1, name: 1 }, { unique: true });

module.exports = mongoose.model('SftpDestination', sftpDestinationSchema);
