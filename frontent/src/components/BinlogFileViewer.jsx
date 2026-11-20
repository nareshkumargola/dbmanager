import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import API from '../api/axios';
import { downloadCsv } from '../utils/adminHelpers';

// The database's own log file, record by record, as the engine's own tools show it:
// MySQL binlog (SHOW BINLOG EVENTS), PostgreSQL WAL (pg_waldump records), MongoDB oplog
// (db.oplog.rs.find()), Oracle redo log (LogMiner). The server sends the columns and the rows.

const BATCH = 2000;
const VIEW_PAGE = 500;
const MAX_LOADED = 200000;
const TYPE_COLORS = {
  // MySQL
  Query: '#0d9488', Rows_query: '#0d9488', Table_map: '#64748b', Write_rows: '#059669', Update_rows: '#2563eb', Delete_rows: '#e11d48',
  Partial_update_rows: '#2563eb', Xid: '#7c3aed', Gtid: '#d97706', Anonymous_Gtid: '#d97706', Gtid_log_event: '#d97706',
  Rotate: '#db2777', Format_desc: '#475569', Previous_gtids: '#475569', Stop: '#e11d48',
  // PostgreSQL resource managers
  Heap: '#059669', Heap2: '#0d9488', Btree: '#2563eb', Transaction: '#7c3aed', XLOG: '#475569', Standby: '#d97706', Storage: '#db2777', Database: '#db2777', CLOG: '#64748b', Hash: '#0284c7', Gin: '#0284c7', Gist: '#0284c7', SPGist: '#0284c7', BRIN: '#0284c7', Sequence: '#d97706', MultiXact: '#64748b', RelMap: '#64748b', Tablespace: '#db2777', LogicalMessage: '#0d9488', Generic: '#64748b',
  // MongoDB ops
  i: '#059669', u: '#2563eb', d: '#e11d48', c: '#7c3aed', n: '#94a3b8',
  // Oracle operations
  INSERT: '#059669', UPDATE: '#2563eb', DELETE: '#e11d48', DDL: '#7c3aed', START: '#d97706', COMMIT: '#7c3aed', ROLLBACK: '#e11d48', INTERNAL: '#94a3b8', SELECT_FOR_UPDATE: '#0284c7', UNSUPPORTED: '#94a3b8',
};
const MONGO_OPS = { i: 'insert', u: 'update', d: 'delete', c: 'command', n: 'no-op' };
const colorOf = (type) => TYPE_COLORS[type] || TYPE_COLORS[String(type).replace(/_v1$/, '')] || '#64748b';
const TAB_TITLES = { mysql: 'Binlog file', postgresql: 'WAL file', mongodb: 'Oplog', oracle: 'Redo log file' };

