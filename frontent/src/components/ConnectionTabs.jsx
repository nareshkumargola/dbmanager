import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import {
  getConnectionId,
  getConnectionTabId,
  updateConnectionTab,
  withConnectionTabId,
} from '../utils/connectionTabs';

const readTabs = (key) => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '[]');
    if (!Array.isArray(saved)) return [];
    return saved.map((tab) => {
      if (!tab || typeof tab.id !== 'string' || typeof tab.to !== 'string') return false;
      try {
        const url = new URL(tab.to, window.location.origin);
        if (url.origin === window.location.origin && tab.id === 'app:sftp') {
          if (url.pathname !== '/sftp') return null;
          return {
            id: 'app:sftp',
            tabId: tab.tabId || 'app:sftp-tab-1',
            to: url.pathname,
          };

          const updateAppTab = (tabs, id, to) => {
            const current = tabs.find((tab) => tab.id === id);
            if (current) {
              if (current.to === to) return tabs;
              return tabs.map((tab) => tab.id === id ? { ...tab, to } : tab);
            }
            return [...tabs, {
              id,
              tabId: 'app:sftp-tab-1',
              to,
            }];
          };
        }
        const connectionId = getConnectionId(url.pathname);
        if (url.origin !== window.location.origin || connectionId !== tab.id) return null;
        const tabId = url.searchParams.get('connectionTab') || tab.tabId || tab.id;
        if (typeof tabId !== 'string') return null;
        return {
          id: connectionId,
          tabId,
          to: withConnectionTabId(`${url.pathname}${url.search}${url.hash}`, tabId),
        };
      } catch {
        return null;
      }
    }).filter(Boolean);
  } catch (error) {
    console.error('Could not restore open connection tabs:', error);
    return [];
  }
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
  const activeTabId = getConnectionTabId(location.search) || activeAppId || activeConnectionId;
  const activePath = `${location.pathname}${location.search}${location.hash}`;
  let tabs = tabState.tabs;
  if (tabState.storageKey !== storageKey) {
    tabs = readTabs(storageKey);
    if (activeConnectionId) tabs = updateConnectionTab(tabs, activeConnectionId, activePath, activeTabId);
    if (activeAppId) tabs = updateAppTab(tabs, activeAppId, activePath);
    setTabState({ storageKey, route: activePath, tabs });
  } else if (tabState.route !== activePath) {
    if (activeConnectionId) tabs = updateConnectionTab(tabs, activeConnectionId, activePath, activeTabId);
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

  const connectionTabs = useMemo(() => {
    const namedTabs = tabs.map((tab) => ({
      ...tab,
      name: tab.id === 'app:sftp'
        ? 'SFTP Management'
        : connectionsById[tab.id]?.name || `Connection ${tab.id.slice(-4)}`,
      type: tab.id === 'app:sftp' ? 'SFTP' : connectionsById[tab.id]?.type,
    }));
    const nameCounts = new Map();
    namedTabs.forEach((tab) => nameCounts.set(tab.name, (nameCounts.get(tab.name) || 0) + 1));
    const nameIndexes = new Map();
    return namedTabs.map((tab) => {
      const index = (nameIndexes.get(tab.name) || 0) + 1;
      nameIndexes.set(tab.name, index);
      return {
        ...tab,
        label: nameCounts.get(tab.name) > 1 ? `${tab.name} ${index}` : tab.name,
      };
    });
  }, [tabs, connectionsById]);

  const closeTab = (event, tabId) => {
    event.stopPropagation();
    const index = tabs.findIndex((tab) => tab.tabId === tabId);
    const nextTab = tabs[index + 1] || tabs[index - 1];
    setTabState((previous) => ({
      ...previous,
      tabs: previous.tabs.filter((tab) => tab.tabId !== tabId),
    }));
    if (activeTabId === tabId) {
      navigate(nextTab?.to || (tabId === 'app:sftp-tab-1' ? '/dashboard' : '/connections'), { replace: true });
    }
  };

  if (!connectionTabs.length) return null;

  return (
    <div className="flex min-h-11 items-center gap-2 border-b border-slate-200 bg-white px-3">
      <nav aria-label="Open database connections" className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1">
        {connectionTabs.map((tab) => {
          const isActive = tab.tabId === activeTabId;
          return (
            <div
              key={tab.tabId}
              className={`group flex max-w-56 shrink-0 items-center gap-2 rounded-t-md border px-2 py-1 text-xs transition ${
                isActive
                  ? 'border-slate-300 border-b-white bg-white font-semibold text-slate-900'
                  : 'border-transparent bg-slate-50 text-slate-600 hover:bg-slate-100'
              }`}
            >
              <button
                type="button"
                onClick={() => navigate(tab.to)}
                title={`${tab.label}${tab.type ? ` (${tab.type})` : ''}`}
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
                <span className="truncate">{tab.label}</span>
                {tab.type && <span className="shrink-0 text-[10px] uppercase text-slate-400">{tab.type}</span>}
              </button>
              <button
                type="button"
                aria-label={`Close ${tab.label} tab`}
                title={`Close ${tab.label} tab`}
                onClick={(event) => closeTab(event, tab.tabId)}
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
