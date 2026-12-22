const crypto = require('crypto');
const path = require('path');
const mongoose = require('mongoose');
const Agent = require('../models/agentModel');
const Connection = require('../models/connectionModel');
const { logAuditTrail } = require('../utils/auditLogger');
const { hashSecret, isOnline, onlineInfo, disconnectAgent } = require('../services/agentHub');

const INVITE_HOURS = 24;
const AGENT_FILE = path.join(__dirname, '..', 'agent', 'allatone-agent.js');

const newCode = () => crypto.randomBytes(18).toString('base64url');
const newToken = () => crypto.randomBytes(32).toString('base64url');
const serverError = (res, err) => {
  console.error('Agent error:', err.message);
  return res.status(500).json({ message: 'Something went wrong with the agent request.' });
};

// waiting: invite sent, not installed yet | online / offline: installed | expired | revoked
const stateOf = (agent) => {
  if (agent.revokedAt) return 'revoked';
  if (agent.joinedAt) return isOnline(agent._id) ? 'online' : 'offline';
  if (agent.inviteExpiresAt && agent.inviteExpiresAt < new Date()) return 'expired';
  return 'waiting';
};

const view = (agent, connectionCount = 0) => ({
  _id: agent._id,
  name: agent.name,
  state: stateOf(agent),
  hostname: agent.hostname,
  platform: agent.platform,
  version: agent.version,
  allow: agent.allow || [],
  lastSeenAt: agent.lastSeenAt,
  lastAddress: agent.lastAddress,
  joinedAt: agent.joinedAt,
  inviteExpiresAt: agent.joinedAt ? null : agent.inviteExpiresAt,
  createdAt: agent.createdAt,
  online: onlineInfo(agent._id),
  connections: connectionCount,
});

const findByCode = (code) => (typeof code === 'string' && code.length >= 16 && code.length <= 64
  ? Agent.findOne({ inviteCodeHash: hashSecret(code) }).select('+inviteCodeHash')
  : null);

// ── Admin ──

exports.listAgents = async (req, res) => {
  try {
    const agents = await Agent.find().sort({ createdAt: -1 });
    const counts = await Connection.aggregate([{ $match: { agent: { $ne: null } } }, { $group: { _id: '$agent', n: { $sum: 1 } } }]);
    const byAgent = Object.fromEntries(counts.map((c) => [String(c._id), c.n]));
    return res.json({ success: true, agents: agents.map((a) => view(a, byAgent[String(a._id)] || 0)) });
  } catch (err) {
    return serverError(res, err);
  }
};

// Agents a connection may use (any signed-in user adding a connection sees the names only)
exports.agentOptions = async (req, res) => {
  try {
    const agents = await Agent.find({ revokedAt: null, joinedAt: { $ne: null } }).select('name hostname').sort({ name: 1 });
    return res.json({ success: true, agents: agents.map((a) => ({ _id: a._id, name: a.name, hostname: a.hostname, online: isOnline(a._id) })) });
  } catch (err) {
    return serverError(res, err);
  }
};

exports.createAgent = async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ message: 'Give the agent a name, for example the client or office.' });
    if (name.length > 80) return res.status(400).json({ message: 'Keep the name under 80 characters.' });
    const code = newCode();
    const agent = await Agent.create({
      name,
      createdBy: req.user.id,
      inviteCodeHash: hashSecret(code),
      inviteExpiresAt: new Date(Date.now() + INVITE_HOURS * 3600 * 1000),
    });
    await logAuditTrail(null, req.user.id, 'AGENT_INVITE', `Created an invite link for agent "${name}"`);
    return res.status(201).json({ success: true, agent: view(agent), code, expiresInHours: INVITE_HOURS });
  } catch (err) {
    return serverError(res, err);
  }
};

// A fresh link, for example to install the agent again on another server
exports.newInvite = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid agent.' });
    const agent = await Agent.findById(req.params.id);
    if (!agent) return res.status(404).json({ message: 'Agent not found.' });
    if (agent.revokedAt) return res.status(400).json({ message: 'This agent was revoked. Create a new one instead.' });
    const code = newCode();
    agent.inviteCodeHash = hashSecret(code);
    agent.inviteExpiresAt = new Date(Date.now() + INVITE_HOURS * 3600 * 1000);
    agent.inviteUsedAt = null;
    await agent.save();
    await logAuditTrail(null, req.user.id, 'AGENT_INVITE', `Created a new invite link for agent "${agent.name}"`);
    return res.json({ success: true, agent: view(agent), code, expiresInHours: INVITE_HOURS });
  } catch (err) {
    return serverError(res, err);
  }
};

