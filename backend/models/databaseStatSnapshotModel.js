const mongoose = require('mongoose');

// History of the Overview card numbers for one database of a connection, so the cards can
// say how much things changed since last week or last hour.
const databaseStatSnapshotSchema = new mongoose.Schema({
  connection: { type: mongoose.Schema.Types.ObjectId, ref: 'Connection', required: true },
  database: { type: String, default: '' },
  sizeMB: { type: Number, default: null },
  totalTables: { type: Number, default: null },
  activeConnections: { type: Number, default: null },
  triggers: { type: Number, default: null },
  createdAt: { type: Date, default: Date.now },
});

databaseStatSnapshotSchema.index({ connection: 1, database: 1, createdAt: -1 });
// Kept for 35 days: enough for "vs last week" with room to spare
databaseStatSnapshotSchema.index({ createdAt: 1 }, { expireAfterSeconds: 35 * 24 * 60 * 60 });

module.exports = mongoose.model('DatabaseStatSnapshot', databaseStatSnapshotSchema);
