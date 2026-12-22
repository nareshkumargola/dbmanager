const mongoose = require('mongoose');

// A DMS Agent: a small program on a client's server that reaches databases on that network.
// It connects out to the DMS (no port opened on the client side) and the DMS sends database
// traffic through it. Only hashes of the invite code and the agent token are stored.
const agentSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 80 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },

  // Invite link: one use, expires; the code itself is shown only once
  inviteCodeHash: { type: String, default: null, select: false, index: true },
  inviteExpiresAt: { type: Date, default: null },
  inviteUsedAt: { type: Date, default: null },

  // Set when the agent joins with the invite code
  tokenHash: { type: String, default: null, select: false, index: true },
  joinedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },

  // What the agent last told us about itself
  hostname: { type: String, default: null },
  platform: { type: String, default: null },
  version: { type: String, default: null },
  // host:port pairs the client allowed; empty means the client set no limit
  allow: { type: [String], default: [] },
  lastSeenAt: { type: Date, default: null },
  lastAddress: { type: String, default: null },
}, { timestamps: true });

module.exports = mongoose.model('Agent', agentSchema);
