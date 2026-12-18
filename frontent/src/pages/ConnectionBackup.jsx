import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import API from '../api/axios';
import Navbar from '../components/Navbar';
import SftpBackupPanel from '../components/SftpBackupPanel';
import SftpRestorePanel from '../components/SftpRestorePanel';
import { useAuth } from '../context/AuthContext';

export default function ConnectionBackup() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { id } = useParams();
  const isAdmin = user?.role === 'admin';
  const isDenied = user?.role !== 'admin' && user?.permissions && !user.permissions.backup;

  const [connectionName, setConnectionName] = useState('');
  const [connection, setConnection] = useState(null);
  const [backupLoading, setBackupLoading] = useState(false);
  const [backupMsg, setBackupMsg] = useState('');
  const [backupError, setBackupError] = useState('');
  const [loading, setLoading] = useState(true);

  // Export / Import backup states
  const [activeTab, setActiveTab] = useState('selective'); // 'selective' or 'import'
  const [databases, setDatabases] = useState([]); // [{ name, tables: [], loaded: false, expanded: false }]
  const [selections, setSelections] = useState({}); // { [dbName]: string[] }
  const [dbsLoading, setDbsLoading] = useState(false);
  const [tablesLoading, setTablesLoading] = useState({}); // { [dbName]: boolean }
   const [searchQuery, setSearchQuery] = useState('');
 
   // Import backup states
   const [importFile, setImportFile] = useState(null);
   const [importDbName, setImportDbName] = useState('');
   const [importLoading, setImportLoading] = useState(false);
   const [sftpDestinationId, setSftpDestinationId] = useState('');
   const [sftpRefreshToken, setSftpRefreshToken] = useState(0);

  useEffect(() => {
    if (isDenied) return;
    const fetchConnectionDetails = async () => {
      try {
        setLoading(true);
        const connRes = await API.get('/connections');
        const conn = connRes.data.connections.find(c => c._id === id);
        if (!conn) {
          throw new Error('Connection not found in your list! Please go back to the Connections page and select it again.');
        }
        setConnectionName(conn.name);
        setConnection(conn);

        setDbsLoading(true);
        const dbRes = await API.get(`/connections/${id}/databases`);
        if (dbRes.data?.success) {
          setDatabases(dbRes.data.databases.map(dbName => ({
            name: dbName,
            tables: [],
            tableSizes: {},
            loaded: false,
            expanded: false
          })));
        }
      } catch (err) {
        console.error('Error loading backup page connection configs:', err);
        setBackupError(err.response?.data?.message || err.message || 'Failed to load connection details.');
      } finally {
        setDbsLoading(false);
        setLoading(false);
      }
    };
    fetchConnectionDetails();
  }, [id, isDenied]);

  if (isDenied) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center p-6 text-left">
        <div className="bg-white rounded-2xl border border-gray-200 p-8 max-w-md text-center shadow-lg">
          <p className="text-4xl mb-4">🚫</p>
          <h2 className="text-lg font-bold text-gray-900 mb-2">Access Denied</h2>
          <p className="text-sm text-gray-500 mb-6">You do not have permission to access Backup & Restore features.</p>
          <button onClick={() => navigate('/dashboard')} className="px-6 py-2 bg-gray-900 text-white rounded-lg text-sm hover:bg-gray-800 transition font-bold shadow-sm">
            Go to Dashboard
          </button>
        </div>
      </div>
    );
  }

  const formatSizeMB = (sizeMB) => {
    const val = parseFloat(sizeMB || 0);
    if (val <= 0.001) return '0.01 MB';
    if (val < 1) {
      const kb = (val * 1024).toFixed(2);
      return `${kb} KB`;
    }
    if (val >= 1024) {
      const gb = (val / 1024).toFixed(2);
      return `${gb} GB`;
    }
    return `${val.toFixed(2)} MB`;
  };

  const getTotalSelectedBackupSize = () => {
    let totalSizeMB = 0;
    Object.entries(selections).forEach(([dbName, selectedTables]) => {
      const dbObj = databases.find(d => d.name === dbName);
      const sizesMap = dbObj?.tableSizes || {};
      selectedTables.forEach(tableName => {
        totalSizeMB += (sizesMap[tableName] || 0.01);
      });
    });
    return totalSizeMB;
  };

  const toggleExpandDb = async (dbName) => {
    const dbIndex = databases.findIndex(d => d.name === dbName);
    if (dbIndex === -1) return;

    const db = databases[dbIndex];
    const newDbs = [...databases];

    if (!db.loaded) {
      setTablesLoading(prev => ({ ...prev, [dbName]: true }));
      try {
        const res = await API.get(`/connections/${id}/objects?database=${encodeURIComponent(dbName)}`);
        if (res.data?.success) {
          const type = res.data.type;
          let tableNames = [];
          let tableSizesMap = {};
          const rawItems = type === 'mongodb'
            ? (res.data.result?.collections || [])
            : (res.data.result?.tables || []);

          rawItems.forEach(item => {
            const name = typeof item === 'string' ? item : (item.name || item.table_name || Object.values(item)[0]);
            const sizeMB = typeof item === 'object' && item.sizeMB !== undefined ? parseFloat(item.sizeMB) : 0.01;
            tableNames.push(name);
            tableSizesMap[name] = sizeMB;
          });

          newDbs[dbIndex] = {
            ...db,
            tables: tableNames,
            tableSizes: tableSizesMap,
            loaded: true,
            expanded: !db.expanded,
          };
        }
      } catch (err) {
        console.error(`Error loading tables for DB ${dbName}:`, err);
        setBackupError(`Failed to fetch tables for ${dbName}`);
      } finally {
        setTablesLoading(prev => ({ ...prev, [dbName]: false }));
      }
    } else {
      newDbs[dbIndex] = {
        ...db,
        expanded: !db.expanded,
      };
    }
    setDatabases(newDbs);
  };

  const handleDbCheckboxChange = async (dbName, currentState) => {
    const dbIndex = databases.findIndex(d => d.name === dbName);
    if (dbIndex === -1) return;
    const db = databases[dbIndex];

    let tables = db.tables;
    if (!db.loaded) {
      setTablesLoading(prev => ({ ...prev, [dbName]: true }));
      try {
        const res = await API.get(`/connections/${id}/objects?database=${encodeURIComponent(dbName)}`);
        if (res.data?.success) {
          const type = res.data.type;
          let tableNames = [];
          let tableSizesMap = {};
          const rawItems = type === 'mongodb'
            ? (res.data.result?.collections || [])
            : (res.data.result?.tables || []);

          rawItems.forEach(item => {
            const name = typeof item === 'string' ? item : (item.name || item.table_name || Object.values(item)[0]);
            const sizeMB = typeof item === 'object' && item.sizeMB !== undefined ? parseFloat(item.sizeMB) : 0.01;
            tableNames.push(name);
            tableSizesMap[name] = sizeMB;
          });

          tables = tableNames;
          const newDbs = [...databases];
          newDbs[dbIndex] = {
            ...db,
            tables,
            tableSizes: tableSizesMap,
            loaded: true,
          };
          setDatabases(newDbs);
        }
      } catch (err) {
        console.error(`Error loading tables for DB ${dbName}:`, err);
        setBackupError(`Failed to fetch tables for ${dbName} selection`);
        setTablesLoading(prev => ({ ...prev, [dbName]: false }));
        return;
      } finally {
        setTablesLoading(prev => ({ ...prev, [dbName]: false }));
      }
    }

    setSelections(prev => {
      const nextSelections = { ...prev };
      if (currentState === 'all') {
        // Uncheck all
        delete nextSelections[dbName];
      } else {
        // Check all
        nextSelections[dbName] = [...tables];
      }
      return nextSelections;
    });
  };

  const handleTableCheckboxChange = (dbName, tableName) => {
    setSelections(prev => {
      const nextSelections = { ...prev };
      const currentSelected = nextSelections[dbName] || [];

      if (currentSelected.includes(tableName)) {
        nextSelections[dbName] = currentSelected.filter(t => t !== tableName);
        if (nextSelections[dbName].length === 0) {
          delete nextSelections[dbName];
        }
      } else {
        nextSelections[dbName] = [...currentSelected, tableName];
      }
      return nextSelections;
    });
  };

  const getDbSelectionState = (db) => {
    const selected = selections[db.name];
    if (!selected || selected.length === 0) return 'none';
    if (!db.loaded) return 'all'; // If not loaded but exists in selections, assume all checked
    if (selected.length === db.tables.length) return 'all';
    return 'partial';
  };

  const takeSelectedBackup = async () => {
    const totalDbsSelected = Object.keys(selections).length;
    if (totalDbsSelected === 0) {
      setBackupError('Please select at least one database or table to generate backup!');
      return;
    }

    setBackupLoading(true);
    setBackupError('');
    setBackupMsg('');
    try {
      const res = await API.post(`/backup/download`, {
        connectionId: id,
        selections,
        ...(sftpDestinationId ? { sftpDestinationId } : {}),
      }, {
        responseType: 'blob',
      });
      const fileExt = connection?.type === 'mongodb' ? 'json' : 'sql';
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', `backup_selection_${Date.now()}.${fileExt}`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      const uploadStatus = res.headers?.['x-sftp-upload-status'];
      if (sftpDestinationId && uploadStatus === 'success') {
        setBackupMsg('Backup downloaded and securely uploaded to SFTP.');
        setSftpRefreshToken(value => value + 1);
      } else if (sftpDestinationId && uploadStatus === 'failed') {
        setBackupMsg('Backup downloaded, but SFTP upload failed. Check destination settings and transfer history.');
        setSftpRefreshToken(value => value + 1);
      } else {
        setBackupMsg('Selected backup downloaded successfully!');
      }
    } catch (err) {
      console.error(err);
      setBackupError('Backup of selected items failed!');
    } finally {
      setBackupLoading(false);
    }
  };

  const refreshDatabases = async () => {
    setDbsLoading(true);
    try {
      const res = await API.get(`/connections/${id}/databases`);
      if (res.data?.success) {
        setDatabases(res.data.databases.map(dbName => ({
          name: dbName,
          tables: [],
          tableSizes: {},
          loaded: false,
          expanded: false
        })));
      }
    } catch (err) {
      console.error('Error refreshing databases:', err);
      setBackupError('Failed to refresh databases of this server.');
    } finally {
      setDbsLoading(false);
    }
  };

  const handleImportBackup = async () => {
    if (!importFile) return;
    if (!importDbName.trim()) {
      setBackupError('Please specify a target database name!');
      return;
    }

    const isMongo = connection?.type === 'mongodb';
    const confirmMsg = connection?.type === 'oracle'
      ? `Restore this Oracle backup into schema "${connection.username}"? Existing tables contained in the backup will be dropped and recreated. Other tables will remain.`
      : `Are you sure you want to import this backup file into the database "${importDbName}"? This will overwrite existing tables/collections if they match.`;
    if (!window.confirm(confirmMsg)) return;

    setImportLoading(true);
    setBackupError('');
    setBackupMsg('');
    try {
      const formData = new FormData();
      formData.append('sqlFile', importFile);
      const res = await API.post(
        `/backup/restore?connectionId=${id}&database=${encodeURIComponent(importDbName.trim())}${connection?.type === 'oracle' ? '&replaceSchema=true' : ''}`,
        formData
      );
      if (isMongo) {
        setBackupMsg(`Import successfully completed! Restored ${res.data.collections} collections and ${res.data.documents} documents into database "${importDbName}".`);
      } else if (connection?.type === 'oracle') {
        setBackupMsg(`Oracle restore completed! Recreated ${res.data.tables} tables in schema "${connection.username}".`);
      } else {
        setBackupMsg(`Import successfully completed! Executed ${res.data.statements} SQL statements into database "${importDbName}".`);
      }
      setImportFile(null);
      setImportDbName('');
      await refreshDatabases();
    } catch (err) {
      setBackupError(err.response?.data?.message || err.response?.data?.error || 'Import failed!');
    } finally {
      setImportLoading(false);
    }
  };

  // Custom checkbox renderer for a consistent premium feel
  const renderCheckbox = (state, onChange) => {
    return (
      <button
        type="button"
        onClick={onChange}
        className="focus:outline-none flex items-center justify-center p-0.5"
      >
        {state === 'all' && (
          <div className="w-4 h-4 rounded bg-indigo-600 flex items-center justify-center text-white transition-all scale-100 hover:bg-indigo-700 shadow-sm">
            <svg className="w-2.5 h-2.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={4}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
            </svg>
          </div>
        )}
        {state === 'partial' && (
          <div className="w-4 h-4 rounded bg-indigo-600 flex items-center justify-center text-white transition-all scale-100 hover:bg-indigo-700 shadow-sm">
            <svg className="w-2 h-0.5 bg-white" viewBox="0 0 10 10"></svg>
          </div>
        )}
        {state === 'none' && (
          <div className="w-4 h-4 rounded border border-gray-300 bg-white transition-all hover:border-gray-400"></div>
        )}
      </button>
    );
  };

  // Total tables selected label
  const getSelectedCountLabel = () => {
    let dbs = 0;
    let tbls = 0;
    Object.entries(selections).forEach(([, tables]) => {
      if (tables.length > 0) {
        dbs++;
        tbls += tables.length;
      }
    });
    if (dbs === 0) return 'No items selected';
    return `${dbs} database(s), ${tbls} table/collection(s) selected`;
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center">
        <div className="text-center">
          <div className="w-10 h-10 border-4 border-gray-300 border-t-gray-800 rounded-full animate-spin mx-auto mb-3"></div>
          <p className="text-gray-500 text-sm">Loading backup details...</p>
        </div>
      </div>
    );
  }

  // Filter databases and their tables
  const filteredDatabases = databases.filter(db => {
    const matchesDbName = db.name.toLowerCase().includes(searchQuery.toLowerCase());
    const matchesTableName = db.tables.some(t => t.toLowerCase().includes(searchQuery.toLowerCase()));
    return matchesDbName || matchesTableName;
  });

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col text-left">
      <Navbar
        backTo="/connections"
        backText="Connections"
        extraLeft={
          <span className="text-sm font-medium text-gray-900">
            💾 {connectionName} (Backup & Restore)
          </span>
        }
      />

      <div className="flex-1 overflow-y-auto bg-gray-50/30">
        <div className="w-[90%] mx-auto py-8 space-y-6">
          
          <div className="bg-white border border-gray-200 rounded-xl p-6 shadow-xs">
            <h2 className="text-lg font-bold text-gray-900">
              {connection?.type === 'oracle' ? 'Oracle Schema Backup & Restore' : 'Server Backup & Restore'}
            </h2>
            <p className="text-xs text-gray-400 mt-1 leading-normal">
              {connection?.type === 'oracle'
                ? 'Export selected table definitions and rows as SQL. Restore replaces only matching tables in this connection user schema. BLOB/BFILE or unsupported columns, standalone indexes, views, sequences, and PL/SQL objects are not included; use Oracle Data Pump for a full-fidelity backup.'
                : `Manage database dumps for this server connection. Select specific databases and tables/collections to download a custom backup file${isAdmin ? ', or restore a file or verified SFTP backup' : ''}.`}
            </p>
          </div>

          {backupError && (
            <div className="bg-red-50 text-red-600 border border-red-100 rounded-xl p-4 text-xs font-semibold leading-normal">
              ⚠️ {backupError}
            </div>
          )}
          
          {backupMsg && (
            <div className="bg-green-50 text-green-700 border border-green-100 rounded-xl p-4 text-xs font-semibold leading-normal">
              ✅ {backupMsg}
            </div>
          )}

          {/* Backup Options Tabs */}
          <div className="flex border-b border-gray-200">
            <button
              onClick={() => setActiveTab('selective')}
              className={`flex-1 pb-2.5 text-xs font-bold border-b-2 text-center transition flex items-center justify-center gap-1.5 ${
                activeTab === 'selective'
                  ? 'text-[#0d9da4]'
                  : 'border-transparent text-gray-400 hover:text-gray-600'
              }`}
              style={activeTab === 'selective' ? { borderColor: '#0d9da4' } : {}}
            >
              🎯 Export Backup
            </button>
            {isAdmin && <button
              onClick={() => setActiveTab('import')}
              className={`flex-1 pb-2.5 text-xs font-bold border-b-2 text-center transition flex items-center justify-center gap-1.5 ${
                activeTab === 'import'
                  ? 'text-[#0d9da4]'
                  : 'border-transparent text-gray-400 hover:text-gray-600'
              }`}
              style={activeTab === 'import' ? { borderColor: '#0d9da4' } : {}}
            >
              📥 Import Backup
            </button>}
          </div>

          {/* Tab 1: Selective Backup */}
          {activeTab === 'selective' && (
            <div className="bg-white rounded-xl border border-gray-250 p-6 shadow-xs flex flex-col gap-4">
              <div>
                <h3 className="text-sm font-bold text-gray-900">Custom Database Selection</h3>
                <p className="text-xs text-gray-400 mt-0.5 leading-normal">
                  Expand database nodes to load and select specific tables. Only the checked items will be included in the backup.
                </p>
              </div>

              {/* Search Box */}
              <div className="relative">
                <input
                  type="text"
                  placeholder="Search databases or tables..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="w-full pl-8 pr-3 py-1.5 border border-gray-250 rounded-lg text-xs outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500/50"
                />
                <span className="absolute left-2.5 top-2 text-gray-400 text-xs">🔍</span>
              </div>

              {/* Selection Tree */}
              <div className="border border-gray-200 rounded-lg max-h-80 overflow-y-auto divide-y divide-gray-100">
                {dbsLoading ? (
                  <div className="p-8 text-center text-xs text-gray-400 flex items-center justify-center gap-2">
                    <div className="w-4 h-4 border-2 border-gray-300 border-t-indigo-600 rounded-full animate-spin"></div>
                    Fetching databases...
                  </div>
                ) : filteredDatabases.length === 0 ? (
                  <div className="p-8 text-center text-xs text-gray-400">
                    No databases or tables match your search.
                  </div>
                ) : (
                  filteredDatabases.map((db) => {
                    const selectionState = getDbSelectionState(db);
                    const selectedTablesCount = selections[db.name]?.length || 0;
                    const isSearching = searchQuery.length > 0;
                    
                    // Filter tables shown based on search query
                    const shownTables = db.tables.filter(t => 
                      t.toLowerCase().includes(searchQuery.toLowerCase()) || 
                      db.name.toLowerCase().includes(searchQuery.toLowerCase())
                    );

                    return (
                      <div key={db.name} className="bg-white">
                        {/* Database Row */}
                        <div className="flex items-center justify-between p-3 hover:bg-gray-50/50 transition">
                          <div className="flex items-center gap-2">
                            {/* Expand button */}
                            <button
                              onClick={() => toggleExpandDb(db.name)}
                              className="w-5 h-5 flex items-center justify-center rounded hover:bg-gray-100 transition"
                            >
                              <svg
                                className={`w-3.5 h-3.5 text-gray-400 transition-transform duration-200 ${
                                  db.expanded || isSearching ? 'rotate-90' : ''
                                }`}
                                fill="none"
                                viewBox="0 0 24 24"
                                stroke="currentColor"
                                strokeWidth={3}
                              >
                                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                              </svg>
                            </button>

                            {/* Checkbox */}
                            {renderCheckbox(selectionState, () => handleDbCheckboxChange(db.name, selectionState))}

                            {/* Database Icon & Name */}
                            <div className="flex items-center gap-1.5 ml-1">
                              <svg className="w-4 h-4 text-indigo-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4m0 5c0 2.21-3.582 4-8 4s-8-1.79-8-4" />
                              </svg>
                              <span className="text-xs font-semibold text-gray-800">{db.name}</span>
                            </div>
                          </div>

                          {/* Selected Count Badge */}
                          <div className="text-[10px] font-bold text-gray-400 bg-gray-100/70 px-2 py-0.5 rounded-full">
                            {selectedTablesCount} selected
                          </div>
                        </div>

                        {/* Tables List */}
                        {(db.expanded || isSearching) && (
                          <div className="pl-9 pr-3 pb-3 pt-1 border-t border-gray-50 bg-gray-50/20 space-y-2">
                            {tablesLoading[db.name] ? (
                              <div className="py-2 text-[10px] text-gray-400 flex items-center gap-1.5">
                                <div className="w-3.5 h-3.5 border-2 border-gray-300 border-t-indigo-600 rounded-full animate-spin"></div>
                                Loading tables...
                              </div>
                            ) : db.loaded && shownTables.length === 0 ? (
                              <div className="py-2 text-[10px] text-gray-400 italic">
                                No tables/collections found
                              </div>
                            ) : (
                              shownTables.map((table) => {
                                const isTableChecked = selections[db.name]?.includes(table) || false;
                                const tableSizeMB = db.tableSizes ? db.tableSizes[table] : 0.01;
                                return (
                                  <div key={table} className="flex items-center justify-between py-1 group hover:bg-gray-100/50 rounded px-1 transition">
                                    <div className="flex items-center gap-2">
                                      {renderCheckbox(
                                        isTableChecked ? 'all' : 'none',
                                        () => handleTableCheckboxChange(db.name, table)
                                      )}
                                      <div className="flex items-center gap-1.5 ml-1">
                                        <svg className="w-3.5 h-3.5 text-emerald-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                                          <path strokeLinecap="round" strokeLinejoin="round" d="M3 10h18M3 14h18m-9-4v8m-7 0h14a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
                                        </svg>
                                        <span className="text-[11px] font-medium text-gray-700 font-mono">{table}</span>
                                      </div>
                                    </div>

                                    {/* Individual Table Size Badge */}
                                    {tableSizeMB !== undefined && (
                                      <span className="text-[10px] font-mono font-bold text-gray-500 bg-gray-100 border border-gray-200 px-1.5 py-0.5 rounded shadow-3xs">
                                        {formatSizeMB(tableSizeMB)}
                                      </span>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Selection Summary with Total Estimated Size */}
              <div className="flex items-center justify-between text-xs text-gray-600 bg-indigo-50/50 border border-indigo-150 rounded-xl p-3.5 flex-wrap gap-2 shadow-3xs select-none">
                <div className="flex items-center gap-2">
                  <span className="font-extrabold text-indigo-800 uppercase tracking-wider text-[11px]">Summary:</span>
                  <span className="font-semibold text-gray-700">{getSelectedCountLabel()}</span>
                </div>

                {Object.keys(selections).length > 0 && (
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">Total Estimated Size:</span>
                    <span className="text-xs font-mono font-extrabold text-indigo-800 bg-indigo-100 border border-indigo-200 px-2.5 py-1 rounded-full shadow-2xs flex items-center gap-1.5 animate-fadeIn">
                      <span>📦</span>
                      <span>{formatSizeMB(getTotalSelectedBackupSize())}</span>
                    </span>
                  </div>
                )}
              </div>

              <SftpBackupPanel
                connectionId={id}
                isAdmin={isAdmin}
                selectedDestinationId={sftpDestinationId}
                onDestinationChange={setSftpDestinationId}
                refreshToken={sftpRefreshToken}
              />

              {/* Action Button */}
              <button
                onClick={takeSelectedBackup}
                disabled={backupLoading || Object.keys(selections).length === 0}
                className="w-full py-2.5 bg-indigo-600 text-white text-xs font-bold rounded-lg hover:bg-indigo-700 disabled:opacity-60 transition shadow-xs flex items-center justify-center gap-2"
              >
                {backupLoading ? (
                  <>
                    <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                    Generating Export Backup...
                  </>
                ) : (
                  sftpDestinationId ? '⬇ Download Backup + Upload to SFTP' : '⬇ Download Export Backup'
                )}
              </button>
            </div>
          )}

          {/* Tab 2: Server-Wide Backup */}


          {/* Tab 3: Import Backup */}
          {activeTab === 'import' && isAdmin && (
            <div className="bg-white rounded-xl border border-gray-250 p-6 shadow-xs flex flex-col gap-4">
              <div>
                <h3 className="text-sm font-bold text-gray-900">Import Database Backup</h3>
                <p className="text-xs text-gray-400 mt-0.5 leading-normal">
                  Upload a {connection?.type === 'mongodb' ? '.json' : '.sql'} backup file and specify a target database name. If the database does not exist, it will be created and populated.
                </p>
              </div>

              {/* Upload Box */}
              <div
                className="border-2 border-dashed border-gray-200 rounded-xl p-8 text-center cursor-pointer hover:border-gray-400 hover:bg-gray-50/50 transition flex flex-col items-center justify-center gap-2"
                onClick={() => document.getElementById('importBackupFile').click()}
              >
                {importFile ? (
                  <div>
                    <p className="text-xs font-bold text-[#0d9da4]">{importFile.name}</p>
                    <p className="text-[10px] text-gray-400 mt-1">{(importFile.size / 1024).toFixed(2)} KB</p>
                  </div>
                ) : (
                  <>
                    <span className="text-3xl">📤</span>
                    <span className="text-xs font-semibold text-gray-400">
                      Click to select a {connection?.type === 'mongodb' ? '.json' : '.sql'} backup file
                    </span>
                  </>
                )}
              </div>

              <input
                id="importBackupFile"
                type="file"
                accept={connection?.type === 'mongodb' ? ".json" : ".sql"}
                onChange={e => {
                  const file = e.target.files[0];
                  const ext = connection?.type === 'mongodb' ? '.json' : '.sql';
                  if (file?.name.endsWith(ext)) {
                    setImportFile(file);
                    setBackupError('');
                  } else {
                    setBackupError(`Only ${ext} files are allowed!`);
                  }
                }}
                className="hidden"
              />

              {importFile && (
                <div className="space-y-3.5 pt-2">
                  {/* Database Name Inputs */}
                  <div>
                    <label className="block text-xs font-bold text-gray-600 mb-1">
                      Enter Database Name (New or Existing)
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. my_imported_db"
                      value={importDbName}
                      onChange={e => setImportDbName(e.target.value)}
                      className="w-full px-3 py-2 border border-gray-200 rounded-lg text-xs outline-none bg-gray-50/50 focus:bg-white focus:border-gray-400 transition"
                    />
                  </div>

                  {databases.length > 0 && (
                    <div>
                      <label className="block text-xs font-bold text-gray-600 mb-1">
                        Or Pick from Existing Databases
                      </label>
                      <select
                        onChange={e => {
                          if (e.target.value) {
                            setImportDbName(e.target.value);
                          }
                        }}
                        defaultValue=""
                        className="w-full px-3 py-2 border border-gray-200 rounded-lg text-xs outline-none bg-gray-50/50 focus:bg-white focus:border-gray-400 transition"
                      >
                        <option value="" disabled>-- Select Database --</option>
                        {databases.map(db => (
                          <option key={db.name} value={db.name}>{db.name}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  <button
                    onClick={handleImportBackup}
                    disabled={importLoading || !importDbName.trim()}
                    style={{ background: '#0d9da4', color: '#ffffff' }}
                    className="w-full py-2.5 text-xs font-bold rounded-lg hover:opacity-90 disabled:opacity-60 transition shadow-xs flex items-center justify-center gap-2"
                  >
                    {importLoading ? (
                      <>
                        <div className="w-3.5 h-3.5 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                        Importing backup into database "{importDbName}"...
                      </>
                    ) : (
                      '⚡ Import Backup Data'
                    )}
                  </button>
                </div>
              )}
              <SftpRestorePanel
                connectionId={id}
                database={importDbName.trim()}
                onRestored={async message => {
                  setBackupMsg(message);
                  setImportFile(null);
                  setImportDbName('');
                  await refreshDatabases();
                  setSftpRefreshToken(value => value + 1);
                }}
              />
            </div>
          )}



        </div>
      </div>
    </div>
  );
}
