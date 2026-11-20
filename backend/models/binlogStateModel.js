const mongoose = require('mongoose');

// Where change capture has read up to for one connection, and whether it is running.
const binlogStateSchema = new mongoose.Schema({
  connectionId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Connection',
    required: true,
    unique: true
  },
  // Capture runs in the background while this is true. Older records without it stay off until the page starts them.
  active: { type: Boolean, default: false },
  // binlog, oplog, table-stats, mongo-top or logminer
  method: { type: String, default: '' },
  // MySQL binlog file, or a label for the other engines
  logFile: { type: String, default: '' },
  // MySQL binlog offset or Oracle SCN
  position: { type: Number, default: 0 },
  // Engine specific: oplog timestamp, table counters, Oracle LogMiner cursor
  cursor: { type: mongoose.Schema.Types.Mixed, default: null },
  // Kept from older versions (real or simulation); records in simulation mode are started again
  mode: { type: String, default: '' },
  lastPolledAt: { type: Date, default: null },
  lastEventAt: { type: Date, default: null },
  lastError: { type: String, default: '' },
  failures: { type: Number, default: 0 },
  // A gap the log no longer covers (for example the oplog was overwritten while capture was off)
  notice: { type: String, default: '' },
  // Previous log size reading, for the write rate
  sample: { type: mongoose.Schema.Types.Mixed, default: null },
  startedAt: { type: Date, default: null },
  updatedAt: { type: Date, default: Date.now }
});

module.exports = mongoose.model('BinlogState', binlogStateSchema);
