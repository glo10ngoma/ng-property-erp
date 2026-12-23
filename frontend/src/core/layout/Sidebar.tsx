import {
  CalendarClock,
  Activity,
  Archive,
  Boxes,
  BriefcaseBusiness,
  Building2,
  ChevronRight,
  CreditCard,
  FileText,
  FolderOpen,
  Gauge,
  Home,
  HardHat,
  PanelLeft,
  Search,
  Layers,
  LineChart,
  MessageSquare,
  ReceiptText,
  ScrollText,
  Settings,
  ShieldCheck,
  Trash2,
  Users,
  WalletCards,
  Workflow,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import { appConfig } from '../../app/config';
import { Link } from 'react-router-dom';
import { CommandPalette, type PaletteEntry } from './CommandPalette';
import { useAuth } from '../auth/AuthContext';
import { isPlatformSuperAdmin } from '../auth/PlatformRoute';
import { getPaymentsBranding } from '../utils/payments-branding';

type NavLinkItem = {
  type?: 'link';
  to?: string;
  label: string;
  icon: LucideIcon;
  permission?: string;
  moduleCode?: string;
  soon?: boolean;
  superAdminOnly?: boolean;
  /** Date de mise en service (AAAA-MM-JJ) : l'étiquette « Nouveau » s'affiche pendant NEW_MENU_DAYS jours. */
  newSince?: string;
};

type NavSubgroup = {
  type: 'subgroup';
  label: string;
  icon: LucideIcon;
  items: NavLinkItem[];
};

type NavEntry = NavLinkItem | NavSubgroup;

type NavGroup = {
  label: string;
  icon: LucideIcon;
  items: NavEntry[];
};

/** Durée d'affichage de l'étiquette « Nouveau » sur un menu récemment ajouté. */
const NEW_MENU_DAYS = 14;

function isNewMenuItem(item: { newSince?: string }) {
  if (!item.newSince) return false;
  const since = new Date(`${item.newSince}T00:00:00`).getTime();
  if (!Number.isFinite(since)) return false;
  const ageDays = (Date.now() - since) / 86_400_000;
  return ageDays >= -1 && ageDays < NEW_MENU_DAYS;
}

function entriesHaveNewItem(entries: NavEntry[]): boolean {
  return entries.some((entry) => (entry.type === 'subgroup' ? entriesHaveNewItem(entry.items) : isNewMenuItem(entry)));
}

const STORAGE_KEY = 'ng-property-erp.sidebar.open-groups.v2';
const STOCK_GROUP_KEY = 'Stock';

const stockItems: NavLinkItem[] = [
  { to: '/stock/articles', label: 'Articles', icon: Boxes, permission: 'stock.read' },
  { to: '/stock', label: 'État du stock', icon: Boxes, permission: 'stock.read' },
  { to: '/stock/movements', label: 'Mouvements', icon: Boxes, permission: 'stock.read' },
  { to: '/stock/inventories', label: 'Inventaires', icon: Boxes, permission: 'stock.read' },
  { to: '/stock/purchases', label: 'Achats fournisseurs', icon: Boxes, permission: 'stock.read' },
  { to: '/stock/report', label: 'Rapports', icon: FileText, permission: 'reports.read' },
];

const navGroups: NavGroup[] = [
  {
    label: 'Tableau de bord',
    icon: Gauge,
    items: [
      { to: '/activity', label: "Centre d’activité", icon: Activity, permission: 'activity.read' },
      { to: '/dashboard', label: 'Dashboard BI', icon: Gauge, permission: 'dashboard.read' },
      { to: '/reports', label: 'Rapports', icon: FileText, permission: 'reports.read' },
      { to: '/reports/tenant-accounts', label: 'Contrôle comptes', icon: ShieldCheck, permission: 'reports.read' },
      { to: '/reports/overdue-tenants', label: 'Locataires en retard', icon: ReceiptText, permission: 'reports.read' },
      { to: '/reports/lease-expirations', label: 'Échéances des baux', icon: CalendarClock, permission: 'dashboard.read' },
    ],
  },
  {
    label: 'Gestion immobilière',
    icon: Building2,
    items: [
      { to: '/buildings', label: 'Immeubles', icon: Building2, permission: 'buildings.read' },
      { to: '/rental-units', label: 'Appartements', icon: Home, permission: 'units.read' },
      { to: '/tenants', label: 'Locataires', icon: Users, permission: 'tenants.read' },
      { to: '/leases', label: 'Baux & contrats', icon: ScrollText, permission: 'documents.read' },
    ],
  },
  {
    label: 'Finance',
    icon: CreditCard,
    items: [
      { to: '/invoices', label: 'Factures', icon: FileText, permission: 'invoices.read' },
      { to: '/payments', label: 'Paiements', icon: CreditCard, permission: 'payments.read' },
      { to: '/bank', label: 'Banque', icon: CreditCard, permission: 'bank_accounts.read' },
      { to: '/tenant-credits', label: 'Crédits locataires', icon: WalletCards, permission: 'payments.read' },
      { to: '/shareholders', label: 'Actionnaires', icon: Users, permission: 'shareholders.read' },
      { to: '/cash', label: 'Caisse principale', icon: WalletCards, permission: 'cash.read' },
      { to: '/syndic-cash', label: 'Caisse syndic', icon: WalletCards, permission: 'cash.read' },
      { to: '/guarantee-cash', label: 'Caisse garanties locatives', icon: WalletCards, permission: 'guarantee_cash.read' },
    ],
  },
  {
    label: 'Commercial',
    icon: LineChart,
    items: [
      { to: '/sales', label: 'Ventes immobilières', icon: LineChart, permission: 'sales.read', moduleCode: 'SALES' },
    ],
  },
  {
    label: 'Opérations',
    icon: Wrench,
    items: [
      { to: '/maintenance', label: 'Maintenance', icon: Wrench, permission: 'maintenance.read' },
      { to: '/btp', label: 'BTP & chantiers', icon: HardHat, permission: 'btp.read', moduleCode: 'BTP' },
    ],
  },
  {
    label: STOCK_GROUP_KEY,
    icon: Wrench,
    items: stockItems,
  },
  {
    label: 'Ressources humaines',
    icon: BriefcaseBusiness,
    items: [
      { to: '/personnel/employees', label: 'Employés', icon: BriefcaseBusiness, permission: 'staff.read' },
      { to: '/personnel/contracts', label: 'Contrats', icon: ScrollText, permission: 'staff.read' },
      { to: '/personnel/attendance', label: 'Pointage', icon: Gauge, permission: 'staff.read' },
      { to: '/personnel/advances', label: 'Avances', icon: WalletCards, permission: 'staff.read' },
      { to: '/personnel/leaves', label: 'Congés', icon: ReceiptText, permission: 'staff.read' },
      { to: '/personnel/payroll', label: 'Paie', icon: CreditCard, permission: 'staff.read' },
      { to: '/personnel/reports', label: 'Rapports', icon: FileText, permission: 'staff.read' },
    ],
  },
  {
    label: 'Administration',
    icon: Settings,
    items: [
      { to: '/users', label: 'Utilisateurs', icon: ShieldCheck, permission: 'users.read', superAdminOnly: true },
      { to: '/communications', label: 'Communications', icon: MessageSquare, permission: 'communication.read' },
      { label: 'Notifications', icon: MessageSquare, permission: 'communication.read', soon: true },
      { to: '/trash', label: 'Corbeille', icon: Trash2, permission: 'leases.trash.read' },
      { to: '/archives', label: 'Archives', icon: Archive, permission: 'leases.archives.read' },
      { to: '/settings', label: 'Paramètres', icon: Settings, permission: 'settings.read' },
      { to: '/documents', label: 'Documents', icon: FolderOpen, permission: 'documents.read' },
      { to: '/workflows', label: 'Workflows', icon: Workflow, permission: 'workflow.read' },
    ],
  },
];

const defaultOpenGroups: string[] = [];

export function Sidebar({ collapsed, onToggleCollapsed }: { collapsed: boolean; onToggleCollapsed: () => void }) {
  const { can, user, hasModule } = useAuth();
  const location = useLocation();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const paymentsBranding = getPaymentsBranding(user?.organization_id);
  const canAccessSales = Boolean(
    user?.active_modules?.includes('SALES')
    && (user.permissions.includes('sales.read') || user.permissions.includes('*')),
  );
  const hasPermission = (permission?: string) => !permission || can(permission);
  const hasRequiredModule = (moduleCode?: string, permission?: string) => {
    if (moduleCode === 'SALES' || permission === 'sales.read') {
      return canAccessSales;
    }
    return !moduleCode || hasModule(moduleCode);
  };
  const superAdmin = isPlatformSuperAdmin(user);
  const [openGroups, setOpenGroups] = useState<string[]>(() => {
    if (typeof window === 'undefined') return defaultOpenGroups;
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultOpenGroups;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : defaultOpenGroups;
    } catch {
      return defaultOpenGroups;
    }
  });

  const visibleGroups = useMemo(
    () =>
      navGroups
        .map((group) => ({
          ...group,
          items: filterEntries(group.items, hasPermission, hasRequiredModule, superAdmin)
            .filter((entry) => !(entry.type !== 'subgroup' && entry.to === '/syndic-cash' && (user?.organization_id === 1 || user?.organization_id === 5))),
        }))
        .filter((group) => group.items.length > 0),
    [canAccessSales, can, hasModule, superAdmin, user?.organization_id],
  );

  const requiredOpenGroups = useMemo(
    () => collectRequiredOpenGroups(location.pathname, visibleGroups),
    [location.pathname, visibleGroups],
  );

  const effectiveOpenGroups = useMemo(
    () => Array.from(new Set([...openGroups, ...requiredOpenGroups])),
    [openGroups, requiredOpenGroups],
  );

  useEffect(() => {
    if (!requiredOpenGroups.length) return;
    setOpenGroups((current) => {
      const next = Array.from(new Set([...current, ...requiredOpenGroups]));
      return next.length === current.length && next.every((value, index) => value === current[index]) ? current : next;
    });
  }, [requiredOpenGroups]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(openGroups));
  }, [openGroups]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen((current) => !current);
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const paletteEntries = useMemo<PaletteEntry[]>(
    () =>
      visibleGroups.flatMap((group) =>
        group.items.flatMap((entry) =>
          (entry.type === 'subgroup' ? entry.items : [entry])
            .filter((item) => item.to)
            .map((item) => ({ to: item.to as string, label: item.label, group: group.label })),
        ),
      ),
    [visibleGroups],
  );

  function toggleGroup(label: string, isOpen: boolean) {
    if (collapsed) {
      onToggleCollapsed();
      setOpenGroups((current) => (current.includes(label) ? current : [...current, label]));
      return;
    }
    setOpenGroups((current) => (isOpen ? current.filter((item) => item !== label) : [...current, label]));
  }

  const displayName = user?.name || user?.email || 'Utilisateur';
  const initial = displayName.trim().charAt(0).toUpperCase();

  return (
    <aside className="rail" aria-label="Navigation principale">
      <div className="rail-brand">
        <span className="rail-mark" aria-hidden="true"><Layers size={20} /></span>
        <div className="rail-brand-text">
          <strong>{appConfig.name}</strong>
          <span>{user?.organization_name ?? appConfig.versionLabel}</span>
        </div>
      </div>
      <button type="button" className="rail-search" aria-label="Aller à une page" title="Aller à… (Ctrl K)" onClick={() => setPaletteOpen(true)}>
        <Search size={16} />
        <span>Aller à…</span>
        <kbd>Ctrl K</kbd>
      </button>
      <nav className="rail-nav">
        {visibleGroups.map((group) => {
          const Icon = group.icon;
          const isOpen = !collapsed && effectiveOpenGroups.includes(group.label);
          const groupActive = entryListHasActiveRoute(location.pathname, group.items);
          return (
            <section className={`rail-group${groupActive ? ' is-active' : ''}`} key={group.label}>
              <button
                type="button"
                className="rail-group-head"
                aria-expanded={isOpen}
                title={group.label}
                onClick={() => toggleGroup(group.label, isOpen)}
              >
                <Icon size={19} />
                <span>{group.label}{!isOpen && entriesHaveNewItem(group.items) ? <i className="sidebar-new-dot" title="Nouveau" /> : null}</span>
                <ChevronRight className="rail-chevron" size={14} />
              </button>
              {isOpen && (
                <div className="rail-links">
                  {group.items.map((entry) =>
                    entry.type === 'subgroup' ? (
                      <SidebarSubgroup
                        key={entry.label}
                        entry={entry}
                        pathname={location.pathname}
                        openKeys={effectiveOpenGroups}
                        setOpenKeys={setOpenGroups}
                      />
                    ) : (
                      <SidebarLink key={entry.to ?? entry.label} item={entry} pathname={location.pathname} paymentsLabel={paymentsBranding.modulePlural} />
                    ),
                  )}
                </div>
              )}
            </section>
          );
        })}
      </nav>
      <div className="rail-foot">
        <Link className="rail-user" to="/profile" title="Mon profil">
          <span className="rail-avatar">{initial}</span>
          <span className="rail-user-text">
            <strong>{displayName}</strong>
            <span>{user?.organization_role ?? user?.role}</span>
          </span>
        </Link>
        <button
          type="button"
          className="rail-icon-btn"
          aria-label={collapsed ? 'Déplier le menu' : 'Replier le menu'}
          title={collapsed ? 'Déplier le menu' : 'Replier le menu'}
          onClick={onToggleCollapsed}
        >
          <PanelLeft size={18} />
        </button>
      </div>
      {paletteOpen && <CommandPalette entries={paletteEntries} onClose={() => setPaletteOpen(false)} />}
    </aside>
  );
}

