import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import API from '../api/axios';
import { socket } from '../api/socket';
import Navbar from '../components/Navbar';
import EngineIcon from '../components/EngineIcon';
import AlertSettingsTab from '../components/AlertSettingsTab';
import AlertLogsList from '../components/AlertLogsList';
import { useAuth } from '../context/AuthContext';
import { downloadCsv, escapeHtml } from '../utils/adminHelpers';

// Live health of one connection: metrics from GET /monitor/:id, history from /monitor/:id/history
// (snapshots the background monitor saves every minute), biggest tables from /monitor/:id/tables.

const ENGINE_LABELS = { mysql: 'MySQL', postgresql: 'PostgreSQL', mongodb: 'MongoDB', oracle: 'Oracle' };

// One control for the time window. Hours come from saved snapshots; days use hourly averages.
const VIEWS = [
  { id: 'live', label: 'Live', range: 'current', hours: 'live' },
  { id: '1h', label: '1 hour', range: 'current', hours: 1 },
  { id: '3h', label: '3 hours', range: 'current', hours: 3 },
  { id: '5h', label: '5 hours', range: 'current', hours: 5 },
  { id: '1day', label: '1 day', range: '1day' },
  { id: '3day', label: '3 days', range: '3day' },
  { id: '5day', label: '5 days', range: '5day' },
  { id: 'custom', label: 'Custom', range: 'custom' },
];
const REFRESH_OPTIONS = [[0, 'Off'], [5, 'Every 5 s'], [15, 'Every 15 s'], [30, 'Every 30 s'], [60, 'Every minute']];
const LIVE_POINTS = 30;

const isNum = (value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
const toMB = (bytes) => (isNum(bytes) ? Number(bytes) / 1024 / 1024 : null);
const fmtSize = (mb) => {
  if (!isNum(mb)) return null;
  const n = Number(mb);
  if (n >= 1024 * 1024) return [(n / 1024 / 1024).toFixed(2), 'TB'];
  if (n >= 1024) return [(n / 1024).toFixed(2), 'GB'];
  return [n.toFixed(2), 'MB'];
};
const fmtSizeText = (mb) => {
  const parts = fmtSize(mb);
  return parts ? `${parts[0]} ${parts[1]}` : null;
};
const fmtUptime = (seconds) => {
  if (!isNum(seconds)) return null;
  const s = Number(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}d ${h}h ${m}m` : `${h}h ${m}m`;
};
const fmtNum = (value) => (isNum(value) ? Number(value).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : null);
const timeLabel = (date, withDate) => (withDate
  ? `${date.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}, ${date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })}`
  : date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false }));

// One history point with the fields the charts and table use
const point = (raw, time) => ({
  time,
  activeConnections: isNum(raw.activeConnections) ? Number(raw.activeConnections) : null,
  queriesPerSecond: isNum(raw.queriesPerSecond) ? Number(raw.queriesPerSecond) : null,
  slowQueries: isNum(raw.slowQueries) ? Number(raw.slowQueries) : null,
  sizeMB: isNum(raw.sizeMB) ? Number(raw.sizeMB) : null,
  totalTables: isNum(raw.totalTables) ? Number(raw.totalTables) : (isNum(raw.totalCollections) ? Number(raw.totalCollections) : null),
  sentMB: toMB(raw.bytesSent),
  receivedMB: toMB(raw.bytesReceived),
});

const Icon = ({ children, className = 'w-4 h-4' }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>
);

function Spark({ data, dataKey, color }) {
  const values = data.filter((p) => isNum(p[dataKey]));
  if (values.length < 2) return <div className="cm-kpi-spark" />;
  return (
    <div className="cm-kpi-spark">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={values} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id={`cm-spark-${dataKey}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.3} />
              <stop offset="100%" stopColor={color} stopOpacity={0} />
            </linearGradient>
          </defs>
          <Area type="monotone" dataKey={dataKey} stroke={color} strokeWidth={2} fill={`url(#cm-spark-${dataKey})`} dot={false} isAnimationActive={false} />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

function Kpi({ label, color, icon, value, unit, note, data, dataKey, percent }) {
  return (
    <div className="cm-kpi" style={{ '--c': color }}>
      <div className="cm-kpi-top">
        <span className="cm-kpi-label">{label}</span>
        <span className="cm-kpi-icon"><Icon>{icon}</Icon></span>
      </div>
      {value === null || value === undefined
        ? <p className="cm-kpi-value is-na">Not reported</p>
        : <p className="cm-kpi-value">{value}{unit && <small>{unit}</small>}</p>}
      {isNum(percent) && <div className="cm-meter" aria-hidden="true"><span style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} /></div>}
      <p className="cm-kpi-note">{note}</p>
      {dataKey && <Spark data={data} dataKey={dataKey} color={color} />}
    </div>
  );
}

