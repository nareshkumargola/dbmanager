import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import API from '../api/axios';
import { useAuth } from '../context/AuthContext';

// The main menu, opened from the menu button in the navbar on every page.
// variant "push": sits beside the page and moves it (the dashboard).
// variant "overlay": slides over the page (every other page).
// A click anywhere in it, a click on an empty spot outside it, or Escape closes it.

const MENU = [
  {
    section: 'Main Menu',
    items: [
      { key: 'dashboard', label: 'Dashboard', tone: '#2563eb', to: '/dashboard', icon: <path d="M4 13h6V4H4zM14 20h6v-9h-6zM14 4v4h6V4zM4 20h6v-3H4z" /> },
      { key: 'connections', label: 'Connections', tone: '#0d9488', to: '/connections', count: true, icon: <><ellipse cx="12" cy="6" rx="7" ry="3" /><path d="M5 6v6c0 1.7 3.1 3 7 3s7-1.3 7-3V6M5 12v6c0 1.7 3.1 3 7 3s7-1.3 7-3v-6" /></> },
      { key: 'sftp', label: 'SFTP Manage', tone: '#0891b2', to: '/sftp', icon: <><path d="M4 7h16M4 12h16M4 17h16" /><circle cx="7" cy="7" r="1" fill="currentColor" /><circle cx="7" cy="12" r="1" fill="currentColor" /><circle cx="7" cy="17" r="1" fill="currentColor" /></> },
      { key: 'audit-logs', label: 'Audit Logs', tone: '#7c3aed', to: '/audit-logs', icon: <><rect x="5" y="3" width="14" height="18" rx="2.5" /><path d="M9 8h6M9 12h6M9 16h4" /></> },
    ],
  },
  {
    section: 'Administration',
    items: [
      { key: 'users', label: 'System Users & Roles', tone: '#059669', to: '/system-users', icon: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0113 0M16 4.5a3.5 3.5 0 010 7M18 14.5a5.5 5.5 0 013.5 5.5" /></> },
      { key: 'permissions', label: 'Permissions', tone: '#d97706', to: '/permissions', icon: <><path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.3-7.5 9.5-4.3-1.2-7.5-4.9-7.5-9.5V6L12 3z" /><path d="M8.8 12.2l2.2 2.2 4.3-4.6" /></> },
    ],
  },
  {
    section: 'Help & Account',
    items: [
      { key: 'settings', label: 'Settings', tone: '#475569', to: '/profile?tab=settings', icon: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1" /></> },
      { key: 'status', label: 'System Status', tone: '#0891b2', to: '/status', icon: <path d="M3 12h4l3-8 4 16 3-8h4" /> },
      { key: 'help', label: 'Help & Docs', tone: '#db2777', to: '/help-docs', icon: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9a2.5 2.5 0 015 .5c0 1.7-2.5 2-2.5 3.5M12 17h.01" /></> },
    ],
  },
];

// Which menu item the current page belongs to
const activeKeyFor = (pathname, search) => {
  if (pathname === '/dashboard') return 'dashboard';
  if (pathname === '/audit-logs') return 'audit-logs';
  if (pathname.startsWith('/sftp')) return 'sftp';
  if (pathname === '/system-users') return 'users';
  if (pathname.startsWith('/connections')) return 'connections';
  if (pathname.startsWith('/permissions')) return 'permissions';
  if (pathname.startsWith('/status')) return 'status';
  if (pathname.startsWith('/help-docs')) return 'help';
  if (pathname.startsWith('/profile') && /tab=settings/.test(search)) return 'settings';
  return '';
};

const CONTROLS = 'button, a, input, select, textarea, label, summary, [role="button"], [role="tab"], '
  + '[role="menuitem"], [role="option"], [role="switch"], [contenteditable="true"], [tabindex]:not([tabindex="-1"])';

export default function AppSidebar({ open, onClose, connections, variant = 'push' }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [fetched, setFetched] = useState(null);
  const activeKey = activeKeyFor(location.pathname, location.search);

  // Pages other than the dashboard do not have the connection list, so read it when the menu first opens
  useEffect(() => {
    if (!open || connections || fetched) return undefined;
    let active = true;
    API.get('/connections')
      .then((res) => { if (active) setFetched(res.data.connections || []); })
      .catch(() => { if (active) setFetched([]); });
    return () => { active = false; };
  }, [open, connections, fetched]);

  // A click on an empty spot outside the menu hides it, and so does Escape.
  // Buttons, links and form fields keep doing their own job and leave it open.
  useEffect(() => {
    if (!open) return undefined;
    const hideOnEmptyClick = (event) => {
      const target = event.target;
      if (event.button !== 0 || !(target instanceof Element) || !target.isConnected) return;
      if (target.closest('.dash-sidebar, [role="dialog"], [aria-modal="true"]')) return;
      if (target.closest(CONTROLS)) return;
      // Dragging to select text ends in a click too, and should not hide the menu
      if (window.getSelection && !window.getSelection().isCollapsed) return;
      onClose();
    };
    const hideOnEscape = (event) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose();
    };
    document.addEventListener('click', hideOnEmptyClick);
    document.addEventListener('keydown', hideOnEscape);
    return () => {
      document.removeEventListener('click', hideOnEmptyClick);
      document.removeEventListener('keydown', hideOnEscape);
    };
  }, [open, onClose]);

  const list = connections || fetched || [];
  const connectedCount = list.filter((c) => c.status !== 'disconnected').length;
  const overlay = variant === 'overlay';

  return (
    <>
      {open && (
        <button
          type="button"
          aria-label="Close sidebar"
          onClick={onClose}
          className={`fixed inset-0 z-30 ${overlay ? 'bg-slate-900/25' : 'bg-slate-900/20 md:hidden'}`}
        />
      )}
      {/* A click anywhere in the sidebar hides it. A menu item does its job first. */}
      <aside
        onClick={onClose}
        aria-hidden={!open}
        inert={!open}
        className={`dash-sidebar ${open ? 'is-open' : 'is-closed'} ${overlay ? 'is-overlay fixed z-40' : 'fixed md:sticky z-30'} w-60 shrink-0 flex-col justify-between top-0 left-0 h-screen overflow-y-auto transition-colors duration-300`}
      >
        <div>
          {/* Who is signed in */}
          <div className="dash-side-user">
            <span className="dash-side-avatar" aria-hidden="true">
              {(user?.name || '?').split(/\s+/).filter(Boolean).map((word) => word[0]).join('').slice(0, 2).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1">
              <span className="dash-side-user-name">{user?.name || 'Signed in'}</span>
              <span className="dash-side-user-role">{user?.role === 'admin' ? 'Administrator' : 'Developer'}</span>
            </span>
          </div>

          <nav className="dash-side-nav" aria-label="Main menu">
            {MENU.map((group, groupIndex) => (
              <div key={group.section} className={groupIndex > 0 ? 'mt-3' : ''}>
                <p className="dash-nav-label mb-1.5">{group.section}</p>
                <div className="space-y-0.5">
                  {group.items.map((item) => {
                    const isActive = item.key === activeKey;
                    return (
                      <button
                        key={item.key}
                        type="button"
                        onClick={() => navigate(item.to)}
                        aria-current={isActive ? 'page' : undefined}
                        style={{ '--c': item.tone }}
                        className={`dash-nav-item w-full flex items-center gap-3 px-2.5 py-1.5 rounded-xl text-[13px] font-medium text-slate-600 cursor-pointer ${isActive ? 'is-active' : ''}`}
                      >
                        <span className="dash-nav-icon">
                          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            {item.icon}
                          </svg>
                        </span>
                        <span className="truncate">{item.label}</span>
                        {item.count && list.length > 0 && <span className="dash-nav-count">{list.length}</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        </div>

        {/* Sidebar bottom: how many connections are online, with a way to the status page */}
        <div className="p-3">
          <div className={`dash-side-card ${connectedCount < list.length ? 'is-warn' : ''}`}>
            <div className="flex items-start justify-between gap-2">
              <div>
                <span className="dash-side-card-label">Connections online</span>
                <span className="dash-side-card-value">
                  {connectedCount}
                  <small> / {list.length}</small>
                </span>
              </div>
              <img src="/assets/sidebar_graphic.png" alt="" aria-hidden="true" className="dash-side-card-art" />
            </div>
            <div className="dash-health-bar mt-2">
              <span style={{ width: `${list.length ? (connectedCount / list.length) * 100 : 0}%` }} />
            </div>
            <p className="dash-side-card-note">
              {list.length === 0
                ? 'No connections yet'
                : connectedCount === list.length
                  ? 'All connections are reachable'
                  : `${list.length - connectedCount} not reachable`}
            </p>
            <button type="button" className="dash-side-card-btn" onClick={() => navigate('/status')}>
              System Status
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
