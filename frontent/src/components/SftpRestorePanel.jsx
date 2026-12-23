import { useEffect, useState } from 'react';
import API from '../api/axios';

export default function SftpRestorePanel({ connectionId, sftpConnectionId, database, onRestored }) {
  const [backups, setBackups] = useState([]);
  const [fileName, setFileName] = useState('');
  const [loadedKey, setLoadedKey] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');
  const key = `${connectionId}:${sftpConnectionId}`;
  const loading = Boolean(connectionId && sftpConnectionId && loadedKey !== key);

  useEffect(() => {
    if (!connectionId || !sftpConnectionId) return undefined;
    let active = true;
    API.get('/sftp/backups', { params: { connectionId, sftpConnectionId } })
      .then(response => {
        if (!active) return;
        const items = response.data.backups || [];
        setBackups(items);
        setFileName(items[0]?.name || '');
        setError('');
        setLoadedKey(key);
      })
      .catch(err => {
        if (!active) return;
        setError(err.response?.data?.message || 'Could not load verified SFTP backups.');
        setLoadedKey(key);
      });
    return () => { active = false; };
  }, [connectionId, sftpConnectionId, key]);

  const restore = async () => {
    if (!database || !connectionId || !sftpConnectionId || !fileName) return;
    const confirmed = window.confirm(
      `Restore "${fileName}" into "${database}"? Matching tables or collections may be replaced. This operation cannot be undone.`,
    );
    if (!confirmed) return;

    setRestoring(true);
    setError('');
    try {
      const response = await API.post('/backup/sftp-restore', {
        connectionId,
        sftpConnectionId,
        fileName,
        database,
      });
      onRestored(response.data.message || 'SFTP restore completed.');
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.error || 'SFTP restore failed.');
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50/50 p-4 space-y-3">
      <div>
        <h3 className="text-sm font-bold text-slate-900">Restore verified database backup</h3>
        <p className="mt-1 text-xs text-slate-500">Only backups uploaded and verified by this application can be restored.</p>
      </div>
      {error && <p className="rounded-md bg-red-50 p-2 text-xs text-red-700">{error}</p>}
      <div className="grid gap-2 sm:grid-cols-[1fr_auto]">
        <select
          value={fileName}
          onChange={event => setFileName(event.target.value)}
          disabled={loading || !backups.length}
          className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs"
        >
          <option value="">{loading ? 'Loading verified backups...' : 'Select backup file'}</option>
          {backups.map(backup => (
            <option key={backup.name} value={backup.name}>
              {backup.name} ({(backup.size / 1024 / 1024).toFixed(2)} MB)
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={restore}
          disabled={restoring || !fileName || !database}
          className="rounded-lg bg-amber-700 px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
        >
          {restoring ? 'Restoring…' : 'Restore selected backup'}
        </button>
      </div>
      {!loading && !error && !backups.length && <p className="text-xs text-slate-500">No verified database backups found on this SFTP connection.</p>}
    </div>
  );
}
