import { useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import API from '../api/axios';
import { copyText } from '../utils/adminHelpers';
import './Agents.css';

// Public setup page for a DMS Agent invite link. The client's IT team opens it, runs one command
// on a server in their network, and the page turns to "Connected" when the agent comes online.

const OSES = [
  { key: 'linux', label: 'Linux' },
  { key: 'windows', label: 'Windows' },
  { key: 'docker', label: 'Docker' },
];

// Questions the client's IT team usually asks. They cannot open Help & Docs (no DMS account),
// so the answers live on this page. Commands match the install scripts.
const FAQ = [
  {
    q: 'What is this agent?',
    a: ['A small program that lets your DMS admin work with databases on your network, for example to run queries and watch their health. It connects out to the DMS over HTTPS, so no port is opened on your side. It only forwards database connections; it cannot run programs or read files.'],
  },
  {
    q: 'What does the server need?',
    a: ['A server inside your network that can reach the databases and stays on. It needs Node.js 18 or newer (22 recommended, from nodejs.org), or Docker. It must be able to open the DMS address over HTTPS.'],
  },
  {
    q: 'Which databases can the DMS reach?',
    a: ['Only the host:port addresses you list under "Databases the DMS may reach". Leave it empty to allow any database this server can reach (not recommended). To change it later:'],
    code: {
      linux: 'sudo node /opt/allatone-agent/allatone-agent.js --allow "192.168.1.20:5432" --save-only\nsudo systemctl restart allatone-agent',
      windows: 'node "$env:ProgramData\\AllatoneAgent\\allatone-agent.js" --allow "192.168.1.20:5432" --save-only\nStop-ScheduledTask -TaskName AllatoneAgent; Start-ScheduledTask -TaskName AllatoneAgent',
      docker: 'docker rm -f allatone-agent\n# then run the setup command above again with the new list',
    },
  },
  {
    q: 'How do I check it is running?',
    a: ['The agent also restarts by itself when the server starts.'],
    code: {
      linux: 'sudo systemctl status allatone-agent\nsudo journalctl -u allatone-agent -f',
      windows: 'Get-ScheduledTask -TaskName AllatoneAgent\nGet-Content "$env:ProgramData\\AllatoneAgent\\agent.log" -Tail 20',
      docker: 'docker logs --tail 20 allatone-agent',
    },
  },
  {
    q: 'How do I remove it?',
    a: ['Your DMS admin can also revoke it from their side at any time, and it then stops by itself.'],
    code: {
      linux: 'sudo systemctl disable --now allatone-agent\nsudo rm /etc/systemd/system/allatone-agent.service\nsudo rm -rf /opt/allatone-agent',
      windows: 'Stop-ScheduledTask -TaskName AllatoneAgent\nUnregister-ScheduledTask -TaskName AllatoneAgent -Confirm:$false\nRemove-Item -Recurse -Force "$env:ProgramData\\AllatoneAgent"',
      docker: 'docker rm -f allatone-agent\ndocker volume rm allatone-agent',
    },
  },
  {
    q: 'It says "Node.js 18 or newer is needed first"',
    a: ['Install Node.js from nodejs.org on that server and run the command again, or use the Docker option.'],
  },
  {
    q: 'The link says it expired or was already used',
    a: ['A setup link works once and for 24 hours. Ask your DMS admin for a new one.'],
  },
];

// The DMS API address as this browser reaches it (also right behind a proxy)
const apiBase = () => new URL(API.defaults.baseURL || '/api', window.location.origin).href.replace(/\/+$/, '');
const cleanAllow = (text) => String(text || '').split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^[A-Za-z0-9.:*_-]+$/.test(s)).join(',');

