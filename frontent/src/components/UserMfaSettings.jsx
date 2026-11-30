import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import API from '../api/axios';
import BackupCodes from './BackupCodes';

// Admin card in Settings: every user's MFA with an on/off switch, a name search and pages.
// Off: the user signs in with only their password.
// On: the user must scan a QR code and set MFA up at their next sign-in ("Pending" until then).
// New codes: old backup codes are stored scrambled and can never be shown again, so an admin
// can make a fresh set for someone who never saved theirs. They are shown here only once.

const STATUS = {
  on: { label: 'On', className: 'is-on', title: 'Set up and in use' },
  pending: { label: 'Pending', className: 'is-pending', title: 'Will set up MFA at the next sign-in' },
  off: { label: 'Off', className: 'is-off', title: 'Signs in with password only' },
};
const PAGE_SIZES = [10, 25, 50];
const statusOf = (u) => (u.mfa?.enabled ? 'on' : u.mfa?.optedOut ? 'off' : 'pending');
const initials = (name) => (name || '?').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

// First, last and the pages around the current one; gaps become "…"
const pageItems = (page, pageCount) => {
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, i) => i + 1);
  const items = [1];
  const start = Math.max(2, page - 1);
  const end = Math.min(pageCount - 1, page + 1);
  if (start > 2) items.push('gap-start');
  for (let n = start; n <= end; n += 1) items.push(n);
  if (end < pageCount - 1) items.push('gap-end');
  items.push(pageCount);
  return items;
};

