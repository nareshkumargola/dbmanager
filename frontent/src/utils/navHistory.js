import { useEffect, useSyncExternalStore } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

// Remembers the pages visited in this tab, so the back arrow can go to the page the user really
// came from (and name it), wherever they came from. React Router keeps each history entry's
// position in window.history.state.idx, which also keeps browser back/forward in step.

const NAMES = [
  [/^\/dashboard$/, 'Dashboard'],
  [/^\/audit-logs$/, 'Audit Logs'],
  [/^\/system-users$/, 'System Users'],
  [/^\/connections$/, 'Connections'],
  [/^\/connections\/[^/]+\/select-db$/, 'Select Database'],
  [/^\/connections\/[^/]+\/users$/, 'Database Users'],
  [/^\/connections\/[^/]+\/monitor$/, 'Monitor'],
  [/^\/connections\/[^/]+\/binlog$/, 'Binlog'],
  [/^\/connections\/[^/]+\/backup$/, 'Backup'],
  [/^\/connections\/[^/]+(\/db\/[^/]+)?$/, 'Connection'],
  [/^\/query$/, 'Query'],
  [/^\/history$/, 'Query History'],
  [/^\/backup$/, 'Backup'],
  [/^\/slow-queries$/, 'Slow Queries'],
  [/^\/permissions$/, 'Permissions'],
  [/^\/help-docs$/, 'Help & Docs'],
  [/^\/status$/, 'System Status'],
  [/^\/legal-policies$/, 'Legal & Policies'],
  [/^\/mysql\/table\//, 'Table'],
  [/^\/mongo\/collection\//, 'Collection'],
];

export const pageName = (pathname, search = '') => {
  if (pathname === '/profile') return new URLSearchParams(search).get('tab') === 'settings' ? 'Settings' : 'Profile';
  return NAMES.find(([pattern]) => pattern.test(pathname))?.[1] || 'Back';
};

const entries = new Map(); // history position -> { path, label }
let previous = null;
const listeners = new Set();

const subscribe = (listener) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Call once, in the layout that wraps every signed-in page. */
export function useTrackPageHistory() {
  const location = useLocation();
  const navigationType = useNavigationType();

  useEffect(() => {
    const idx = window.history.state?.idx ?? 0;
    // A new page drops anything that was "forward" of here
    if (navigationType === 'PUSH') {
      [...entries.keys()].forEach((key) => { if (key > idx) entries.delete(key); });
    }
    entries.set(idx, { path: `${location.pathname}${location.search}`, label: pageName(location.pathname, location.search) });
    previous = entries.get(idx - 1) || null;
    listeners.forEach((listener) => listener());
  }, [location.pathname, location.search, location.key, navigationType]);
}

/** The page the user came from in this tab, or null (opened directly, or after a reload). */
export function usePreviousPage() {
  return useSyncExternalStore(subscribe, () => previous);
}
