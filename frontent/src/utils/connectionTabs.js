export const getConnectionId = (pathname) => {
  const match = pathname.match(/^\/connections\/([^/]+)(?:\/|$)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
};

export const updateConnectionTab = (tabs, id, to) => {
  const current = tabs.find((tab) => tab.id === id);
  if (current) {
    if (current.to === to) return tabs;
    return tabs.map((tab) => tab.id === id ? { ...tab, to } : tab);
  }
  return [...tabs, { id, to }];
};
