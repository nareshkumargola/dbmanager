export const getConnectionId = (pathname) => {
  const match = pathname.match(/^\/connections\/([^/]+)(?:\/|$)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
};

const TAB_INSTANCE_QUERY = 'dmsTab';

export const getConnectionTabInstance = (search = '') => {
  try {
    return new URLSearchParams(search).get(TAB_INSTANCE_QUERY);
  } catch {
    return null;
  }
};

export const withConnectionTabInstance = (to) => {
  const separator = to.includes('?') ? '&' : '?';
  const instanceId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${to}${separator}${TAB_INSTANCE_QUERY}=${encodeURIComponent(instanceId)}`;
};

export const updateConnectionTab = (tabs, id, to, instanceId = null) => {
  const normalized = tabs.map((tab, index) => (
    tab.instanceId
      ? tab
      : { ...tab, instanceId: `${tab.id}-tab-${index + 1}` }
  ));

  if (instanceId) {
    const current = normalized.find((tab) => tab.instanceId === instanceId);
    if (current) {
      if (current.id === id && current.to === to) return normalized;
      return normalized.map((tab) => (
        tab.instanceId === instanceId ? { ...tab, id, to } : tab
      ));
    }

    const sameConnectionTabs = normalized.filter((tab) => tab.id === id);
    const tabNumber = sameConnectionTabs.length + 1;
    return [...normalized, { id, to, instanceId, tabNumber }];
  }

  const current = normalized.find((tab) => tab.id === id);
  if (current) {
    if (current.to === to) return normalized;
    return normalized.map((tab) => tab.id === id ? { ...tab, to } : tab);
  }
  return [...normalized, { id, to, instanceId: `${id}-tab-1`, tabNumber: 1 }];
};