// Short axis numbers (units are in the chart title), e.g. 1.2k
const axisNumber = (v) => {
  const n = Number(v);
  if (Math.abs(n) >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return Number.isInteger(n) ? String(n) : n.toFixed(n < 1 ? 2 : 1);
};

function ChartCard({ title, data, series, format, empty }) {
  const usable = data.filter((p) => series.some((s) => isNum(p[s.key])));
  const last = usable[usable.length - 1];
  return (
    <div className="cm-chart">
      <div className="cm-chart-head">
        <span className="cm-chart-title">
          {series.map((s) => <i key={s.key} className="cm-chart-key" style={{ background: s.color }} title={s.name} />)}
          {title}
        </span>
        {last && <span className="cm-chart-last">{series.map((s) => (isNum(last[s.key]) ? format(last[s.key]) : '—')).join(' / ')}</span>}
      </div>
      <div className="cm-chart-body">
        {usable.length < 2 ? (
          <p className="cm-empty">{empty}</p>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <AreaChart data={usable} margin={{ top: 6, right: 6, bottom: 0, left: -12 }}>
              <defs>
                {series.map((s) => (
                  <linearGradient key={s.key} id={`cm-fill-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor={s.color} stopOpacity={0.28} />
                    <stop offset="100%" stopColor={s.color} stopOpacity={0} />
                  </linearGradient>
                ))}
              </defs>
              <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="rgba(148, 163, 184, 0.25)" />
              <XAxis dataKey="time" tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} minTickGap={28} />
              <YAxis tick={{ fontSize: 10, fill: '#94a3b8' }} axisLine={false} tickLine={false} width={44} tickFormatter={axisNumber} />
              <Tooltip
                content={({ active, payload, label }) => (active && payload?.length ? (
                  <div className="cm-tooltip">
                    <b>{label}</b>
                    {payload.map((item) => <div key={item.dataKey}>{item.name}: {format(item.value)}</div>)}
                  </div>
                ) : null)}
              />
              {series.map((s) => (
                <Area key={s.key} type="monotone" dataKey={s.key} name={s.name} stroke={s.color} strokeWidth={2} fill={`url(#cm-fill-${s.key})`} isAnimationActive={false} connectNulls />
              ))}
            </AreaChart>
          </ResponsiveContainer>
        )}
      </div>
    </div>
  );
}

export default function ConnectionMonitor() {
  const { user } = useAuth();
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const canManageMonitoring = user?.role === 'admin' || user?.permissions?.monitor === true;

  const [conn, setConn] = useState(null);
  const [connError, setConnError] = useState('');
  const [metrics, setMetrics] = useState(null);
  const [metricsError, setMetricsError] = useState('');
  const [loading, setLoading] = useState(false);
  const [lastUpdated, setLastUpdated] = useState(null);
  const [answeredMs, setAnsweredMs] = useState(null);
  const [hourly, setHourly] = useState([]);
  const [snapshots, setSnapshots] = useState([]);
  const [liveTicks, setLiveTicks] = useState([]);
  const [tables, setTables] = useState([]);
  const [openAlerts, setOpenAlerts] = useState(0);
  const [viewId, setViewId] = useState('live');
  const [customStart, setCustomStart] = useState('');
  const [customEnd, setCustomEnd] = useState('');
  const [refreshEvery, setRefreshEvery] = useState(5);
  const [activeTab, setActiveTab] = useState(() => (searchParams.get('tab') === 'alerts' ? 'alerts' : 'overview'));
  const [toast, setToast] = useState(null);
  const latestRequest = useRef(0);
  // True while a refresh is still waiting for the server; auto-refresh then skips its turn,
  // so a slow database never gets a pile of overlapping requests
  const refreshing = useRef(false);

  const view = VIEWS.find((v) => v.id === viewId) || VIEWS[0];
  const engine = conn?.type || metrics?.type || '';
  const engineLabel = ENGINE_LABELS[engine] || engine || 'Database';
  const customReady = view.range !== 'custom' || (customStart && customEnd && customStart <= customEnd);

  // Connection details (name, host, alert settings)
  useEffect(() => {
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
  }, [id]);

  const loadAlerts = useCallback(() => {
    API.get(`/monitor/${id}/alerts`)
      .then((res) => setOpenAlerts((res.data.alerts || []).filter((alert) => !alert.resolved).length))
      .catch(() => {});
  }, [id]);

  const load = useCallback(async () => {
    if (!customReady) return;
    latestRequest.current += 1;
    const requestId = latestRequest.current;
    refreshing.current = true;
    setLoading(true);
    const started = performance.now();
    const rangeQuery = new URLSearchParams({ range: view.range });
    if (view.range === 'custom') { rangeQuery.set('startDate', customStart); rangeQuery.set('endDate', customEnd); }
    try {
      const [now, history] = await Promise.all([
        API.get(`/monitor/${id}`),
        API.get(`/monitor/${id}/history?${rangeQuery}`).catch(() => null),
      ]);
      if (requestId !== latestRequest.current) return;
      const data = now.data.data;
      setAnsweredMs(Math.round(performance.now() - started));
      setMetrics(data);
      setMetricsError('');
      const at = new Date();
      setLastUpdated(at);
      setLiveTicks((ticks) => [...ticks, point(data, at.toLocaleTimeString('en-IN', { hour12: false }))].slice(-LIVE_POINTS));
      setHourly(history?.data?.hourly || []);
      setSnapshots(history?.data?.snapshots || []);
    } catch (err) {
      if (requestId !== latestRequest.current) return;
      setMetricsError(err.response?.data?.message === 'Monitoring error'
        ? `The ${ENGINE_LABELS[engine] || 'database'} server did not answer: ${err.response?.data?.error || 'unknown error'}`
        : (err.response?.data?.message || 'Could not load the monitoring data.'));
    } finally {
      if (requestId === latestRequest.current) {
        setLoading(false);
        refreshing.current = false;
      }
    }
    API.get(`/monitor/${id}/tables?limit=10`).then((res) => { if (requestId === latestRequest.current) setTables(res.data.tables || []); }).catch(() => {});
    loadAlerts();
  }, [id, view.range, customStart, customEnd, customReady, engine, loadAlerts]);

  // Load when the page opens and whenever the time window changes
  useEffect(() => {
    const timer = setTimeout(load, 0);
    return () => clearTimeout(timer);
  }, [load]);

  // Auto-refresh while the tab is visible
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; }, [load]);
  useEffect(() => {
    if (!refreshEvery) return undefined;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && !refreshing.current) loadRef.current();
    }, refreshEvery * 1000);
    return () => clearInterval(timer);
  }, [refreshEvery]);

  // New alerts for this connection pop up and update the count
  useEffect(() => {
    socket.connect();
    let hideTimer;
    const onAlert = (alert) => {
      if (alert.connection !== id) return;
      setToast(alert);
      loadAlerts();
      clearTimeout(hideTimer);
      hideTimer = setTimeout(() => setToast(null), 8000);
    };
    socket.on('new-alert', onAlert);
    socket.on('alert-resolved', loadAlerts);
    return () => {
      clearTimeout(hideTimer);
      socket.off('new-alert', onAlert);
      socket.off('alert-resolved', loadAlerts);
    };
  }, [id, loadAlerts]);

  // The points for the charts and the table, for the chosen window
  const history = useMemo(() => {
    if (view.id === 'live') return liveTicks;
    if (view.range === 'current') {
      const since = (lastUpdated?.getTime() || 0) - view.hours * 60 * 60 * 1000;
      return snapshots
        .filter((s) => new Date(s.createdAt).getTime() >= since)
        .map((s) => point(s, timeLabel(new Date(s.createdAt), false)));
    }
    return hourly.map((h) => point(h, h.hour));
  }, [view, liveTicks, snapshots, hourly, lastUpdated]);

  const usagePercent = isNum(metrics?.activeConnections) && isNum(metrics?.maxConnections) && Number(metrics.maxConnections) > 0
    ? Math.round((Number(metrics.activeConnections) / Number(metrics.maxConnections)) * 100)
    : null;
  const usageLimit = conn?.alertThreshold || 90;
  const slowLimit = conn?.slowQueryThreshold || 100;
  const sizeScope = engine === 'oracle' ? 'Current schema' : engine === 'mysql' ? 'All databases on the server' : `Database ${conn?.database || ''}`.trim();
  const qpsNote = 'Average since the server started';
  // Engines that report no slow-query number get no slow-query chart either
  const slowMeasured = !metrics || isNum(metrics.slowQueries);
  const slowNote = engine === 'mysql'
    ? 'Total since the server started'
    : engine === 'postgresql' ? 'Running longer than 1 second now' : engine === 'mongodb' ? 'Not measured for MongoDB' : 'Current';

  // Health checks, from what was just measured
  const checks = [];
  if (metricsError) {
    checks.push({ tone: 'down', title: 'Server not answering', text: metricsError });
  } else if (metrics) {
    checks.push({ tone: answeredMs > 3000 ? 'warn' : 'ok', title: 'Server reachable', text: `Answered in ${answeredMs} ms` });
    if (usagePercent !== null) {
      checks.push({
        tone: usagePercent >= usageLimit ? 'down' : usagePercent >= usageLimit * 0.8 ? 'warn' : 'ok',
        title: 'Connection usage',
        text: `${usagePercent}% of ${fmtNum(metrics.maxConnections)} allowed connections in use (alert at ${usageLimit}%)`,
      });
    }
    if (isNum(metrics.cacheHitRate)) {
      const rate = Number(metrics.cacheHitRate);
      checks.push({
        tone: rate >= 95 ? 'ok' : rate >= 90 ? 'warn' : 'down',
        title: 'Cache hit rate',
        text: `${rate}% of reads served from memory${rate < 95 ? ' (aim for 95% or more)' : ''}`,
      });
    }
    if (isNum(metrics.slowQueries)) {
      const slow = Number(metrics.slowQueries);
      checks.push({
        tone: slow > 0 ? 'warn' : 'ok',
        title: 'Slow queries',
        text: engine === 'mysql' ? `${fmtNum(slow)} slow queries since the server started` : `${fmtNum(slow)} running longer than 1 second right now`,
      });
    }
  }
  if (openAlerts > 0) {
    checks.push({ tone: 'down', title: 'Open alerts', text: `${openAlerts} ${openAlerts === 1 ? 'alert needs' : 'alerts need'} attention`, action: { label: 'See alerts', run: () => setActiveTab('alerts') } });
  } else if (conn && !conn.alertsEnabled) {
    checks.push({
      tone: 'warn',
      title: 'Alerts are off',
      text: 'You will not be told if this database goes down or slows down.',
      action: canManageMonitoring ? { label: 'Turn on alerts', run: () => setActiveTab('settings') } : null,
    });
  }

  const passing = checks.filter((check) => check.tone === 'ok').length;
  const headStats = [
    { label: 'Response time', value: metrics && !metricsError && isNum(answeredMs) ? `${answeredMs} ms` : null, tone: metrics && !metricsError ? (answeredMs > 3000 ? 'warn' : 'ok') : '' },
    { label: 'Server uptime', value: fmtUptime(metrics?.uptime) },
    { label: 'Network sent', value: fmtSizeText(toMB(metrics?.bytesSent)) },
    { label: 'Network received', value: fmtSizeText(toMB(metrics?.bytesReceived)) },
    { label: 'Slow query alert at', value: `${slowLimit} ms` },
    { label: 'Open alerts', value: String(openAlerts), tone: openAlerts > 0 ? 'down' : 'ok' },
  ];

  const status = metricsError ? { tone: 'down', label: 'Not reachable' } : metrics ? { tone: 'ok', label: 'Online' } : { tone: 'idle', label: 'Checking...' };
  const tableMax = Math.max(...tables.map((t) => Number(t.sizeMB) || 0), 0);
  const topTables = [...tables].sort((a, b) => (Number(b.sizeMB) || 0) - (Number(a.sizeMB) || 0) || (b.rows || 0) - (a.rows || 0)).slice(0, 8);
  const host = conn?.host ? `${conn.host}${conn.port ? `:${conn.port}` : ''}` : '';
  const windowLabel = view.id === 'custom' ? `${customStart || '…'} to ${customEnd || '…'}` : view.label;
  const historyEmpty = view.id === 'live'
    ? 'Live points appear with each refresh. Turn on auto-refresh to build the feed.'
    : 'No saved history for this window yet. The background monitor saves a point every minute.';

  const exportCsv = () => {
    downloadCsv(
      `monitoring_${(conn?.name || 'connection').replace(/[^\w-]+/g, '_')}_${view.id}.csv`,
      ['Time', 'Active connections', 'Queries / sec', 'Slow queries', 'Size (MB)', engine === 'mongodb' ? 'Collections' : 'Tables', 'Sent (MB)', 'Received (MB)'],
      history.map((p) => [p.time, p.activeConnections ?? '', p.queriesPerSecond ?? '', p.slowQueries ?? '', p.sizeMB ?? '', p.totalTables ?? '', p.sentMB?.toFixed(2) ?? '', p.receivedMB?.toFixed(2) ?? '']),
    );
  };

  // PDF report in the original layout: logo header, connection box, metrics table, history, logo footer
  const exportPdf = async () => {
    if (!metrics) return;
    const icon = { mysql: '🐬', postgresql: '🐘', mongodb: '🍃' }[engine] || '🗄️';
    const engineName = escapeHtml(engineLabel.toUpperCase());
    const generated = escapeHtml(new Date().toLocaleString('en-IN'));
    const na = (value) => (value === null || value === undefined || value === '' ? 'N/A' : escapeHtml(value));
    const cell = 'border: 1px solid #ddd; padding: 8px;';
    const metricRows = [
      ['Active Connections', isNum(metrics.activeConnections) ? `${fmtNum(metrics.activeConnections)} / ${fmtNum(metrics.maxConnections) ?? 'N/A'}` : null],
      ['Connection Usage %', usagePercent !== null ? `${usagePercent}%` : null],
      ['Queries / Ops Per Second', fmtNum(metrics.queriesPerSecond)],
      ['Slow Queries', isNum(metrics.slowQueries) ? `${fmtNum(metrics.slowQueries)} (${slowNote.toLowerCase()})` : null],
      [`Database Size (${sizeScope})`, fmtSizeText(metrics.sizeMB)],
      [`Total ${engine === 'mongodb' ? 'Collections' : 'Tables'}`, fmtNum(metrics.totalTables ?? metrics.totalCollections)],
      ['Server Uptime', fmtUptime(metrics.uptime)],
      ['Network Traffic Sent', fmtSizeText(toMB(metrics.bytesSent))],
      ['Network Traffic Received', fmtSizeText(toMB(metrics.bytesReceived))],
      ['Cache / Buffer Pool Hit Rate', isNum(metrics.cacheHitRate) ? `${metrics.cacheHitRate}%` : null],
      ['Response Time', isNum(answeredMs) ? `${answeredMs} ms` : null],
      ['Open Alerts', String(openAlerts)],
    ].map(([label, value], i) => `
        <tr style="background: ${i % 2 === 0 ? '#f9f9f9' : '#ffffff'};">
          <td style="${cell}"><strong>${escapeHtml(label)}</strong></td>
          <td style="${cell}">${na(value)}</td>
        </tr>`).join('');

    const historyTableHTML = history.length ? `
      <h2 style="border-bottom: 2px solid #333; padding-bottom: 8px; margin-top: 30px; font-size: 14px;">📊 Historical Breakdown (${escapeHtml(windowLabel)})</h2>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 10px;">
        <thead>
          <tr style="background: #f1f5f9;">
            <th style="border: 1px solid #ddd; padding: 6px; text-align: left;">Time / Date</th>
            <th style="border: 1px solid #ddd; padding: 6px; text-align: right;">Connections</th>
            <th style="border: 1px solid #ddd; padding: 6px; text-align: right;">Queries / Sec</th>
            <th style="border: 1px solid #ddd; padding: 6px; text-align: right;">Slow Queries</th>
            <th style="border: 1px solid #ddd; padding: 6px; text-align: right;">${engine === 'mongodb' ? 'Collections' : 'Tables'}</th>
            <th style="border: 1px solid #ddd; padding: 6px; text-align: right;">Size (MB)</th>
          </tr>
        </thead>
        <tbody>
          ${history.map((p, idx) => `
            <tr style="background: ${idx % 2 === 0 ? '#ffffff' : '#f9f9f9'};">
              <td style="border: 1px solid #ddd; padding: 6px; font-weight: 500;">${escapeHtml(p.time)}</td>
              <td style="border: 1px solid #ddd; padding: 6px; text-align: right;">${na(fmtNum(p.activeConnections))}</td>
              <td style="border: 1px solid #ddd; padding: 6px; text-align: right;">${na(fmtNum(p.queriesPerSecond))}</td>
              <td style="border: 1px solid #ddd; padding: 6px; text-align: right;">${na(fmtNum(p.slowQueries))}</td>
              <td style="border: 1px solid #ddd; padding: 6px; text-align: right;">${na(fmtNum(p.totalTables))}</td>
              <td style="border: 1px solid #ddd; padding: 6px; text-align: right;">${na(isNum(p.sizeMB) ? p.sizeMB.toFixed(2) : null)}</td>
            </tr>`).join('')}
        </tbody>
      </table>` : '';

    const el = document.createElement('div');
    el.style.cssText = 'padding: 24px; font-family: Arial, sans-serif; font-size: 12px; color: #0f172a;';
    el.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; border-bottom: 2px solid #0d9da4; padding-bottom: 14px; margin-bottom: 20px;">
        <div style="display: flex; align-items: center; gap: 12px;">
          <img src="/allatone_logo.jpg" style="height: 52px; width: auto; object-fit: contain; border-radius: 8px; border: 1px solid #e2e8f0; padding: 3px; background: #ffffff;" alt="Allatone Logo" />
          <div>
            <div style="font-size: 18px; font-weight: 800; color: #0d9da4; letter-spacing: 0.5px;">ALLATONE DMS</div>
            <div style="font-size: 9px; color: #64748b; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px;">Enterprise Database Management &amp; Monitoring</div>
          </div>
        </div>
        <div style="text-align: right;">
          <div style="font-size: 15px; font-weight: bold; color: #0f172a;">${icon} Database Monitoring Report</div>
          <div style="font-size: 10px; color: #64748b; margin-top: 3px;">📅 Generated: ${generated}</div>
        </div>
      </div>

      <div style="margin-bottom: 24px; background: #f8fafc; border: 1px solid #e2e8f0; padding: 16px; border-radius: 10px; font-size: 13px; line-height: 1.6;">
        <div style="font-size: 17px; font-weight: bold; margin-bottom: 10px; color: #0f172a;">${icon} ${escapeHtml(conn?.name || 'Database Connection')}</div>
        <strong>Status:</strong> ${escapeHtml(status.label)}<br/>
        <strong>Database Engine:</strong> ${icon} ${engineName}<br/>
        <strong>Host IP / Port:</strong> 📍 ${na(host)}<br/>
        <strong>Database Scope:</strong> ${escapeHtml(sizeScope)}<br/>
        <strong>Monitoring Range:</strong> ${escapeHtml(windowLabel)}<br/>
        <strong>Report Generated:</strong> 📅 ${generated}<br/>
      </div>

      <h2 style="border-bottom: 2px solid #333; padding-bottom: 10px; font-size: 15px; margin-top: 20px;">${icon} ${engineName} Server Performance Metrics</h2>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 12px;">
        <tr style="background: #eef2ff;">
          <td style="border: 1px solid #c7d2fe; padding: 9px; font-weight: bold; color: #3730a3;">Database Engine &amp; Logo</td>
          <td style="border: 1px solid #c7d2fe; padding: 9px; font-weight: bold; color: #3730a3;">${icon} ${engineName} Database Engine</td>
        </tr>
        <tr>
          <td style="border: 1px solid #ddd; padding: 9px;"><strong>Server Host / IP Address</strong></td>
          <td style="border: 1px solid #ddd; padding: 9px; font-family: monospace; font-weight: bold; color: #1e293b;">📍 ${na(host)}</td>
        </tr>
        ${metricRows}
      </table>

      ${historyTableHTML}

      <div style="margin-top: 30px; padding-top: 16px; border-top: 1.5px solid #cbd5e1; font-size: 10px; color: #64748b; display: flex; justify-content: space-between; align-items: center;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <img src="/allatone_logo.jpg" style="height: 24px; width: auto; object-fit: contain; border-radius: 4px;" alt="Allatone Logo" />
          <span style="font-weight: bold; color: #0d9da4; font-size: 11px;">Allatone Database Management System (DMS)</span>
        </div>
        <div>Generated by Database Manager | ${generated}</div>
      </div>`;
    try {
      const mod = await import('html2pdf.js');
      const html2pdf = mod.default || mod;
      await html2pdf().set({
        margin: 10,
        filename: `monitoring-${(conn?.name || 'database').replace(/[^\w-]+/g, '_')}-${Date.now()}.pdf`,
        image: { type: 'jpeg', quality: 0.98 },
        html2canvas: { scale: 2 },
        jsPDF: { orientation: 'portrait', unit: 'mm', format: 'a4' },
      }).from(el).save();
    } catch (err) {
      console.error('PDF export failed', err);
      window.alert(`PDF generation failed: ${err.message || err}`);
    }
  };

  const size = fmtSize(metrics?.sizeMB);

  return (
    <div className="cm-page">
      <Navbar backTo="/connections" backText="Connections" />

      <div className="cm-wrap">
        {/* Header */}
        <header className="cm-head">
          <div className="cm-head-main">
          <div className="cm-id">
            <span className={`cm-logo is-${status.tone}`}><EngineIcon type={engine} size={30} /><i className="cm-logo-dot" aria-hidden="true" /></span>
            <div className="min-w-0">
              <p className="cm-eyebrow">Connection monitoring</p>
              <h1 className="cm-title">{conn?.name || (connError ? 'Connection' : 'Loading...')}</h1>
              <div className="cm-meta">
                <span className={`cm-pill is-${status.tone} ${refreshEvery && status.tone === 'ok' ? 'is-live' : ''}`}>{status.label}</span>
                <span>{engineLabel}</span>
                {host && <span className="cm-host">{host}</span>}
                {lastUpdated && <span>Updated {lastUpdated.toLocaleTimeString('en-IN')}</span>}
              </div>
            </div>
          </div>
          <div className="cm-actions">
            <label className="cm-select" title="Reload the numbers automatically">
              <Icon><path d="M12 7v5l3 2" /><circle cx="12" cy="12" r="9" /></Icon>
              <select value={refreshEvery} onChange={(e) => setRefreshEvery(Number(e.target.value))} aria-label="Auto-refresh">
                {REFRESH_OPTIONS.map(([value, label]) => <option key={value} value={value}>{value ? label : 'Auto-refresh off'}</option>)}
              </select>
            </label>
            <button type="button" className="cm-btn" onClick={load} disabled={loading || !customReady}>
              <Icon className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`}><path d="M21 12a9 9 0 11-3-6.7L21 8M21 3v5h-5" /></Icon>
              {loading ? 'Checking...' : 'Refresh'}
            </button>
            <button type="button" className="cm-btn" onClick={exportCsv} disabled={!history.length} title="History of the chosen window as CSV">
              <Icon><path d="M12 3v12M7 10l5 5 5-5M5 21h14" /></Icon>CSV
            </button>
            <button type="button" className="cm-btn is-primary" onClick={exportPdf} disabled={!metrics}>
              <Icon><path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z" /><path d="M14 3v5h5" /></Icon>PDF report
            </button>
          </div>
          </div>

          {/* Quick server facts */}
          <dl className="cm-head-stats">
            {headStats.map((stat) => (
              <div key={stat.label} className={`cm-stat ${stat.tone ? `is-${stat.tone}` : ''}`}>
                <dt>{stat.label}</dt>
                <dd className={stat.value ? '' : 'is-na'} title={stat.value ? undefined : `Not reported by ${engineLabel}`}>{stat.value || 'Not reported'}</dd>
              </div>
            ))}
          </dl>
        </header>

        {/* Tabs */}
        <nav className="cm-tabs" aria-label="Monitoring sections">
          {[
            { id: 'overview', label: 'Overview', icon: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></> },
            { id: 'alerts', label: 'Alerts', count: openAlerts, icon: <><path d="M18 8a6 6 0 10-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 01-3.4 0" /></> },
            ...(canManageMonitoring ? [{ id: 'settings', label: 'Alert settings', icon: <><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6" /></> }] : []),
          ].map((tab) => (
            <button key={tab.id} type="button" className={`cm-tab ${activeTab === tab.id ? 'is-active' : ''}`} aria-pressed={activeTab === tab.id} onClick={() => setActiveTab(tab.id)}>
              <Icon>{tab.icon}</Icon>
              {tab.label}
              {tab.count > 0 && <span className="cm-tab-count">{tab.count}</span>}
            </button>
          ))}
        </nav>

        {connError && <div className="cm-alert">{connError}</div>}

        {activeTab === 'overview' && (
          <>
            {/* Health */}
            {checks.length > 0 && (
              <section className="cm-card">
                <div className="cm-card-head">
                  <h2 className="cm-card-title">Health checks</h2>
                  <span className={`cm-score is-${passing === checks.length ? 'ok' : checks.some((c) => c.tone === 'down') ? 'down' : 'warn'}`}>
                    <b>{passing} of {checks.length}</b> passing
                    <span className="cm-score-bar" aria-hidden="true"><span style={{ width: `${(passing / checks.length) * 100}%` }} /></span>
                  </span>
                </div>
                <div className="cm-health">
                  {checks.map((check) => (
                    <div key={check.title} className={`cm-check is-${check.tone}`}>
                      <span className="cm-check-icon">
                        <Icon>{check.tone === 'ok' ? <path d="M5 12.5l4.5 4.5L19 7.5" /> : check.tone === 'warn' ? <path d="M12 8v5M12 16.5h.01" /> : <path d="M18 6L6 18M6 6l12 12" />}</Icon>
                      </span>
                      <div className="min-w-0">
                        <p className="cm-check-title">{check.title}</p>
                        <p className="cm-check-text">{check.text}</p>
                        {check.action && <button type="button" className="cm-check-link" onClick={check.action.run}>{check.action.label} →</button>}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* Key numbers */}
            <section className="cm-kpis" aria-label="Key numbers">
              <Kpi label="Active connections" color="#2563eb" data={history} dataKey="activeConnections"
                icon={<><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" /></>}
                value={fmtNum(metrics?.activeConnections)} unit={isNum(metrics?.maxConnections) ? ` / ${fmtNum(metrics.maxConnections)}` : ''}
                percent={usagePercent} note={usagePercent !== null ? `${usagePercent}% of the limit in use` : ' '} />
              <Kpi label="Queries / sec" color="#059669" data={history} dataKey="queriesPerSecond" value={fmtNum(metrics?.queriesPerSecond)} note={qpsNote}
                icon={<path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z" />} />
              <Kpi label="Slow queries" color="#e11d48" data={history} dataKey={slowMeasured ? 'slowQueries' : null} value={fmtNum(metrics?.slowQueries)} note={slowNote}
                icon={<><circle cx="12" cy="13" r="8" /><path d="M12 9v4l2 2M10 2h4" /></>} />
              <Kpi label="Storage" color="#7c3aed" data={history} dataKey="sizeMB" value={size?.[0]} unit={size ? ` ${size[1]}` : ''} note={sizeScope}
                icon={<><ellipse cx="12" cy="5" rx="8" ry="3" /><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" /></>} />
              <Kpi label={engine === 'mongodb' ? 'Collections' : 'Tables'} color="#db2777" data={history} dataKey="totalTables" value={fmtNum(metrics?.totalTables ?? metrics?.totalCollections)} note={engine === 'oracle' ? 'In the current schema' : engine === 'mysql' ? 'Across all databases' : ' '}
                icon={<><rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M3 15h18M9 3v18" /></>} />
              <Kpi label="Cache hit rate" color="#0891b2" value={isNum(metrics?.cacheHitRate) ? Number(metrics.cacheHitRate).toFixed(1) : null} unit="%" percent={isNum(metrics?.cacheHitRate) ? Number(metrics.cacheHitRate) : null} note="Reads served from memory"
                icon={<><path d="M4 15a8 8 0 1116 0" /><path d="M12 15l4-4" /></>} />
            </section>

            {/* Trends */}
            <section className="cm-card">
              <div className="cm-card-head">
                <h2 className="cm-card-title">Trends</h2>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="cm-seg" role="group" aria-label="Time window">
                    {VIEWS.map((v) => (
                      <button key={v.id} type="button" className={viewId === v.id ? 'is-active' : ''} aria-pressed={viewId === v.id} onClick={() => setViewId(v.id)}>{v.label}</button>
                    ))}
                  </div>
                  {view.id === 'custom' && (
                    <span className="cm-dates">
                      <input type="date" aria-label="From date" value={customStart} max={customEnd || undefined} onChange={(e) => setCustomStart(e.target.value)} />
                      to
                      <input type="date" aria-label="To date" value={customEnd} min={customStart || undefined} onChange={(e) => setCustomEnd(e.target.value)} />
                    </span>
                  )}
                </div>
              </div>
              {view.id === 'custom' && !customReady ? (
                <p className="cm-empty">Pick both dates to see this window.</p>
              ) : (
                <div className="cm-charts">
                  <ChartCard title="Active connections" data={history} series={[{ key: 'activeConnections', name: 'Active', color: '#2563eb' }]} format={(v) => fmtNum(v)} empty={historyEmpty} />
                  <ChartCard title="Queries per second" data={history} series={[{ key: 'queriesPerSecond', name: 'Queries/s', color: '#059669' }]} format={(v) => fmtNum(v)} empty={historyEmpty} />
                  <ChartCard title="Slow queries" data={slowMeasured ? history : []} series={[{ key: 'slowQueries', name: 'Slow', color: '#e11d48' }]} format={(v) => fmtNum(v)} empty={slowMeasured ? historyEmpty : `Not measured for ${engineLabel}.`} />
                  <ChartCard title="Storage (MB)" data={history} series={[{ key: 'sizeMB', name: 'Size', color: '#7c3aed' }]} format={(v) => fmtSizeText(v)} empty={historyEmpty} />
                  <ChartCard title={engine === 'mongodb' ? 'Collections' : 'Tables'} data={history} series={[{ key: 'totalTables', name: engine === 'mongodb' ? 'Collections' : 'Tables', color: '#db2777' }]} format={(v) => fmtNum(v)} empty={historyEmpty} />
                  <ChartCard title="Network traffic, MB (total since start)" data={history} series={[{ key: 'sentMB', name: 'Sent', color: '#d97706' }, { key: 'receivedMB', name: 'Received', color: '#0891b2' }]} format={(v) => fmtSizeText(v)} empty={isNum(metrics?.bytesSent) || !metrics ? historyEmpty : `Not reported by ${engineLabel}.`} />
                </div>
              )}
            </section>

            {/* Tables and history */}
            <div className="cm-grid-2">
              <section className="cm-card">
                <div className="cm-card-head">
                  <h2 className="cm-card-title">{engine === 'mongodb' ? 'Largest collections' : 'Largest tables'}</h2>
                  <span className="cm-card-sub">By size</span>
                </div>
                {topTables.length === 0 ? (
                  <p className="cm-empty">{metrics ? 'No tables to show.' : 'Loading...'}</p>
                ) : (
                  <div className="cm-top">
                    {topTables.map((t) => (
                      <div key={t.table} className="cm-top-row">
                        <span className="cm-top-name" title={t.table}>{t.table}</span>
                        <span className="cm-top-size">{fmtSizeText(t.sizeMB) || '—'}</span>
                        <span className="cm-top-bar"><span style={{ width: `${tableMax > 0 ? Math.max(2, ((Number(t.sizeMB) || 0) / tableMax) * 100) : 0}%` }} /></span>
                        <span className="cm-top-rows">{fmtNum(t.rows) ?? '?'} {engine === 'mongodb' ? 'documents' : 'rows'}</span>
                      </div>
                    ))}
                  </div>
                )}
              </section>

              <section className="cm-card">
                <div className="cm-card-head">
                  <h2 className="cm-card-title">History</h2>
                  <span className="cm-card-sub">{windowLabel} · {history.length} {history.length === 1 ? 'point' : 'points'}</span>
                </div>
                {history.length === 0 ? (
                  <p className="cm-empty">{historyEmpty}</p>
                ) : (
                  <div className="cm-table-scroll">
                    <table className="cm-table">
                      <thead>
                        <tr><th>Time</th><th>Connections</th><th>Queries/s</th><th>Slow</th><th>Size</th><th>{engine === 'mongodb' ? 'Collections' : 'Tables'}</th></tr>
                      </thead>
                      <tbody>
                        {[...history].reverse().map((p, i) => (
                          <tr key={`${p.time}-${i}`}>
                            <td>{p.time}</td>
                            <td>{fmtNum(p.activeConnections) ?? '—'}</td>
                            <td>{fmtNum(p.queriesPerSecond) ?? '—'}</td>
                            <td>{fmtNum(p.slowQueries) ?? '—'}</td>
                            <td>{fmtSizeText(p.sizeMB) ?? '—'}</td>
                            <td>{fmtNum(p.totalTables) ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          </>
        )}

        {activeTab === 'alerts' && <AlertLogsList connectionId={id} />}
        {activeTab === 'settings' && canManageMonitoring && <AlertSettingsTab connectionId={id} />}
      </div>

      {toast && (
        <div className="cm-toast" role="alert">
          <Icon className="w-5 h-5 shrink-0"><path d="M12 8v5M12 16.5h.01M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" /></Icon>
          <div>
            <p><b>New {String(toast.severity || '').toLowerCase() || 'database'} alert</b></p>
            <p>{toast.message}</p>
            <button type="button" onClick={() => { setToast(null); setActiveTab('alerts'); }}>See alerts</button>
          </div>
        </div>
      )}
    </div>
  );
}
