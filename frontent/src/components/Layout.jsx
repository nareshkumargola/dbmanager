import { Outlet, useLocation } from 'react-router-dom';
import AppNavbar from './AppNavbar';
import PageBoundary from './PageBoundary';
import { useNavbar } from '../context/NavbarContext';
import { useTrackPageHistory } from '../utils/navHistory';

// Every inner page gets a back button. A page can choose its own target with <Navbar backTo>;
// otherwise connection pages go back to Connections and everything else to the Dashboard.
const defaultBack = (pathname) => {
  if (pathname.startsWith('/connections/')) return { backTo: '/connections', backText: 'Connections' };
  return { backTo: '/dashboard', backText: 'Dashboard' };
};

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
        <PageBoundary><Outlet /></PageBoundary>
      </div>
    );
  }

  const fallback = defaultBack(location.pathname);
  const backTo = navbarConfig.backTo || fallback.backTo;
  const backText = navbarConfig.backTo ? navbarConfig.backText : fallback.backText;

  return (
    <div className="min-h-screen bg-[#f4f7fb] flex flex-col">
      <AppNavbar
        backTo={backTo}
        backText={backText}
        extraLeft={navbarConfig.extraLeft}
      />
      {/* This wrapper never scrolls, but its overflow would stop the profile page's sticky side panel */}
      <div className={`flex-1 flex flex-col min-h-0 ${location.pathname === '/profile' ? '' : 'overflow-y-auto'}`}>
        <PageBoundary><Outlet /></PageBoundary>
      </div>
    </div>
  );
}
