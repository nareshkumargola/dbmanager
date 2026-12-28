import { Fragment, useEffect, useMemo, useState } from 'react';
import API from '../api/axios';
import Navbar from '../components/Navbar';
import SftpRestorePanel from '../components/SftpRestorePanel';
import { useAuth } from '../context/AuthContext';
import './SftpManage.css';

const EMPTY_FORM = {
  name: '',
  description: '',
  host: '',
  port: '22',
  username: '',
  authType: 'privateKey',
  password: '',
  privateKey: '',
  passphrase: '',
  hostKeySha256: '',
  remoteDirectory: '/backups',
  databaseConnectionIds: [],
};

const EMPTY_SCHEDULE_FORM = {
  name: '',
  connectionId: '',
  databaseName: '',
  sftpConnectionId: '',
  frequency: 'daily',
  dayOfWeek: '1',
  dayOfMonth: '1',
  time: '02:00',
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  notifyOnCompletion: true,
};

const formatDate = (value) => value
  ? new Date(value).toLocaleString()
  : 'Never';

const formatBytes = (value) => {
  const bytes = Number(value) || 0;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
};

const formatDuration = (value) => {
  const milliseconds = Number(value);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '?';
  if (milliseconds < 1000) return `${milliseconds} ms`;
  return `${(milliseconds / 1000).toFixed(1)} s`;
};

const childPath = (parent, name) => `${parent.replace(/\/$/, '')}/${name}`;

