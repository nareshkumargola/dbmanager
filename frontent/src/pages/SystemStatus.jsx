import { useCallback, useEffect, useRef, useState } from 'react';
import { Area, AreaChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import API from '../api/axios';
import Navbar from '../components/Navbar';
import EngineIcon from '../components/EngineIcon';
import { timeAgo } from '../utils/adminHelpers';
import { cloudLabel } from '../utils/cloudProviders';

// Live health of the DMS: everything on this page comes from GET /monitor/system-status,
// plus the time that request took, measured here.
const REFRESH_MS = 30000;
const HISTORY_POINTS = 20;

const OVERALL = {
  operational: { title: 'All systems operational', tone: 'ok' },
  degraded: { title: 'Some parts need attention', tone: 'warn' },
  outage: { title: 'Major outage', tone: 'down' },
  unreachable: { title: "Can't reach the DMS server", tone: 'down' },
  loading: { title: 'Checking the system...', tone: 'idle' },
};
const STATE_LABEL = { ok: 'Operational', warn: 'Degraded', down: 'Down', idle: 'Idle' };
const CONNECTION_STATE = {
  online: { label: 'Online', tone: 'ok' },
  offline: { label: 'Not responding', tone: 'down' },
  unknown: { label: 'Not checked yet', tone: 'idle' },
};

const formatUptime = (seconds) => {
  if (seconds == null) return '—';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
};
const toneForMs = (ms, good, fair) => (ms == null ? 'idle' : ms <= good ? 'ok' : ms <= fair ? 'warn' : 'down');
const toneForPercent = (percent) => (percent == null ? 'idle' : percent < 75 ? 'ok' : percent < 90 ? 'warn' : 'down');
const gb = (mb) => (mb / 1024).toFixed(1);

const Icon = ({ children, className = 'w-5 h-5' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

function Tile({ icon, label, value, unit, note, tone = 'idle', percent }) {
  return (
    <div className={`ss-tile is-${tone}`}>
      <div className="ss-tile-top">
        <span className="ss-tile-icon"><Icon>{icon}</Icon></span>
        <span className="ss-tile-label">{label}</span>
      </div>
      <p className="ss-tile-value">
        {value}
        {unit && <span className="ss-tile-unit">{unit}</span>}
      </p>
      {percent != null && (
        <div className="ss-meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={label}>
          <span style={{ width: `${percent}%` }} />
        </div>
      )}
      {note && <p className="ss-tile-note">{note}</p>}
    </div>
  );
}

export default function SystemStatus() {
  const [status, setStatus] = useState(null);
  const [failed, setFailed] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [responseMs, setResponseMs] = useState(null);
  const [history, setHistory] = useState([]);
  const [updatedAt, setUpdatedAt] = useState(null);
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setRefreshing(true);
    const started = performance.now();
    try {
      const res = await API.get('/monitor/system-status');
      const took = Math.round(performance.now() - started);
      setStatus(res.data.status);
      setFailed(false);
      setResponseMs(took);
      const at = new Date();
      setUpdatedAt(at);
      setHistory((points) => [...points, { time: at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }), ms: took }].slice(-HISTORY_POINTS));
    } catch (err) {
      console.error('System status failed:', err);
      setFailed(true);
      setResponseMs(null);
      setUpdatedAt(new Date());
    } finally {
      busy.current = false;
      setRefreshing(false);
    }
  }, []);

  // Load now, then every 30 seconds while the tab is visible
  useEffect(() => {
    const first = setTimeout(load, 0);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, REFRESH_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [load]);

  const overallKey = failed ? 'unreachable' : status ? status.overall : 'loading';
  const overall = OVERALL[overallKey];
  const server = status?.server;
  const connections = status?.connections || [];
  const counts = connections.reduce((sum, conn) => ({ ...sum, [conn.state]: (sum[conn.state] || 0) + 1 }), {});
  const monitorIdle = status && connections.length === 0;

  const services = [
    {
      name: 'API server',
      desc: 'Answers every request the app makes.',
      tone: failed ? 'down' : status ? toneForMs(responseMs, 800, 2500) : 'idle',
      detail: failed ? 'No answer' : responseMs != null ? `Answered in ${responseMs} ms` : '—',
      icon: <><rect x="3" y="4" width="18" height="7" rx="2" /><rect x="3" y="13" width="18" height="7" rx="2" /><path d="M7 7.5h.01M7 16.5h.01" /></>,
    },
    {
      name: 'App database',
      desc: 'MongoDB that stores users, connections, history and logs.',
      tone: failed ? 'idle' : !status ? 'idle' : status.appDatabase.connected ? toneForMs(status.appDatabase.pingMs, 50, 300) : 'down',
      detail: !status || failed ? '—' : status.appDatabase.connected ? `Ping ${status.appDatabase.pingMs} ms` : 'Not reachable',
      icon: <><ellipse cx="12" cy="6" rx="7" ry="3" /><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3" /></>,
    },
    {
      name: 'Health monitor',
      desc: 'Checks every connection once a minute and raises alerts.',
      tone: !status || failed ? 'idle' : monitorIdle ? 'idle' : status.healthMonitor.late ? 'warn' : 'ok',
      detail: !status || failed ? '—' : status.healthMonitor.lastCheckAt ? `Last check ${timeAgo(status.healthMonitor.lastCheckAt)}` : monitorIdle ? 'Nothing to check yet' : 'No checks yet',
      icon: <path d="M3 12h4l3-8 4 16 3-8h4" />,
    },
    {
      name: 'Live updates',
      desc: 'Pushes alerts and binlog events to open screens.',
      tone: !status || failed ? 'idle' : status.liveClients == null ? 'warn' : 'ok',
      detail: !status || failed ? '—' : status.liveClients == null ? 'Not running' : `${status.liveClients} ${status.liveClients === 1 ? 'screen' : 'screens'} connected`,
      icon: <><path d="M5 12.5a10 10 0 0114 0M8.5 16a5 5 0 017 0" /><circle cx="12" cy="19.5" r="1" /></>,
    },
    {
      name: 'Audit logging',
      desc: 'Records sign-ins, queries and admin changes.',
      tone: !status || failed ? 'idle' : status.appDatabase.connected ? 'ok' : 'down',
      detail: !status || failed ? '—' : status.auditLog.lastRecordAt ? `Last record ${timeAgo(status.auditLog.lastRecordAt)}` : 'No records yet',
      icon: <><rect x="5" y="3" width="14" height="18" rx="2.5" /><path d="M9 8h6M9 12h6M9 16h4" /></>,
    },
  ];

  const avg = history.length ? Math.round(history.reduce((sum, point) => sum + point.ms, 0) / history.length) : null;
  const fastest = history.length ? Math.min(...history.map((point) => point.ms)) : null;
  const slowest = history.length ? Math.max(...history.map((point) => point.ms)) : null;

  return (
    <div className="ss-page">
      <Navbar backTo="/dashboard" backText="Dashboard" />

      <div className="ss-wrap">
        {/* Header */}
        <header className="ss-head">
          <div>
            <p className="ss-eyebrow">Allatone DMS</p>
            <h1 className="ss-title">System Status</h1>
            <p className="ss-sub">Live health of the DMS server, its database and your connections.</p>
          </div>
          <div className="ss-head-actions">
            <span className="ss-updated">
              <span className={`ss-live-dot is-${overall.tone}`} aria-hidden="true" />
              {updatedAt ? `Updated ${updatedAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}` : 'Loading...'}
              <span className="ss-updated-note">· refreshes every 30s</span>
            </span>
            <button type="button" className="ss-btn" onClick={load} disabled={refreshing}>
              <Icon className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`}><path d="M21 12a9 9 0 11-3-6.7L21 8M21 3v5h-5" /></Icon>
              {refreshing ? 'Checking...' : 'Refresh'}
            </button>
          </div>
        </header>

        {/* Overall */}
        <section className={`ss-banner is-${overall.tone}`} aria-live="polite">
          <span className="ss-banner-icon">
            <Icon className="w-7 h-7">
              {overall.tone === 'ok' && <path d="M5 12.5l4.5 4.5L19 7.5" />}
              {overall.tone === 'warn' && <path d="M12 8v5M12 16.5h.01M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" />}
              {overall.tone === 'down' && <path d="M18 6L6 18M6 6l12 12" />}
              {overall.tone === 'idle' && <path d="M21 12a9 9 0 11-3-6.7L21 8M21 3v5h-5" />}
            </Icon>
          </span>
          <div className="min-w-0 flex-1">
            <h2 className="ss-banner-title">{overall.title}</h2>
            {failed ? (
              <p className="ss-banner-text">The status request did not get an answer. Check that the backend is running, then refresh.</p>
            ) : status?.problems?.length ? (
              <ul className="ss-banner-list">{status.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
            ) : (
              <p className="ss-banner-text">{status ? 'Everything is running normally.' : 'Measuring the server and its services.'}</p>
            )}
          </div>
          {status && !failed && (
            <div className="ss-banner-stats">
              <span><b>{counts.online || 0}</b> online</span>
              <span><b>{connections.length}</b> connections</span>
            </div>
          )}
        </section>

        {/* Key numbers */}
        <section className="ss-tiles" aria-label="Key numbers">
          <Tile
            label="API response"
            icon={<path d="M13 2L4 14h7l-1 8 9-12h-7z" />}
            value={responseMs ?? '—'}
            unit={responseMs != null ? 'ms' : ''}
            tone={failed ? 'down' : toneForMs(responseMs, 800, 2500)}
            note="Time for this page's last check"
          />
          <Tile
            label="Database ping"
            icon={<><ellipse cx="12" cy="6" rx="7" ry="3" /><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6" /></>}
            value={status?.appDatabase.pingMs ?? '—'}
            unit={status?.appDatabase.pingMs != null ? 'ms' : ''}
            tone={!status || failed ? 'idle' : status.appDatabase.connected ? toneForMs(status.appDatabase.pingMs, 50, 300) : 'down'}
            note={status ? (status.appDatabase.connected ? 'App MongoDB is connected' : 'App MongoDB is not reachable') : ' '}
          />
          <Tile
            label="Server CPU"
            icon={<><rect x="6" y="6" width="12" height="12" rx="2" /><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4" /></>}
            value={server?.cpuPercent ?? '—'}
            unit={server?.cpuPercent != null ? '%' : ''}
            percent={server?.cpuPercent}
            tone={toneForPercent(server?.cpuPercent)}
            note={server ? `${server.cpuCores} cores` : ' '}
          />
          <Tile
            label="Server memory"
            icon={<><rect x="2" y="7" width="20" height="10" rx="2" /><path d="M6 11v2M10 11v2M14 11v2M18 11v2" /></>}
            value={server?.memoryPercent ?? '—'}
            unit={server ? '%' : ''}
            percent={server?.memoryPercent}
            tone={toneForPercent(server?.memoryPercent)}
            note={server ? `${gb(server.memoryUsedMB)} of ${gb(server.memoryTotalMB)} GB used` : ' '}
          />
          <Tile
            label="Server uptime"
            icon={<><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>}
            value={formatUptime(server?.uptimeSeconds)}
            tone={server ? 'ok' : 'idle'}
            note={server ? `DMS uses ${server.appMemoryMB} MB` : ' '}
          />
          <Tile
            label="Live screens"
            icon={<><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></>}
            value={status?.liveClients ?? '—'}
            tone={status?.liveClients != null ? 'ok' : 'idle'}
            note="Open app tabs getting live updates"
          />
        </section>

        <div className="ss-grid">
          {/* Services */}
          <section className="ss-card">
            <div className="ss-card-head">
              <h3 className="ss-card-title">Services</h3>
              <span className="ss-card-sub">{services.filter((service) => service.tone === 'ok').length} of {services.length} running well</span>
            </div>
            <ul className="ss-services">
              {services.map((service) => (
                <li key={service.name} className="ss-service">
                  <span className={`ss-service-icon is-${service.tone}`}><Icon>{service.icon}</Icon></span>
                  <div className="min-w-0 flex-1">
                    <p className="ss-service-name">{service.name}</p>
                    <p className="ss-service-desc">{service.desc}</p>
                  </div>
                  <div className="ss-service-right">
                    <span className={`ss-pill is-${service.tone}`}>{STATE_LABEL[service.tone]}</span>
                    <span className="ss-service-detail">{service.detail}</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          {/* Response time */}
          <section className="ss-card">
            <div className="ss-card-head">
              <h3 className="ss-card-title">Response time</h3>
              <span className="ss-card-sub">Checks while this page is open</span>
            </div>
            <div className="ss-stats">
              <div><span>Average</span><b>{avg ?? '—'}{avg != null && <small> ms</small>}</b></div>
              <div><span>Fastest</span><b>{fastest ?? '—'}{fastest != null && <small> ms</small>}</b></div>
              <div><span>Slowest</span><b>{slowest ?? '—'}{slowest != null && <small> ms</small>}</b></div>
            </div>
            <div className="ss-chart">
              {history.length < 2 ? (
                <p className="ss-empty">The chart fills in as checks run every 30 seconds.</p>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={history} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
                    <defs>
                      <linearGradient id="ssFill" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#0d9488" stopOpacity={0.35} />
                        <stop offset="100%" stopColor="#0d9488" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <XAxis dataKey="time" tick={{ fontSize: 10, fill: '#94a3b8' }} tickLine={false} axisLine={false} minTickGap={24} />
                    <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} tickLine={false} axisLine={false} unit=" ms" width={60} />
                    <Tooltip
                      content={({ active, payload }) => (active && payload?.length ? (
                        <div className="ss-tooltip"><b>{payload[0].value} ms</b> · {payload[0].payload.time}</div>
                      ) : null)}
                    />
                    <Area type="monotone" dataKey="ms" stroke="#0d9488" strokeWidth={2} fill="url(#ssFill)" isAnimationActive={false} />
                  </AreaChart>
                </ResponsiveContainer>
              )}
            </div>
          </section>
        </div>

        {/* Connections */}
        <section className="ss-card">
          <div className="ss-card-head">
            <h3 className="ss-card-title">Your connections</h3>
            <div className="ss-counts">
              <span className="ss-pill is-ok">{counts.online || 0} online</span>
              <span className="ss-pill is-down">{counts.offline || 0} not responding</span>
              <span className="ss-pill is-idle">{counts.unknown || 0} not checked</span>
            </div>
          </div>
          {!status ? (
            <p className="ss-empty">{failed ? 'Connection health is not available while the server is unreachable.' : 'Loading connections...'}</p>
          ) : connections.length === 0 ? (
            <p className="ss-empty">No connections yet. Add one from Manage Connections to see its health here.</p>
          ) : (
            <ul className="ss-conns">
              {connections.map((conn) => {
                const state = CONNECTION_STATE[conn.state] || CONNECTION_STATE.unknown;
                const cloud = cloudLabel(conn.cloudProvider);
                return (
                  <li key={conn.id} className={`ss-conn is-${state.tone}`}>
                    <span className="ss-conn-logo"><EngineIcon type={conn.type} size={22} /></span>
                    <div className="min-w-0 flex-1">
                      <p className="ss-conn-name" title={conn.name}>{conn.name}</p>
                      <p className="ss-conn-meta">
                        {conn.lastCheckAt ? `Checked ${timeAgo(conn.lastCheckAt)}` : 'No check in 24 hours'}
                        {cloud && ` · ${cloud}`}
                      </p>
                    </div>
                    <span className={`ss-pill is-${state.tone}`}>{state.label}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
