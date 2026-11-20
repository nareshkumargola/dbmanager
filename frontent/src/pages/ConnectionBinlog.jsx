import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import API from '../api/axios';
import { socket } from '../api/socket';
import Navbar from '../components/Navbar';
import EngineIcon from '../components/EngineIcon';
import BinlogFileViewer, { TAB_TITLES } from '../components/BinlogFileViewer';
import { useAuth } from '../context/AuthContext';
import { downloadCsv } from '../utils/adminHelpers';

// Change log monitor: MySQL binlog, PostgreSQL WAL, MongoDB oplog, Oracle redo.
// Status and setup come from /binlog/status, captured changes from /binlog/history and /binlog/summary.

const OPS = [
  { id: 'INSERT', label: 'Inserts', short: 'Insert', color: '#059669' },
  { id: 'UPDATE', label: 'Updates', short: 'Update', color: '#2563eb' },
  { id: 'DELETE', label: 'Deletes', short: 'Delete', color: '#e11d48' },
  { id: 'DDL', label: 'Schema changes', short: 'Schema', color: '#7c3aed' },
  { id: 'SP', label: 'Procedure calls', short: 'Procedure', color: '#d97706' },
  { id: 'OTHER', label: 'Other', short: 'Other', color: '#64748b' },
];
const OP = Object.fromEntries(OPS.map((op) => [op.id, op]));
const RANGES = [['15m', '15 min'], ['1h', '1 hour'], ['6h', '6 hours'], ['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['custom', 'Custom']];
const SOURCES = [['', 'All sources'], ['log', 'Database log'], ['stats', 'Table statistics'], ['app', 'Query editor']];
const SOURCE_SHORT = { log: 'Log', stats: 'Stats', app: 'App' };
const TITLES = { mysql: 'Binlog monitor', postgresql: 'WAL monitor', mongodb: 'Oplog monitor', oracle: 'Redo log monitor' };
const ENGINE_LABELS = { mysql: 'MySQL', postgresql: 'PostgreSQL', mongodb: 'MongoDB', oracle: 'Oracle' };
const PAGE_SIZE = 50;
const SETTINGS_HELP = {
  INSERT: 'New rows or documents',
  UPDATE: 'Changed rows or documents',
  DELETE: 'Removed rows or documents',
  DDL: 'Tables, collections, indexes and views created, changed or dropped',
  SP: 'Stored procedure and function calls',
  OTHER: 'Users, grants and anything else',
};

const Icon = ({ children, className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

const fmtNum = (n) => Number(n || 0).toLocaleString('en-IN');
const fmtTime = (value) => (value ? new Date(value).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '—');
const fmtDateTime = (value) => (value ? new Date(value).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '—');
const ago = (value) => {
  if (!value) return 'never';
  const s = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (s < 60) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
};
const tableName = (e) => [e.database, e.table].filter(Boolean).join('.') || '—';
const asText = (value) => {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
};

function CopyButton({ text, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="cl-copy"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        }).catch(() => {});
      }}
    >
      {done ? 'Copied' : label}
    </button>
  );
}