function SidebarSubgroup({
  entry,
  pathname,
  openKeys,
  setOpenKeys,
}: {
  entry: NavSubgroup;
  pathname: string;
  openKeys: string[];
  setOpenKeys: Dispatch<SetStateAction<string[]>>;
}) {
  const isOpen = openKeys.includes(entry.label);
  const isActive = entry.items.some((item) => item.to && isRouteActive(pathname, item.to));

  return (
    <div className="rail-subgroup">
      <button
        type="button"
        className={`rail-subhead${isActive ? ' active' : ''}`}
        aria-expanded={isOpen}
        onClick={() => toggleOpenKey(entry.label, setOpenKeys)}
      >
        <span>{entry.label}</span>
        <ChevronRight className="rail-chevron" size={13} />
      </button>
      {isOpen && (
        <div className="rail-sublinks">
          {entry.items.map((item) => <SidebarLink key={item.to ?? item.label} item={item} pathname={pathname} nested />)}
        </div>
      )}
    </div>
  );
}

function SidebarLink({ item, pathname, nested = false, paymentsLabel }: { item: NavLinkItem; pathname: string; nested?: boolean; paymentsLabel?: string }) {
  const className = nested ? 'rail-link rail-link-nested' : 'rail-link';
  const isActive = Boolean(item.to && isRouteActive(pathname, item.to));

  if (item.to) {
    return (
      <NavLink
        to={item.to}
        end={isEndRoute(item.to)}
        className={() => (isActive ? `${className} active` : className)}
        aria-current={isActive ? 'page' : undefined}
      >
        {paymentsLabel && item.to === '/payments' ? paymentsLabel : item.label}
        {isNewMenuItem(item) ? <span className="new-badge rail-new-badge" title="Nouveau module">New</span> : null}
      </NavLink>
    );
  }

  return (
    <span className={`${className} rail-link-soon`}>
      {paymentsLabel && item.to === '/payments' ? paymentsLabel : item.label}
      <small>Bientôt</small>
    </span>
  );
}

