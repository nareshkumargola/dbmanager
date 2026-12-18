import { useState, useEffect } from 'react';
import API from '../api/axios';
import Navbar from '../components/Navbar';
import { useAuth } from '../context/AuthContext';

export default function Backup() {
  const { user } = useAuth();
  const [info, setInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [backupLoading, setBackupLoading] = useState(false);
  const [restoreLoading, setRestoreLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [selectedFile, setSelectedFile] = useState(null);

  useEffect(() => {
    if (user?.role !== 'admin') return undefined;
    let active = true;
    API.get('/backup/info')
      .then(res => { if (active) setInfo(res.data.info); })
      .catch(() => { if (active) setError('Failed to load backup information'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [user?.role]);

  const takeBackup = async () => {
    setBackupLoading(true);
    setError('');
    setSuccess('');
    try {
      const res = await API.get('/backup/download', {
        responseType: 'blob',
      });

      const url = window.URL.createObjectURL(new Blob([res.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `backup_${Date.now()}.sql`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);

      setSuccess('Backup downloaded successfully!');
    } catch {
      setError('Backup failed!');
    } finally {
      setBackupLoading(false);
    }
  };

  const handleFileSelect = (e) => {
    const file = e.target.files[0];
    if (file && file.name.endsWith('.sql')) {
      setSelectedFile(file);
      setError('');
    } else {
      setError('Please select only a .sql file!');
      setSelectedFile(null);
    }
  };

  const restoreBackup = async () => {
    if (!selectedFile) {
      setError('Please select a .sql file first!');
      return;
    }

    if (!window.confirm('Are you sure you want to restore the database? This might replace existing data!')) {
      return;
    }

    setRestoreLoading(true);
    setError('');
    setSuccess('');

    try {
      const formData = new FormData();
      formData.append('sqlFile', selectedFile);

      const res = await API.post('/backup/restore', formData);

      setSuccess(`Database restored successfully! Executed ${res.data.statements} statements.`);
      setSelectedFile(null);
      const infoRes = await API.get('/backup/info');
      setInfo(infoRes.data.info);
    } catch (err) {
      setError(err.response?.data?.error || 'Restore failed!');
    } finally {
      setRestoreLoading(false);
    }
  };

  if (user && user.role !== 'admin') {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-6">
        <div className="max-w-md rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-lg">
          <p className="mb-4 text-4xl">🚫</p>
          <h2 className="mb-2 text-lg font-bold text-gray-900">Admin access required</h2>
          <p className="text-sm text-gray-500">The application database backup and restore tools are restricted to admins.</p>
        </div>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <p className="text-gray-500 text-sm">Loading...</p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <Navbar backTo="/dashboard" backText="Dashboard" />

      <div className="max-w-2xl mx-auto px-6 py-8">
        <div className="mb-6">
          <h2 className="text-2xl font-semibold text-gray-900">
            Backup & Restore
          </h2>
          <p className="text-sm text-gray-500 mt-1">
            Backup or restore the application database
          </p>
        </div>

        {error && (
          <div className="mb-4 bg-red-50 border border-red-200 text-red-600 text-sm px-4 py-3 rounded-lg">
            ❌ {error}
          </div>
        )}

        {success && (
          <div className="mb-4 bg-green-50 border border-green-200 text-green-600 text-sm px-4 py-3 rounded-lg">
            ✅ {success}
          </div>
        )}

        {info && (
          <div className="bg-white rounded-xl border border-gray-200 p-6 mb-4">
            <h3 className="text-sm font-semibold text-gray-900 mb-4">
              Database Info
            </h3>
            <div className="space-y-3">
              {[
                { label: 'Database', value: info.database },
                { label: 'Total Tables', value: info.totalTables },
                { label: 'Size', value: `${info.sizeInMB} MB` },
                { label: 'Last Checked', value: new Date(info.backupTime).toLocaleString('en-IN') },
              ].map((item, i) => (
                <div key={i} className="flex justify-between py-2 border-b border-gray-50 last:border-0">
                  <span className="text-sm text-gray-500">{item.label}</span>
                  <span className="text-sm font-medium text-gray-900">{item.value}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="bg-white rounded-xl border border-gray-200 p-6 mb-4">
          <h3 className="text-sm font-semibold text-gray-900 mb-2">
            Take Backup
          </h3>
          <p className="text-sm text-gray-500 mb-4">
            Download the entire database structure and data as a .sql file
          </p>
          <button
            onClick={takeBackup}
            disabled={backupLoading}
            className="w-full py-2.5 bg-gray-900 text-white text-sm rounded-lg hover:bg-gray-700 transition disabled:opacity-60"
          >
            {backupLoading ? 'Creating Backup...' : ' ⬇ Download Backup'}
          </button>
        </div>

        <div className="bg-white rounded-xl border border-gray-200 p-6">
          <h3 className="text-sm font-semibold text-gray-900 mb-2">
            Restore Backup
          </h3>
          <p className="text-sm text-gray-500 mb-4">
            Upload a .sql backup file to reconstruct and restore the database
          </p>

          <div
            className="border-2 border-dashed border-gray-200 rounded-lg p-6 text-center mb-4 cursor-pointer hover:border-gray-400 transition"
            onClick={() => document.getElementById('sqlFile').click()}
          >
            {selectedFile ? (
              <div>
                <p className="text-sm font-medium text-gray-900">
                  {selectedFile.name}
                </p>
                <p className="text-xs text-gray-400 mt-1">
                  {(selectedFile.size / 1024).toFixed(2)} KB
                </p>
              </div>
            ) : (
              <div>
                <p className="text-sm text-gray-400">
                  Click here to select a .sql file
                </p>
                <p className="text-xs text-gray-300 mt-1">
                  Max 50MB
                </p>
              </div>
            )}
          </div>

          <input
            id="sqlFile"
            type="file"
            accept=".sql"
            onChange={handleFileSelect}
            className="hidden"
          />

          <button
            onClick={restoreBackup}
            disabled={restoreLoading || !selectedFile}
            className="w-full py-2.5 border border-red-200 text-red-500 text-sm rounded-lg hover:bg-red-50 transition disabled:opacity-60"
          >
            {restoreLoading ? 'Restoring Database...' : '⬆ Restore Database'}
          </button>
        </div>
      </div>
    </div>
  );
}