exports.revokeAgent = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid agent.' });
    const agent = await Agent.findById(req.params.id);
    if (!agent) return res.status(404).json({ message: 'Agent not found.' });
    await Agent.updateOne({ _id: agent._id }, { $set: { revokedAt: new Date(), tokenHash: null, inviteCodeHash: null } });
    disconnectAgent(agent._id, 'revoked');
    await logAuditTrail(null, req.user.id, 'AGENT_REVOKED', `Revoked agent "${agent.name}"${agent.hostname ? ` on ${agent.hostname}` : ''}`);
    return res.json({ success: true, message: `"${agent.name}" can no longer connect. Its connections stop working until they use another agent.` });
  } catch (err) {
    return serverError(res, err);
  }
};

exports.deleteAgent = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid agent.' });
    const agent = await Agent.findById(req.params.id);
    if (!agent) return res.status(404).json({ message: 'Agent not found.' });
    const used = await Connection.countDocuments({ agent: agent._id });
    if (used) {
      return res.status(409).json({ message: `${used} connection${used === 1 ? ' uses' : 's use'} this agent. Change or delete ${used === 1 ? 'it' : 'them'} first.` });
    }
    disconnectAgent(agent._id, 'deleted');
    await Agent.deleteOne({ _id: agent._id });
    await logAuditTrail(null, req.user.id, 'AGENT_DELETED', `Deleted agent "${agent.name}"`);
    return res.json({ success: true });
  } catch (err) {
    return serverError(res, err);
  }
};

// ── Public: the invite link and the agent itself ──

// The setup page polls this to show "waiting" and then "connected"
exports.inviteStatus = async (req, res) => {
  try {
    const agent = await findByCode(req.params.code);
    if (!agent) return res.status(404).json({ message: 'This setup link is not valid. Ask your DMS admin for a new one.' });
    const state = stateOf(agent);
    return res.json({
      success: true,
      name: agent.name,
      state: agent.inviteUsedAt && state === 'expired' ? 'offline' : state,
      used: Boolean(agent.inviteUsedAt),
      hostname: agent.hostname,
      expiresAt: agent.inviteExpiresAt,
    });
  } catch (err) {
    return serverError(res, err);
  }
};

exports.join = async (req, res) => {
  try {
    const agent = await findByCode(req.body?.code);
    if (!agent || agent.revokedAt) return res.status(404).json({ message: 'This setup link is not valid. Ask your DMS admin for a new one.' });
    if (agent.inviteUsedAt) return res.status(410).json({ message: 'This setup link was already used. Ask your DMS admin for a new one.' });
    if (!agent.inviteExpiresAt || agent.inviteExpiresAt < new Date()) {
      return res.status(410).json({ message: 'This setup link has expired. Ask your DMS admin for a new one.' });
    }
    const token = newToken();
    const text = (value, max) => (value ? String(value).slice(0, max) : null);
    // The same agent installed again: the old copy stops when the new one joins
    disconnectAgent(agent._id, 'replaced');
    await Agent.updateOne({ _id: agent._id }, {
      $set: {
        tokenHash: hashSecret(token),
        joinedAt: agent.joinedAt || new Date(),
        inviteUsedAt: new Date(),
        hostname: text(req.body.hostname, 120),
        platform: text(req.body.platform, 40),
        version: text(req.body.version, 40),
      },
    });
    await logAuditTrail(null, agent.createdBy, 'AGENT_JOINED', `Agent "${agent.name}" was installed on ${text(req.body.hostname, 120) || 'a server'}`);
    return res.json({ success: true, agentId: agent._id, name: agent.name, token });
  } catch (err) {
    return serverError(res, err);
  }
};

exports.downloadAgent = (req, res) => {
  res.type('application/javascript');
  res.setHeader('Content-Disposition', 'attachment; filename="allatone-agent.js"');
  res.sendFile(AGENT_FILE);
};

