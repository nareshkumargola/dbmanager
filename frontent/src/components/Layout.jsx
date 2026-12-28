import { useCallback, useState } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import AppNavbar from './AppNavbar';
import AppSidebar from './AppSidebar';
import AppFooter from './AppFooter';
import PageBoundary from './PageBoundary';
import { useNavbar } from '../context/NavbarContext';
import { useTrackPageHistory } from '../utils/navHistory';

// Every inner page gets a back button. A page can choose its own target with <Navbar backTo>;
// otherwise connection pages go back to Connections and everything else to the Dashboard.
const defaultBack = (pathname) => {
  if (pathname.startsWith('/connections/')) return { backTo: '/connections', backText: 'Connections' };
  return { backTo: '/dashboard', backText: 'Dashboard' };
};

// Navbar with the menu button, and the menu itself sliding over the page.
// The menu belongs to the page it was opened on, so moving to another page closes it.
function PageSidebar({ locationKey, backTo, backText, extraLeft }) {
  const [openOn, setOpenOn] = useState(null);
  const open = openOn === locationKey;
  const close = useCallback(() => setOpenOn(null), []);
  return (
    <>
      <AppSidebar open={open} onClose={close} variant="overlay" />
      <AppNavbar
        onToggleSidebar={() => setOpenOn(open ? null : locationKey)}
        sidebarOpen={open}
        backTo={backTo}
        backText={backText}
        extraLeft={extraLeft}
      />
    </>
  );
}

export default function Layout() {
  const { navbarConfig } = useNavbar();
  const location = useLocation();
  // Remember where the user came from, for the back arrow on every page
  useTrackPageHistory();
  // These pages render AppNavbar themselves (they wire in the sidebar toggle)
  const isCustomLayout = ['/dashboard', '/audit-logs', '/system-users'].includes(location.pathname);

  if (isCustomLayout) {
    return (
      <div className="min-h-screen bg-[#f4f7fb] flex flex-col">
        <div className="flex-1 flex flex-col min-h-0">
          <PageBoundary><Outlet /></PageBoundary>
        </div>
        <AppFooter />
      </div>
    );
  }

  const fallback = defaultBack(location.pathname);
  const backTo = navbarConfig.backTo || fallback.backTo;
  const backText = navbarConfig.backTo ? navbarConfig.backText : fallback.backText;

  return (
    <div className="min-h-screen bg-[#f4f7fb] flex flex-col">
      <PageSidebar locationKey={location.key} backTo={backTo} backText={backText} extraLeft={navbarConfig.extraLeft} />
      {/* This wrapper never scrolls, but its overflow would stop the profile page's sticky side panel */}
      <div className={`flex-1 flex flex-col min-h-0 ${location.pathname === '/profile' ? '' : 'overflow-y-auto'}`}>
        <PageBoundary><Outlet /></PageBoundary>
      </div>
      <AppFooter />
    </div>
  );
}
