const mongoose = require('mongoose');

// One change read from a database's own change log (MySQL binlog, MongoDB oplog, Oracle redo via LogMiner),
// counted from table statistics (PostgreSQL, MongoDB without a replica set), or run from the Allatone query editor.
const OPERATIONS = ['INSERT', 'UPDATE', 'DELETE', 'DDL', 'SP', 'OTHER'];
const KEEP_DAYS = 30;

const changeEventSchema = new mongoose.Schema({
  connectionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Connection', required: true },
  // log: read from the database log; stats: counted from table statistics; app: run from the query editor
  source: { type: String, enum: ['log', 'stats', 'app'], required: true },
  method: { type: String },
  eventType: { type: String, enum: OPERATIONS, required: true },
  database: { type: String, default: '' },
  table: { type: String, default: '' },
  statement: { type: String, default: '' },
  // Rows changed, when the source says (statistics count rows; binlog row events do not)
  rowCount: { type: Number, default: null },
  before: { type: mongoose.Schema.Types.Mixed, default: null },
  after: { type: mongoose.Schema.Types.Mixed, default: null },
  // Where in the log this came from: binlog file and offset, oplog timestamp, SCN or WAL LSN
  position: { type: String, default: '' },
  txnId: { type: String, default: '' },
  // The database account that made the change, only when the log records it
  dbUser: { type: String, default: '' },
  // The Allatone user, for changes run from the query editor
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  // When the change happened. timeExact is false when only the read time is known.
  occurredAt: { type: Date, default: Date.now },
  timeExact: { type: Boolean, default: false },
  createdAt: { type: Date, default: Date.now, expires: KEEP_DAYS * 24 * 60 * 60 },
});

changeEventSchema.index({ connectionId: 1, occurredAt: -1 });
changeEventSchema.index({ connectionId: 1, database: 1, table: 1, occurredAt: -1 });

module.exports = mongoose.model('ChangeEvent', changeEventSchema);
module.exports.OPERATIONS = OPERATIONS;
module.exports.KEEP_DAYS = KEEP_DAYS;
