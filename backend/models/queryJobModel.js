const mongoose = require('mongoose');

const queryJobSchema = new mongoose.Schema({
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  connectionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Connection', default: null, index: true },
  target: { type: String, enum: ['connection', 'mysql', 'postgresql'], required: true },
  database: { type: String, default: null },
  query: { type: String, required: true, maxlength: 100000 },
  queryAccessMode: { type: String, enum: ['read', 'readwrite'], default: 'read' },
  queryExecutionId: { type: String, required: true, unique: true },
  user: {
    id: { type: String, required: true },
    role: { type: String, required: true },
    email: { type: String, default: '' },
  },
  requestQuery: { type: mongoose.Schema.Types.Mixed, default: {} },
  status: {
    type: String,
    enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'],
    default: 'queued',
    index: true,
  },
  result: { type: mongoose.Schema.Types.Mixed, default: null },
  error: { type: mongoose.Schema.Types.Mixed, default: null },
  cancelRequested: { type: Boolean, default: false },
  workerId: { type: String, default: null },
  leaseUntil: { type: Date, default: null },
  startedAt: { type: Date, default: null },
  finishedAt: { type: Date, default: null },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

queryJobSchema.index({ status: 1, createdAt: 1 });
queryJobSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('QueryJob', queryJobSchema);
