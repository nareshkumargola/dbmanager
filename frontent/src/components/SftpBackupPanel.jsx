import { useEffect, useMemo, useState } from 'react';
import API from '../api/axios';

const emptyForm = {
  name: '',
  host: '',
  port: '22',
  username: '',
  authType: 'privateKey',
  password: '',
  privateKey: '',
  passphrase: '',
  hostKeySha256: '',
  remoteDirectory: '/backups',
};

const getErrorMessage = (err, fallback) => err.response?.data?.message || fallback;

export default function SftpBackupPanel({
  connectionId,
  isAdmin,
  selectedDestinationId,
  onDestinationChange,
  refreshToken,
}) {
  const [destinations, setDestinations] = useState([]);
  const [transfers, setTransfers] = useState([]);
  const [showManager, setShowManager] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [form, setForm] = useState(emptyForm);
  const [testedForm, setTestedForm] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadedConnectionId, setLoadedConnectionId] = useState('');
  const [refreshCount, setRefreshCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const formSignature = useMemo(() => JSON.stringify(form), [form]);
  const activeDestinations = destinations.filter(destination => destination.isActive);

  useEffect(() => {
    let active = true;
    Promise.all([
      API.get(`/sftp/destinations?connectionId=${encodeURIComponent(connectionId)}`),
      API.get(`/sftp/transfers?connectionId=${encodeURIComponent(connectionId)}`),
    ])
      .then(([destinationResponse, transferResponse]) => {
        if (!active) return;
        setDestinations(destinationResponse.data.destinations || []);
        setTransfers(transferResponse.data.transfers || []);
        setError('');
      })
      .catch(err => {
        if (active) setError(getErrorMessage(err, 'Could not load SFTP settings.'));
      })
      .finally(() => {
        if (active) {
          setLoadedConnectionId(connectionId);
          setLoading(false);
        }
      });
    return () => { active = false; };
  }, [connectionId, refreshToken, refreshCount]);

  useEffect(() => {
    if (loadedConnectionId !== connectionId) return;
    if (selectedDestinationId && !destinations.some(item => item.id === selectedDestinationId && item.isActive)) {
      onDestinationChange('');
    }
  }, [connectionId, destinations, loadedConnectionId, selectedDestinationId, onDestinationChange]);

  const updateForm = (field, value) => {
    setForm(current => ({ ...current, [field]: value }));
    setTestedForm('');
    setError('');
    setMessage('');
  };

  const payload = () => ({
    ...form,
    connectionId,
    port: Number(form.port),
  });

  const testConnection = async () => {
    setTesting(true);
    setError('');
    setMessage('');
    try {
      await API.post('/sftp/destinations/test', payload());
      setTestedForm(formSignature);
      setMessage('Connection and SSH host-key verification succeeded.');
    } catch (err) {
      setTestedForm('');
      setError(getErrorMessage(err, 'SFTP connection test failed.'));
    } finally {
      setTesting(false);
    }
  };

  const saveDestination = async (event) => {
    event.preventDefault();
    if (!editingId && testedForm !== formSignature) {
      setError('Test this exact configuration successfully before saving it.');
      return;
    }
    setSaving(true);
    setError('');
    setMessage('');
    try {
      if (editingId) {
        await API.put(`/sftp/destinations/${editingId}`, payload());
        setMessage('SFTP destination updated and verified.');
      } else {
        await API.post('/sftp/destinations', payload());
        setMessage('SFTP destination saved.');
      }
      setForm(emptyForm);
      setEditingId('');
      setTestedForm('');
      setLoading(true);
      setRefreshCount(value => value + 1);
    } catch (err) {
      setError(getErrorMessage(err, 'Could not save SFTP destination.'));
    } finally {
      setSaving(false);
    }
  };

  const editDestination = (destination) => {
    setEditingId(destination.id);
    setTestedForm('');
    setForm({
      ...emptyForm,
      name: destination.name,
      host: destination.host,
      port: String(destination.port),
      username: destination.username,
      authType: destination.authType,
      hostKeySha256: `SHA256:${destination.hostKeySha256}`,
      remoteDirectory: destination.remoteDirectory,
    });
    setError('');
    setMessage('Leave the credential blank to keep the saved secret unchanged.');
  };

  const toggleDestination = async (destination) => {
    setError('');
    setMessage('');
    try {
      await API.patch(`/sftp/destinations/${destination.id}/status`, {
        isActive: !destination.isActive,
      });
      setLoading(true);
      setRefreshCount(value => value + 1);
      if (destination.isActive && selectedDestinationId === destination.id) {
        onDestinationChange('');
      }
    } catch (err) {
      setError(getErrorMessage(err, 'Could not change destination status.'));
    }
  };

  const resetForm = () => {
    setForm(emptyForm);
    setEditingId('');
    setTestedForm('');
    setError('');
    setMessage('');
  };

  if (loading || loadedConnectionId !== connectionId) {
    return <div className="text-xs text-gray-500 py-2">Loading SFTP destinations...</div>;
  }

  return (
    <section className="rounded-xl border border-cyan-100 bg-cyan-50/40 p-4 space-y-3">
      <div>
        <h3 className="text-sm font-bold text-gray-900">SFTP backup destination</h3>
        <p className="text-xs text-gray-500 mt-1">
          Select a destination for future exports from Backup &amp; Restore. The backup still downloads locally and is also uploaded to the approved SFTP folder.
        </p>
      </div>

      <div className="flex flex-col sm:flex-row gap-2">
        <select
          value={selectedDestinationId}
          onChange={event => onDestinationChange(event.target.value)}
          className="flex-1 rounded-lg border border-gray-200 bg-white px-3 py-2 text-xs"
        >
          <option value="">Download only — do not upload to SFTP</option>
          {activeDestinations.map(destination => (
            <option key={destination.id} value={destination.id}>{destination.name}</option>
          ))}
        </select>
        {isAdmin && (
          <button
            type="button"
            onClick={() => setShowManager(open => !open)}
            className="rounded-lg border border-cyan-200 bg-white px-3 py-2 text-xs font-bold text-cyan-800"
          >
            {showManager ? 'Close SFTP settings' : 'Manage destinations'}
          </button>
        )}
      </div>

      {!activeDestinations.length && (
        <p className="text-xs text-amber-700">
          No active SFTP destination is configured for this connection.
          {isAdmin ? ' Add one below to enable secure backup upload.' : ''}
        </p>
      )}

      {error && <p className="rounded-md bg-red-50 p-2 text-xs text-red-700">{error}</p>}
      {message && <p className="rounded-md bg-green-50 p-2 text-xs text-green-700">{message}</p>}

      {showManager && isAdmin && (
        <div className="border-t border-cyan-100 pt-4 space-y-4">
          <form onSubmit={saveDestination} className="grid gap-3 md:grid-cols-2">
            <label className="text-xs font-semibold text-gray-700">
              Destination name
              <input required maxLength={80} value={form.name} onChange={event => updateForm('name', event.target.value)} className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-normal" />
            </label>
            <label className="text-xs font-semibold text-gray-700">
              Host
              <input required value={form.host} onChange={event => updateForm('host', event.target.value)} placeholder="sftp.example.com" className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-normal" />
            </label>
            <label className="text-xs font-semibold text-gray-700">
              Port
              <input required type="number" min="1" max="65535" value={form.port} onChange={event => updateForm('port', event.target.value)} className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-normal" />
            </label>
            <label className="text-xs font-semibold text-gray-700">
              Username
              <input required value={form.username} onChange={event => updateForm('username', event.target.value)} className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-normal" />
            </label>
            <label className="text-xs font-semibold text-gray-700">
              Authentication
              <select value={form.authType} onChange={event => updateForm('authType', event.target.value)} className="mt-1 w-full rounded-md border border-gray-200 bg-white px-2.5 py-2 font-normal">
                <option value="privateKey">SSH private key (recommended)</option>
                <option value="password">Password</option>
              </select>
            </label>
            {form.authType === 'password' ? (
              <label className="text-xs font-semibold text-gray-700">
                {editingId ? 'New password (optional)' : 'Password'}
                <input required={!editingId} type="password" autoComplete="new-password" value={form.password} onChange={event => updateForm('password', event.target.value)} className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-normal" />
              </label>
            ) : (
              <>
                <label className="text-xs font-semibold text-gray-700 md:col-span-2">
                  {editingId ? 'New SSH private key (optional)' : 'SSH private key'}
                  <textarea required={!editingId} rows="4" autoComplete="off" value={form.privateKey} onChange={event => updateForm('privateKey', event.target.value)} placeholder="-----BEGIN OPENSSH PRIVATE KEY-----" className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-mono text-[11px] font-normal" />
                </label>
                <label className="text-xs font-semibold text-gray-700">
                  Private-key passphrase (if encrypted)
                  <input type="password" autoComplete="new-password" value={form.passphrase} onChange={event => updateForm('passphrase', event.target.value)} className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-normal" />
                </label>
              </>
            )}
            <label className="text-xs font-semibold text-gray-700 md:col-span-2">
              Verified server SHA-256 host-key fingerprint
              <input required value={form.hostKeySha256} onChange={event => updateForm('hostKeySha256', event.target.value)} placeholder="SHA256:..." className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-mono text-[11px] font-normal" />
              <span className="mt-1 block font-normal text-gray-500">Get this fingerprint from your SFTP administrator through a trusted channel. The app rejects mismatched server keys.</span>
            </label>
            <label className="text-xs font-semibold text-gray-700 md:col-span-2">
              Remote backup folder
              <input required value={form.remoteDirectory} onChange={event => updateForm('remoteDirectory', event.target.value)} placeholder="/backups/dbmanager" className="mt-1 w-full rounded-md border border-gray-200 px-2.5 py-2 font-mono font-normal" />
            </label>
            <div className="flex flex-wrap gap-2 md:col-span-2">
              <button type="button" disabled={testing || saving || !!editingId} onClick={testConnection} className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs font-bold disabled:opacity-50">
                {testing ? 'Testing...' : editingId ? 'Changes tested on save' : 'Test connection'}
              </button>
              <button type="submit" disabled={saving || testing || (!editingId && testedForm !== formSignature)} className="rounded-lg bg-cyan-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50">
                {saving ? 'Saving...' : editingId ? 'Save verified changes' : 'Save destination'}
              </button>
              {editingId && <button type="button" onClick={resetForm} className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs font-bold">Cancel edit</button>}
            </div>
          </form>

          <div className="space-y-2">
            {destinations.map(destination => (
              <div key={destination.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-200 bg-white p-3">
                <div className="min-w-0">
                  <p className="text-xs font-bold text-gray-800">{destination.name} {!destination.isActive && <span className="text-amber-600">(disabled)</span>}</p>
                  <p className="truncate text-[11px] text-gray-500">{destination.username}@{destination.host}:{destination.port} · {destination.remoteDirectory}</p>
                </div>
                <div className="flex gap-2">
                  <button type="button" onClick={() => editDestination(destination)} className="rounded-md border border-gray-200 px-2.5 py-1.5 text-[11px] font-semibold">Edit</button>
                  <button type="button" onClick={() => toggleDestination(destination)} className="rounded-md border border-gray-200 px-2.5 py-1.5 text-[11px] font-semibold">
                    {destination.isActive ? 'Disable' : 'Enable'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {!!transfers.length && (
        <div className="border-t border-cyan-100 pt-3">
          <h4 className="mb-2 text-xs font-bold text-gray-800">Recent SFTP activity</h4>
          <div className="max-h-40 space-y-1 overflow-y-auto">
            {transfers.slice(0, 10).map(transfer => (
              <div key={transfer._id} className="flex flex-wrap justify-between gap-1 text-[11px]">
                <span className="truncate text-gray-600">{transfer.operation === 'upload' ? 'Upload' : 'Restore'} · {transfer.destinationName} · {transfer.fileName}</span>
                <span className={transfer.status === 'success' ? 'font-semibold text-green-700' : transfer.status === 'failed' ? 'font-semibold text-red-700' : 'text-amber-700'}>
                  {transfer.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