// The DMS API address the agent should use. The setup page sends the one it uses itself,
// because behind a proxy the request alone may not show the public address.
const apiBaseFor = (req) => {
  const given = String(req.query.server || '');
  if (/^https?:\/\/[^\s'"`$;|&<>\\]+$/i.test(given)) return given.replace(/\/+$/, '');
  if (process.env.PUBLIC_API_URL) return process.env.PUBLIC_API_URL.replace(/\/+$/, '');
  return `${req.protocol}://${req.get('host')}/api`;
};

// Databases the client lets the DMS reach, e.g. 192.168.1.20:5432,db2:3306 (letters, digits, . : , * - _ only)
const allowFor = (req) => {
  const given = String(req.query.allow || '').replace(/\s+/g, '');
  return /^[A-Za-z0-9.:,*_-]{0,500}$/.test(given) ? given : '';
};

const linuxScript = (server, code, allow) => `#!/bin/sh
# Allatone DMS Agent setup
set -e
SERVER='${server}'
CODE='${code}'
ALLOW='${allow}'
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 18 or newer is needed first: https://nodejs.org" >&2
  exit 1
fi
if [ "$(id -u)" = "0" ]; then DIR=/opt/allatone-agent; else DIR="$HOME/allatone-agent"; fi
mkdir -p "$DIR"
echo "Downloading the agent to $DIR ..."
curl -fsSL "$SERVER/agents/download/allatone-agent.js" -o "$DIR/allatone-agent.js"
if [ -n "$ALLOW" ]; then
  node "$DIR/allatone-agent.js" --join "$CODE" --server "$SERVER" --allow "$ALLOW" --join-only --force-join
else
  node "$DIR/allatone-agent.js" --join "$CODE" --server "$SERVER" --join-only --force-join
fi
NODE_BIN="$(command -v node)"
if [ "$(id -u)" = "0" ] && command -v systemctl >/dev/null 2>&1; then
  cat > /etc/systemd/system/allatone-agent.service <<UNIT
[Unit]
Description=Allatone DMS Agent
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$NODE_BIN $DIR/allatone-agent.js
WorkingDirectory=$DIR
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now allatone-agent
  echo "Done. The agent runs as the service 'allatone-agent' and starts with the server."
else
  nohup "$NODE_BIN" "$DIR/allatone-agent.js" > "$DIR/agent.log" 2>&1 &
  echo "Done. The agent is running (log: $DIR/agent.log)."
  echo "Run this script with sudo to install it as a service that starts with the server."
fi
`;

const windowsScript = (server, code, allow) => `# Allatone DMS Agent setup
$ErrorActionPreference = 'Stop'
$Server = '${server}'
$Code = '${code}'
$Allow = '${allow}'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Write-Host 'Node.js 18 or newer is needed first: https://nodejs.org' -ForegroundColor Red; exit 1 }
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($isAdmin) { $Dir = Join-Path $env:ProgramData 'AllatoneAgent' } else { $Dir = Join-Path $env:LOCALAPPDATA 'AllatoneAgent' }
New-Item -ItemType Directory -Force -Path $Dir | Out-Null
Write-Host "Downloading the agent to $Dir ..."
Invoke-WebRequest -UseBasicParsing -Uri "$Server/agents/download/allatone-agent.js" -OutFile (Join-Path $Dir 'allatone-agent.js')
$joinArgs = @((Join-Path $Dir 'allatone-agent.js'), '--join', $Code, '--server', $Server, '--join-only', '--force-join')
if ($Allow) { $joinArgs += @('--allow', $Allow) }
& $node.Source @joinArgs
if ($LASTEXITCODE -ne 0) { exit 1 }
$script = '"' + (Join-Path $Dir 'allatone-agent.js') + '" --log "' + (Join-Path $Dir 'agent.log') + '"'
if ($isAdmin) {
  $action = New-ScheduledTaskAction -Execute $node.Source -Argument $script -WorkingDirectory $Dir
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName 'AllatoneAgent' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Start-ScheduledTask -TaskName 'AllatoneAgent'
  Write-Host "Done. The agent runs as the task 'AllatoneAgent' and starts with Windows." -ForegroundColor Green
} else {
  Start-Process -FilePath $node.Source -ArgumentList $script -WorkingDirectory $Dir -WindowStyle Hidden
  Write-Host 'Done. The agent is running. Run this in an Administrator PowerShell to start it with Windows.' -ForegroundColor Green
}
`;

exports.installScript = async (req, res) => {
  try {
    const { code, os } = req.params;
    if (!['linux', 'windows'].includes(os)) return res.status(404).json({ message: 'Choose linux or windows.' });
    const agent = await findByCode(code);
    const fail = (message) => {
      res.type('text/plain');
      return os === 'windows'
        ? res.send(`Write-Host ${JSON.stringify(message)} -ForegroundColor Red; exit 1\n`)
        : res.send(`#!/bin/sh\necho ${JSON.stringify(message)} >&2\nexit 1\n`);
    };
    if (!agent || agent.revokedAt) return fail('This setup link is not valid. Ask your DMS admin for a new one.');
    if (agent.inviteUsedAt) return fail('This setup link was already used. Ask your DMS admin for a new one.');
    if (!agent.inviteExpiresAt || agent.inviteExpiresAt < new Date()) return fail('This setup link has expired. Ask your DMS admin for a new one.');
    // The code is base64url, so it is safe inside single quotes
    if (!/^[A-Za-z0-9_-]+$/.test(code)) return fail('This setup link is not valid.');
    res.type('text/plain');
    return res.send(os === 'windows' ? windowsScript(apiBaseFor(req), code, allowFor(req)) : linuxScript(apiBaseFor(req), code, allowFor(req)));
  } catch (err) {
    return serverError(res, err);
  }
};

module.exports.stateOf = stateOf;
