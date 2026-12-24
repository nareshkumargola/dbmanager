export const getConnectionId = (pathname) => {
  const match = pathname.match(/^\/connections\/([^/]+)(?:\/|$)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
};

export const getConnectionTabId = (search) => new URLSearchParams(search).get('connectionTab');

export const createConnectionTabId = () => (
  globalThis.crypto?.randomUUID?.()
  || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
);

export const withConnectionTabId = (to, tabId) => {
  const hashIndex = to.indexOf('#');
  const beforeHash = hashIndex === -1 ? to : to.slice(0, hashIndex);
  const hash = hashIndex === -1 ? '' : to.slice(hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  const pathname = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const search = queryIndex === -1 ? '' : beforeHash.slice(queryIndex + 1);
  const params = new URLSearchParams(search);
  params.set('connectionTab', tabId);
  return `${pathname}?${params.toString()}${hash}`;
};

export const updateConnectionTab = (tabs, connectionId, to, tabId = connectionId) => {
  const current = tabs.find((tab) => (tab.tabId || tab.id) === tabId);
  if (current) {
    if (current.to === to) return tabs;
    return tabs.map((tab) => (tab.tabId || tab.id) === tabId ? { ...tab, id: connectionId, tabId, to } : tab);
  }
  return [...tabs, { id: connectionId, tabId, to }];
};
