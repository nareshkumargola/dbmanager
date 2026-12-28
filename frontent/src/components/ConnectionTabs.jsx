import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getConnectionId, getConnectionTabInstance, updateConnectionTab } from '../utils/connectionTabs';

const readTabs = (key) => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(saved)) return [];
    return saved.filter((tab) => {
      if (!tab || typeof tab.id !== 'string' || typeof tab.to !== 'string') return false;
      try {
        const url = new URL(tab.to, window.location.origin);
        if (url.origin !== window.location.origin) return false;
        if (tab.id === 'app:sftp') return url.pathname === '/sftp';
        return getConnectionId(url.pathname) === tab.id;
      } catch {
        return false;
      }
    });
  } catch (error) {
    console.error('Could not restore open connection tabs:', error);
    return [];
  }
};

const APP_TAB_DETAILS = {
  'app:sftp': {
    name: 'SFTP Management',
    type: 'SFTP',
  },
};

const updateAppTab = (tabs, id, to) => {
  const current = tabs.find((tab) => tab.id === id);
  if (current) {
    if (current.to === to) return tabs;
    return tabs.map((tab) => tab.id === id ? { ...tab, to } : tab);
  }
  return [...tabs, {
    id,
    to,
    name: APP_TAB_DETAILS[id].name,
    type: APP_TAB_DETAILS[id].type,
    instanceId: `${id}-tab-1`,
    tabNumber: 1,
  }];
};

export default function ConnectionTabs({ connections = [] }) {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const storageKey = `dms.openConnectionTabs.${user?._id || user?.id || user?.email || 'user'}`;
  const [tabState, setTabState] = useState(() => ({
    storageKey,
    route: null,
    tabs: readTabs(storageKey),
  }));
  const activeConnectionId = getConnectionId(location.pathname);
  const activeAppId = location.pathname === '/sftp' ? 'app:sftp' : null;
  const activePath = `${location.pathname}${location.search}${location.hash}`;
  const activeTabInstance = getConnectionTabInstance(location.search);
  let tabs = tabState.tabs;
  if (tabState.storageKey !== storageKey) {
    tabs = readTabs(storageKey);
    if (activeConnectionId) tabs = updateConnectionTab(tabs, activeConnectionId, activePath, activeTabInstance);
    if (activeAppId) tabs = updateAppTab(tabs, activeAppId, activePath);
    setTabState({ storageKey, route: activePath, tabs });
  } else if (tabState.route !== activePath) {
    if (activeConnectionId) tabs = updateConnectionTab(tabs, activeConnectionId, activePath, activeTabInstance);
    if (activeAppId) tabs = updateAppTab(tabs, activeAppId, activePath);
    setTabState({ ...tabState, route: activePath, tabs });
  }
  const connectionsById = useMemo(() => {
    const connectionMap = {};
    for (const connection of connections) {
      connectionMap[String(connection._id)] = {
        name: connection.name,
        type: connection.type,
      };
    }
    return connectionMap;
  }, [connections]);

  useEffect(() => {
    if (tabState.storageKey !== storageKey) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(tabState.tabs));
    } catch (error) {
      console.error('Could not save open connection tabs:', error);
    }
  }, [storageKey, tabState]);

  const connectionTabs = useMemo(() => tabs.map((tab) => ({
    ...tab,
    name: tab.name || connectionsById[tab.id]?.name || `Connection ${tab.id.slice(-4)}`,
    type: tab.type || connectionsById[tab.id]?.type,
  })).map((tab) => {
    const sameConnectionCount = tabs.filter((item) => item.id === tab.id).length;
    const sameConnectionIndex = tabs
      .filter((item) => item.id === tab.id)
      .findIndex((item) => item.instanceId === tab.instanceId);
    return {
      ...tab,
      displayName: sameConnectionCount > 1
        ? `${tab.name} ${sameConnectionIndex + 1}`
        : tab.name,
    };
  }), [tabs, connectionsById]);

  const closeTab = (event, tab) => {
    event.stopPropagation();
    const index = tabs.findIndex((item) => (
      tab.instanceId ? item.instanceId === tab.instanceId : item.id === tab.id
    ));
    const nextTab = tabs[index + 1] || tabs[index - 1];
    setTabState((previous) => ({
      ...previous,
      tabs: previous.tabs.filter((item) => (
        tab.instanceId ? item.instanceId !== tab.instanceId : item.id !== tab.id
      )),
    }));
    const isClosingActiveTab = activeTabInstance
      ? tab.instanceId === activeTabInstance
      : activeConnectionId === tab.id || activeAppId === tab.id;
    if (isClosingActiveTab) {
      navigate(nextTab?.to || (tab.id === 'app:sftp' ? '/dashboard' : '/connections'), { replace: true });
    }
  };

  if (!connectionTabs.length) return null;

  return (
    <div className="flex min-h-11 items-center gap-2 border-b border-slate-200 bg-white px-3">
      <nav aria-label="Open database connections" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1">
        {connectionTabs.map((tab) => {
          const isActive = activeTabInstance
            ? tab.instanceId === activeTabInstance
            : tab.id === activeConnectionId || tab.id === activeAppId;
          return (
            <div
              key={tab.instanceId || tab.id}
              className={`group flex max-w-56 shrink-0 items-center gap-2 rounded-t-md border px-2 py-1 text-xs transition ${
                isActive
                  ? 'border-slate-300 border-b-white bg-white font-semibold text-slate-900'
                  : 'border-transparent bg-slate-50 text-slate-600 hover:bg-slate-100'
              }`}
            >
              <button
                type="button"
                onClick={() => navigate(tab.to)}
                title={`${tab.name}${tab.type ? ` (${tab.type})` : ''}`}
                aria-current={isActive ? 'page' : undefined}
                className="flex min-w-0 items-center gap-2 py-1 text-left"
              >
                {isActive && (
                  <span
                    aria-label="Active connection"
                    title="Active connection"
                    className="h-2 w-2 shrink-0 rounded-full bg-emerald-500 shadow-[0_0_0_2px_rgba(16,185,129,0.16)]"
                  />
                )}
                <span className="truncate">{tab.displayName}</span>
                {tab.type && <span className="shrink-0 text-[10px] uppercase text-slate-400">{tab.type}</span>}
              </button>
              <button
                type="button"
                aria-label={`Close ${tab.name} tab`}
                title={`Close ${tab.name} tab`}
                onClick={(event) => closeTab(event, tab)}
                className="rounded px-1 text-slate-400 hover:bg-slate-200 hover:text-slate-800"
              >
                ×
              </button>
            </div>
          );
        })}
      </nav>
      <button
        type="button"
        onClick={() => navigate('/connections')}
        className="shrink-0 rounded-md px-2.5 py-1.5 text-xs font-semibold text-teal-700 hover:bg-teal-50"
      >
        + Open connection
      </button>
    </div>
  );
}
