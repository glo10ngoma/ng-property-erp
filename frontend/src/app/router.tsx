import { Navigate, Route, Routes } from 'react-router-dom';
import { AppLayout } from '../core/layout/AppLayout';
import { PermissionGuard } from '../core/auth/PermissionGuard';
import { ProtectedRoute } from '../core/auth/ProtectedRoute';
import { useAuth } from '../core/auth/AuthContext';
import { resolvePostAuthDestination } from '../core/auth/auth.service';
import { PlatformRoute, SuperAdminRoute } from '../core/auth/PlatformRoute';
import { ActivityPage } from '../modules/activity/pages/ActivityPage';
import { BuildingsPage } from '../modules/buildings/pages/BuildingsPage';
import { BtpModuleGuard } from '../modules/btp/components/BtpModuleGuard';
import { BtpExpensesPage } from '../modules/btp/pages/BtpPages';
import { BtpProjectFormPage } from '../modules/btp/pages/BtpProjectForm';
import { BtpDashboardPage, BtpProjectsPage } from '../modules/btp/pages/BtpHomePages';
import { BtpBudgetsPage, BtpFinancePage, BtpOperationsPage, BtpReportsPage, BtpStockPage } from '../modules/btp/pages/BtpWorkspacePages';
import { BtpProjectWorkspacePage } from '../modules/btp/pages/BtpProjectWorkspace';
import { BtpPurchasesWorkspacePage, BtpSuppliersPage } from '../modules/btp/pages/BtpSuppliersPage';
import { CashPage } from '../modules/cash/pages/CashPage';
import { CashExpenseCategoriesPage } from '../modules/cash/pages/CashExpenseCategoriesPage';
import { CommunicationsPage } from '../modules/communications/pages/CommunicationsPage';
import { DashboardPage } from '../modules/dashboard/pages/DashboardPage';
import { DocumentsPage } from '../modules/documents/pages/DocumentsPage';
import { InvoicesPage } from '../modules/invoices/pages/InvoicesPage';
import { LeasesPage } from '../modules/leases/pages/LeasesPage';
import { MaintenanceDetailPage, MaintenancePage } from '../modules/maintenance/pages/MaintenancePage';
import { PaymentsPage } from '../modules/payments/pages/PaymentsPage';
import { RentalUnitsPage } from '../modules/rental-units/pages/RentalUnitsPage';
import { ReportsPage } from '../modules/reports/pages/ReportsPage';
import { SalesModuleGuard } from '../modules/sales/components/SalesModuleGuard';
import {
  SalesBuyerDetailPage,
  SalesBuyerFormPage,
  SalesBuyersPage,
  SalesCatalogDetailPage,
  SalesCatalogFormPage,
  SalesCatalogPage,
  SalesHomePage,
  SalesProjectDetailPage,
  SalesProjectFormPage,
  SalesProjectsPage,
} from '../modules/sales/pages/SalesPages';
import {
  SalesReservationDetailPage,
  SalesReservationFormPage,
  SalesReservationsPage,
  SalesSettingsPage,
  SalesSubscriptionDetailPage,
  SalesSubscriptionFormPage,
  SalesSubscriptionsPage,
} from '../modules/sales/pages/SalesV3Pages';
import { SalesCollectionsV33Page } from '../modules/sales/pages/SalesV33Pages';
import { SalesInvoiceDetailV32Page, SalesInvoicesV32Page, SalesSubscriptionFinancialV32Page } from '../modules/sales/pages/SalesV32Pages';
import { ModulePlaceholder } from '../modules/shared/ModulePlaceholder';
import { SettingsPage } from '../modules/settings/pages/SettingsPage';
import { AdvancesPage, AttendanceMonthlyEntryPage, AttendancePage, ContractsPage, EmployeeDetailPage, EmployeesPage, HrReportsPage, LeavesPage, PayrollDetailPage, PayrollPage, PositionsPage, ServicesPage, StaffPage } from '../modules/staff/pages/StaffPage';
import { StockArticlesPage } from '../modules/stock/pages/StockArticlesPage';
import { StockInventoriesPage, StockInventoryDetailPage } from '../modules/stock/pages/StockInventoriesPage';
import { StockMovementDetailPage } from '../modules/stock/pages/StockMovementDetailPage';
import { StockMovementsPage } from '../modules/stock/pages/StockMovementsPage';
import { StockPage } from '../modules/stock/pages/StockPage';
import { StockPurchaseDetailPage } from '../modules/stock/pages/StockPurchaseDetailPage';
import { StockPurchasesPage } from '../modules/stock/pages/StockPurchasesPage';
import { StockReportPage } from '../modules/stock/pages/StockReportPage';
import { TenantsPage } from '../modules/tenants/pages/TenantsPage';
import { UsersPage } from '../modules/users/pages/UsersPage';
import { WorkflowsPage } from '../modules/workflows/pages/WorkflowsPage';
import { PlatformLayout } from '../core/layout/PlatformLayout';
import { BuildingReport } from '../pages/BuildingReport';
import { ArchivesPage } from '../pages/ArchivesPage';
import { BankAccountDetailPage, BankPage } from '../pages/BankPage';
import { CashDetailPage } from '../pages/CashEnterprise';
import { GuaranteeCashPage } from '../pages/GuaranteeCashPage';
import { SyndicCashPage } from '../pages/SyndicCashPage';
import { LeaseDetail } from '../pages/LeaseDetail';
import { LeaseNew } from '../pages/LeaseNew';
import { Login } from '../pages/Login';
import { PaymentDetail } from '../pages/PaymentDetail';
import { ShareholderPayoutBatchDetail } from '../pages/ShareholderPayoutBatchDetail';
import { ShareholderPayoutReceiptPage } from '../pages/ShareholderPayoutReceiptPage';
import { ShareholdersPage } from '../pages/ShareholdersPage';
import { TenantCreditRefundDetail } from '../pages/TenantCreditRefundDetail';
import { TenantCredits } from '../pages/TenantCredits';
import { TreasuryTransferDetailPage } from '../pages/TreasuryTransfers';
import { ProfilePage } from '../pages/ProfilePage';
import { SelectOrganization } from '../pages/SelectOrganization';
import { BuildingStatementPage, TenantStatementPage, UnitStatementPage } from '../pages/StatementPage';
import { StockDetailPage } from '../pages/StockDetailPage';
import { TenantSituation } from '../pages/TenantSituation';
import { TenantAccountAuditPage } from '../pages/TenantAccountAuditPage';
import { OverdueTenantsReportPage } from '../pages/OverdueTenantsReportPage';
import { LeaseExpirationsPage } from '../pages/LeaseExpirationsPage';
import { TrashPage } from '../pages/TrashPage';
import { UnitDetail } from '../pages/UnitDetail';
import { InvoiceDetailPage } from '../modules/invoices/pages/InvoiceDetailPage';
import { InvoicePrintPage } from '../modules/invoices/pages/InvoicePrintPage';
import {
  PlatformActivityPage,
  PlatformMembershipsPage,
  PlatformModulesPage,
  PlatformOrganizationDetailPage,
  PlatformOrganizationsPage,
  PlatformOverviewPage,
  PlatformRolesPage,
  PlatformSettingsPage,
  PlatformUsersPage,
} from '../modules/platform/pages/PlatformPages';

