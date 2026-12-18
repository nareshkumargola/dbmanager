import { useEffect, useState } from 'react';
import API from '../api/axios';

export default function SftpRestorePanel({ connectionId, database, onRestored }) {
  const [destinations, setDestinations] = useState([]);
  const [destinationId, setDestinationId] = useState('');
  const [backups, setBackups] = useState([]);
  const [fileName, setFileName] = useState('');
  const [loading, setLoading] = useState(true);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    API.get(`/sftp/destinations?connectionId=${encodeURIComponent(connectionId)}`)
      .then(response => {
        if (active) setDestinations((response.data.destinations || []).filter(item => item.isActive));
      })
      .catch(err => {
        if (active) setError(err.response?.data?.message || 'Could not load SFTP destinations.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [connectionId]);

  useEffect(() => {
    let active = true;
    if (!destinationId) return () => { active = false; };
    API.get(`/sftp/backups?connectionId=${encodeURIComponent(connectionId)}&destinationId=${encodeURIComponent(destinationId)}`)
      .then(response => {
        if (active) {
          const items = response.data.backups || [];
          setBackups(items);
          setFileName(items[0]?.name || '');
        }
      })
      .catch(err => {
        if (active) setError(err.response?.data?.message || 'Could not list SFTP backup files.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, [connectionId, destinationId]);

  const restore = async () => {
    if (!database || !destinationId || !fileName) return;
    const confirmed = window.confirm(
      `Restore "${fileName}" into "${database}"? Matching tables or collections may be replaced. This operation cannot be undone.`,
    );
    if (!confirmed) return;

    setRestoring(true);
    setError('');
    try {
      const response = await API.post('/backup/sftp-restore', {
        connectionId,
        destinationId,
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
    <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50/50 p-4 space-y-3">
      <div>
        <h3 className="text-sm font-bold text-gray-900">Restore from SFTP (Admin only)</h3>
        <p className="mt-1 text-xs text-gray-500">Choose a verified destination and backup file. The target database must be selected above.</p>
      </div>
      {error && <p className="rounded-md bg-red-50 p-2 text-xs text-red-700">{error}</p>}
      <div className="grid gap-2 sm:grid-cols-2">
        <select
          value={destinationId}
          onChange={event => {
            setDestinationId(event.target.value);
            setBackups([]);
            setFileName('');
            setLoading(Boolean(event.target.value));
            setError('');
          }}
          disabled={loading || !destinations.length}
          className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs"
        >
          <option value="">Select SFTP destination</option>
          {destinations.map(destination => (
            <option key={destination.id} value={destination.id}>{destination.name}</option>
          ))}
        </select>
        <select
          value={fileName}
          onChange={event => setFileName(event.target.value)}
          disabled={loading || !backups.length}
          className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs"
        >
          <option value="">{loading ? 'Loading backup files...' : 'Select backup file'}</option>
          {backups.map(backup => (
            <option key={backup.name} value={backup.name}>
              {backup.name} ({(backup.size / 1024 / 1024).toFixed(2)} MB)
            </option>
          ))}
        </select>
      </div>
      <button
        type="button"
        onClick={restore}
        disabled={restoring || !destinationId || !fileName || !database}
        className="w-full rounded-lg bg-amber-700 py-2.5 text-xs font-bold text-white disabled:opacity-50"
      >
        {restoring ? 'Downloading and restoring...' : 'Restore selected SFTP backup'}
      </button>
    </div>
  );
}
