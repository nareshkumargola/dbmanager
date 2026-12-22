const mongoose = require('mongoose');

const auditLogSchema = new mongoose.Schema({
  connection: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Connection',
    required: false,
    default: null,
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  action: {
    type: String,
    enum: [
      'RUN_QUERY',
      'SLOW_QUERY',
      'RESTORE_BACKUP',
      'EXPORT_BACKUP',
      'CREATE_DB_USER',
      'DELETE_DB_USER',
      'UPDATE_DB_USER',
      'CREATE_CONNECTION',
      'DELETE_CONNECTION',
      'UPDATE_CONNECTION',
      'TEST_CONNECTION',
      'INSERT_DATA',
      'UPDATE_DATA',
      'DELETE_DATA',
      'CREATE_TABLE',
      'ALTER_TABLE',
      'DROP_TABLE',
      'CREATE_DATABASE',
      'ALTER_DATABASE',
      'DROP_DATABASE',
      'LOGIN',
      'LOGOUT',
      'UPDATE_USER_PERMISSIONS',
      'CREATE_USER',
      'DELETE_USER',
      'UPDATE_USER',
      'PROFILE_UPDATE',
      'PASSWORD_CHANGE',
      'MFA_ENABLE',
      'MFA_DISABLE',
      'MFA_RESET',
      'MFA_FAILED',
      'MFA_BACKUP_USED',
      'MFA_BACKUP_CODES',
      'AGENT_INVITE',
      'AGENT_JOINED',
      'AGENT_REVOKED',
      'AGENT_DELETED'
    ],
    required: true,
  },
  details: {
    type: String,
    required: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

module.exports = mongoose.model('AuditLog', auditLogSchema);
