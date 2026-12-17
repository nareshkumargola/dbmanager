import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import API from '../api/axios';
import { useAuth } from '../context/AuthContext';
import { copyText, timeAgo } from '../utils/adminHelpers';
import '../components/AdminPages.css';
import './Agents.css';

// Admin page: DMS Agents reach databases on client networks without a VPN.
// "Invite client" makes a one-time setup link; the client opens it and runs one command.

const STATES = {
  online: { label: 'Online', tone: 'is-online', help: 'Connected now' },
  offline: { label: 'Offline', tone: 'is-offline', help: 'Installed, but not connected right now' },
  waiting: { label: 'Waiting for install', tone: 'is-waiting', help: 'The setup link was made; the agent has not been installed yet' },
  expired: { label: 'Link expired', tone: 'is-expired', help: 'The setup link expired before the agent was installed. Make a new one.' },
  revoked: { label: 'Revoked', tone: 'is-revoked', help: 'An admin removed this agent; it can no longer connect' },
};

const joinUrl = (code) => `${window.location.origin}/agent/join/${code}`;

export default function Agents() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [agents, setAgents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [inviting, setInviting] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState(null); // { name, url, hours }
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await API.get('/agents');
      setAgents(res.data.agents || []);
      setError('');
    } catch (err) {
      setError(err.response?.data?.message || 'Could not load the agents.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isAdmin) return undefined;
    const first = setTimeout(load, 0);
    // Online / offline changes on its own, so the list refreshes
    const timer = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 10000);
    return () => { clearTimeout(first); clearInterval(timer); };
  }, [isAdmin, load]);

  const showLink = (agentName, code, hours) => {
    setCopied(false);
    setLink({ name: agentName, url: joinUrl(code), hours });
  };

  const createInvite = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const res = await API.post('/agents', { name });
      setInviting(false);
      setName('');
      showLink(res.data.agent.name, res.data.code, res.data.expiresInHours);
      load();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not create the setup link.');
    } finally {
      setBusy(false);
    }
  };

  const newLink = async (agent) => {
    if (agent.state === 'online' || agent.state === 'offline') {
      if (!window.confirm(`Make a new setup link for "${agent.name}"? Installing with it (for example on another server) replaces the agent that is installed now.`)) return;
    }
    try {
      const res = await API.post(`/agents/${agent._id}/invite`);
      showLink(agent.name, res.data.code, res.data.expiresInHours);
      load();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not make a new link.');
    }
  };

  const revoke = async (agent) => {
    if (!window.confirm(`Revoke "${agent.name}"? It disconnects now and can never connect again.${agent.connections ? ` ${agent.connections} connection${agent.connections === 1 ? '' : 's'} using it will stop working.` : ''}`)) return;
    try {
      const res = await API.post(`/agents/${agent._id}/revoke`);
      setNotice(res.data.message);
      load();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not revoke the agent.');
    }
  };

  const remove = async (agent) => {
    if (!window.confirm(`Delete "${agent.name}"?`)) return;
    try {
      await API.delete(`/agents/${agent._id}`);
      setNotice(`"${agent.name}" was deleted.`);
      load();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not delete the agent.');
    }
  };

  const copyLink = async () => {
    if (await copyText(link.url)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  if (!isAdmin) {
    return (
      <div className="ap-page ag-page">
        <div className="ap-card ap-empty"><p className="font-semibold">Only admins manage agents.</p></div>
      </div>
    );
  }

  const counts = agents.reduce((acc, a) => ({ ...acc, [a.state]: (acc[a.state] || 0) + 1 }), {});

  return (
    <div className="ap-page ag-page">
      <div className="ap-head">
        <div className="flex items-center gap-3">
          <span className="ag-badge" aria-hidden="true">
            <svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6" /></svg>
          </span>
          <div>
            <h2 className="ap-title">Agents</h2>
            <p className="ap-sub">Reach databases on a client's network without a VPN. The client installs a small agent with a one-time link.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="ap-btn-outline" onClick={() => navigate('/help-docs#agent-what')} title="What agents are and how to use them">
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 015 .5c0 1.7-2.5 2-2.5 3.5M12 17h.01" /></svg>
            How it works
          </button>
          <button type="button" className="ap-btn-outline" onClick={() => navigate('/connections')}>Connections</button>
          <button type="button" className="ap-btn" onClick={() => { setInviting(true); setError(''); }}>
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
            Invite client
          </button>
        </div>
      </div>

      <ol className="ag-steps" aria-label="How it works">
        <li><b>1</b><span><strong>Invite</strong> Make a setup link and send it to the client.</span></li>
        <li><b>2</b><span><strong>Install</strong> They open it and run one command on their server.</span></li>
        <li><b>3</b><span><strong>Connect</strong> Add a connection and pick the agent under "Reach the database".</span></li>
      </ol>
      <p className="ag-guide">
        New to agents? Read <button type="button" onClick={() => navigate('/help-docs#agent-what')}>what an agent is</button>,
        {' '}<button type="button" onClick={() => navigate('/help-docs#agent-install')}>how the client installs it</button> and
        {' '}<button type="button" onClick={() => navigate('/help-docs#agent-troubleshoot')}>how to fix problems</button>.
      </p>

      {notice && <div className="ag-alert is-ok" role="status">{notice}<button type="button" onClick={() => setNotice('')} aria-label="Close">×</button></div>}
      {error && <div className="ag-alert is-bad" role="alert">{error}<button type="button" onClick={() => setError('')} aria-label="Close">×</button></div>}

      <div className="ap-card">
        <div className="ag-summary">
          <span className="is-online">{counts.online || 0} online</span>
          <span className="is-offline">{counts.offline || 0} offline</span>
          <span className="is-waiting">{(counts.waiting || 0) + (counts.expired || 0)} not installed</span>
        </div>
        {loading ? (
          <div className="ap-empty ap-divider"><div className="ap-spinner" /></div>
        ) : agents.length === 0 ? (
          <div className="ap-empty ap-divider">
            <p className="text-[14px] font-semibold">No agents yet</p>
            <p className="mt-1 text-[12.5px] text-slate-500">Invite a client to reach the databases on their network.</p>
          </div>
        ) : (
          <div className="overflow-x-auto ap-divider">
            <table className="ap-table">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Status</th>
                  <th>Server</th>
                  <th>Databases it may reach</th>
                  <th>Connections</th>
                  <th>Last seen</th>
                  <th className="!text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {agents.map((agent) => {
                  const st = STATES[agent.state] || STATES.offline;
                  return (
                    <tr key={agent._id}>
                      <td><span className="font-semibold">{agent.name}</span></td>
                      <td><span className={`ag-state ${st.tone}`} title={st.help}>{st.label}</span></td>
                      <td>
                        {agent.hostname ? (
                          <div className="min-w-0">
                            <p className="ap-mono text-[12px]">{agent.hostname}</p>
                            <p className="text-[11px] text-slate-500">{[agent.platform, agent.version && `v${agent.version}`].filter(Boolean).join(' · ')}</p>
                          </div>
                        ) : <span className="text-slate-400">—</span>}
                      </td>
                      <td>
                        {!agent.joinedAt ? <span className="text-slate-400">—</span> : agent.allow.length ? (
                          <div className="ag-allow">{agent.allow.map((a) => <code key={a}>{a}</code>)}</div>
                        ) : (
                          <span className="ag-warn" title="The client set no allow-list, so the DMS may reach any database that server can">Any (no allow-list)</span>
                        )}
                      </td>
                      <td className="tabular-nums">{agent.connections}</td>
                      <td className="whitespace-nowrap text-slate-600">
                        {agent.state === 'online' ? 'Now' : agent.lastSeenAt ? timeAgo(agent.lastSeenAt) : '—'}
                      </td>
                      <td>
                        <div className="ag-actions">
                          {agent.state !== 'revoked' && (
                            <button type="button" className="ag-act" onClick={() => newLink(agent)} title="Make a new setup link">
                              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1" /></svg>
                              <span>{agent.joinedAt ? 'New link' : 'Setup link'}</span>
                            </button>
                          )}
                          {agent.state !== 'revoked' && agent.joinedAt && (
                            <button type="button" className="ag-act is-warn" onClick={() => revoke(agent)} title="Disconnect it and never let it connect again">
                              <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M5.6 5.6l12.8 12.8" /></svg>
                              <span>Revoke</span>
                            </button>
                          )}
                          <button type="button" className="ag-act is-danger" onClick={() => remove(agent)} title="Delete" aria-label={`Delete ${agent.name}`}>
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M5 7l1 13h12l1-13M9 7V4h6v3" /></svg>
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {inviting && (
        <div className="ap-modal-back" role="dialog" aria-modal="true" aria-labelledby="ag-invite-title" onClick={() => setInviting(false)}>
          <form className="ap-modal ag-modal" onClick={(e) => e.stopPropagation()} onSubmit={createInvite}>
            <h3 id="ag-invite-title" className="ag-modal-title">Invite a client</h3>
            <p className="ag-modal-sub">Name the place the agent will run. You get a setup link that works once and for 24 hours.</p>
            <label className="ap-label" htmlFor="ag-name">Agent name</label>
            <input id="ag-name" className="ap-input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} placeholder="e.g. ABC Finance – Mumbai office" autoFocus required />
            <div className="ag-modal-actions">
              <button type="button" className="ap-btn-outline" onClick={() => setInviting(false)}>Cancel</button>
              <button type="submit" className="ap-btn" disabled={busy || !name.trim()}>{busy ? 'Creating...' : 'Create setup link'}</button>
            </div>
          </form>
        </div>
      )}

      {link && (
        <div className="ap-modal-back" role="dialog" aria-modal="true" aria-labelledby="ag-link-title" onClick={() => setLink(null)}>
          <div className="ap-modal ag-modal" onClick={(e) => e.stopPropagation()}>
            <h3 id="ag-link-title" className="ag-modal-title">Setup link for {link.name}</h3>
            <p className="ag-modal-sub">Send this to the client's IT team. It works <b>once</b> and for <b>{link.hours} hours</b>, and is shown only now.</p>
            <div className="ag-link">
              <code>{link.url}</code>
              <button type="button" className="ap-btn" onClick={copyLink}>{copied ? 'Copied' : 'Copy'}</button>
            </div>
            <p className="ag-modal-note">They open it, pick Linux, Windows or Docker, and run one command. This page shows the agent as Online when it connects.</p>
            <div className="ag-modal-actions">
              <a className="ap-btn-outline" href={link.url} target="_blank" rel="noreferrer">Open setup page</a>
              <button type="button" className="ap-btn" onClick={() => setLink(null)}>Done</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