const guarded = (permission: string, element: JSX.Element) => (
  <PermissionGuard permission={permission}>{element}</PermissionGuard>
);

const salesGuarded = (element: JSX.Element) => (
  <SalesModuleGuard>{element}</SalesModuleGuard>
);

const salesPermissionGuarded = (permission: string, element: JSX.Element) => (
  <SalesModuleGuard>
    <PermissionGuard permission={permission}>{element}</PermissionGuard>
  </SalesModuleGuard>
);

const btpGuarded = (permission: string, element: JSX.Element) => (
  <BtpModuleGuard><PermissionGuard permission={permission}>{element}</PermissionGuard></BtpModuleGuard>
);

export function AppRouter() {
  const { user } = useAuth();
  const unifiedCash = user?.organization_id === 1 || user?.organization_id === 5;
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route element={<ProtectedRoute />}>
        <Route path="/select-organization" element={<SelectOrganization />} />
        <Route element={<PlatformRoute />}>
          <Route path="/platform" element={<PlatformLayout />}>
            <Route index element={<Navigate to="/platform/overview" replace />} />
            <Route path="overview" element={<PlatformOverviewPage />} />
            <Route path="organizations" element={<PlatformOrganizationsPage />} />
            <Route path="organizations/:id" element={<PlatformOrganizationDetailPage />} />
            <Route path="modules" element={<PlatformModulesPage />} />
            <Route path="memberships" element={<PlatformMembershipsPage />} />
            <Route path="activity" element={<PlatformActivityPage />} />
            <Route path="settings" element={<PlatformSettingsPage />} />
            <Route element={<SuperAdminRoute />}>
              <Route path="users" element={<PlatformUsersPage />} />
              <Route path="roles" element={<PlatformRolesPage />} />
            </Route>
          </Route>
        </Route>
        <Route element={<AppLayout />}>
          <Route index element={<AuthLandingRedirect />} />
          <Route path="/dashboard" element={guarded('dashboard.read', <DashboardPage />)} />
          <Route path="/activity" element={guarded('activity.read', <ActivityPage />)} />
          <Route path="/buildings" element={guarded('buildings.read', <BuildingsPage />)} />
          <Route path="/buildings/:id/report" element={guarded('buildings.read', <BuildingReport />)} />
          <Route path="/statements/building/:id" element={guarded('buildings.read', <BuildingStatementPage />)} />
          <Route path="/buildings/:id" element={guarded('buildings.read', <ModulePlaceholder title="Détail immeuble" />)} />
          <Route path="/rental-units" element={guarded('units.read', <RentalUnitsPage />)} />
          <Route path="/rental-units/:id" element={guarded('units.read', <UnitDetail />)} />
          <Route path="/statements/unit/:id" element={guarded('units.read', <UnitStatementPage />)} />
          <Route path="/units" element={<Navigate to="/rental-units" replace />} />
          <Route path="/units/:id" element={guarded('units.read', <UnitDetail />)} />
          <Route path="/tenants" element={guarded('tenants.read', <TenantsPage />)} />
          <Route path="/tenants/:id/situation" element={guarded('tenants.read', <TenantSituation />)} />
          <Route path="/statements/tenant/:id" element={guarded('tenants.read', <TenantStatementPage />)} />
          <Route path="/tenants/:id" element={guarded('tenants.read', <ModulePlaceholder title="Détail locataire" />)} />
          <Route path="/leases" element={guarded('documents.read', <LeasesPage />)} />
          <Route path="/leases/new" element={guarded('documents.upload', <LeaseNew />)} />
          <Route path="/leases/:id" element={guarded('documents.read', <LeaseDetail />)} />
          <Route path="/trash" element={guarded('leases.trash.read', <TrashPage />)} />
          <Route path="/archives" element={guarded('leases.archives.read', <ArchivesPage />)} />
          <Route path="/invoices" element={guarded('invoices.read', <InvoicesPage />)} />
          <Route path="/invoices/:id" element={guarded('invoices.read', <InvoiceDetailPage />)} />
          <Route path="/invoices/:id/print" element={guarded('invoices.read', <InvoicePrintPage />)} />
          <Route path="/payments" element={guarded('payments.read', <PaymentsPage />)} />
          <Route path="/payments/:id" element={guarded('payments.read', <PaymentDetail />)} />
          <Route path="/bank" element={guarded('bank_accounts.read', <BankPage />)} />
          <Route path="/bank/accounts/:id" element={guarded('bank_accounts.read', <BankAccountDetailPage />)} />
          <Route path="/treasury-transfers/:id" element={guarded('treasury_transfers.read', <TreasuryTransferDetailPage />)} />
          <Route path="/tenant-credits" element={guarded('payments.read', <TenantCredits />)} />
          <Route path="/tenant-credits/refunds/:id" element={guarded('payments.read', <TenantCreditRefundDetail />)} />
          <Route path="/shareholders" element={guarded('shareholders.read', <ShareholdersPage />)} />
          <Route path="/shareholder-payouts/:id" element={guarded('shareholder_payouts.read', <ShareholderPayoutBatchDetail />)} />
          <Route path="/shareholder-payout-lines/:id/receipt" element={guarded('shareholder_payouts.receipt', <ShareholderPayoutReceiptPage />)} />
          <Route path="/profile" element={<ProfilePage />} />
          <Route path="/cash" element={guarded('cash.read', <CashPage />)} />
          <Route path="/guarantee-cash" element={guarded('guarantee_cash.read', <GuaranteeCashPage />)} />
          <Route path="/syndic-cash" element={unifiedCash ? <Navigate to="/cash" replace /> : guarded('cash.read', <SyndicCashPage />)} />
          <Route path="/cash/categories" element={guarded('cash.read', <CashExpenseCategoriesPage />)} />
          <Route path="/cash/:id" element={guarded('cash.read', <CashDetailPage />)} />
          <Route path="/staff" element={guarded('staff.read', <StaffPage />)} />
          <Route path="/staff/:id" element={guarded('staff.read', <Navigate to="/personnel/employees" replace />)} />
          <Route path="/personnel" element={guarded('staff.read', <Navigate to="/personnel/employees" replace />)} />
          <Route path="/personnel/employees" element={guarded('staff.read', <EmployeesPage />)} />
          <Route path="/personnel/employees/:id" element={guarded('staff.read', <EmployeeDetailPage />)} />
          <Route path="/personnel/services" element={guarded('staff.read', <ServicesPage />)} />
          <Route path="/personnel/positions" element={guarded('staff.read', <PositionsPage />)} />
          <Route path="/personnel/contracts" element={guarded('staff.read', <ContractsPage />)} />
          <Route path="/personnel/attendance" element={guarded('staff.read', <AttendancePage />)} />
          <Route path="/personnel/attendance/monthly-entry" element={guarded('staff.read', <AttendanceMonthlyEntryPage />)} />
          <Route path="/personnel/advances" element={guarded('staff.read', <AdvancesPage />)} />
          <Route path="/personnel/leaves" element={guarded('staff.read', <LeavesPage />)} />
          <Route path="/personnel/payroll" element={guarded('staff.read', <PayrollPage />)} />
          <Route path="/personnel/payroll/:id" element={guarded('staff.read', <PayrollDetailPage />)} />
          <Route path="/personnel/reports" element={guarded('staff.read', <HrReportsPage />)} />
          <Route path="/stock" element={guarded('stock.read', <StockPage />)} />
          <Route path="/stock/articles" element={guarded('stock.read', <StockArticlesPage />)} />
          <Route path="/stock/movements" element={guarded('stock.read', <StockMovementsPage />)} />
          <Route path="/stock/movements/:id" element={guarded('stock.read', <StockMovementDetailPage />)} />
          <Route path="/stock/inventories" element={guarded('stock.read', <StockInventoriesPage />)} />
          <Route path="/stock/inventories/:id" element={guarded('stock.read', <StockInventoryDetailPage />)} />
          <Route path="/stock/purchases" element={guarded('stock.read', <StockPurchasesPage />)} />
          <Route path="/stock/purchases/:id" element={guarded('stock.read', <StockPurchaseDetailPage />)} />
          <Route path="/stock/report" element={guarded('reports.read', <StockReportPage />)} />
          <Route path="/stock/:id" element={guarded('stock.read', <StockDetailPage />)} />
          <Route path="/maintenance" element={<Navigate to="/maintenance/dashboard" replace />} />
          <Route path="/maintenance/dashboard" element={guarded('maintenance.read', <MaintenancePage view="dashboard" />)} />
          <Route path="/maintenance/requests" element={guarded('maintenance.read', <MaintenancePage view="requests" />)} />
          <Route path="/maintenance/:id" element={guarded('maintenance.read', <MaintenanceDetailPage />)} />
          <Route path="/reports" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/buildings" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/tenants" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/payments" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/availability" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/overdue" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/cash" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/stock" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/maintenance" element={guarded('reports.read', <ReportsPage />)} />
          <Route path="/reports/tenant-accounts" element={guarded('reports.read', <TenantAccountAuditPage />)} />
          <Route path="/reports/overdue-tenants" element={guarded('reports.read', <OverdueTenantsReportPage />)} />
          <Route path="/reports/lease-expirations" element={guarded('dashboard.read', <LeaseExpirationsPage />)} />
          <Route path="/documents" element={guarded('documents.read', <DocumentsPage />)} />
          <Route path="/communications" element={guarded('communication.read', <CommunicationsPage />)} />
          <Route path="/workflows" element={guarded('workflow.read', <WorkflowsPage />)} />
          <Route path="/sales" element={salesGuarded(<SalesHomePage />)} />
          <Route path="/sales/buyers" element={salesGuarded(<SalesBuyersPage />)} />
          <Route path="/sales/buyers/new" element={salesPermissionGuarded('sales_buyers.create', <SalesBuyerFormPage />)} />
          <Route path="/sales/buyers/:id" element={salesGuarded(<SalesBuyerDetailPage />)} />
          <Route path="/sales/buyers/:id/edit" element={salesPermissionGuarded('sales_buyers.update', <SalesBuyerFormPage />)} />
          <Route path="/sales/projects" element={salesGuarded(<SalesProjectsPage />)} />
          <Route path="/sales/projects/new" element={salesPermissionGuarded('sales_projects.create', <SalesProjectFormPage />)} />
          <Route path="/sales/projects/:id" element={salesGuarded(<SalesProjectDetailPage />)} />
          <Route path="/sales/projects/:id/edit" element={salesPermissionGuarded('sales_projects.update', <SalesProjectFormPage />)} />
          <Route path="/sales/catalog" element={salesGuarded(<SalesCatalogPage />)} />
          <Route path="/sales/catalog/new" element={salesPermissionGuarded('sales_catalog.create', <SalesCatalogFormPage />)} />
          <Route path="/sales/catalog/:id" element={salesGuarded(<SalesCatalogDetailPage />)} />
          <Route path="/sales/catalog/:id/edit" element={salesPermissionGuarded('sales_catalog.update', <SalesCatalogFormPage />)} />
          <Route path="/sales/reservations" element={salesGuarded(<SalesReservationsPage />)} />
          <Route path="/sales/reservations/new" element={salesPermissionGuarded('sales_reservations.create', <SalesReservationFormPage />)} />
          <Route path="/sales/reservations/:id" element={salesGuarded(<SalesReservationDetailPage />)} />
          <Route path="/sales/reservations/:id/edit" element={salesPermissionGuarded('sales_reservations.update', <SalesReservationFormPage />)} />
          <Route path="/sales/subscriptions" element={salesGuarded(<SalesSubscriptionsPage />)} />
          <Route path="/sales/subscriptions/new" element={salesPermissionGuarded('sales_subscriptions.create', <SalesSubscriptionFormPage />)} />
          <Route path="/sales/subscriptions/:id" element={salesGuarded(<SalesSubscriptionDetailPage />)} />
          <Route path="/sales/subscriptions/:id/edit" element={salesPermissionGuarded('sales_subscriptions.update', <SalesSubscriptionFormPage />)} />
          <Route path="/sales/subscriptions/:id/financials" element={salesGuarded(<SalesSubscriptionFinancialV32Page />)} />
          <Route path="/sales/invoices" element={salesPermissionGuarded('sales_invoices.read', <SalesInvoicesV32Page />)} />
          <Route path="/sales/invoices/:id" element={salesPermissionGuarded('sales_invoices.read', <SalesInvoiceDetailV32Page />)} />
          <Route path="/sales/collections" element={salesPermissionGuarded('sales_reports.collection', <SalesCollectionsV33Page />)} />
          <Route path="/sales/settings" element={<Navigate to="/sales/settings/numbering" replace />} />
          <Route path="/sales/settings/*" element={salesPermissionGuarded('sales.settings.manage', <SalesSettingsPage />)} />
          <Route path="/btp" element={btpGuarded('btp.read', <BtpDashboardPage />)} />
          <Route path="/btp/projects" element={btpGuarded('btp.read', <BtpProjectsPage />)} />
          <Route path="/btp/projects/new" element={btpGuarded('btp.projects.create', <BtpProjectFormPage />)} />
          <Route path="/btp/projects/:id" element={btpGuarded('btp.read', <BtpProjectWorkspacePage />)} />
          <Route path="/btp/projects/:id/edit" element={btpGuarded('btp.projects.update', <BtpProjectFormPage />)} />
          <Route path="/btp/expenses" element={btpGuarded('btp.read', <BtpExpensesPage />)} />
          <Route path="/btp/budgets" element={btpGuarded('btp.read', <BtpBudgetsPage />)} />
          <Route path="/btp/purchases" element={btpGuarded('btp.read', <BtpPurchasesWorkspacePage />)} />
          <Route path="/btp/suppliers" element={btpGuarded('btp.read', <BtpSuppliersPage />)} />
          <Route path="/btp/stock" element={btpGuarded('btp.read', <BtpStockPage />)} />
          <Route path="/btp/operations" element={btpGuarded('btp.read', <BtpOperationsPage />)} />
          <Route path="/btp/finance" element={btpGuarded('btp.read', <BtpFinancePage />)} />
          <Route path="/btp/reports" element={btpGuarded('btp.reports.read', <BtpReportsPage />)} />
          <Route element={<SuperAdminRoute />}>
            <Route path="/users" element={guarded('users.read', <UsersPage />)} />
          </Route>
          <Route path="/settings" element={guarded('settings.read', <SettingsPage />)} />
          <Route path="/unauthorized" element={<UnauthorizedPage />} />
        </Route>
      </Route>
      <Route path="/app/*" element={<ClientAppRedirect />} />
      <Route path="*" element={<Navigate to="/activity" replace />} />
    </Routes>
  );
}

function AuthLandingRedirect() {
  const { user } = useAuth();
  return <Navigate to={resolvePostAuthDestination(user)} replace />;
}

function UnauthorizedPage() {
  return (
    <section className="module-placeholder">
      <h1>Accès non autorisé</h1>
      <p>Vous n’avez accès à aucun module disponible pour cette organisation.</p>
    </section>
  );
}

function ClientAppRedirect() {
  const path = window.location.pathname.replace(/^\/app/, '') || '/activity';
  const search = window.location.search;
  const hash = window.location.hash;
  return <Navigate to={`${path}${search}${hash}`} replace />;
}