// Field-by-field view when both sides are objects, otherwise the raw values
function ChangeValues({ before, after }) {
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v) && !v._truncated;
  if (isObj(before) && isObj(after) && !after.set && !after.unset) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return (
      <table className="cl-diff">
        <thead><tr><th>Field</th><th>Before</th><th>After</th></tr></thead>
        <tbody>
          {keys.map((key) => {
            const a = asText(before[key]);
            const b = asText(after[key]);
            return (
              <tr key={key} className={a !== b ? 'is-changed' : ''}>
                <td>{key}</td><td>{a || <i>—</i>}</td><td>{b || <i>—</i>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }
  return (
    <div className="cl-values">
      {before !== null && before !== undefined && (
        <div>
          <p className="cl-values-label">Before / which record</p>
          <pre className="cl-code">{asText(before)}</pre>
        </div>
      )}
      {after !== null && after !== undefined && (
        <div>
          <p className="cl-values-label">{after?.set || after?.unset ? 'Fields changed' : 'After'}</p>
          <pre className="cl-code">{asText(after)}</pre>
        </div>
      )}
    </div>
  );
}

export default function ConnectionBinlog() {
  const { user } = useAuth();
  const { id } = useParams();
  const isDenied = user?.role !== 'admin' && user?.permissions && !user.permissions.binlog;

  const [conn, setConn] = useState(null);
  const [connError, setConnError] = useState('');
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState(null);

  const [range, setRange] = useState('24h');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [types, setTypes] = useState([]);
  const [database, setDatabase] = useState('');
  const [table, setTable] = useState('');
  const [source, setSource] = useState('');
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [live, setLive] = useState(true);
  const [pendingNew, setPendingNew] = useState(0);

  const [summary, setSummary] = useState(null);
  const [history, setHistory] = useState({ events: [], total: 0 });
  const [loadingData, setLoadingData] = useState(false);
  const [dataError, setDataError] = useState('');
  const [flash, setFlash] = useState(() => new Set());
  const [selected, setSelected] = useState(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settings, setSettings] = useState(null);
  // Every engine also has the raw log file view (binlog, WAL, oplog, redo)
  const [view, setView] = useState('changes');

  const engine = conn?.type || status?.engine || '';
  const title = TITLES[engine] || 'Change log monitor';
  const logName = status?.logName || 'change log';
  const capture = status?.capture || {};
  const server = status?.server || { facts: [], issues: [] };
  const customReady = range !== 'custom' || (customFrom && customTo && customFrom <= customTo);

  // Query string shared by summary, history and export
  const filterParams = useMemo(() => {
    const p = new URLSearchParams({ range });
    if (range === 'custom' && customReady) {
      p.set('from', new Date(customFrom).toISOString());
      p.set('to', new Date(customTo).toISOString());
    }
    if (database) p.set('database', database);
    if (table) p.set('table', table);
    if (source) p.set('source', source);
    if (search) p.set('q', search);
    return p;
  }, [range, customFrom, customTo, customReady, database, table, source, search]);

  // Connection name and host
  useEffect(() => {
    if (isDenied) return undefined;
    let cancelled = false;
    API.get('/connections')
      .then((res) => {
        if (cancelled) return;
        const found = (res.data.connections || []).find((c) => c._id === id);
        if (found) setConn(found);
        else setConnError('This connection was not found, or it is not shared with you.');
      })
      .catch(() => { if (!cancelled) setConnError('Could not load the connection details.'); });
    return () => { cancelled = true; };
  }, [id, isDenied]);

  const loadStatus = useCallback(async () => {
    try {
      const res = await API.get(`/connections/${id}/binlog/status`);
      setStatus(res.data);
      setStatusError('');
      return res.data;
    } catch (err) {
      setStatusError(err.response?.data?.message || 'Could not read the log status.');
      return null;
    }
  }, [id]);

  const startCapture = useCallback(async (fresh = false) => {
    setBusy('start');
    setMessage(null);
    try {
      const res = await API.post(`/connections/${id}/binlog/start`, { fresh });
      setStatus(res.data);
      setMessage({ tone: 'ok', text: fresh ? 'Capture restarted from the current position.' : 'Capture is on. New changes appear here as they are read.' });
    } catch (err) {
      setMessage({ tone: 'down', text: err.response?.data?.message || 'Could not start capture.' });
    } finally {
      setBusy('');
    }
  }, [id]);

  // Status on open, then every 30 seconds; capture starts by itself the first time if the server is ready
  const autoStarted = useRef(false);
  useEffect(() => {
    if (isDenied) return undefined;
    let cancelled = false;
    const run = async () => {
      const data = await loadStatus();
      if (cancelled || !data || autoStarted.current) return;
      autoStarted.current = true;
      if (data.supported && data.server?.ready && !data.capture?.started) startCapture(false);
    };
    const first = setTimeout(run, 0);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') loadStatus(); }, 30000);
    return () => { cancelled = true; clearTimeout(first); clearInterval(timer); };
  }, [isDenied, loadStatus, startCapture]);

  const pauseCapture = async () => {
    setBusy('stop');
    setMessage(null);
    try {
      const res = await API.post(`/connections/${id}/binlog/stop`);
      setStatus(res.data);
      setMessage({ tone: 'warn', text: `Capture paused. The ${logName.toLowerCase()} is read again from the same point when you resume, as long as the server still has it.` });
    } catch (err) {
      setMessage({ tone: 'down', text: err.response?.data?.message || 'Could not pause capture.' });
    } finally {
      setBusy('');
    }
  };

  // Search waits for typing to stop
  useEffect(() => {
    const timer = setTimeout(() => { setSearch(searchText.trim()); setPage(1); }, 350);
    return () => clearTimeout(timer);
  }, [searchText]);

  const latest = useRef(0);
  const shownIds = useRef([]);
  const loadData = useCallback(async ({ quiet = false } = {}) => {
    if (!customReady) return;
    latest.current += 1;
    const requestId = latest.current;
    if (!quiet) setLoadingData(true);
    const historyParams = new URLSearchParams(filterParams);
    if (types.length) historyParams.set('types', types.join(','));
    historyParams.set('page', String(page));
    historyParams.set('limit', String(PAGE_SIZE));
    try {
      const [sum, hist] = await Promise.all([
        API.get(`/connections/${id}/binlog/summary?${filterParams}`),
        API.get(`/connections/${id}/binlog/history?${historyParams}`),
      ]);
      if (requestId !== latest.current) return;
      setSummary(sum.data);
      // Rows that arrived with a live refresh light up for a moment
      if (quiet) {
        const seen = new Set(shownIds.current);
        const fresh = hist.data.events.filter((e) => !seen.has(e._id)).map((e) => e._id);
        if (fresh.length) {
          setFlash(new Set(fresh));
          setTimeout(() => setFlash(new Set()), 2500);
        }
      }
      shownIds.current = hist.data.events.map((e) => e._id);
      setHistory({ events: hist.data.events, total: hist.data.total });
      setDataError('');
    } catch (err) {
      if (requestId === latest.current) setDataError(err.response?.data?.message || 'Could not load the captured changes.');
    } finally {
      if (requestId === latest.current) setLoadingData(false);
    }
  }, [id, filterParams, types, page, customReady]);

  useEffect(() => {
    if (isDenied) return undefined;
    const timer = setTimeout(() => loadData(), 0);
    return () => clearTimeout(timer);
  }, [loadData, isDenied]);

  // Live: the server pushes new changes for this connection to this room
  const liveRef = useRef(live);
  const loadRef = useRef(loadData);
  const pageRef = useRef(page);
  useEffect(() => { liveRef.current = live; loadRef.current = loadData; pageRef.current = page; }, [live, loadData, page]);
  useEffect(() => {
    if (isDenied) return undefined;
    socket.connect();
    const join = () => socket.emit('join_connection', { connectionId: id, token: localStorage.getItem('token') });
    join();
    socket.on('connect', join);
    let refreshTimer;
    const onEvents = (data) => {
      if (data?.connectionId && data.connectionId !== id) return;
      // A batch was just read, so "last read" is now
      const now = new Date().toISOString();
      setStatus((s) => (s?.capture ? { ...s, capture: { ...s.capture, lastPolledAt: now, lastEventAt: now } } : s));
      if (liveRef.current && pageRef.current === 1) {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => loadRef.current({ quiet: true }), 800);
      } else {
        setPendingNew((n) => n + (data?.count || data?.events?.length || 1));
      }
    };
    const onStatus = () => { loadStatus(); };
    socket.on('binlog_events', onEvents);
    socket.on('binlog_status', onStatus);
    return () => {
      clearTimeout(refreshTimer);
      socket.emit('leave_connection', { connectionId: id });
      socket.off('connect', join);
      socket.off('binlog_events', onEvents);
      socket.off('binlog_status', onStatus);
    };
  }, [id, isDenied, loadStatus]);

  const toggleType = (type) => {
    setTypes((current) => (current.includes(type) ? current.filter((t) => t !== type) : [...current, type]));
    setPage(1);
  };

  const resumeLive = () => {
    setLive(true);
    setPendingNew(0);
    setPage(1);
    loadData({ quiet: true });
  };

  const exportCsv = async () => {
    setBusy('csv');
    try {
      const p = new URLSearchParams(filterParams);
      if (types.length) p.set('types', types.join(','));
      p.set('export', '1');
      p.set('limit', '5000');
      const res = await API.get(`/connections/${id}/binlog/history?${p}`);
      downloadCsv(
        `${(conn?.name || 'connection').replace(/[^\w-]+/g, '_')}_${logName.replace(/\s+/g, '_').toLowerCase()}_changes.csv`,
        ['Time', 'Time is exact', 'Operation', 'Database', 'Table', 'Change', 'Rows', 'Source', 'Position', 'Transaction', 'Database user', 'Allatone user'],
        res.data.events.map((e) => [
          new Date(e.occurredAt).toLocaleString('en-IN'), e.timeExact ? 'yes' : 'read time', e.eventType, e.database, e.table, e.statement,
          e.rowCount ?? '', e.sourceLabel, e.position, e.txnId, e.dbUser, e.user ? `${e.user.name} <${e.user.email}>` : '',
        ]),
      );
    } catch (err) {
      setMessage({ tone: 'down', text: err.response?.data?.message || 'Could not export the changes.' });
    } finally {
      setBusy('');
    }
  };

  const clearHistory = async () => {
    if (!window.confirm(`Delete all ${fmtNum(summary ? Object.values(summary.totals).reduce((s, t) => s + t.events, 0) : 0)}+ saved changes for ${conn?.name || 'this connection'}? This cannot be undone. The database itself is not touched.`)) return;
    setBusy('clear');
    try {
      const res = await API.delete(`/connections/${id}/binlog/history`);
      setMessage({ tone: 'ok', text: res.data.message });
      setPage(1);
      loadData();
    } catch (err) {
      setMessage({ tone: 'down', text: err.response?.data?.message || 'Could not clear the history.' });
    } finally {
      setBusy('');
    }
  };

  const openSettings = async () => {
    setSettingsOpen(true);
    try {
      const res = await API.get(`/connections/${id}`);
      const saved = res.data.connection?.binlogFilterSettings || {};
      setSettings(Object.fromEntries(OPS.map((op) => [op.id, saved[op.id] !== false])));
    } catch {
      setSettings(Object.fromEntries(OPS.map((op) => [op.id, true])));
    }
  };

  const saveSettings = async () => {
    setBusy('settings');
    try {
      await API.put(`/connections/${id}/settings`, { binlogFilterSettings: settings });
      setSettingsOpen(false);
      setMessage({ tone: 'ok', text: 'Saved. Switched-off kinds of change are not recorded from now on.' });
    } catch (err) {
      setMessage({ tone: 'down', text: err.response?.data?.message || 'Could not save the settings.' });
    } finally {
      setBusy('');
    }
  };

  // Close the detail panel and dialogs with Escape
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { setSelected(null); setSettingsOpen(false); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (isDenied) {
    return (
      <div className="cm-page cl-page">
        <Navbar backTo="/connections" backText="Connections" />
        <div className="cm-wrap">
          <div className="cl-denied">
            <h2>No access to log monitoring</h2>
            <p>Your account does not have the Binlog / WAL monitor permission. Ask an admin to turn it on.</p>
          </div>
        </div>
      </div>
    );
  }

  // Derived numbers
  const totals = summary?.totals || {};
  const rowsOf = (type) => totals[type]?.rows || 0;
  const totalRows = OPS.reduce((sum, op) => sum + rowsOf(op.id), 0);
  const totalEvents = OPS.reduce((sum, op) => sum + (totals[op.id]?.events || 0), 0);
  const tablesTouched = summary?.topTables?.length || 0;
  const rangeLabel = range === 'custom' ? 'in the chosen window' : `in the last ${RANGES.find(([k]) => k === range)?.[1]}`;
  const bucketMs = summary?.bucketMs || 60000;
  const chartData = (summary?.buckets || []).map((b) => ({ ...b, label: bucketMs >= 2 * 3600000 || range === '7d' || range === '30d' ? new Date(b.t).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }) : new Date(b.t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false }) }));
  const chartHasData = chartData.some((b) => OPS.some((op) => b[op.id]));
  const tableMax = Math.max(1, ...(summary?.topTables || []).map((t) => t.rows));
  const pages = Math.max(1, Math.ceil(history.total / PAGE_SIZE));
  // MySQL row events carry no row count, so the column only shows when something on the page has one
  const showRows = history.events.some((e) => e.rowCount !== null && e.rowCount !== undefined);
  const host = conn?.host ? `${conn.host}${conn.port ? `:${conn.port}` : ''}` : '';

  const captureState = !status
    ? { tone: 'idle', label: 'Checking...' }
    : !status.supported ? { tone: 'down', label: 'Not supported' }
      : capture.active && capture.lastError ? { tone: 'down', label: 'Capture failing' }
        : capture.active ? { tone: 'ok', label: 'Capturing live' }
          : capture.started ? { tone: 'warn', label: 'Paused' }
            : server.ready ? { tone: 'idle', label: 'Not started' } : { tone: 'down', label: 'Needs setup' };

  const issues = [...(server.issues || [])].sort((a, b) => ['error', 'warn', 'info'].indexOf(a.level) - ['error', 'warn', 'info'].indexOf(b.level));

  return (
    <div className="cm-page cl-page">
      <Navbar backTo="/connections" backText="Connections" />

      <div className="cm-wrap">
        {/* Header */}
        <header className="cm-head">
          <div className="cm-head-main">
            <div className="cm-id">
              <span className={`cm-logo is-${captureState.tone === 'ok' ? 'ok' : captureState.tone === 'down' ? 'down' : 'idle'}`}><EngineIcon type={engine} size={30} /><i className="cm-logo-dot" aria-hidden="true" /></span>
              <div className="min-w-0">
                <p className="cm-eyebrow">{title}</p>
                <h1 className="cm-title">{conn?.name || (connError ? 'Connection' : 'Loading...')}</h1>
                <div className="cm-meta">
                  <span className={`cm-pill is-${captureState.tone} ${captureState.tone === 'ok' ? 'is-live' : ''}`}>{captureState.label}</span>
                  <span>{ENGINE_LABELS[engine] || engine}</span>
                  {host && <span className="cm-host">{host}</span>}
                  {capture.sourceLabel && <span>Reading the {capture.sourceLabel}</span>}
                  {capture.lastPolledAt && <span>Last read {ago(capture.lastPolledAt)}</span>}
                </div>
              </div>
            </div>
            <div className="cm-actions">
              {capture.active ? (
                <button type="button" className="cm-btn" onClick={pauseCapture} disabled={Boolean(busy)}>
                  <Icon><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></Icon>
                  {busy === 'stop' ? 'Pausing...' : 'Pause capture'}
                </button>
              ) : (
                <button type="button" className="cm-btn is-primary" onClick={() => startCapture(false)} disabled={Boolean(busy) || !status?.supported || !server.ready}
                  title={server.ready ? '' : 'Fix the problems shown below first'}>
                  <Icon><path d="M7 4.5v15l12-7.5z" /></Icon>
                  {busy === 'start' ? 'Starting...' : capture.started ? 'Resume capture' : 'Start capture'}
                </button>
              )}
              <button type="button" className="cm-btn" onClick={() => { loadStatus(); loadData(); }} disabled={loadingData}>
                <Icon className={`w-4 h-4 ${loadingData ? 'animate-spin' : ''}`}><path d="M21 12a9 9 0 11-3-6.7L21 8M21 3v5h-5" /></Icon>Refresh
              </button>
              {view !== 'file' && (
                <button type="button" className="cm-btn" onClick={exportCsv} disabled={Boolean(busy) || !history.total} title="Up to 5,000 changes with the current filters">
                  <Icon><path d="M12 3v12M7 10l5 5 5-5M5 21h14" /></Icon>{busy === 'csv' ? 'Exporting...' : 'CSV'}
                </button>
              )}
              <button type="button" className="cm-btn" onClick={openSettings} aria-label="What to record" title="What to record">
                <Icon><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z" /></Icon>
              </button>
              <button type="button" className="cm-btn cl-danger" onClick={clearHistory} disabled={Boolean(busy)} aria-label="Clear saved changes" title="Clear saved changes">
                <Icon><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6" /></Icon>
              </button>
            </div>
          </div>

          {server.facts?.length > 0 && (
            <dl className="cm-head-stats cl-facts">
              {server.facts.map((fact) => (
                <div key={fact.key} className={`cm-stat ${fact.tone ? `is-${fact.tone}` : ''}`} title={fact.hint || undefined}>
                  <dt>{fact.label}</dt>
                  <dd className={fact.value ? '' : 'is-na'}>{fact.value || 'Not available'}</dd>
                </div>
              ))}
            </dl>
          )}
        </header>

        {connError && <div className="cm-alert">{connError}</div>}
        {statusError && <div className="cm-alert">{statusError}</div>}
        {message && <div className={`cl-message is-${message.tone}`} role="status">{message.text}<button type="button" onClick={() => setMessage(null)} aria-label="Dismiss">×</button></div>}
        {capture.active && capture.lastError && (
          <div className="cl-issue is-error">
            <div className="cl-issue-body">
              <p className="cl-issue-title">Reading the {logName.toLowerCase()} failed</p>
              <p className="cl-issue-text">{capture.lastError}. Allatone keeps trying and waits longer after each failure.</p>
            </div>
          </div>
        )}
        {capture.notice && (
          <div className="cl-issue is-warn">
            <div className="cl-issue-body">
              <p className="cl-issue-title">Gap in the history</p>
              <p className="cl-issue-text">{capture.notice}</p>
            </div>
            <button type="button" className="cl-link" onClick={() => startCapture(true)}>Restart from now</button>
          </div>
        )}

        {/* Setup and server notes */}
        {issues.length > 0 && (
          <section className="cl-issues" aria-label="Setup notes">
            {issues.map((issue) => (
              <div key={issue.title} className={`cl-issue is-${issue.level}`}>
                <span className="cl-issue-icon" aria-hidden="true">{issue.level === 'error' ? '!' : issue.level === 'warn' ? '!' : 'i'}</span>
                <div className="cl-issue-body">
                  <p className="cl-issue-title">{issue.title}</p>
                  <p className="cl-issue-text">{issue.text}</p>
                  {issue.fix && (
                    <div className="cl-fix">
                      <pre>{issue.fix}</pre>
                      <CopyButton text={issue.fix} />
                    </div>
                  )}
                </div>
              </div>
            ))}
          </section>
        )}

        {TAB_TITLES[engine] && (
          <nav className="cm-tabs" aria-label="Log views">
            {[
              { id: 'changes', label: 'Changes', icon: <path d="M3 12h4l3-8 4 16 3-8h4" /> },
              { id: 'file', label: TAB_TITLES[engine], icon: <><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z" /><path d="M14 3v5h5M9 13h6M9 17h6" /></> },
            ].map((tab) => (
              <button key={tab.id} type="button" className={`cm-tab ${view === tab.id ? 'is-active' : ''}`} aria-pressed={view === tab.id} onClick={() => setView(tab.id)}>
                <Icon>{tab.icon}</Icon>{tab.label}
              </button>
            ))}
          </nav>
        )}

        {view === 'file' && TAB_TITLES[engine] && <BinlogFileViewer connectionId={id} engine={engine} />}

        {(view === 'changes' || !TAB_TITLES[engine]) && (
        <>
        {/* Key numbers */}
        <section className="cm-kpis" aria-label="Changes in this window">
          {[
            { label: 'All changes', value: totalRows, note: `${fmtNum(totalEvents)} log entries ${rangeLabel}`, color: '#0d9488', icon: <path d="M3 12h4l3-8 4 16 3-8h4" /> },
            { label: 'Inserts', value: rowsOf('INSERT'), note: 'Rows or documents added', color: OP.INSERT.color, icon: <path d="M12 5v14M5 12h14" /> },
            { label: 'Updates', value: rowsOf('UPDATE'), note: 'Rows or documents changed', color: OP.UPDATE.color, icon: <path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4" /> },
            { label: 'Deletes', value: rowsOf('DELETE'), note: 'Rows or documents removed', color: OP.DELETE.color, icon: <path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" /> },
            { label: 'Schema changes', value: rowsOf('DDL'), note: 'Create, alter, drop', color: OP.DDL.color, icon: <><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 21V9" /></> },
            { label: 'Tables touched', value: tablesTouched, note: tablesTouched >= 10 ? 'Showing the 10 busiest' : 'With at least one change', color: '#db2777', icon: <><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5" /></> },
          ].map((kpi) => (
            <div key={kpi.label} className="cm-kpi cl-kpi" style={{ '--c': kpi.color }}>
              <div className="cm-kpi-top">
                <span className="cm-kpi-label">{kpi.label}</span>
                <span className="cm-kpi-icon"><Icon>{kpi.icon}</Icon></span>
              </div>
              <p className="cm-kpi-value">{summary ? fmtNum(kpi.value) : '—'}</p>
              <p className="cm-kpi-note">{kpi.note}</p>
            </div>
          ))}
        </section>

        {/* Activity */}
        <section className="cm-card">
          <div className="cm-card-head">
            <h2 className="cm-card-title">Activity</h2>
            <div className="flex flex-wrap items-center gap-2">
              <div className="cm-seg" role="group" aria-label="Time window">
                {RANGES.map(([key, label]) => (
                  <button key={key} type="button" className={range === key ? 'is-active' : ''} aria-pressed={range === key} onClick={() => { setRange(key); setPage(1); }}>{label}</button>
                ))}
              </div>
              {range === 'custom' && (
                <span className="cm-dates">
                  <input type="datetime-local" aria-label="From" value={customFrom} max={customTo || undefined} onChange={(e) => { setCustomFrom(e.target.value); setPage(1); }} />
                  to
                  <input type="datetime-local" aria-label="To" value={customTo} min={customFrom || undefined} onChange={(e) => { setCustomTo(e.target.value); setPage(1); }} />
                </span>
              )}
            </div>
          </div>
          <div className="cl-legend">
            {OPS.filter((op) => op.id !== 'OTHER' || rowsOf('OTHER')).map((op) => (
              <span key={op.id}><i style={{ background: op.color }} />{op.label}</span>
            ))}
            <span className="cl-legend-note">Each bar is {bucketMs >= 3600000 ? `${bucketMs / 3600000} h` : bucketMs >= 60000 ? `${bucketMs / 60000} min` : `${bucketMs / 1000} s`}</span>
          </div>
          <div className="cl-chart">
            {!customReady ? (
              <p className="cm-empty">Pick both the start and end time.</p>
            ) : !chartHasData ? (
              <p className="cm-empty">{capture.active ? `No changes ${rangeLabel}. New changes show up within ${status?.pollEverySeconds || 5} seconds.` : 'No captured changes in this window.'}</p>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData} margin={{ top: 6, right: 6, bottom: 0, left: -10 }} barCategoryGap={1}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="rgba(148, 163, 184, 0.25)" />
                  <XAxis dataKey="label" tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} minTickGap={36} />
                  <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} width={44} allowDecimals={false} />
                  <Tooltip
                    cursor={{ fill: 'rgba(148, 163, 184, 0.12)' }}
                    content={({ active, payload, label }) => (active && payload?.length ? (
                      <div className="cm-tooltip">
                        <b>{label}</b>
                        {payload.filter((item) => item.value).map((item) => <div key={item.dataKey}>{OP[item.dataKey]?.label}: {fmtNum(item.value)}</div>)}
                      </div>
                    ) : null)}
                  />
                  {OPS.map((op) => <Bar key={op.id} dataKey={op.id} stackId="ops" fill={op.color} isAnimationActive={false} maxBarSize={28} />)}
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </section>

        {/* Busiest tables and capture details */}
        <div className="cm-grid-2 cl-grid">
          <section className="cm-card">
            <div className="cm-card-head">
              <h2 className="cm-card-title">{engine === 'mongodb' ? 'Busiest collections' : 'Busiest tables'}</h2>
              <span className="cm-card-sub">Click one to see only its changes</span>
            </div>
            {!summary?.topTables?.length ? (
              <p className="cm-empty">No table changes {rangeLabel}.</p>
            ) : (
              <div className="cm-top">
                {summary.topTables.map((t) => (
                  <button key={`${t.database}.${t.table}`} type="button" className={`cm-top-row cl-top-row ${table === t.table && database === t.database ? 'is-active' : ''}`}
                    onClick={() => { setDatabase(t.database); setTable(t.table); setPage(1); }}>
                    <span className="cm-top-name" title={tableName(t)}>{tableName(t)}</span>
                    <span className="cm-top-size">{fmtNum(t.rows)}</span>
                    <span className="cm-top-bar"><span style={{ width: `${Math.max(3, (t.rows / tableMax) * 100)}%` }} /></span>
                    <span className="cm-top-rows">
                      {t.types.map((type) => <i key={type} className="cl-dot" style={{ background: OP[type]?.color }} title={OP[type]?.label} />)}
                      Last change {ago(t.last)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="cm-card">
            <div className="cm-card-head">
              <h2 className="cm-card-title">Capture</h2>
              <span className={`cm-pill is-${captureState.tone}`}>{captureState.label}</span>
            </div>
            <dl className="cl-details">
              <div><dt>Reads from</dt><dd>{capture.sourceLabel || (server.method ? server.method : '—')}</dd></div>
              <div><dt>Read position</dt><dd className="cl-mono">{capture.position || '—'}</dd></div>
              <div><dt>Checks every</dt><dd>{status?.pollEverySeconds ? `${status.pollEverySeconds} seconds, even when this page is closed` : '—'}</dd></div>
              <div><dt>Started</dt><dd>{capture.startedAt ? fmtDateTime(capture.startedAt) : 'Not yet'}</dd></div>
              <div><dt>Last read</dt><dd>{capture.lastPolledAt ? `${fmtTime(capture.lastPolledAt)} (${ago(capture.lastPolledAt)})` : '—'}</dd></div>
              <div><dt>Last change saved</dt><dd>{summary?.lastEventAt ? `${fmtDateTime(summary.lastEventAt)} (${ago(summary.lastEventAt)})` : '—'}</dd></div>
              <div><dt>Kept for</dt><dd>{status?.keepDays ? `${status.keepDays} days, then removed` : '—'}</dd></div>
              <div><dt>From this window</dt><dd>
                {summary && Object.keys(summary.sources || {}).length
                  ? Object.entries(summary.sources).map(([key, n]) => `${fmtNum(n)} ${key === 'log' ? 'from the log' : key === 'stats' ? 'from statistics' : 'from the query editor'}`).join(' · ')
                  : '—'}
              </dd></div>
            </dl>
          </section>
        </div>

        {/* Changes */}
        <section className="cm-card">
          <div className="cm-card-head">
            <h2 className="cm-card-title">Changes</h2>
            <div className="flex flex-wrap items-center gap-2">
              {live ? (
                <button type="button" className="cl-live is-on" onClick={() => setLive(false)} title="New changes appear at the top as they are read"><i />Live</button>
              ) : (
                <button type="button" className="cl-live" onClick={resumeLive}>{pendingNew ? `${fmtNum(pendingNew)} new · show` : 'Paused · go live'}</button>
              )}
              <span className="cm-card-sub">{fmtNum(history.total)} {history.total === 1 ? 'change' : 'changes'}</span>
            </div>
          </div>

          <div className="cl-toolbar">
            <label className="cl-search">
              <Icon><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></Icon>
              <input type="search" value={searchText} onChange={(e) => setSearchText(e.target.value)} placeholder="Search SQL, table, user or position" aria-label="Search changes" />
            </label>
            <div className="cl-chips" role="group" aria-label="Operations">
              {OPS.map((op) => (
                <button key={op.id} type="button" className={`cl-chip ${types.includes(op.id) ? 'is-on' : ''}`} style={{ '--c': op.color }} aria-pressed={types.includes(op.id)} onClick={() => toggleType(op.id)}>
                  <i />{op.short}{totals[op.id] ? <b>{fmtNum(totals[op.id].events)}</b> : null}
                </button>
              ))}
            </div>
            <select className="cl-select" value={database} onChange={(e) => { setDatabase(e.target.value); setTable(''); setPage(1); }} aria-label="Database">
              <option value="">All databases</option>
              {(summary?.databases || []).map((db) => <option key={db} value={db}>{db}</option>)}
            </select>
            <select className="cl-select" value={source} onChange={(e) => { setSource(e.target.value); setPage(1); }} aria-label="Source">
              {SOURCES.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
            {table && (
              <button type="button" className="cl-filter-tag" onClick={() => { setTable(''); setPage(1); }}>
                {tableName({ database, table })}<span aria-hidden="true">×</span>
              </button>
            )}
          </div>

          {dataError && <div className="cm-alert">{dataError}</div>}

          {history.events.length === 0 ? (
            <div className="cl-empty-state">
              <p className="cl-empty-title">{loadingData ? 'Loading changes...' : 'No changes to show'}</p>
              <p>
                {loadingData ? '' : !capture.started
                  ? (server.ready ? 'Start capture to record changes from now on.' : 'Fix the setup notes above, then start capture.')
                  : (search || types.length || database || source || table)
                    ? 'Nothing matches these filters. Clear some filters or pick a longer window.'
                    : `Changes made to the database from now on show up here within ${status?.pollEverySeconds || 5} seconds.`}
              </p>
            </div>
          ) : (
            <>
              <div className="cm-table-scroll cl-table-scroll">
                <table className="cm-table cl-table">
                  <thead>
                    <tr><th>Time</th><th>Operation</th><th>{engine === 'mongodb' ? 'Collection' : 'Table'}</th><th>Change</th>{showRows && <th>Rows</th>}<th>Source</th><th>Position</th></tr>
                  </thead>
                  <tbody>
                    {history.events.map((e) => (
                      <tr key={e._id} className={`${flash.has(e._id) ? 'is-new' : ''} ${selected?._id === e._id ? 'is-selected' : ''}`} onClick={() => setSelected(e)} tabIndex={0}
                        onKeyDown={(ev) => { if (ev.key === 'Enter') setSelected(e); }}>
                        <td title={e.timeExact ? 'Time from the log' : 'Time Allatone read it (the log has no time)'}>
                          {fmtDateTime(e.occurredAt)}{!e.timeExact && <span className="cl-approx">≈</span>}
                        </td>
                        <td><span className="cl-op" style={{ '--c': OP[e.eventType]?.color }}>{OP[e.eventType]?.short || e.eventType}</span></td>
                        <td className="cl-table-name" title={tableName(e)}>{tableName(e)}</td>
                        <td className="cl-statement" title={e.statement}>{e.statement || '—'}</td>
                        {showRows && <td>{e.rowCount ?? '—'}</td>}
                        <td><span className={`cl-source is-${e.source}`} title={e.sourceLabel}>{SOURCE_SHORT[e.source] || e.source}</span>{e.user && <span className="cl-user" title={e.user.email}>{e.user.name}</span>}</td>
                        <td className="cl-mono">{e.position || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="cl-pager">
                <span>Showing {fmtNum((page - 1) * PAGE_SIZE + 1)}–{fmtNum(Math.min(page * PAGE_SIZE, history.total))} of {fmtNum(history.total)}</span>
                <div>
                  <button type="button" className="cm-btn" disabled={page <= 1} onClick={() => { setPage((p) => p - 1); setLive(false); }}>Newer</button>
                  <button type="button" className="cm-btn" disabled={page >= pages} onClick={() => { setPage((p) => p + 1); setLive(false); }}>Older</button>
                </div>
              </div>
            </>
          )}
        </section>
        </>
        )}
      </div>

      {/* Change detail */}
      {selected && (
        <div className="cl-drawer-wrap" onClick={() => setSelected(null)}>
          <aside className="cl-drawer" role="dialog" aria-modal="true" aria-label="Change details" onClick={(e) => e.stopPropagation()}>
            <div className="cl-drawer-head">
              <span className="cl-op is-big" style={{ '--c': OP[selected.eventType]?.color }}>{OP[selected.eventType]?.short || selected.eventType}</span>
              <div className="min-w-0">
                <p className="cl-drawer-title">{tableName(selected)}</p>
                <p className="cl-drawer-sub">{selected.sourceLabel}</p>
              </div>
              <button type="button" className="cl-close" onClick={() => setSelected(null)} aria-label="Close">×</button>
            </div>
            <div className="cl-drawer-body">
              <dl className="cl-details">
                <div><dt>{selected.timeExact ? 'Happened at' : 'Read at'}</dt><dd>{new Date(selected.occurredAt).toLocaleString('en-IN')}{!selected.timeExact && <span className="cl-hint"> The log does not store the time, so this is when Allatone read it.</span>}</dd></div>
                {selected.rowCount !== null && selected.rowCount !== undefined && <div><dt>{selected.source === 'stats' ? 'Count' : 'Rows'}</dt><dd>{fmtNum(selected.rowCount)}</dd></div>}
                {selected.position && <div><dt>Position</dt><dd className="cl-mono">{selected.position}</dd></div>}
                {selected.txnId && <div><dt>Transaction</dt><dd className="cl-mono">{selected.txnId}</dd></div>}
                {selected.dbUser && <div><dt>Database user</dt><dd>{selected.dbUser}</dd></div>}
                {selected.user && <div><dt>Run by</dt><dd>{selected.user.name} ({selected.user.email})</dd></div>}
              </dl>
              {selected.statement && (
                <div className="cl-block">
                  <div className="cl-block-head"><span>{selected.source === 'stats' ? 'Summary' : 'Statement'}</span><CopyButton text={selected.statement} /></div>
                  <pre className="cl-code">{selected.statement}</pre>
                </div>
              )}
              {(selected.before || selected.after) && (
                <div className="cl-block">
                  <div className="cl-block-head"><span>Data</span></div>
                  <ChangeValues before={selected.before} after={selected.after} />
                </div>
              )}
              {!selected.before && !selected.after && selected.source === 'log' && engine === 'mysql' && (
                <p className="cl-hint">Row values are not shown: MySQL row-based logs store them in a binary format that SHOW BINLOG EVENTS does not print.</p>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* What to record */}
      {settingsOpen && (
        <div className="cl-modal-wrap" onClick={() => setSettingsOpen(false)}>
          <div className="cl-modal" role="dialog" aria-modal="true" aria-label="What to record" onClick={(e) => e.stopPropagation()}>
            <h3>What to record</h3>
            <p className="cl-modal-sub">Switched-off kinds of change are not saved from now on. Changes already saved stay.</p>
            {!settings ? <p className="cm-empty">Loading...</p> : (
              <div className="cl-settings">
                {OPS.map((op) => (
                  <label key={op.id} className="cl-setting" style={{ '--c': op.color }}>
                    <input type="checkbox" checked={settings[op.id]} onChange={(e) => setSettings((s) => ({ ...s, [op.id]: e.target.checked }))} />
                    <span><b>{op.label}</b><small>{SETTINGS_HELP[op.id]}</small></span>
                  </label>
                ))}
              </div>
            )}
            <div className="cl-modal-actions">
              <button type="button" className="cm-btn" onClick={() => setSettingsOpen(false)}>Cancel</button>
              <button type="button" className="cm-btn is-primary" onClick={saveSettings} disabled={!settings || busy === 'settings'}>{busy === 'settings' ? 'Saving...' : 'Save'}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