export default function UserMfaSettings({ currentUserId }) {
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [busyId, setBusyId] = useState('');
  // New backup codes: the user they are for, the admin's password, and the codes once made
  const [codesFor, setCodesFor] = useState(null);
  const [password, setPassword] = useState('');
  const [codesError, setCodesError] = useState('');
  const [codesBusy, setCodesBusy] = useState(false);
  const [newCodes, setNewCodes] = useState([]);
  const codesBox = useRef(null);

  const load = useCallback(async () => {
    try {
      const res = await API.get('/users');
      setUsers(res.data.users || []);
      setError('');
    } catch (err) {
      setError(err.response?.data?.message || 'Could not load the users.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(load, 0);
    return () => clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    if (codesFor) codesBox.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [codesFor]);

  const counts = useMemo(() => users.reduce((acc, u) => ({ ...acc, [statusOf(u)]: (acc[statusOf(u)] || 0) + 1 }), {}), [users]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return users.filter((u) => (filter === 'all' || statusOf(u) === filter)
      && (!q || `${u.name || ''} ${u.email || ''}`.toLowerCase().includes(q)));
  }, [users, search, filter]);

  const pageCount = Math.max(1, Math.ceil(shown.length / pageSize));
  const currentPage = Math.min(page, pageCount);
  const firstIndex = (currentPage - 1) * pageSize;
  const pageRows = shown.slice(firstIndex, firstIndex + pageSize);

  const changeSearch = (value) => { setSearch(value); setPage(1); };
  const changeFilter = (value) => { setFilter(value); setPage(1); };
  const changePageSize = (value) => { setPageSize(value); setPage(1); };

  const closeCodes = () => {
    setCodesFor(null);
    setPassword('');
    setCodesError('');
    setNewCodes([]);
  };

  const openCodes = (u) => {
    closeCodes();
    setCodesFor(u);
    setMessage('');
  };

  const toggle = async (u) => {
    const turnOn = statusOf(u) === 'off';
    const question = turnOn
      ? `Turn on MFA for ${u.name}? At their next sign-in they must scan a QR code with an authenticator app before they get in.`
      : `Turn off MFA for ${u.name}? They will sign in with only their password, and their authenticator and backup codes stop working.`;
    if (!window.confirm(question)) return;
    setBusyId(u._id);
    setMessage('');
    try {
      const res = await API.put(`/users/${u._id}/mfa`, { enabled: turnOn });
      setMessage(res.data?.message || 'Saved.');
      // Show the new state at once, then read it back from the server
      setUsers((list) => list.map((x) => (x._id === u._id ? { ...x, mfa: turnOn ? { enabled: false, optedOut: false } : { enabled: false, optedOut: true } } : x)));
      if (codesFor?._id === u._id) closeCodes();
      load();
    } catch (err) {
      setError(err.response?.data?.message || 'Could not change MFA.');
    } finally {
      setBusyId('');
    }
  };

  const makeCodes = async (event) => {
    event.preventDefault();
    setCodesBusy(true);
    setCodesError('');
    try {
      const res = await API.post(`/users/${codesFor._id}/mfa/backup-codes`, { password });
      setPassword('');
      setNewCodes(res.data.backupCodes || []);
      load();
    } catch (err) {
      setCodesError(err.response?.data?.message || 'Could not create backup codes.');
    } finally {
      setCodesBusy(false);
    }
  };

  const finishCodes = () => {
    setMessage(`New backup codes were made for ${codesFor.name}. Their old codes no longer work.`);
    closeCodes();
  };

  return (
    <div className="pf-card p-5 sm:p-6 pf-umfa">
      <div className="pf-umfa-head">
        <div>
          <h3 className="pf-card-title">Users' MFA</h3>
          <p className="pf-card-sub">Turn two-step sign-in on or off for each person, or make new backup codes for someone who lost theirs.</p>
        </div>
        <div className="pf-umfa-counts" aria-label="MFA totals">
          <span className="is-on">{counts.on || 0} on</span>
          <span className="is-pending">{counts.pending || 0} pending</span>
          <span className="is-off">{counts.off || 0} off</span>
        </div>
      </div>

      <div className="pf-umfa-tools">
        <label className="pf-umfa-search">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg>
          <input type="search" value={search} onChange={(e) => changeSearch(e.target.value)} placeholder="Search by name or email" aria-label="Search users by name or email" />
        </label>
        <div className="pf-umfa-filter" role="group" aria-label="Show">
          {[['all', 'All'], ['on', 'On'], ['pending', 'Pending'], ['off', 'Off']].map(([key, label]) => (
            <button key={key} type="button" className={filter === key ? 'is-active' : ''} aria-pressed={filter === key} onClick={() => changeFilter(key)}>{label}</button>
          ))}
        </div>
      </div>

      {message && <div className="pf-alert is-success mb-3">{message}</div>}
      {error && <div className="pf-alert is-error mb-3">{error}</div>}

      {codesFor && (
        <div className="pf-umfa-codes" ref={codesBox}>
          <div className="pf-umfa-codes-head">
            <span className="pf-umfa-avatar" aria-hidden="true">{initials(codesFor.name)}</span>
            <div className="min-w-0">
              <strong>New backup codes for {codesFor.name}</strong>
              <span>{codesFor.email}</span>
            </div>
          </div>
          {newCodes.length ? (
            <>
              <p className="pf-umfa-codes-note">Give these to {codesFor.name} in a safe way. Each code signs in once. They are shown only now; nobody can see them again later.</p>
              <BackupCodes codes={newCodes} onDone={finishCodes} confirmLabel={`I have saved these codes or given them to ${codesFor.name}`} />
            </>
          ) : (
            <form onSubmit={makeCodes}>
              <p className="pf-umfa-codes-note">
                Their old backup codes cannot be shown to anyone, because they are stored scrambled.
                This makes 10 new codes and the old ones stop working. Their authenticator app keeps working.
              </p>
              <label className="pf-label" htmlFor="pf-umfa-password">Your password</label>
              <input id="pf-umfa-password" type="password" className="pf-input" value={password} autoComplete="current-password"
                onChange={(e) => setPassword(e.target.value)} required />
              {codesError && <div className="pf-alert is-error mt-3" role="alert">{codesError}</div>}
              <div className="mt-4 flex flex-wrap gap-2">
                <button type="submit" className="pf-btn" disabled={codesBusy || !password}>{codesBusy ? 'Checking...' : 'Create new codes'}</button>
                <button type="button" className="pf-btn-outline" onClick={closeCodes}>Cancel</button>
              </div>
            </form>
          )}
        </div>
      )}

      {loading ? (
        <p className="pf-umfa-empty">Loading users...</p>
      ) : shown.length === 0 ? (
        <p className="pf-umfa-empty">{users.length ? 'No user matches.' : 'No users yet.'}</p>
      ) : (
        <>
          <ul className="pf-umfa-list">
            {pageRows.map((u) => {
              const status = statusOf(u);
              const isSelf = String(u._id) === String(currentUserId);
              const left = u.mfa?.backupCodesLeft;
              return (
                <li key={u._id} className={`pf-umfa-row ${codesFor?._id === u._id ? 'is-selected' : ''}`}>
                  <span className="pf-umfa-avatar" aria-hidden="true">{initials(u.name)}</span>
                  <span className="pf-umfa-who">
                    <span className="pf-umfa-name">{u.name}{isSelf && <em> (you)</em>}</span>
                    <span className="pf-umfa-email">{u.email}</span>
                  </span>
                  {status === 'on' && typeof left === 'number' && (
                    <span className={`pf-umfa-left ${left <= 2 ? 'is-low' : ''}`} title="Backup codes this person has not used yet">
                      {left} {left === 1 ? 'code' : 'codes'} left
                    </span>
                  )}
                  <span className={`pf-umfa-tag ${STATUS[status].className}`} title={STATUS[status].title}>{STATUS[status].label}</span>
                  {isSelf ? (
                    <span className="pf-umfa-note">Use the card above</span>
                  ) : (
                    <>
                      {status === 'on' && (
                        <button type="button" className="pf-umfa-codes-btn" onClick={() => openCodes(u)}
                          title="Make new backup codes for this person" aria-label={`New backup codes for ${u.name}`}>
                          <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
                          <span>New codes</span>
                        </button>
                      )}
                      <button
                        type="button"
                        role="switch"
                        aria-checked={status !== 'off'}
                        aria-label={`MFA for ${u.name}`}
                        title={status === 'off' ? 'Turn on: required at their next sign-in' : 'Turn off: password only'}
                        className={`pf-umfa-switch ${status !== 'off' ? 'is-on' : ''}`}
                        disabled={busyId === u._id}
                        onClick={() => toggle(u)}
                      />
                    </>
                  )}
                </li>
              );
            })}
          </ul>

          <div className="pf-umfa-pager">
            <span className="pf-umfa-pager-info">Showing {firstIndex + 1} to {firstIndex + pageRows.length} of {shown.length} users</span>
            <label className="pf-umfa-pager-size">
              <span>Rows per page</span>
              <select value={pageSize} onChange={(e) => changePageSize(Number(e.target.value))} aria-label="Rows per page">
                {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <nav aria-label="User pages">
              <button type="button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)} aria-label="Previous page">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6" /></svg>
              </button>
              {pageItems(currentPage, pageCount).map((item) => (typeof item === 'number' ? (
                <button key={item} type="button" className={item === currentPage ? 'is-active' : ''}
                  aria-current={item === currentPage ? 'page' : undefined} onClick={() => setPage(item)}>{item}</button>
              ) : (
                <span key={item} className="pf-umfa-pager-gap" aria-hidden="true">…</span>
              )))}
              <button type="button" disabled={currentPage === pageCount} onClick={() => setPage(currentPage + 1)} aria-label="Next page">
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
              </button>
            </nav>
          </div>
        </>
      )}
    </div>
  );
}