export default function AgentJoin() {
  const { code } = useParams();
  const [info, setInfo] = useState(null);
  const [error, setError] = useState('');
  const [os, setOs] = useState(() => (navigator.userAgent.includes('Windows') ? 'windows' : 'linux'));
  const [allowText, setAllowText] = useState('');
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(null);

  useEffect(() => {
    let stop = false;
    const check = async () => {
      try {
        const res = await API.get(`/agents/invite/${encodeURIComponent(code)}`);
        if (!stop) { setInfo(res.data); setError(''); }
      } catch (err) {
        if (!stop) setError(err.response?.data?.message || 'Could not check this setup link.');
      }
    };
    check();
    // Watch for the agent to connect
    const timer = setInterval(() => { if (document.visibilityState === 'visible') check(); }, 3000);
    return () => { stop = true; clearInterval(timer); clearTimeout(copyTimer.current); };
  }, [code]);

  const allow = cleanAllow(allowText);
  const command = useMemo(() => {
    const server = apiBase();
    const query = new URLSearchParams({ server, ...(allow ? { allow } : {}) }).toString();
    if (os === 'windows') {
      return `powershell -ExecutionPolicy Bypass -Command "irm '${server}/agents/install/${code}/windows?${query}' | iex"`;
    }
    if (os === 'docker') {
      const allowArg = allow ? ` --allow ${allow}` : '';
      return `docker run -d --name allatone-agent --restart unless-stopped --network host -v allatone-agent:/data node:22-alpine sh -c "wget -qO /data/allatone-agent.js '${server}/agents/download/allatone-agent.js' && node /data/allatone-agent.js --config /data/agent-config.json --join ${code} --server ${server}${allowArg}"`;
    }
    return `curl -fsSL '${server}/agents/install/${code}/linux?${query}' | sudo sh`;
  }, [os, code, allow]);

  const copy = async () => {
    if (await copyText(command)) {
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    }
  };

  const state = info?.state;
  const connected = state === 'online';
  const installedOffline = info?.used && state === 'offline';
  const closed = state === 'expired' || state === 'revoked' || (info?.used && !connected && !installedOffline);

  return (
    <div className="agj-page">
      <div className="agj-card">
        <img src="/assets/allatone_logo_transparent.png" alt="Allatone" className="agj-logo" />
        {error ? (
          <div className="agj-state is-bad" role="alert">
            <strong>This setup link cannot be used</strong>
            <span>{error}</span>
          </div>
        ) : !info ? (
          <p className="agj-muted">Checking the link...</p>
        ) : (
          <>
            <h1 className="agj-title">Connect <span>{info.name}</span> to Allatone DMS</h1>
            <p className="agj-sub">
              Run one command on a server in your network that can reach your databases. The agent only connects
              out to the DMS over HTTPS, so no port has to be opened on your side.
            </p>

            {connected ? (
              <div className="agj-state is-ok" role="status">
                <strong>✓ Connected</strong>
                <span>The agent on <b>{info.hostname || 'your server'}</b> is online. Your DMS admin can now add databases through it. You can close this page.</span>
              </div>
            ) : installedOffline ? (
              <div className="agj-state is-warn" role="status">
                <strong>Installed, but not connected right now</strong>
                <span>The agent on <b>{info.hostname || 'your server'}</b> joined but is offline. Check that it is running and that the server can reach the DMS.</span>
              </div>
            ) : closed ? (
              <div className="agj-state is-bad" role="alert">
                <strong>{state === 'expired' ? 'This setup link has expired' : 'This setup link was already used'}</strong>
                <span>Ask your DMS admin for a new one.</span>
              </div>
            ) : (
              <>
                <div className="agj-tabs" role="tablist" aria-label="Server type">
                  {OSES.map((o) => (
                    <button key={o.key} type="button" role="tab" aria-selected={os === o.key} className={os === o.key ? 'is-active' : ''} onClick={() => setOs(o.key)}>{o.label}</button>
                  ))}
                </div>

                <label className="agj-label" htmlFor="agj-allow">Databases the DMS may reach <em>(recommended)</em></label>
                <input
                  id="agj-allow"
                  className="agj-input"
                  value={allowText}
                  onChange={(e) => setAllowText(e.target.value)}
                  placeholder="e.g. 192.168.1.20:5432, 192.168.1.21:3306"
                  spellCheck={false}
                />
                <p className="agj-hint">Only these host:port addresses will be reachable. Leave empty to allow any database this server can reach.</p>

                <div className="agj-cmd">
                  <div className="agj-cmd-head">
                    <span>{os === 'windows' ? 'Run in PowerShell as Administrator' : os === 'docker' ? 'Run on the Docker host' : 'Run in a terminal'}</span>
                    <button type="button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
                  </div>
                  <pre>{command}</pre>
                </div>
                <p className="agj-hint">
                  {os === 'docker'
                    ? 'Uses the node:22-alpine image and keeps its settings in the "allatone-agent" volume.'
                    : 'Needs Node.js 18 or newer (22 recommended). It installs the agent as a service that starts with the server.'}
                </p>

                <div className="agj-state is-wait" role="status">
                  <span className="agj-spinner" aria-hidden="true" />
                  <span>Waiting for the agent to connect... this page updates by itself.</span>
                </div>
                {info.expiresAt && <p className="agj-muted">This link works once, until {new Date(info.expiresAt).toLocaleString()}.</p>}
              </>
            )}

            <section className="agj-faq" aria-labelledby="agj-faq-title">
              <h2 id="agj-faq-title">Questions</h2>
              {FAQ.map((item) => (
                <details key={item.q}>
                  <summary>{item.q}</summary>
                  {item.a.map((text) => <p key={text}>{text}</p>)}
                  {item.code && <FaqCode code={item.code} os={os} onOs={setOs} />}
                </details>
              ))}
            </section>
          </>
        )}
      </div>
    </div>
  );
}

// Commands for one question, for the server type picked above (the tabs here change it too)
function FaqCode({ code, os, onOs }) {
  const [copied, setCopied] = useState(false);
  const text = code[os] || code.linux;
  const copy = async () => {
    if (await copyText(text)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };
  return (
    <div className="agj-cmd agj-faq-cmd">
      <div className="agj-cmd-head">
        <span className="agj-faq-tabs">
          {OSES.map((o) => (
            <button key={o.key} type="button" className={os === o.key ? 'is-active' : ''} aria-pressed={os === o.key} onClick={() => onOs(o.key)}>{o.label}</button>
          ))}
        </span>
        <button type="button" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
      <pre>{text}</pre>
    </div>
  );
}