const csvCell = (value) => {
  const text = String(value ?? '');
  const safeText = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${safeText.replace(/"/g, '""')}"`;
};

const connectionPayload = (form) => ({
  ...form,
  port: Number(form.port),
  databaseConnectionIds: [...form.databaseConnectionIds],
});

export default function SftpManage() {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [connections, setConnections] = useState([]);
  const [databaseConnections, setDatabaseConnections] = useState([]);
  const [selectedConnectionId, setSelectedConnectionId] = useState('');
  const [currentPath, setCurrentPath] = useState('');
  const [entries, setEntries] = useState([]);
  const [transfers, setTransfers] = useState([]);
  const [loadingConnections, setLoadingConnections] = useState(true);
  const [loadedDirectoryKey, setLoadedDirectoryKey] = useState('');
  const [transfersConnectionId, setTransfersConnectionId] = useState('');
  const [fileRefresh, setFileRefresh] = useState(0);
  const [transferRefresh, setTransferRefresh] = useState(0);
  const [filesError, setFilesError] = useState('');
  const [filesMessage, setFilesMessage] = useState('');
  const [transferError, setTransferError] = useState('');
  const [transferSearch, setTransferSearch] = useState('');
  const [transferFilter, setTransferFilter] = useState('all');
  const [transferStatusFilter, setTransferStatusFilter] = useState('all');
  const [fileSearch, setFileSearch] = useState('');
  const [connectionSearch, setConnectionSearch] = useState('');
  const [selectedPaths, setSelectedPaths] = useState([]);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [formMessage, setFormMessage] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState('');
  const [form, setForm] = useState(EMPTY_FORM);
  const [privateKeyFileName, setPrivateKeyFileName] = useState('');
  const [testedSignature, setTestedSignature] = useState('');
  const [testingId, setTestingId] = useState('');
  const [backupDatabaseId, setBackupDatabaseId] = useState('');
  const [backupSftpId, setBackupSftpId] = useState('');
  const [restoreConnectionId, setRestoreConnectionId] = useState('');
  const [restoreDatabases, setRestoreDatabases] = useState([]);
  const [restoreDatabase, setRestoreDatabase] = useState('');
  const [loadedDatabaseConnectionId, setLoadedDatabaseConnectionId] = useState('');
  const [restoreError, setRestoreError] = useState('');
  const [schedules, setSchedules] = useState([]);
  const [scheduleRuns, setScheduleRuns] = useState([]);
  const [scheduleRefresh, setScheduleRefresh] = useState(0);
  const [expandedScheduleId, setExpandedScheduleId] = useState('');
  const [scheduleFormOpen, setScheduleFormOpen] = useState(false);
  const [scheduleEditingId, setScheduleEditingId] = useState('');
  const [scheduleForm, setScheduleForm] = useState(EMPTY_SCHEDULE_FORM);
  const [scheduleDatabases, setScheduleDatabases] = useState([]);
  const [scheduleDatabasesLoading, setScheduleDatabasesLoading] = useState(false);
  const [scheduleError, setScheduleError] = useState('');
  const [scheduleMessage, setScheduleMessage] = useState('');
  const [scheduleSaving, setScheduleSaving] = useState(false);

  const selectedConnection = connections.find(item => item.id === selectedConnectionId) || null;
  const filePath = currentPath || selectedConnection?.remoteDirectory || '';
  const fileListLoading = Boolean(selectedConnectionId && loadedDirectoryKey !== `${selectedConnectionId}:${filePath}`);
  const activeConnections = connections.filter(item => item.isActive);
  const connectedCount = activeConnections.filter(item => item.lastTestStatus === 'success').length;
  const disconnectedCount = activeConnections.filter(item => item.lastTestStatus === 'failed').length;
  const transferCount = connections.reduce((sum, item) => sum + (item.transferCount || 0), 0);

  const filteredConnections = useMemo(() => {
    const query = connectionSearch.trim().toLowerCase();
    return connections.filter(item => (
      !query
      || item.name.toLowerCase().includes(query)
      || item.host.toLowerCase().includes(query)
      || item.username.toLowerCase().includes(query)
    ));
  }, [connections, connectionSearch]);

  const visibleEntries = useMemo(() => entries.filter(item => (
    !fileSearch.trim() || item.name.toLowerCase().includes(fileSearch.trim().toLowerCase())
  )), [entries, fileSearch]);
  const selectedFileEntries = entries.filter(item => (
    item.type === 'file' && selectedPaths.includes(childPath(filePath, item.name))
  ));

  const visibleTransfers = useMemo(() => transfers.filter(item => (
    (transferFilter === 'all' || item.operation === transferFilter)
    && (transferStatusFilter === 'all' || item.status === transferStatusFilter)
    && (!transferSearch.trim() || item.fileName.toLowerCase().includes(transferSearch.trim().toLowerCase()))
  )), [transfers, transferFilter, transferStatusFilter, transferSearch]);

  const loadConnections = () => {
    setLoadingConnections(true);
    return Promise.all([API.get('/sftp/connections'), API.get('/connections')])
      .then(([sftpResponse, databaseResponse]) => {
        const items = sftpResponse.data.connections || [];
        setConnections(items);
        setDatabaseConnections(databaseResponse.data.connections || []);
        const selected = items.find(item => item.id === selectedConnectionId && item.isActive)
          || items.find(item => item.isActive)
          || null;
        setSelectedConnectionId(selected?.id || '');
        if (selected?.id !== selectedConnectionId) {
          setCurrentPath(selected?.remoteDirectory || '');
          setRestoreConnectionId(selected?.databaseConnectionIds[0] || '');
          setRestoreDatabase('');
        }
      })
      .catch(err => {
        setFormError(err.response?.data?.message || 'Could not load SFTP connections.');
      })
      .finally(() => setLoadingConnections(false));
  };

  useEffect(() => {
    if (!isAdmin) return undefined;
    let active = true;
    Promise.all([API.get('/sftp/connections'), API.get('/connections')])
      .then(([sftpResponse, databaseResponse]) => {
        if (!active) return;
        const items = sftpResponse.data.connections || [];
        setConnections(items);
        setDatabaseConnections(databaseResponse.data.connections || []);
        const rememberedId = localStorage.getItem('sftpManagement:lastConnection');
        const selected = items.find(item => item.id === rememberedId && item.isActive)
          || items.find(item => item.isActive)
          || null;
        setSelectedConnectionId(selected?.id || '');
        setCurrentPath(selected?.remoteDirectory || '');
        setRestoreConnectionId(selected?.databaseConnectionIds[0] || '');
      })
      .catch(err => {
        if (active) setFormError(err.response?.data?.message || 'Could not load SFTP connections.');
      })
      .finally(() => {
        if (active) setLoadingConnections(false);
      });
    return () => { active = false; };
  }, [isAdmin]);

  useEffect(() => {
    if (!isAdmin) return undefined;
    let active = true;
    const fetchSchedules = () => API.get('/sftp/schedules')
      .then(response => {
        if (active) setSchedules(response.data.schedules || []);
      })
      .catch(err => {
        if (active) setScheduleError(err.response?.data?.message || 'Could not load scheduled backups.');
      });
    fetchSchedules();
    const timer = window.setInterval(fetchSchedules, 30000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [isAdmin, scheduleRefresh]);

  useEffect(() => {
    if (!expandedScheduleId) return undefined;
    let active = true;
    const fetchRuns = () => API.get(`/sftp/schedules/${expandedScheduleId}/runs`)
      .then(response => {
        if (active) setScheduleRuns(response.data.runs || []);
      })
      .catch(err => {
        if (active) setScheduleError(err.response?.data?.message || 'Could not load scheduled backup history.');
      });
    fetchRuns();
    const timer = window.setInterval(fetchRuns, 15000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [expandedScheduleId, scheduleRefresh]);

  useEffect(() => {
    if (!selectedConnectionId) return undefined;
    let active = true;
    API.get(`/sftp/connections/${selectedConnectionId}/files`, { params: { path: filePath } })
      .then(response => {
        if (!active) return;
        setEntries(response.data.entries || []);
        setCurrentPath(response.data.path || filePath);
        setFilesError('');
        setSelectedPaths([]);
        setLoadedDirectoryKey(`${selectedConnectionId}:${response.data.path || filePath}`);
      })
      .catch(err => {
        if (!active) return;
        setFilesError(err.response?.data?.message || 'Could not load the remote directory.');
        setLoadedDirectoryKey(`${selectedConnectionId}:${filePath}`);
      });
    return () => { active = false; };
  }, [selectedConnectionId, filePath, fileRefresh]);

  useEffect(() => {
    if (!selectedConnectionId) return undefined;
    let active = true;
    API.get(`/sftp/connections/${selectedConnectionId}/transfers`)
      .then(response => {
        if (!active) return;
        setTransfers(response.data.transfers || []);
        setTransfersConnectionId(selectedConnectionId);
        setTransferError('');
      })
      .catch(err => {
        if (!active) return;
        setTransferError(err.response?.data?.message || 'Could not load transfer history.');
        setTransfersConnectionId(selectedConnectionId);
      });
    return () => { active = false; };
  }, [selectedConnectionId, transferRefresh]);

  useEffect(() => {
    if (!restoreConnectionId) return undefined;
    let active = true;
    API.get(`/connections/${restoreConnectionId}/databases`)
      .then(response => {
        if (!active) return;
        setRestoreDatabases(response.data?.success ? response.data.databases || [] : []);
        setLoadedDatabaseConnectionId(restoreConnectionId);
        setRestoreError('');
      })
      .catch(err => {
        if (!active) return;
        setRestoreError(err.response?.data?.message || 'Could not load target databases.');
        setLoadedDatabaseConnectionId(restoreConnectionId);
      });
    return () => { active = false; };
  }, [restoreConnectionId]);

  const updateForm = (field, value) => {
    setForm(current => ({ ...current, [field]: value }));
    setTestedSignature('');
    setFormError('');
    setFormMessage('');
  };

  const handlePrivateKeyFile = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const content = await file.text();
      setPrivateKeyFileName(file.name);
      updateForm('privateKey', content);
    } catch {
      setFormError('Could not read the selected private key file.');
    }
  };

  const openNewConnection = () => {
    setEditingId('');
    setForm(EMPTY_FORM);
    setPrivateKeyFileName('');
    setTestedSignature('');
    setFormError('');
    setFormMessage('');
    setFormOpen(true);
  };

  const openEditConnection = (connection) => {
    setEditingId(connection.id);
    setPrivateKeyFileName('');
    setForm({
      ...EMPTY_FORM,
      ...connection,
      port: String(connection.port),
      password: '',
      privateKey: '',
      passphrase: '',
    });
    setTestedSignature('');
    setFormError('');
    setFormMessage('Leave credentials blank to keep the saved secret unchanged.');
    setFormOpen(true);
  };

  const testFormConnection = async () => {
    setSaving(true);
    setFormError('');
    setFormMessage('');
    try {
      await API.post('/sftp/connections/test', connectionPayload(form));
      setTestedSignature(JSON.stringify(connectionPayload(form)));
      setFormMessage('Connection and SSH host-key verification succeeded.');
    } catch (err) {
      setTestedSignature('');
      setFormError(err.response?.data?.message || 'SFTP connection test failed.');
    } finally {
      setSaving(false);
    }
  };

  const saveConnection = async (event) => {
    event.preventDefault();
    const payload = connectionPayload(form);
    if (!editingId && testedSignature !== JSON.stringify(payload)) {
      setFormError('Test this exact connection configuration before saving.');
      return;
    }
    setSaving(true);
    setFormError('');
    setFormMessage('');
    try {
      if (editingId) {
        await API.put(`/sftp/connections/${editingId}`, payload);
        const previous = connections.find(item => item.id === editingId);
        previous?.databaseConnectionIds.forEach(databaseId => {
          if (!payload.databaseConnectionIds.includes(databaseId)
            && localStorage.getItem(`sftpConnection:${databaseId}`) === editingId) {
            localStorage.removeItem(`sftpConnection:${databaseId}`);
          }
        });
      } else {
        await API.post('/sftp/connections', payload);
      }
      setFormOpen(false);
      setForm(EMPTY_FORM);
      setEditingId('');
      await loadConnections();
      setFormMessage(editingId ? 'SFTP connection updated.' : 'SFTP connection added.');
    } catch (err) {
      setFormError(err.response?.data?.message || 'Could not save the SFTP connection.');
    } finally {
      setSaving(false);
    }
  };

  const testSavedConnection = async (connection) => {
    setTestingId(connection.id);
    setFormError('');
    try {
      await API.post(`/sftp/connections/${connection.id}/test`);
      await loadConnections();
    } catch (err) {
      setFormError(err.response?.data?.message || 'SFTP connection test failed.');
      await loadConnections();
    } finally {
      setTestingId('');
    }
  };

  const toggleConnection = async (connection) => {
    try {
      await API.patch(`/sftp/connections/${connection.id}/status`, { isActive: !connection.isActive });
      if (connection.isActive && selectedConnectionId === connection.id) {
        setSelectedConnectionId('');
        setCurrentPath('');
        setRestoreConnectionId('');
      }
      if (connection.isActive) {
        connection.databaseConnectionIds.forEach(databaseId => {
          if (localStorage.getItem(`sftpConnection:${databaseId}`) === connection.id) {
            localStorage.removeItem(`sftpConnection:${databaseId}`);
          }
        });
      }
      await loadConnections();
    } catch (err) {
      setFormError(err.response?.data?.message || 'Could not update connection status.');
    }
  };

  const deleteConnection = async (connection) => {
    if (!window.confirm(`Delete SFTP connection "${connection.name}"? Its transfer history will be retained.`)) return;
    try {
      await API.delete(`/sftp/connections/${connection.id}`);
      if (selectedConnectionId === connection.id) {
        setSelectedConnectionId('');
        setCurrentPath('');
      }
      connection.databaseConnectionIds.forEach(databaseId => {
        if (localStorage.getItem(`sftpConnection:${databaseId}`) === connection.id) {
          localStorage.removeItem(`sftpConnection:${databaseId}`);
        }
      });
      await loadConnections();
    } catch (err) {
      setFormError(err.response?.data?.message || 'Could not delete the SFTP connection.');
    }
  };

  const refreshFiles = () => setFileRefresh(value => value + 1);
  const refreshTransfers = () => setTransferRefresh(value => value + 1);

  const createFolder = async () => {
    const name = window.prompt('New folder name');
    if (!name) return;
    try {
      await API.post(`/sftp/connections/${selectedConnectionId}/files/folders`, { path: filePath, name });
      setFilesMessage(`Created folder "${name}".`);
      refreshFiles();
    } catch (err) {
      setFilesError(err.response?.data?.message || 'Could not create the folder.');
    }
  };

  const renameEntry = async (entry) => {
    const name = window.prompt('New name', entry.name);
    if (!name || name === entry.name) return;
    try {
      await API.post(`/sftp/connections/${selectedConnectionId}/files/rename`, {
        path: childPath(filePath, entry.name),
        name,
      });
      setFilesMessage(`Renamed "${entry.name}" to "${name}".`);
      refreshFiles();
    } catch (err) {
      setFilesError(err.response?.data?.message || 'Could not rename the item.');
    }
  };

  const removeSelectedEntries = async () => {
    if (!selectedPaths.length) return;
    if (!window.confirm(`Permanently delete ${selectedPaths.length} selected remote item(s)?`)) return;
    setFilesError('');
    try {
      for (const remotePath of selectedPaths) {
        await API.delete(`/sftp/connections/${selectedConnectionId}/files`, { params: { path: remotePath } });
      }
      setFilesMessage(`Deleted ${selectedPaths.length} remote item(s).`);
      refreshFiles();
      refreshTransfers();
    } catch (err) {
      setFilesError(err.response?.data?.message || 'Could not delete the selected remote item.');
    }
  };

  const downloadEntry = async (entry) => {
    setUploadProgress({ label: `Downloading ${entry.name}`, percent: 0 });
    try {
      const response = await API.get(`/sftp/connections/${selectedConnectionId}/files/download`, {
        params: { path: childPath(filePath, entry.name) },
        responseType: 'blob',
        onDownloadProgress: event => {
          const percent = event.total ? Math.round((event.loaded / event.total) * 100) : 0;
          setUploadProgress({ label: `Downloading ${entry.name}`, percent });
        },
      });
      const url = URL.createObjectURL(response.data);
      const link = document.createElement('a');
      link.href = url;
      link.download = entry.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setFilesMessage(`Downloaded "${entry.name}".`);
      refreshTransfers();
    } catch (err) {
      setFilesError(err.response?.data?.message || 'Could not download the file.');
    } finally {
      setUploadProgress(null);
    }
  };

  const downloadSelectedEntries = async () => {
    for (const entry of selectedFileEntries) {
      await downloadEntry(entry);
    }
  };

  const uploadFiles = async (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length) return;
    let succeeded = 0;
    let failed = 0;
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const formData = new FormData();
      formData.append('file', file);
      formData.append('path', filePath);
      setUploadProgress({ label: `Uploading ${file.name} (${index + 1}/${files.length})`, percent: 0 });
      try {
        await API.post(`/sftp/connections/${selectedConnectionId}/files/upload`, formData, {
          onUploadProgress: progressEvent => {
            const percent = progressEvent.total ? Math.round((progressEvent.loaded / progressEvent.total) * 100) : 0;
            setUploadProgress({ label: `Uploading ${file.name} (${index + 1}/${files.length})`, percent });
          },
        });
        succeeded += 1;
      } catch (err) {
        if (err.response?.status === 409 && window.confirm(`${file.name} already exists. Overwrite it?`)) {
          formData.set('overwrite', 'true');
          try {
            await API.post(`/sftp/connections/${selectedConnectionId}/files/upload`, formData);
            succeeded += 1;
          } catch (retryError) {
            failed += 1;
            setFilesError(retryError.response?.data?.message || `Could not upload ${file.name}.`);
          }
        } else {
          failed += 1;
          setFilesError(err.response?.data?.message || `Could not upload ${file.name}.`);
        }
      }
    }
    setUploadProgress(null);
    setFilesMessage(failed ? `Uploaded ${succeeded}; ${failed} file(s) failed.` : `Uploaded ${succeeded} file(s).`);
    refreshFiles();
    refreshTransfers();
  };

  const exportHistory = () => {
    const rows = [
      ['File name', 'Operation', 'Size (bytes)', 'Status', 'Date & time', 'Duration'],
      ...visibleTransfers.map(item => [
        item.fileName,
        item.operation,
        item.bytes,
        item.status,
        item.createdAt,
        formatDuration(item.durationMs),
      ]),
    ];
    const csv = rows.map(row => row.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `sftp-transfer-history-${Date.now()}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const saveBackupMapping = (databaseId, sftpId) => {
    setBackupDatabaseId(databaseId);
    setBackupSftpId(sftpId);
    if (databaseId) localStorage.setItem(`sftpConnection:${databaseId}`, sftpId);
  };

  const refreshSchedules = () => setScheduleRefresh(value => value + 1);

  const loadDatabasesForSchedule = async (connectionId) => {
    setScheduleDatabasesLoading(Boolean(connectionId));
    setScheduleDatabases([]);
    if (!connectionId) {
      setScheduleDatabasesLoading(false);
      return;
    }
    try {
      const response = await API.get(`/connections/${connectionId}/databases`);
      setScheduleDatabases(response.data?.success ? response.data.databases || [] : []);
    } catch (err) {
      setScheduleError(err.response?.data?.message || 'Could not load databases for this connection.');
    } finally {
      setScheduleDatabasesLoading(false);
    }
  };

  const openNewSchedule = () => {
    const defaultConnection = databaseConnections[0];
    const defaultSftp = activeConnections.find(item => item.databaseConnectionIds.includes(defaultConnection?._id));
    setScheduleEditingId('');
    setScheduleForm({
      ...EMPTY_SCHEDULE_FORM,
      name: '',
      connectionId: defaultConnection?._id || '',
      sftpConnectionId: defaultSftp?.id || '',
    });
    setScheduleError('');
    setScheduleMessage('');
    setScheduleFormOpen(true);
    loadDatabasesForSchedule(defaultConnection?._id || '');
  };

  const openEditSchedule = (schedule) => {
    setScheduleEditingId(schedule.id);
    setScheduleForm({
      name: schedule.name,
      connectionId: schedule.connectionId,
      databaseName: schedule.databaseName,
      sftpConnectionId: schedule.sftpConnectionId,
      frequency: schedule.frequency,
      dayOfWeek: String(schedule.dayOfWeek ?? 1),
      dayOfMonth: String(schedule.dayOfMonth ?? 1),
      time: schedule.time,
      timeZone: schedule.timeZone,
      notifyOnCompletion: schedule.notifyOnCompletion,
    });
    setScheduleError('');
    setScheduleMessage('');
    setScheduleFormOpen(true);
    loadDatabasesForSchedule(schedule.connectionId);
  };

  const updateScheduleForm = (field, value) => {
    setScheduleForm(current => ({ ...current, [field]: value }));
    setScheduleError('');
    setScheduleMessage('');
  };

  const submitSchedule = async (event) => {
    event.preventDefault();
    setScheduleSaving(true);
    setScheduleError('');
    setScheduleMessage('');
    const payload = {
      ...scheduleForm,
      dayOfWeek: Number(scheduleForm.dayOfWeek),
      dayOfMonth: Number(scheduleForm.dayOfMonth),
    };
    try {
      if (scheduleEditingId) await API.put(`/sftp/schedules/${scheduleEditingId}`, payload);
      else await API.post('/sftp/schedules', payload);
      setScheduleFormOpen(false);
      setScheduleMessage(scheduleEditingId ? 'Scheduled backup updated.' : 'Scheduled backup created.');
      refreshSchedules();
    } catch (err) {
      setScheduleError(err.response?.data?.message || 'Could not save this scheduled backup.');
    } finally {
      setScheduleSaving(false);
    }
  };

  const toggleSchedule = async (schedule) => {
    try {
      await API.patch(`/sftp/schedules/${schedule.id}/status`, { isEnabled: !schedule.isEnabled });
      refreshSchedules();
    } catch (err) {
      setScheduleError(err.response?.data?.message || 'Could not update the schedule.');
    }
  };

  const removeSchedule = async (schedule) => {
    if (!window.confirm(`Delete scheduled backup "${schedule.name}"? Existing run history will be retained.`)) return;
    try {
      await API.delete(`/sftp/schedules/${schedule.id}`);
      if (expandedScheduleId === schedule.id) setExpandedScheduleId('');
      setScheduleMessage('Schedule deleted. Its run history is retained.');
      refreshSchedules();
    } catch (err) {
      setScheduleError(err.response?.data?.message || 'Could not delete the schedule.');
    }
  };

  const runScheduleNow = async (schedule) => {
    try {
      const response = await API.post(`/sftp/schedules/${schedule.id}/run`);
      setScheduleMessage(response.data.message || 'Scheduled backup queued.');
      setExpandedScheduleId(schedule.id);
      refreshSchedules();
    } catch (err) {
      setScheduleError(err.response?.data?.message || 'Could not queue the backup.');
    }
  };

  const showScheduleRuns = (schedule) => {
    if (expandedScheduleId === schedule.id) {
      setExpandedScheduleId('');
      return;
    }
    setExpandedScheduleId(schedule.id);
    setScheduleRuns([]);
  };

  const selectSftpConnection = (connectionId) => {
    const connection = connections.find(item => item.id === connectionId);
    if (connectionId && !connection?.isActive) return;
    setSelectedConnectionId(connectionId);
    if (connectionId) localStorage.setItem('sftpManagement:lastConnection', connectionId);
    setCurrentPath(connection?.remoteDirectory || '');
    setSelectedPaths([]);
    setFilesError('');
    setRestoreConnectionId(connection?.databaseConnectionIds[0] || '');
    setRestoreDatabase('');
  };

  const availableBackupTargets = backupDatabaseId
    ? activeConnections.filter(connection => connection.databaseConnectionIds.includes(backupDatabaseId))
    : [];
  const mappedRestoreConnections = selectedConnection
    ? databaseConnections.filter(connection => selectedConnection.databaseConnectionIds.includes(connection._id))
    : [];
  const restoreDatabaseLoading = Boolean(restoreConnectionId && loadedDatabaseConnectionId !== restoreConnectionId);

  if (!isAdmin) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
          <div className="mb-3 text-3xl">??</div>
          <h1 className="text-lg font-bold text-slate-900">Administrator access required</h1>
          <p className="mt-2 text-sm text-slate-500">SFTP connection management is restricted to administrators.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f2f6ff] text-slate-900">
      <Navbar backTo="/connections" backText="Connections" />
      <main className="mx-auto max-w-[1500px] space-y-5 px-4 py-6 lg:px-7">
        <header className="relative overflow-hidden rounded-3xl border border-blue-100 bg-gradient-to-r from-white via-blue-50 to-indigo-100 p-6 shadow-sm">
          <div className="pointer-events-none absolute -right-8 -top-20 h-56 w-56 rounded-full bg-blue-200/40 blur-3xl" />
          <div className="relative flex flex-wrap items-start justify-between gap-5">
            <div className="flex items-center gap-4">
              <span className="grid h-14 w-14 place-items-center rounded-2xl bg-blue-600 text-2xl text-white shadow-lg shadow-blue-200">??</span>
              <div>
                <h1 className="text-2xl font-extrabold tracking-tight text-slate-950">SFTP Management</h1>
                <p className="mt-1 text-sm text-slate-600">Secure file transfer with verified SSH connections</p>
              </div>
            </div>
            <div className="flex items-center gap-3">
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-700">
                <span className="mr-1.5 inline-block h-2 w-2 rounded-full bg-emerald-500" />
                {connectedCount} connection{connectedCount === 1 ? '' : 's'} verified
              </span>
              <button type="button" onClick={loadConnections} className="rounded-xl border border-blue-200 bg-white px-3 py-2 text-sm font-bold text-blue-700 hover:bg-blue-50">
                ? Refresh
              </button>
            </div>
          </div>

          <div className="relative mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {[
              { label: 'Total Connections', value: connections.length, icon: '?', color: 'text-blue-700 bg-blue-50' },
              { label: 'Verified', value: connectedCount, icon: '?', color: 'text-emerald-700 bg-emerald-50' },
              { label: 'Disconnected', value: disconnectedCount, icon: '?', color: 'text-rose-700 bg-rose-50' },
              { label: 'Total Transfers', value: transferCount, icon: '?', color: 'text-violet-700 bg-violet-50' },
            ].map(card => (
              <div key={card.label} className="flex items-center gap-3 rounded-2xl border border-white bg-white/90 p-4 shadow-sm">
                <span className={`grid h-10 w-10 place-items-center rounded-xl text-xl font-black ${card.color}`}>{card.icon}</span>
                <div>
                  <p className="text-2xl font-extrabold leading-none">{loadingConnections ? '?' : card.value}</p>
                  <p className="mt-1 text-xs font-medium text-slate-500">{card.label}</p>
                </div>
              </div>
            ))}
          </div>
        </header>

        {(formError || formMessage) && (
          <div className={`rounded-xl border px-4 py-3 text-sm font-medium ${formError ? 'border-rose-200 bg-rose-50 text-rose-700' : 'border-emerald-200 bg-emerald-50 text-emerald-700'}`}>
            {formError || formMessage}
          </div>
        )}

        <section className="overflow-hidden rounded-2xl border border-blue-100 bg-white shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="font-bold text-slate-900">Scheduled Database Backups</h2>
              <p className="mt-0.5 text-xs text-slate-500">Recurring database exports sent to a mapped SFTP server</p>
            </div>
            <button type="button" onClick={openNewSchedule} disabled={!databaseConnections.length || !activeConnections.length} className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-bold text-white disabled:opacity-40">
              + Create Schedule
            </button>
          </div>
          {scheduleError && <p className="m-4 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{scheduleError}</p>}
          {scheduleMessage && <p className="m-4 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{scheduleMessage}</p>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left text-sm">
              <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-5 py-3">Schedule</th>
                  <th className="px-4 py-3">Database / SFTP</th>
                  <th className="px-4 py-3">Frequency</th>
                  <th className="px-4 py-3">Next Run</th>
                  <th className="px-4 py-3">Last Result</th>
                  <th className="px-5 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {schedules.map(schedule => (
                  <Fragment key={schedule.id}>
                    <tr className="hover:bg-blue-50/30">
                      <td className="px-5 py-3">
                        <span className="block font-bold text-slate-800">{schedule.name}</span>
                        <span className="text-xs text-slate-500">{schedule.time} ? {schedule.timeZone}</span>
                      </td>
                      <td className="px-4 py-3">
                        <span className="block text-xs font-semibold text-slate-700">{schedule.connectionName} / {schedule.databaseName}</span>
                        <span className="text-xs text-slate-500">{schedule.sftpConnectionName}</span>
                      </td>
                      <td className="px-4 py-3 text-xs capitalize text-slate-600">
                        {schedule.frequency}
                        {schedule.frequency === 'weekly' ? ` ? ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][schedule.dayOfWeek]}` : ''}
                        {schedule.frequency === 'monthly' ? ` ? day ${schedule.dayOfMonth}` : ''}
                      </td>
                      <td className="px-4 py-3 text-xs text-slate-600">{formatDate(schedule.nextRunAt)}</td>
                      <td className="px-4 py-3">
                        <span className={`rounded-full px-2.5 py-1 text-xs font-bold ${schedule.isDeleted ? 'bg-slate-200 text-slate-600' : schedule.lastRunStatus === 'success' ? 'bg-emerald-50 text-emerald-700' : schedule.lastRunStatus === 'failed' ? 'bg-rose-50 text-rose-700' : 'bg-slate-100 text-slate-500'}`}>
                          {schedule.isDeleted ? 'Deleted' : schedule.isEnabled ? schedule.lastRunStatus || 'No runs' : 'Disabled'}
                        </span>
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex justify-end gap-1.5">
                          <button type="button" onClick={() => showScheduleRuns(schedule)} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700">History</button>
                          {!schedule.isDeleted && (
                            <>
                              <button type="button" onClick={() => runScheduleNow(schedule)} disabled={!schedule.isEnabled} className="rounded-lg border border-blue-200 px-2.5 py-1.5 text-xs font-semibold text-blue-700 disabled:opacity-40">Run now / Retry</button>
                              <button type="button" onClick={() => openEditSchedule(schedule)} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700">Edit</button>
                              <button type="button" onClick={() => toggleSchedule(schedule)} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700">{schedule.isEnabled ? 'Disable' : 'Enable'}</button>
                              <button type="button" onClick={() => removeSchedule(schedule)} className="rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs font-semibold text-rose-700">Delete</button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                    {expandedScheduleId === schedule.id && (
                      <tr>
                        <td colSpan="6" className="bg-slate-50/70 px-5 py-3">
                          <h3 className="mb-2 text-xs font-bold text-slate-700">Scheduled run history</h3>
                          <div className="overflow-x-auto">
                            <table className="w-full min-w-[620px] text-left text-xs">
                              <thead className="text-[10px] uppercase text-slate-400">
                                <tr><th className="py-2">Started</th><th className="py-2">File</th><th className="py-2">Size</th><th className="py-2">Attempt</th><th className="py-2">Status / Error</th></tr>
                              </thead>
                              <tbody className="divide-y divide-slate-200">
                                {scheduleRuns.map(run => (
                                  <tr key={run._id}>
                                    <td className="py-2 text-slate-600">{formatDate(run.startedAt)}</td>
                                    <td className="py-2 text-slate-600">{run.fileName || '?'}</td>
                                    <td className="py-2 text-slate-600">{formatBytes(run.bytes)}</td>
                                    <td className="py-2 text-slate-600">{run.attempt}</td>
                                    <td className="py-2">
                                      <span className={run.status === 'success' ? 'font-semibold text-emerald-700' : run.status === 'failed' ? 'font-semibold text-rose-700' : 'font-semibold text-amber-700'}>{run.status}</span>
                                      {run.errorMessage && <span className="ml-2 text-slate-500">{run.errorMessage}</span>}
                                    </td>
                                  </tr>
                                ))}
                                {!scheduleRuns.length && <tr><td colSpan="5" className="py-4 text-center text-slate-500">No runs recorded yet.</td></tr>}
                              </tbody>
                            </table>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
                {!schedules.length && <tr><td colSpan="6" className="px-5 py-8 text-center text-xs text-slate-500">No scheduled backups. Create a schedule to automate database exports.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>

        <section className="overflow-hidden rounded-2xl border border-blue-100 bg-white shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="font-bold text-slate-900">SFTP Connections</h2>
              <p className="mt-0.5 text-xs text-slate-500">Standalone servers with optional database-backup mappings</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                value={connectionSearch}
                onChange={event => setConnectionSearch(event.target.value)}
                placeholder="Search connections or files..."
                className="w-56 rounded-xl border border-slate-200 px-3 py-2 text-sm outline-none focus:border-blue-400"
              />
              <button type="button" onClick={openNewConnection} className="rounded-xl bg-blue-600 px-4 py-2 text-sm font-bold text-white shadow-sm hover:bg-blue-700">
                + Add SFTP Connection
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left text-sm">
              <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="px-5 py-3">Name / Host</th>
                  <th className="px-4 py-3">Port</th>
                  <th className="px-4 py-3">Authentication</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Last Connected</th>
                  <th className="px-4 py-3">Mapped Databases</th>
                  <th className="px-5 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredConnections.map(connection => {
                  const status = !connection.isActive
                    ? { label: 'Disabled', classes: 'bg-slate-100 text-slate-600' }
                    : connection.lastTestStatus === 'success'
                      ? { label: 'Verified', classes: 'bg-emerald-50 text-emerald-700' }
                      : connection.lastTestStatus === 'failed'
                        ? { label: 'Disconnected', classes: 'bg-rose-50 text-rose-700' }
                        : { label: 'Not tested', classes: 'bg-amber-50 text-amber-700' };
                  return (
                    <tr key={connection.id} className={`hover:bg-blue-50/40 ${selectedConnectionId === connection.id ? 'bg-blue-50/30' : ''}`}>
                      <td className="px-5 py-3">
                        <button type="button" onClick={() => selectSftpConnection(connection.id)} className="text-left">
                          <span className="block font-bold text-slate-800">{connection.name}</span>
                          <span className="mt-0.5 block text-xs text-slate-500">{connection.username}@{connection.host}{connection.description ? ` ? ${connection.description}` : ''}</span>
                        </button>
                      </td>
                      <td className="px-4 py-3 text-slate-600">{connection.port}</td>
                      <td className="px-4 py-3">
                        <span className="rounded-full border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600">
                          {connection.authType === 'privateKey' ? 'SSH Key' : 'Password'}
                        </span>
                      </td>
                      <td className="px-4 py-3"><span className={`rounded-full px-2.5 py-1 text-xs font-bold ${status.classes}`}>{status.label}</span></td>
                      <td className="px-4 py-3 text-xs text-slate-500">{formatDate(connection.lastConnectedAt)}</td>
                      <td className="px-4 py-3 text-xs text-slate-600">{connection.databaseConnectionIds.length}</td>
                      <td className="px-5 py-3">
                        <div className="flex justify-end gap-1.5">
                          <button type="button" disabled={testingId === connection.id} onClick={() => testSavedConnection(connection)} className="rounded-lg border border-blue-200 px-2.5 py-1.5 text-xs font-semibold text-blue-700 disabled:opacity-50">
                            {testingId === connection.id ? 'Testing?' : 'Test'}
                          </button>
                          <button type="button" onClick={() => openEditConnection(connection)} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700">Edit</button>
                          <button type="button" onClick={() => toggleConnection(connection)} className="rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-semibold text-slate-700">
                            {connection.isActive ? 'Disable' : 'Enable'}
                          </button>
                          <button type="button" onClick={() => deleteConnection(connection)} className="rounded-lg border border-rose-200 px-2.5 py-1.5 text-xs font-semibold text-rose-700">Delete</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {!loadingConnections && !filteredConnections.length && (
                  <tr><td colSpan="7" className="px-5 py-10 text-center text-sm text-slate-500">No SFTP connections yet. Add one to get started.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        <div className="grid gap-5 xl:grid-cols-[minmax(0,1.8fr)_minmax(300px,0.8fr)]">
          <section className="overflow-hidden rounded-2xl border border-blue-100 bg-white shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
              <div>
                <h2 className="font-bold text-slate-900">SFTP File Manager</h2>
                <p className="mt-0.5 text-xs text-slate-500">{selectedConnection ? `Restricted to ${selectedConnection.remoteDirectory}` : 'Select a connection to browse files'}</p>
              </div>
              <select
                value={selectedConnectionId}
                onChange={event => selectSftpConnection(event.target.value)}
                className="max-w-60 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm"
              >
                <option value="">Select connection</option>
                {activeConnections.map(connection => <option key={connection.id} value={connection.id}>{connection.name}</option>)}
              </select>
            </div>

            {selectedConnection && (
              <>
                <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
                  <label className="cursor-pointer rounded-lg bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-700">
                    ? Upload
                      <input type="file" multiple className="hidden" onChange={uploadFiles} />
                  </label>
                  <button type="button" disabled={!selectedFileEntries.length} onClick={downloadSelectedEntries} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 disabled:opacity-40">? Download</button>
                  <button type="button" onClick={createFolder} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700">? New Folder</button>
                  <button type="button" disabled={selectedPaths.length !== 1} onClick={() => {
                    const entry = entries.find(item => childPath(filePath, item.name) === selectedPaths[0]);
                    if (entry) renameEntry(entry);
                  }} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 disabled:opacity-40">Rename</button>
                  <button type="button" disabled={!selectedPaths.length} onClick={removeSelectedEntries} className="rounded-lg border border-rose-200 px-3 py-2 text-xs font-bold text-rose-700 disabled:opacity-40">Delete</button>
                  <button type="button" onClick={refreshFiles} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700">? Refresh</button>
                  <input value={fileSearch} onChange={event => setFileSearch(event.target.value)} placeholder="Search this folder..." className="w-40 rounded-lg border border-slate-200 px-3 py-2 text-xs" />
                  <span className="ml-auto min-w-0 truncate text-xs text-slate-500" title={filePath}>? {filePath}</span>
                </div>

                {uploadProgress && (
                  <div className="px-5 py-3">
                    <div className="mb-1 flex justify-between text-xs text-slate-600"><span>{uploadProgress.label}</span><span>{uploadProgress.percent}%</span></div>
                    <div className="h-2 overflow-hidden rounded-full bg-slate-100"><div className="h-full rounded-full bg-blue-600 transition-all" style={{ width: `${uploadProgress.percent}%` }} /></div>
                  </div>
                )}
                {filesError && <p className="mx-4 mt-3 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{filesError}</p>}
                {filesMessage && <p className="mx-4 mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{filesMessage}</p>}

                <div className="max-h-[390px] overflow-auto">
                  <table className="w-full min-w-[570px] text-left text-sm">
                    <thead className="sticky top-0 bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                      <tr><th className="w-10 px-4 py-2" /><th className="px-2 py-2">Name</th><th className="px-3 py-2">Type</th><th className="px-3 py-2">Size</th><th className="px-3 py-2">Modified</th><th className="px-4 py-2 text-right">Action</th></tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filePath !== selectedConnection.remoteDirectory && (
                        <tr className="hover:bg-blue-50/50">
                          <td className="px-4 py-2" />
                          <td colSpan="5"><button type="button" onClick={() => setCurrentPath(filePath.replace(/\/[^/]+$/, '') || selectedConnection.remoteDirectory)} className="py-2 text-left text-sm font-semibold text-blue-700">? ..</button></td>
                        </tr>
                      )}
                      {!fileListLoading && visibleEntries.map(entry => {
                        const fullPath = childPath(filePath, entry.name);
                        const isSelected = selectedPaths.includes(fullPath);
                        return (
                          <tr key={fullPath} className="hover:bg-blue-50/40">
                            <td className="px-4 py-2"><input type="checkbox" checked={isSelected} onChange={event => setSelectedPaths(current => event.target.checked ? [...current, fullPath] : current.filter(item => item !== fullPath))} /></td>
                            <td className="px-2 py-2">
                              {entry.type === 'directory'
                                ? <button type="button" onClick={() => setCurrentPath(fullPath)} className="font-semibold text-blue-700">?? {entry.name}</button>
                                : <span className="text-slate-700">{entry.type === 'link' ? '?' : '?'} {entry.name}</span>}
                            </td>
                            <td className="px-3 py-2 text-xs text-slate-500">{entry.type === 'directory' ? 'Folder' : entry.type === 'link' ? 'Link' : 'File'}</td>
                            <td className="px-3 py-2 text-xs text-slate-600">{entry.type === 'file' ? formatBytes(entry.size) : '?'}</td>
                            <td className="px-3 py-2 text-xs text-slate-500">{formatDate(entry.modifiedAt)}</td>
                            <td className="px-4 py-2 text-right">
                              {entry.type === 'file' && <button type="button" onClick={() => downloadEntry(entry)} className="rounded-md border border-slate-200 px-2 py-1 text-xs text-blue-700">?</button>}
                            </td>
                          </tr>
                        );
                      })}
                      {fileListLoading && <tr><td colSpan="6" className="px-4 py-8 text-center text-xs text-slate-500">Loading remote files?</td></tr>}
                      {!fileListLoading && loadedDirectoryKey === `${selectedConnectionId}:${filePath}` && !visibleEntries.length && !filesError && (
                        <tr><td colSpan="6" className="px-4 py-8 text-center text-xs text-slate-500">This folder is empty.</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>

          <aside className="space-y-5">
            <section className="rounded-2xl border border-blue-100 bg-white p-5 shadow-sm">
              <h2 className="font-bold text-slate-900">Database Backup Mapping</h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">Choose a mapped SFTP server as the default upload target for a database connection.</p>
              <label className="mt-4 block text-xs font-semibold text-slate-600">
                Database connection
                <select value={backupDatabaseId} onChange={event => {
                  const databaseId = event.target.value;
                  const savedSftpId = databaseId ? localStorage.getItem(`sftpConnection:${databaseId}`) || '' : '';
                  const mappedSftpId = activeConnections.some(connection => (
                    connection.id === savedSftpId && connection.databaseConnectionIds.includes(databaseId)
                  )) ? savedSftpId : '';
                  if (savedSftpId && !mappedSftpId) localStorage.removeItem(`sftpConnection:${databaseId}`);
                  setBackupDatabaseId(databaseId);
                  setBackupSftpId(mappedSftpId);
                }} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                  <option value="">Select database connection</option>
                  {databaseConnections.map(connection => <option key={connection._id} value={connection._id}>{connection.name}</option>)}
                </select>
              </label>
              <label className="mt-3 block text-xs font-semibold text-slate-600">
                SFTP destination
                <select value={backupSftpId} onChange={event => saveBackupMapping(backupDatabaseId, event.target.value)} disabled={!backupDatabaseId} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm disabled:bg-slate-50">
                  <option value="">Download backup only</option>
                  {availableBackupTargets.map(connection => <option key={connection.id} value={connection.id}>{connection.name} ? {connection.remoteDirectory}</option>)}
                </select>
              </label>
              {backupDatabaseId && !availableBackupTargets.length && <p className="mt-2 text-xs text-amber-700">Map an SFTP connection to this database in its Edit form first.</p>}
              <p className="mt-3 text-[11px] text-slate-400">Selected destination is remembered for this browser and database connection.</p>
            </section>

            <section className="rounded-2xl border border-blue-100 bg-white p-5 shadow-sm">
              <h2 className="font-bold text-slate-900">Security &amp; Features</h2>
              <ul className="mt-3 space-y-2 text-xs text-slate-600">
                {['SSH host-key verification', 'Encrypted credentials', 'Root-confined file browsing', 'Admin-only SFTP operations', 'Verified backup restore'].map(item => (
                  <li key={item} className="flex items-center gap-2"><span className="text-emerald-600">?</span>{item}</li>
                ))}
              </ul>
            </section>

            {isAdmin && selectedConnection && (
              <section className="rounded-2xl border border-blue-100 bg-white p-5 shadow-sm">
                <h2 className="font-bold text-slate-900">Database Backup Restore</h2>
                <p className="mt-1 text-xs text-slate-500">Restore only verified backups from the selected SFTP server.</p>
                <label className="mt-4 block text-xs font-semibold text-slate-600">
                  Mapped database connection
                  <select
                    value={restoreConnectionId}
                    onChange={event => {
                      setRestoreConnectionId(event.target.value);
                      setRestoreDatabase('');
                      setRestoreError('');
                    }}
                    className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm"
                  >
                    <option value="">Select database connection</option>
                    {mappedRestoreConnections.map(connection => <option key={connection._id} value={connection._id}>{connection.name}</option>)}
                  </select>
                </label>
                {restoreConnectionId && (
                  <>
                    <label className="mt-3 block text-xs font-semibold text-slate-600">
                      Target database
                      <select
                        value={restoreDatabase}
                        onChange={event => setRestoreDatabase(event.target.value)}
                        disabled={restoreDatabaseLoading || !restoreDatabases.length}
                        className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm disabled:bg-slate-50"
                      >
                        <option value="">{restoreDatabaseLoading ? 'Loading databases...' : 'Select target database'}</option>
                        {restoreDatabases.map(name => <option key={name} value={name}>{name}</option>)}
                      </select>
                    </label>
                    {restoreError && <p className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{restoreError}</p>}
                    {restoreDatabase && (
                      <SftpRestorePanel
                        key={`${selectedConnectionId}:${restoreConnectionId}`}
                        connectionId={restoreConnectionId}
                        sftpConnectionId={selectedConnectionId}
                        database={restoreDatabase}
                        onRestored={message => {
                          setFormMessage(message);
                          refreshTransfers();
                        }}
                      />
                    )}
                  </>
                )}
                {!mappedRestoreConnections.length && <p className="mt-3 text-xs text-amber-700">Map this SFTP connection to a database from its Edit form to enable restore.</p>}
              </section>
            )}
          </aside>
        </div>

        <section className="overflow-hidden rounded-2xl border border-blue-100 bg-white shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-5 py-4">
            <div>
              <h2 className="font-bold text-slate-900">Transfer History</h2>
              <p className="mt-0.5 text-xs text-slate-500">Uploads and downloads for the selected SFTP connection</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <input value={transferSearch} onChange={event => setTransferSearch(event.target.value)} placeholder="Search files..." className="rounded-lg border border-slate-200 px-3 py-2 text-xs" />
              <select value={transferFilter} onChange={event => setTransferFilter(event.target.value)} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs">
                <option value="all">All transfers</option><option value="upload">Uploads</option><option value="download">Downloads</option><option value="restore">Restores</option>
              </select>
              <select value={transferStatusFilter} onChange={event => setTransferStatusFilter(event.target.value)} className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs">
                <option value="all">All statuses</option><option value="success">Success</option><option value="failed">Failed</option><option value="running">Running</option>
              </select>
              <button type="button" onClick={refreshTransfers} className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700">?</button>
              <button type="button" onClick={exportHistory} disabled={!visibleTransfers.length} className="rounded-lg border border-blue-200 px-3 py-2 text-xs font-bold text-blue-700 disabled:opacity-40">Export CSV</button>
            </div>
          </div>
          {transferError && <p className="m-4 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{transferError}</p>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[700px] text-left text-sm">
              <thead className="bg-slate-50 text-[11px] uppercase tracking-wide text-slate-500">
                <tr><th className="px-5 py-3">File Name</th><th className="px-4 py-3">Operation</th><th className="px-4 py-3">Size</th><th className="px-4 py-3">Duration</th><th className="px-4 py-3">Status</th><th className="px-5 py-3">Date &amp; Time</th></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {transfersConnectionId === selectedConnectionId && visibleTransfers.map(transfer => (
                  <tr key={transfer._id}>
                    <td className="px-5 py-3 font-medium text-slate-700">{transfer.fileName}</td>
                    <td className="px-4 py-3 text-xs capitalize text-blue-700">{transfer.operation}</td>
                    <td className="px-4 py-3 text-xs text-slate-600">{formatBytes(transfer.bytes)}</td>
                    <td className="px-4 py-3 text-xs text-slate-600">{formatDuration(transfer.durationMs)}</td>
                    <td className="px-4 py-3"><span className={`rounded-full px-2.5 py-1 text-xs font-bold ${transfer.status === 'success' ? 'bg-emerald-50 text-emerald-700' : transfer.status === 'failed' ? 'bg-rose-50 text-rose-700' : 'bg-amber-50 text-amber-700'}`}>{transfer.status}</span></td>
                    <td className="px-5 py-3 text-xs text-slate-500">{formatDate(transfer.createdAt)}</td>
                  </tr>
                ))}
                {selectedConnectionId && transfersConnectionId !== selectedConnectionId && (
                  <tr><td colSpan="6" className="px-5 py-8 text-center text-xs text-slate-500">Loading transfer history?</td></tr>
                )}
                {transfersConnectionId === selectedConnectionId && !visibleTransfers.length && (
                  <tr><td colSpan="6" className="px-5 py-8 text-center text-xs text-slate-500">No transfers match this filter.</td></tr>
                )}
                {!selectedConnectionId && <tr><td colSpan="6" className="px-5 py-8 text-center text-xs text-slate-500">Select an SFTP connection to view its transfer history.</td></tr>}
              </tbody>
            </table>
          </div>
        </section>
      </main>

      {formOpen && (
        <div className="sftp-modal-overlay" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setFormOpen(false); }}>
          <section role="dialog" aria-modal="true" aria-labelledby="sftp-form-title" className="sftp-modal">
            <div className="sftp-modal-header">
              <div className="sftp-modal-heading">
                <span className="sftp-modal-icon" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg>
                </span>
                <div>
                  <h2 id="sftp-form-title">{editingId ? 'Edit SFTP Connection' : 'Add SFTP Connection'}</h2>
                  <p>Configure a secure file transfer connection</p>
                </div>
              </div>
              <button type="button" onClick={() => setFormOpen(false)} aria-label="Close dialog" className="sftp-modal-close">
                <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
              </button>
            </div>
            {formError && <p className="mt-4 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{formError}</p>}
            {formMessage && <p className="mt-4 rounded-lg bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{formMessage}</p>}
            <form onSubmit={saveConnection} className="sftp-modal-form">
              {[
                ['name', 'Connection name'], ['host', 'Host'], ['port', 'Port'], ['username', 'Username'],
              ].map(([field, label]) => (
                <label key={field} className="sftp-field">{label}{field !== 'port' && <span className="sftp-required">*</span>}
                  <div className="sftp-input-wrap">
                    {field === 'name' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M7 7v10m10-10v10M4 17h16M8 10h3m2 0h3"/></svg>}
                    {field === 'host' && <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.2 2.5 3.3 5.5 3.3 9S14.2 18.5 12 21c-2.2-2.5-3.3-5.5-3.3-9S9.8 5.5 12 3Z"/></svg>}
                    {field === 'port' && <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4l-5 5a2.1 2.1 0 0 0 3 3l5-5a4 4 0 0 0 5.4-5.4l-2.1 2.1-2.2-2.2 2.1-2.1"/></svg>}
                    {field === 'username' && <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M5 21c.5-4.4 2.8-7 7-7s6.5 2.6 7 7Z"/></svg>}
                    <input required maxLength={field === 'name' ? 80 : undefined} type={field === 'port' ? 'number' : 'text'} value={form[field]} onChange={event => updateForm(field, event.target.value)} placeholder={
                      field === 'name' ? 'Enter connection name'
                        : field === 'host' ? 'Enter hostname or IP address'
                          : field === 'port' ? '22'
                            : 'Enter username'
                    } />
                  </div>
                </label>
              ))}
              <fieldset className="sftp-auth">
                <legend>Authentication</legend>
                <div className="sftp-auth-options">
                  <button type="button" className={form.authType === 'password' ? 'is-active' : ''} onClick={() => updateForm('authType', 'password')}>
                    <span className="sftp-auth-icon">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 15v2"/></svg>
                    </span>
                    <span><strong>SSH Password</strong><small>Use username and password</small></span>
                    <span className="sftp-radio" aria-hidden="true" />
                  </button>
                  <button type="button" className={form.authType === 'privateKey' ? 'is-active' : ''} onClick={() => updateForm('authType', 'privateKey')}>
                    <span className="sftp-auth-icon">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="m11 12 7-7m-3 3 3 3m-6-6 3 3"/></svg>
                    </span>
                    <span><strong>SSH Private Key</strong><small>Use private key for authentication</small></span>
                    <span className="sftp-radio" aria-hidden="true" />
                  </button>
                </div>
              </fieldset>
              {form.authType === 'password' ? (
                <label className="sftp-field sftp-wide">Password{editingId ? ' (blank keeps current)' : ''}
                  <div className="sftp-input-wrap">
                    <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 15v2"/></svg>
                    <input required={!editingId} type="password" autoComplete="new-password" value={form.password} onChange={event => updateForm('password', event.target.value)} placeholder="Enter password" />
                  </div>
                </label>
              ) : (
                <>
                  <div className="sftp-key-upload sftp-wide">
                    <label htmlFor="sftp-private-key">SSH Private Key</label>
                    <div
                      className="sftp-dropzone"
                      onDragOver={event => event.preventDefault()}
                      onDrop={event => {
                        event.preventDefault();
                        const file = event.dataTransfer.files?.[0];
                        if (!file) return;
                        const transfer = { target: { files: [file] } };
                        handlePrivateKeyFile(transfer);
                      }}
                    >
                      <svg className="sftp-upload-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><path d="M12 16V4M7.5 8.5 12 4l4.5 4.5"/><path d="M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/></svg>
                      <span>{privateKeyFileName ? `Selected: ${privateKeyFileName}` : 'Drag & drop your private key file here or click to upload'}</span>
                      <small>Supported: pem, ppk, key</small>
                      <input id="sftp-private-key" type="file" accept=".pem,.ppk,.key,text/plain" onChange={handlePrivateKeyFile} />
                    </div>
                  </div>
                  <label className="sftp-field">Private-key passphrase
                    <div className="sftp-input-wrap">
                      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3M12 15v2"/></svg>
                      <input type="password" autoComplete="new-password" value={form.passphrase} onChange={event => updateForm('passphrase', event.target.value)} placeholder="Enter passphrase (if required)" />
                    </div>
                  </label>
                </>
              )}

              {scheduleFormOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget) setScheduleFormOpen(false); }}>
                  <section role="dialog" aria-modal="true" aria-labelledby="schedule-form-title" className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-6 shadow-2xl">
                    <div className="flex items-start justify-between gap-4">
                      <div>
                        <h2 id="schedule-form-title" className="text-lg font-bold text-slate-900">{scheduleEditingId ? 'Edit Scheduled Backup' : 'Create Scheduled Backup'}</h2>
                        <p className="mt-1 text-xs text-slate-500">The server runs backups on schedule, even when your browser is closed.</p>
                      </div>
                      <button type="button" onClick={() => setScheduleFormOpen(false)} aria-label="Close dialog" className="rounded-lg px-2 py-1 text-xl text-slate-400 hover:bg-slate-100">?</button>
                    </div>
                    {scheduleError && <p className="mt-4 rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700">{scheduleError}</p>}
                    <form onSubmit={submitSchedule} className="mt-5 grid gap-3 sm:grid-cols-2">
                      <label className="text-xs font-semibold text-slate-700 sm:col-span-2">Schedule name
                        <input required maxLength="80" value={scheduleForm.name} onChange={event => updateScheduleForm('name', event.target.value)} placeholder="Nightly production backup" className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
                      </label>
                      <label className="text-xs font-semibold text-slate-700">Database connection
                        <select required value={scheduleForm.connectionId} onChange={event => {
                          const connectionId = event.target.value;
                          const mappedSftp = activeConnections.find(item => item.databaseConnectionIds.includes(connectionId));
                          updateScheduleForm('connectionId', connectionId);
                          updateScheduleForm('databaseName', '');
                          updateScheduleForm('sftpConnectionId', mappedSftp?.id || '');
                          loadDatabasesForSchedule(connectionId);
                        }} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                          <option value="">Select connection</option>
                          {databaseConnections.map(connection => <option key={connection._id} value={connection._id}>{connection.name}</option>)}
                        </select>
                      </label>
                      <label className="text-xs font-semibold text-slate-700">Database
                        <select required value={scheduleForm.databaseName} onChange={event => updateScheduleForm('databaseName', event.target.value)} disabled={scheduleDatabasesLoading || !scheduleDatabases.length} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm disabled:bg-slate-50">
                          <option value="">{scheduleDatabasesLoading ? 'Loading databases...' : 'Select database'}</option>
                          {scheduleDatabases.map(name => <option key={name} value={name}>{name}</option>)}
                        </select>
                      </label>
                      <label className="text-xs font-semibold text-slate-700 sm:col-span-2">SFTP destination
                        <select required value={scheduleForm.sftpConnectionId} onChange={event => updateScheduleForm('sftpConnectionId', event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                          <option value="">Select mapped SFTP connection</option>
                          {activeConnections.filter(item => item.databaseConnectionIds.includes(scheduleForm.connectionId)).map(connection => (
                            <option key={connection.id} value={connection.id}>{connection.name} ? {connection.remoteDirectory}</option>
                          ))}
                        </select>
                      </label>
                      <label className="text-xs font-semibold text-slate-700">Frequency
                        <select value={scheduleForm.frequency} onChange={event => updateScheduleForm('frequency', event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                          <option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option>
                        </select>
                      </label>
                      {scheduleForm.frequency === 'weekly' && (
                        <label className="text-xs font-semibold text-slate-700">Day of week
                          <select value={scheduleForm.dayOfWeek} onChange={event => updateScheduleForm('dayOfWeek', event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                            {['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'].map((day, index) => <option key={day} value={index}>{day}</option>)}
                          </select>
                        </label>
                      )}
                      {scheduleForm.frequency === 'monthly' && (
                        <label className="text-xs font-semibold text-slate-700">Day of month
                          <select value={scheduleForm.dayOfMonth} onChange={event => updateScheduleForm('dayOfMonth', event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
                            {Array.from({ length: 28 }, (_, index) => index + 1).map(day => <option key={day} value={day}>{day}</option>)}
                          </select>
                        </label>
                      )}
                      <label className="text-xs font-semibold text-slate-700">Run time
                        <input required type="time" value={scheduleForm.time} onChange={event => updateScheduleForm('time', event.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm" />
                      </label>
                      <label className="text-xs font-semibold text-slate-700">Timezone (IANA)
                        <input required maxLength="80" value={scheduleForm.timeZone} onChange={event => updateScheduleForm('timeZone', event.target.value)} placeholder="Asia/Kolkata" className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm font-normal" />
                      </label>
                      <label className="flex items-center gap-2 text-xs font-medium text-slate-600 sm:col-span-2">
                        <input type="checkbox" checked={scheduleForm.notifyOnCompletion} onChange={event => updateScheduleForm('notifyOnCompletion', event.target.checked)} />
                        Email me after each scheduled backup completes or fails
                      </label>
                      <div className="flex justify-end gap-2 border-t border-slate-100 pt-4 sm:col-span-2">
                        <button type="button" onClick={() => setScheduleFormOpen(false)} className="rounded-lg border border-slate-200 px-4 py-2 text-xs font-bold text-slate-600">Cancel</button>
                        <button type="submit" disabled={scheduleSaving || scheduleDatabasesLoading} className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-bold text-white disabled:opacity-50">{scheduleSaving ? 'Saving?' : scheduleEditingId ? 'Save Schedule' : 'Create Schedule'}</button>
                      </div>
                    </form>
                  </section>
                </div>
              )}
              <label className="sftp-field">SHA-256 host-key fingerprint
                <div className="sftp-input-wrap">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M4.3 9a8 8 0 0 1 15.4 0M4.3 15a8 8 0 0 0 15.4 0M12 3v18"/></svg>
                  <input value={form.hostKeySha256} onChange={event => updateForm('hostKeySha256', event.target.value)} placeholder="Enter fingerprint (optional)" className="font-mono" />
                </div>
              </label>
              <label className="sftp-field">Remote root directory
                <div className="sftp-input-wrap">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h7l2 2h9v10H3Z"/></svg>
                  <input required value={form.remoteDirectory} onChange={event => updateForm('remoteDirectory', event.target.value)} placeholder="/backups/" className="font-mono" />
                </div>
              </label>
              <label className="sftp-field">Description
                <div className="sftp-input-wrap">
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h10"/></svg>
                  <input maxLength="240" value={form.description} onChange={event => updateForm('description', event.target.value)} placeholder="Optional connection purpose" />
                </div>
              </label>
              <fieldset className="sftp-mappings sftp-wide">
                <legend className="text-xs font-semibold text-slate-700">Optional database backup mappings</legend>
                <div className="sftp-mapping-list">
                  {databaseConnections.map(connection => (
                    <label key={connection._id} className="flex items-center gap-2 text-xs text-slate-600">
                      <input
                        type="checkbox"
                        checked={form.databaseConnectionIds.includes(connection._id)}
                        onChange={event => updateForm('databaseConnectionIds', event.target.checked
                          ? [...form.databaseConnectionIds, connection._id]
                          : form.databaseConnectionIds.filter(id => id !== connection._id))}
                      />
                      {connection.name}
                    </label>
                  ))}
                  {!databaseConnections.length && <p className="text-xs text-slate-400">No database connections available.</p>}
                </div>
              </fieldset>
              <div className="sftp-modal-footer sftp-wide">
                <button type="button" onClick={() => setFormOpen(false)} className="sftp-btn sftp-btn-cancel">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
                  Cancel
                </button>
                {!editingId && <button type="button" disabled={saving} onClick={testFormConnection} className="sftp-btn sftp-btn-test">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
                  {saving ? 'Testing...' : 'Test Connection'}
                </button>}
                <button type="submit" disabled={saving || (!editingId && testedSignature !== JSON.stringify(connectionPayload(form)))} className="sftp-btn sftp-btn-save">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M5 3h12l3 3v15H5Z"/><path d="M8 3v6h8V3M8 21v-6h8v6"/></svg>
                  {saving ? 'Saving...' : editingId ? 'Save & Verify' : 'Save Connection'}
                </button>
              </div>
            </form>
          </section>
        </div>
      )}
    </div>
  );
}