const formatBytes = (n) => {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(2)} GB`;
  if (v >= 1024 ** 2) return `${(v / 1024 ** 2).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${v} B`;
};
const fmt = (n) => Number(n || 0).toLocaleString('en-IN');
const cellText = (value, kind, full) => {
  if (value === null || value === undefined || value === '') return '';
  if (kind === 'json') return typeof value === 'string' ? value : JSON.stringify(value, null, full ? 2 : 0);
  if (kind === 'time') {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  }
  return String(value);
};

export { TAB_TITLES };

export default function BinlogFileViewer({ connectionId, engine }) {
  const [meta, setMeta] = useState(null);
  const [file, setFile] = useState('');
  const [startInput, setStartInput] = useState('');
  const [columns, setColumns] = useState([]);
  const [rows, setRows] = useState([]);
  const [next, setNext] = useState({ from: '', exclusive: false });
  const [atEnd, setAtEnd] = useState(false);
  const [openedFrom, setOpenedFrom] = useState('');
  const [loading, setLoading] = useState('');
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [search, setSearch] = useState('');
  const [viewPage, setViewPage] = useState(1);
  const [open, setOpen] = useState(() => new Set());
  const [tail, setTail] = useState(false);
  const cancelRef = useRef(false);

  const loadFiles = useCallback(async () => {
    try {
      const res = await API.get(`/connections/${connectionId}/binlog/files`);
      setMeta(res.data);
      setError('');
      return res.data;
    } catch (err) {
      setError(err.response?.data?.message || 'Could not list the log files.');
      return null;
    }
  }, [connectionId]);

  const fetchPage = useCallback(async (name, from, { exclusive = false, follow = false } = {}) => {
    const params = { file: name, from, limit: BATCH };
    if (exclusive) params.exclusive = '1';
    if (follow) params.follow = '1';
    const res = await API.get(`/connections/${connectionId}/binlog/raw`, { params });
    return res.data;
  }, [connectionId]);

  const applyPage = (page, append) => {
    if (page.columns) setColumns(page.columns);
    setRows((list) => (append ? [...list, ...page.rows].slice(-MAX_LOADED) : page.rows));
    setNext({ from: page.next, exclusive: Boolean(page.nextExclusive) });
    setAtEnd(page.atEnd);
  };

  // Open a file at a position (empty = its start), replacing what is loaded
  const openFile = useCallback(async (name, from = '', exclusive = false) => {
    if (!name) return;
    cancelRef.current = true;
    setTail(false);
    setLoading('open');
    setError('');
    try {
      const page = await fetchPage(name, from, { exclusive });
      setFile(name);
      setColumns(page.columns || []);
      setRows(page.rows);
      setNext({ from: page.next, exclusive: Boolean(page.nextExclusive) });
      setAtEnd(page.atEnd);
      setOpenedFrom(page.from || from);
      setStartInput(page.from || from || '');
      setViewPage(1);
      setOpen(new Set());
    } catch (err) {
      setFile(name);
      setError(err.response?.data?.message || 'Could not read the log file.');
    } finally {
      setLoading('');
    }
  }, [fetchPage]);

  // List the files, then open the one being written now
  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      const data = await loadFiles();
      if (cancelled || !data?.files?.length) return;
      const target = data.files.find((f) => f.current) || data.files[data.files.length - 1];
      if (!data.problem) openFile(target.name, target.start || '');
      else setFile(target.name);
    };
    const timer = setTimeout(run, 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [loadFiles, openFile]);

  const loadMore = async () => {
    setLoading('more');
    try {
      applyPage(await fetchPage(file, next.from, { exclusive: next.exclusive }), true);
    } catch (err) {
      setError(err.response?.data?.message || 'Could not read more of the file.');
    } finally {
      setLoading('');
    }
  };

  // Reads batch after batch until the end of the file
  const loadWholeFile = async () => {
    cancelRef.current = false;
    setLoading('all');
    let cursor = next;
    let total = rows.length;
    let done = atEnd;
    try {
      while (!done && !cancelRef.current && total < MAX_LOADED) {
        const page = await fetchPage(file, cursor.from, { exclusive: cursor.exclusive });
        setRows((list) => [...list, ...page.rows]);
        total += page.rows.length;
        cursor = { from: page.next, exclusive: Boolean(page.nextExclusive) };
        done = page.atEnd || page.rows.length === 0;
        setNext(cursor);
        setAtEnd(page.atEnd);
        setProgress(`Loaded ${fmt(total)} records · now at ${cursor.from}`);
      }
      if (total >= MAX_LOADED) setError(`Stopped at ${fmt(MAX_LOADED)} records to keep the browser fast. Use "${meta?.positionLabel || 'Start at'}" to read further.`);
    } catch (err) {
      setError(err.response?.data?.message || 'Could not read the whole file.');
    } finally {
      setLoading('');
      setProgress('');
    }
  };

  // Follow: start at the end of the log and add new records every 3 seconds
  const tailRef = useRef({ file, next });
  useEffect(() => { tailRef.current = { file, next }; }, [file, next]);
  useEffect(() => {
    if (!tail) return undefined;
    let busy = false;
    const timer = setInterval(async () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      try {
        const { file: name, next: cursor } = tailRef.current;
        const page = await fetchPage(name, cursor.from, { exclusive: cursor.exclusive, follow: true });
        if (page.rows.length) setRows((list) => [...list, ...page.rows].slice(-MAX_LOADED));
        if (page.nextFile) {
          // MySQL moved on to a new binlog file
          setFile(page.nextFile);
          setNext({ from: page.nextFileStart || '4', exclusive: false });
          loadFiles();
        } else {
          setNext({ from: page.next, exclusive: Boolean(page.nextExclusive) });
        }
      } catch {
        // try again on the next tick
      } finally {
        busy = false;
      }
    }, 3000);
    return () => clearInterval(timer);
  }, [tail, fetchPage, loadFiles]);

  const startTail = async () => {
    const data = await loadFiles();
    if (!data?.current) return;
    cancelRef.current = true;
    setFile(data.current.file);
    setRows([]);
    setOpenedFrom(data.current.position);
    setStartInput(data.current.position);
    setNext({ from: data.current.position, exclusive: Boolean(data.current.exclusive) });
    setAtEnd(true);
    setViewPage(1);
    if (!columns.length) {
      try {
        const page = await fetchPage(data.current.file, data.current.position, { exclusive: Boolean(data.current.exclusive), follow: true });
        setColumns(page.columns || []);
      } catch { /* columns come with the first new records */ }
    }
    setTail(true);
  };

  // Transactions get alternating shading: MySQL from one GTID event to the next, the others by transaction id
  const withGroups = useMemo(() => rows.reduce((list, r) => {
    const prev = list[list.length - 1];
    let group = prev ? prev.group : 0;
    if (engine === 'mysql') {
      if (/Gtid/.test(r.eventType) && r.eventType !== 'Previous_gtids') group += 1;
    } else if (!prev || String(r._txn || r._key) !== String(prev._txn || prev._key)) {
      group += 1;
    }
    list.push({ ...r, group });
    return list;
  }, []), [rows, engine]);
  const types = useMemo(() => {
    const counts = new Map();
    rows.forEach((r) => counts.set(r._type, (counts.get(r._type) || 0) + 1));
    return [...counts.entries()].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }, [rows]);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return withGroups.filter((r) => (!typeFilter || String(r._type) === typeFilter)
      && (!q || columns.some((c) => cellText(r[c.key], c.kind, false).toLowerCase().includes(q))));
  }, [withGroups, typeFilter, search, columns]);
  const viewPages = Math.max(1, Math.ceil(filtered.length / VIEW_PAGE));
  const page = Math.min(viewPage, viewPages);
  const newestOnly = tail && !search && !typeFilter;
  const shown = newestOnly ? filtered.slice(-VIEW_PAGE) : filtered.slice((page - 1) * VIEW_PAGE, page * VIEW_PAGE);

  const exportCsv = () => {
    downloadCsv(
      `${String(file || 'log').split(/[\\/]/).pop()}_from_${String(openedFrom || 'start').replace(/[^\w.-]+/g, '_')}.csv`,
      columns.map((c) => c.label),
      filtered.map((r) => columns.map((c) => cellText(r[c.key], c.kind, false))),
    );
  };

  const toggle = (key) => setOpen((set) => {
    const nextSet = new Set(set);
    if (nextSet.has(key)) nextSet.delete(key); else nextSet.add(key);
    return nextSet;
  });

  // The first long column takes the free width; later ones stay narrow
  const firstWide = columns.find((c) => c.kind === 'wide' || c.kind === 'json')?.key;
  const files = meta?.files || [];
  const selected = files.find((f) => f.name === file);
  const title = meta?.title || TAB_TITLES[engine] || 'Log file';
  const recordWord = engine === 'mongodb' ? 'entries' : engine === 'mysql' ? 'events' : 'records';

  return (
    <section className="cm-card bf-card">
      <div className="cm-card-head">
        <h2 className="cm-card-title">{title}</h2>
        <span className="cm-card-sub">{meta?.subtitle || 'Reading the log...'}</span>
      </div>

      {meta?.problem && (
        <div className="cl-issue is-warn bf-problem">
          <span className="cl-issue-icon" aria-hidden="true">!</span>
          <div className="cl-issue-body">
            <p className="cl-issue-title">The log cannot be read yet</p>
            <p className="cl-issue-text">{meta.problem}</p>
          </div>
        </div>
      )}

      <div className="bf-bar">
        <label className="bf-field">
          <span>File</span>
          <select value={file} onChange={(e) => { const f = files.find((x) => x.name === e.target.value); openFile(e.target.value, f?.start || ''); }} disabled={Boolean(loading) || !files.length}>
            {!files.length && <option value="">No log files</option>}
            {files.map((f) => <option key={f.name} value={f.name}>{f.label}</option>)}
          </select>
        </label>
        <form className="bf-field" onSubmit={(e) => { e.preventDefault(); openFile(file, startInput.trim()); }}>
          <span>{meta?.positionLabel || 'Start at'}</span>
          <div className="bf-inline">
            <input value={startInput} onChange={(e) => setStartInput(e.target.value)} placeholder={meta?.positionHint || ''} title={meta?.positionHint || ''} aria-label={meta?.positionLabel || 'Start at'} />
            <button type="submit" className="cm-btn" disabled={Boolean(loading) || !file}>Go</button>
          </div>
        </form>
        <div className="bf-actions">
          {loading === 'all' ? (
            <button type="button" className="cm-btn" onClick={() => { cancelRef.current = true; }}>Stop loading</button>
          ) : (
            <button type="button" className="cm-btn is-primary" onClick={loadWholeFile} disabled={Boolean(loading) || atEnd || tail || !file}>{engine === 'mongodb' ? 'Load whole oplog' : 'Load whole file'}</button>
          )}
          {meta?.canFollow && (tail ? (
            <button type="button" className="cl-live is-on" onClick={() => setTail(false)}><i />Following new {recordWord}</button>
          ) : (
            <button type="button" className="cm-btn" onClick={startTail} disabled={Boolean(loading) || Boolean(meta?.problem)} title={`Start at the end of the log and add new ${recordWord} as they are written`}>Follow live</button>
          ))}
          <button type="button" className="cm-btn" onClick={exportCsv} disabled={!filtered.length}>CSV</button>
        </div>
      </div>

      {file && (
        <div className="bf-meta">
          <span><b className="bf-file">{String(file).split(/[\\/]/).pop()}</b>{selected?.current ? ' · being written now' : ''}</span>
          {selected?.size ? <span>Size <b>{formatBytes(selected.size)}</b></span> : null}
          <span>Loaded <b>{fmt(rows.length)}</b> {recordWord}{openedFrom ? <> from <b>{openedFrom}</b></> : null}{rows.length ? <> to <b>{next.from}</b></> : null}</span>
          <span>{atEnd ? (tail ? `Waiting for new ${recordWord}` : 'End reached') : `More ${recordWord} after this`}</span>
        </div>
      )}
      {progress && <p className="bf-progress">{progress}</p>}
      {error && <div className="cm-alert">{error}</div>}

      <div className="bf-filters">
        <label className="cl-search">
          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
          <input type="search" value={search} onChange={(e) => { setSearch(e.target.value); setViewPage(1); }} placeholder={`Search the loaded ${recordWord}`} aria-label={`Search ${recordWord}`} />
        </label>
        <select className="cl-select" value={typeFilter} onChange={(e) => { setTypeFilter(e.target.value); setViewPage(1); }} aria-label="Type">
          <option value="">All types</option>
          {types.map(([t, n]) => <option key={t} value={t}>{engine === 'mongodb' && MONGO_OPS[t] ? `${t} (${MONGO_OPS[t]})` : t} · {fmt(n)}</option>)}
        </select>
        {(search || typeFilter) && <span className="cm-card-sub">{fmt(filtered.length)} of {fmt(rows.length)} match</span>}
      </div>

      {loading === 'open' && !rows.length ? (
        <p className="cm-empty">Reading {String(file || 'the log').split(/[\\/]/).pop()}...</p>
      ) : !shown.length ? (
        <p className="cm-empty">{rows.length ? `No loaded ${recordWord} match.` : tail ? `Waiting for new ${recordWord}...` : `No ${recordWord} in this part of the log.`}</p>
      ) : (
        <div className="cm-table-scroll bf-scroll">
          <table className="bf-table">
            <thead>
              <tr>{columns.map((c) => <th key={c.key} className={c.kind === 'num' ? 'bf-num' : ''}>{c.label}</th>)}</tr>
            </thead>
            <tbody>
              {shown.map((r) => {
                const isOpen = open.has(r._key);
                return (
                  <tr key={r._key} className={`${r.group % 2 ? 'is-alt' : ''} ${isOpen ? 'is-open' : ''}`} onClick={() => toggle(r._key)}>
                    {columns.map((c) => {
                      const text = cellText(r[c.key], c.kind, isOpen);
                      if (c.kind === 'badge') {
                        return <td key={c.key}><span className="bf-type" style={{ '--c': colorOf(r[c.key]) }} title={engine === 'mongodb' ? MONGO_OPS[r[c.key]] : undefined}>{text}</span></td>;
                      }
                      return (
                        <td key={c.key} className={c.kind === 'num' ? 'bf-num' : (c.kind === 'wide' || c.kind === 'json') ? (c.key === firstWide ? 'bf-info' : 'bf-info bf-info-side') : ''} title={!isOpen && (c.kind === 'wide' || c.kind === 'json') && text.length > 60 ? 'Click to show all of it' : undefined}>
                          {text}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="cl-pager">
        <span>
          {newestOnly ? `Showing the newest ${fmt(shown.length)} ${recordWord}` : `Showing ${fmt(filtered.length ? (page - 1) * VIEW_PAGE + 1 : 0)}–${fmt(Math.min(page * VIEW_PAGE, filtered.length))} of ${fmt(filtered.length)} loaded ${recordWord}`}
        </span>
        <div>
          {!newestOnly && (
            <>
              <button type="button" className="cm-btn" disabled={page <= 1} onClick={() => setViewPage(page - 1)}>Previous</button>
              <button type="button" className="cm-btn" disabled={page >= viewPages} onClick={() => setViewPage(page + 1)}>Next</button>
            </>
          )}
          {!atEnd && !tail && file && (
            <button type="button" className="cm-btn" onClick={loadMore} disabled={Boolean(loading)}>{loading === 'more' ? 'Reading...' : `Read next ${fmt(BATCH)} ${recordWord}`}</button>
          )}
        </div>
      </div>
    </section>
  );
}