function filterEntries(
  entries: NavEntry[],
  can: (permission?: string) => boolean,
  hasModule: (moduleCode?: string, permission?: string) => boolean,
  superAdmin: boolean,
): NavEntry[] {
  return entries
    .map((entry) => {
      if (entry.type === 'subgroup') {
        const items = entry.items.filter((item) => (!item.permission || can(item.permission)) && hasModule(item.moduleCode, item.permission) && (!item.superAdminOnly || superAdmin));
        return { ...entry, items };
      }
      return entry;
    })
    .filter((entry) =>
      entry.type === 'subgroup'
        ? entry.items.length > 0
        : (!entry.permission || can(entry.permission)) && hasModule(entry.moduleCode, entry.permission) && (!entry.superAdminOnly || superAdmin),
    );
}

function collectRequiredOpenGroups(pathname: string, groups: NavGroup[]) {
  const required = new Set<string>();

  for (const group of groups) {
    if (!entryListHasActiveRoute(pathname, group.items)) continue;
    required.add(group.label);
    for (const entry of group.items) {
      if (entry.type === 'subgroup' && entry.items.some((item) => item.to && isRouteActive(pathname, item.to))) {
        required.add(entry.label);
      }
    }
  }

  if (pathname.startsWith('/stock')) {
    required.add(STOCK_GROUP_KEY);
  }

  return Array.from(required);
}

function entryListHasActiveRoute(pathname: string, entries: NavEntry[]) {
  return entries.some((entry) =>
    entry.type === 'subgroup'
      ? entry.items.some((item) => item.to && isRouteActive(pathname, item.to))
      : Boolean(entry.to && isRouteActive(pathname, entry.to)),
  );
}

function toggleOpenKey(label: string, setOpenKeys: Dispatch<SetStateAction<string[]>>) {
  setOpenKeys((current) =>
    current.includes(label) ? current.filter((item) => item !== label) : [...current, label],
  );
}

function isEndRoute(route: string) {
  return route === '/dashboard' || route === '/reports' || route === '/stock' || route === '/personnel/employees';
}

function isRouteActive(pathname: string, route: string) {
  if (route === '/reports') return pathname === route;
  return pathname === route || pathname.startsWith(`${route}/`);
}
