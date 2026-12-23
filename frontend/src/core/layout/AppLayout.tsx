import { useEffect, useState } from 'react';
import { Outlet } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';

const COLLAPSED_KEY = 'ng-property-erp.sidebar.collapsed';

export function AppLayout() {
  const [collapsed, setCollapsed] = useState(() => {
    try { return window.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* stockage indisponible */ }
  }, [collapsed]);
  return (
    <div className={`app-shell${collapsed ? ' app-shell-collapsed' : ''}`}>
      <Sidebar collapsed={collapsed} onToggleCollapsed={() => setCollapsed((current) => !current)} />
      <main className="main">
        <Topbar />
        <Outlet />
      </main>
    </div>
  );
}
