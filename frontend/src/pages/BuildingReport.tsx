import './building-report-tabs.css';
import { ArrowLeft, Building2, CalendarRange, CheckCircle2, Download, FileSpreadsheet, FileText, Layers, MapPin, Printer, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, invoiceDisplayStatus, money, shortDate } from '../api';
import { EmptyState, PageHeader, StatusBadge } from '../components';

type ReportRow = Record<string, unknown>;

type BuildingReportData = {
  building: ReportRow;
  period: { start: string; end: string };
  finances: {
    invoices: number;
    paid_invoices: number;
    partial_invoices: number;
    unpaid_invoices: number;
    overdue_invoices: number;
    total_invoiced: number;
    total_rent_invoiced: number;
    total_syndic_invoiced: number;
    total_paid: number;
    remaining: number;
  };
  units_total: number;
  occupied_units: number;
  vacant_units: number;
  occupancy_rate: number;
  units: ReportRow[];
  tenant_situations: ReportRow[];
  tenants_paid: ReportRow[];
  tenants_unpaid: ReportRow[];
  payments: ReportRow[];
  paid_invoices: ReportRow[];
  partial_invoices: ReportRow[];
  unpaid_invoices: ReportRow[];
  overdue_invoices: ReportRow[];
};

const months = [
  ['1', 'Janvier'],
  ['2', 'Février'],
  ['3', 'Mars'],
  ['4', 'Avril'],
  ['5', 'Mai'],
  ['6', 'Juin'],
  ['7', 'Juillet'],
  ['8', 'Août'],
  ['9', 'Septembre'],
  ['10', 'Octobre'],
  ['11', 'Novembre'],
  ['12', 'Décembre'],
];

export function BuildingReport() {
  const { id } = useParams();
  const navigate = useNavigate();
  const now = new Date();
  const [filters, setFilters] = useState({
    month: String(now.getMonth() + 1),
    year: String(now.getFullYear()),
    start: '',
    end: '',
    paymentStatus: '',
    tenantId: '',
    unitId: '',
  });
  const [report, setReport] = useState<BuildingReportData | null>(null);
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState('');
  const [activeTab, setActiveTab] = useState('information');

  const queryParams = useMemo(() => {
    const params: Record<string, string> = {};
    if (filters.month && filters.year) {
      params.month = filters.month;
      params.year = filters.year;
    } else {
      if (filters.start) params.start = filters.start;
      if (filters.end) params.end = filters.end;
    }
    if (filters.paymentStatus) params.paymentStatus = filters.paymentStatus;
    if (filters.tenantId) params.tenantId = filters.tenantId;
    if (filters.unitId) params.unitId = filters.unitId;
    return params;
  }, [filters]);

  async function loadReport() {
    if (!id) return;
    setLoading(true);
    try {
      const response = await api.get<BuildingReportData>(`/reports/buildings/${id}`, { params: queryParams });
      setReport(response.data);
    } finally {
      setLoading(false);
    }
  }

  async function sendReminder(row: ReportRow, channel: 'EMAIL' | 'SMS' | 'WHATSAPP') {
    const invoiceId = Number(row.invoice_id ?? row.id);
    if (!invoiceId) return;
    const label = channel === 'EMAIL' ? 'Email' : channel === 'SMS' ? 'SMS' : 'WhatsApp';
    if (!window.confirm(`Envoyer une relance ${label} pour la facture ${text(row.invoice_number)} ?`)) return;
    await api.post(`/reports/invoices/${invoiceId}/remind`, { channel });
    setSuccess(`Relance ${label} envoyée.`);
    await loadReport();
  }

  useEffect(() => {
    loadReport();
  }, [id, queryParams]);

  const tenants = report?.tenant_situations ?? [];
  const units = report?.units ?? [];
  const occupiedUnits = units.filter((unit) => String(unit.status ?? '') === 'OCCUPIED');
  const invoices = [...(report?.paid_invoices ?? []), ...(report?.partial_invoices ?? []), ...(report?.unpaid_invoices ?? [])];
  const exportData = report ? buildReportExport(report, tenants, occupiedUnits, invoices) : null;

  const tabs: Array<{ key: string; label: string; count?: number }> = [
    { key: 'information', label: 'Informations immeuble' },
    { key: 'finances', label: 'Résumé financier' },
    { key: 'tenants', label: 'Locataires de cet immeuble', count: report ? tenants.length : undefined },
    { key: 'units', label: 'Unités / appartements occupés', count: report ? occupiedUnits.length : undefined },
    { key: 'invoices', label: 'Factures de la période', count: report ? invoices.length : undefined },
    { key: 'paid', label: 'Locataires ayant payé', count: report ? report.tenants_paid.length : undefined },
    { key: 'unpaid', label: "Locataires n'ayant pas payé", count: report ? report.tenants_unpaid.length : undefined },
    { key: 'overdue', label: 'Factures en retard', count: report ? report.overdue_invoices.length : undefined },
  ];
  const collectRate = report && Number(report.finances.total_invoiced) > 0
    ? Math.min(100, Math.round((Number(report.finances.total_paid) / Number(report.finances.total_invoiced)) * 100))
    : 0;

  return (
    <section className="br2">
      <PageHeader
        title="Rapport immeuble"
        action={(
          <div className="actions">
            <button className="secondary" onClick={() => navigate('/buildings')}><ArrowLeft size={16} />Retour</button>
            <button className="secondary" onClick={() => navigate(`/statements/building/${id}`)}><FileText size={16} />Relevé de compte</button>
            <button type="button" className="secondary" onClick={() => exportData && exportReportCsv('rapport-immeuble.csv', exportData)}><Download size={16} />CSV</button>
            <button type="button" className="secondary" onClick={() => exportData && exportReportExcel('rapport-immeuble.xls', exportData)}><FileSpreadsheet size={16} />Excel</button>
            <button type="button" className="secondary" onClick={() => window.print()}><Printer size={16} />Imprimer</button>
          </div>
        )}
      />
      {success && <div className="success-message">{success}</div>}

      {report && (
        <div className="br2-hero">
          <div className="br2-hero-title">
            <span><Building2 size={15} />{text(report.building.building_type, 'Résidence')}</span>
            <h3>{text(report.building.name)}</h3>
            <small><MapPin size={12} />{[report.building.address, report.building.commune, report.building.city].filter(Boolean).map(String).join(', ') || '—'}</small>
            <div className="br2-hero-period">Période : <b>{shortDate(report.period.start)} → {shortDate(report.period.end)}</b></div>
          </div>
          <div className="br2-hero-figures">
            <div><span>Occupation</span><strong>{report.occupancy_rate}%</strong><small>{report.occupied_units} / {report.units_total} unités</small></div>
            <div><span>Total facturé</span><strong>{money(report.finances.total_invoiced)}</strong><small>{report.finances.invoices} facture{report.finances.invoices > 1 ? 's' : ''}</small></div>
            <div><span>Total encaissé</span><strong>{money(report.finances.total_paid)}</strong><small>{collectRate}% encaissé</small></div>
            <div className={Number(report.finances.remaining) > 0 ? 'br2-warn' : undefined}><span>Reste à encaisser</span><strong>{money(report.finances.remaining)}</strong><small>{report.overdue_invoices.length} en retard</small></div>
          </div>
        </div>
      )}

      <section className="detail-section report-section br2-filters">
        <h4>Filtres</h4>
        <div className="br2-filter-grid">
          <label><span>Mois</span>
            <select value={filters.month} onChange={(event) => setFilters({ ...filters, month: event.target.value })}>
              <option value="">Mois</option>
              {months.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label><span>Année</span><input type="number" min="2000" max="2100" value={filters.year} onChange={(event) => setFilters({ ...filters, year: event.target.value })} placeholder="Année" /></label>
          <label><span>Du</span><input type="date" value={filters.start} onChange={(event) => setFilters({ ...filters, month: '', start: event.target.value })} /></label>
          <label><span>Au</span><input type="date" value={filters.end} onChange={(event) => setFilters({ ...filters, month: '', end: event.target.value })} /></label>
          <label><span>Statut paiement</span>
            <select value={filters.paymentStatus} onChange={(event) => setFilters({ ...filters, paymentStatus: event.target.value })}>
              <option value="">Tous</option>
              <option value="PAID">Payée</option>
              <option value="PARTIAL">Paiement partiel</option>
              <option value="UNPAID">Non payée</option>
              <option value="OVERDUE">En retard</option>
            </select>
          </label>
          <label><span>Locataire</span>
            <select value={filters.tenantId} onChange={(event) => setFilters({ ...filters, tenantId: event.target.value })}>
              <option value="">Tous les locataires</option>
              {tenants.map((tenant) => <option key={String(tenant.id)} value={String(tenant.id)}>{String(tenant.tenant_name ?? '-')}</option>)}
            </select>
          </label>
          <label><span>Unité</span>
            <select value={filters.unitId} onChange={(event) => setFilters({ ...filters, unitId: event.target.value })}>
              <option value="">Toutes les unités</option>
              {units.map((unit) => <option key={String(unit.id)} value={String(unit.id)}>{String(unit.number ?? '-')}</option>)}
            </select>
          </label>
          <div className="br2-filter-action"><button type="button" onClick={loadReport}><RefreshCw size={16} />Actualiser</button></div>
        </div>
      </section>

      <nav className="building-report-tabs br2-tabs" aria-label="Navigation du rapport immeuble" role="tablist">
        {tabs.map((tab) => (
          <button key={tab.key} type="button" role="tab" id={`building-report-tab-${tab.key}`} aria-controls="building-report-panel" aria-selected={activeTab === tab.key} className={activeTab === tab.key ? 'building-report-tab is-active' : 'building-report-tab'} onClick={() => setActiveTab(tab.key)}>
            {tab.label}{tab.count !== undefined && <b>{tab.count}</b>}
          </button>
        ))}
      </nav>
      {!report && <EmptyState message={loading ? 'Chargement...' : 'Aucune donnée.'} />}
      {report && (
        <div id="building-report-panel" role="tabpanel" aria-labelledby={`building-report-tab-${activeTab}`}>
          {report && activeTab === 'information' && (
            <section className="detail-section report-section">
              <h4>Informations immeuble</h4>
              <div className="br2-info">
                <InfoTile icon={<Building2 size={18} />} label="Nom immeuble" value={text(report.building.name)} />
                <InfoTile icon={<Layers size={18} />} label="Type" value={text(report.building.building_type, 'Résidence')} />
                <InfoTile icon={<MapPin size={18} />} label="Ville" value={text(report.building.city)} />
                <InfoTile icon={<CheckCircle2 size={18} />} label="Statut" value={text(report.building.status, 'Actif')} />
                <InfoTile icon={<MapPin size={18} />} label="Adresse" value={text(report.building.address)} wide />
                <InfoTile icon={<CalendarRange size={18} />} label="Période" value={`${shortDate(report.period.start)} - ${shortDate(report.period.end)}`} wide />
              </div>
              <div className="br2-occ">
                <div className="br2-occ-head"><span>Occupation des unités</span><strong>{report.occupancy_rate}%</strong></div>
                <div className="br2-bar" role="progressbar" aria-label="Taux d'occupation" aria-valuenow={Number(report.occupancy_rate)} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${Math.min(100, Math.max(0, Number(report.occupancy_rate)))}%` }} /></div>
                <div className="br2-occ-legend">
                  <span><b>{report.units_total}</b> unités au total</span>
                  <span className="br2-ok"><b>{report.occupied_units}</b> occupées</span>
                  <span className="br2-bad"><b>{report.vacant_units}</b> libres</span>
                </div>
              </div>
            </section>
          )}
          {activeTab === 'finances' && <section className="detail-section report-section">
            <h4>Résumé financier</h4>
            <div className="br2-kpis">
              <div className="br2-kpi"><span>Total facturé</span><strong>{money(report.finances.total_invoiced)}</strong><small>Loyers {money(report.finances.total_rent_invoiced)} · Syndic {money(report.finances.total_syndic_invoiced)}</small></div>
              <div className="br2-kpi br2-kpi-ok"><span>Total encaissé</span><strong>{money(report.finances.total_paid)}</strong>
                <div className="br2-bar" role="progressbar" aria-label="Part encaissée" aria-valuenow={collectRate} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${collectRate}%` }} /></div>
                <small>{collectRate}% du facturé</small></div>
              <div className={Number(report.finances.remaining) > 0 ? 'br2-kpi br2-kpi-bad' : 'br2-kpi'}><span>Reste à encaisser</span><strong>{money(report.finances.remaining)}</strong><small>{report.overdue_invoices.length} facture{report.overdue_invoices.length > 1 ? 's' : ''} en retard</small></div>
            </div>
            <div className="br2-counts">
              <div className="br2-count"><span>Locataires ayant payé</span><strong>{report.tenants_paid.length}</strong></div>
              <div className="br2-count"><span>Locataires non payeurs</span><strong>{report.tenants_unpaid.length}</strong></div>
              <div className="br2-count"><span>Factures payées</span><strong>{report.paid_invoices.length}</strong></div>
              <div className="br2-count"><span>Factures partielles</span><strong>{report.partial_invoices.length}</strong></div>
              <div className="br2-count"><span>Factures en retard</span><strong>{report.overdue_invoices.length}</strong></div>
              <div className="br2-count"><span>Total loyers facturés</span><strong>{money(report.finances.total_rent_invoiced)}</strong></div>
              <div className="br2-count"><span>Total syndic facturé</span><strong>{money(report.finances.total_syndic_invoiced)}</strong></div>
            </div>
          </section>}

          {activeTab === 'tenants' && <TenantTable rows={tenants} />}
          {activeTab === 'units' && <UnitTable title="Unités / appartements occupés" rows={occupiedUnits} />}
          {activeTab === 'invoices' && <InvoiceTable title="Factures de la période" rows={invoices} />}
          {activeTab === 'paid' && <TenantContactTable title="Locataires ayant payé" rows={report.tenants_paid} />}
          {activeTab === 'unpaid' && <TenantContactTable title="Locataires n'ayant pas payé" rows={report.tenants_unpaid} onRemind={sendReminder} />}
          {activeTab === 'overdue' && <InvoiceTable title="Factures en retard" rows={report.overdue_invoices} onRemind={sendReminder} />}
        </div>
      )}
    </section>
  );
}

function InfoTile({ icon, label, value, wide }: { icon: React.ReactNode; label: string; value: string; wide?: boolean }) {
  return <div className={wide ? 'br2-tile br2-tile-wide' : 'br2-tile'}><span className="br2-tile-icon">{icon}</span><div><small>{label}</small><strong>{value}</strong></div></div>;
}

function SummaryCard({ label, value, wide }: { label: string; value: unknown; wide?: boolean }) {
  return <div className={wide ? 'summary-item summary-item-wide' : 'summary-item'}><span>{label}</span><strong>{String(value ?? '-')}</strong></div>;
}

function TenantTable({ rows }: { rows: ReportRow[] }) {
  return (
    <div className="detail-section report-section">
      <h4>Locataires de cet immeuble</h4>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Locataire</th><th>Téléphone</th><th>Unité</th><th>Bail actif</th><th className="right">Loyer</th><th className="right">Syndic</th><th>Statut paiement</th><th className="right">Total facturé</th><th className="right">Total payé</th><th className="right">Reste</th><th>Devise</th></tr></thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                <td>{text(row.tenant_name)}</td>
                <td>{text(row.phone)}</td>
                <td>{text(row.unit_number)}</td>
                <td>{text(row.lease_status)}</td>
                <td className="right">{amount(leaseRentAmount(row))}</td>
                <td className="right">{amount(row.monthly_syndic_amount)}</td>
                <td><StatusBadge value={String(row.payment_status ?? 'UNPAID')} /></td>
                <td className="right">{amount(row.total_invoiced)}</td>
                <td className="right">{amount(row.total_paid)}</td>
                <td className="right">{amount(row.remaining_amount)}</td>
                <td>USD</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <EmptyState />}
      </div>
    </div>
  );
}

function UnitTable({ title, rows }: { title: string; rows: ReportRow[] }) {
  return (
    <div className="detail-section report-section">
      <h4>{title}</h4>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Unité</th><th>Type</th><th>Statut</th><th className="right">Loyer</th><th className="right">Syndic</th><th className="right">Total mensuel</th><th>Devise</th></tr></thead>
          <tbody>{rows.map((row, index) => <tr key={index}><td>{text(row.number)}</td><td>{text(row.type)}</td><td><StatusBadge value={text(row.status)} /></td><td className="right">{amount(leaseRentAmount(row))}</td><td className="right">{amount(row.monthly_syndic_amount)}</td><td className="right">{amount(leaseRentAmount(row) + Number(row.monthly_syndic_amount ?? 0))}</td><td>USD</td></tr>)}</tbody>
        </table>
        {!rows.length && <EmptyState />}
      </div>
    </div>
  );
}

function InvoiceTable({ title, rows, onRemind }: { title: string; rows: ReportRow[]; onRemind?: (row: ReportRow, channel: 'EMAIL' | 'SMS' | 'WHATSAPP') => void }) {
  return (
    <div className="detail-section report-section">
      <h4>{title}</h4>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Facture</th><th>Locataire</th><th>Téléphone</th><th>Email</th><th>Unité</th><th>Période</th><th>Date</th><th>Échéance</th><th>Statut</th><th className="right">Loyer</th><th className="right">Syndic</th><th className="right">Montant</th><th className="right">Payé</th><th className="right">Reste</th><th>Devise</th><th>Dernière relance</th><th className="right">Relances</th>{onRemind && <th>Action</th>}</tr></thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                <td>{text(row.invoice_number)}</td>
                <td>{text(row.tenant_name)}</td>
                <td>{text(row.phone)}</td>
                <td>{text(row.email)}</td>
                <td>{text(row.unit_number)}</td>
                <td>{periodText(row.month, row.year)}</td>
                <td>{date(row.issue_date)}</td>
                <td>{date(row.due_date)}</td>
                <td><StatusBadge value={invoiceDisplayStatus(String(row.status ?? ''), String(row.due_date ?? ''))} /></td>
                <td className="right">{amount(row.rent_amount)}</td>
                <td className="right">{amount(row.syndic_amount)}</td>
                <td className="right">{amount(row.total)}</td>
                <td className="right">{amount(row.paid_amount)}</td>
                <td className="right">{amount(row.remaining_amount)}</td>
                <td>USD</td>
                <td>{reminderDate(row.last_reminder_at)}</td>
                <td className="right">{Number(row.reminder_count ?? 0)}</td>
                {onRemind && <td><ReminderActions row={row} onRemind={onRemind} /></td>}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <EmptyState />}
      </div>
    </div>
  );
}

function TenantContactTable({ title, rows, onRemind }: { title: string; rows: ReportRow[]; onRemind?: (row: ReportRow, channel: 'EMAIL' | 'SMS' | 'WHATSAPP') => void }) {
  return (
    <div className="detail-section report-section">
      <h4>{title}</h4>
      <div className="table-wrap">
        <table>
          <thead><tr><th>Locataire</th><th>Téléphone</th><th>Email</th><th>Unité</th><th>Facture</th><th className="right">Reste</th><th>Devise</th><th>Dernière relance</th><th className="right">Relances</th>{onRemind && <th>Action</th>}</tr></thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                <td>{text(row.tenant_name)}</td>
                <td>{text(row.phone)}</td>
                <td>{text(row.email)}</td>
                <td>{text(row.unit_number)}</td>
                <td>{text(row.invoice_number)}</td>
                <td className="right">{row.remaining_amount == null ? '-' : amount(row.remaining_amount)}</td>
                <td>{row.remaining_amount == null ? '-' : 'USD'}</td>
                <td>{reminderDate(row.last_reminder_at)}</td>
                <td className="right">{Number(row.reminder_count ?? 0)}</td>
                {onRemind && <td><ReminderActions row={row} onRemind={onRemind} /></td>}
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <EmptyState />}
      </div>
    </div>
  );
}

function ReminderActions({ row, onRemind }: { row: ReportRow; onRemind: (row: ReportRow, channel: 'EMAIL' | 'SMS' | 'WHATSAPP') => void }) {
  return (
    <div className="reminder-actions">
      <button type="button" className="secondary" onClick={() => onRemind(row, 'EMAIL')}>Email</button>
      <button type="button" className="secondary" onClick={() => onRemind(row, 'SMS')}>SMS</button>
      <button type="button" className="secondary" onClick={() => onRemind(row, 'WHATSAPP')}>WhatsApp</button>
    </div>
  );
}

type ExportSheet = { name: string; rows: ReportRow[] };

function buildReportExport(report: BuildingReportData, tenants: ReportRow[], occupiedUnits: ReportRow[], invoices: ReportRow[]): ExportSheet[] {
  return [
    {
      name: 'Resume financier',
      rows: [
        { indicateur: 'Periode', valeur: `${date(report.period.start)} - ${date(report.period.end)}` },
        { indicateur: 'Immeuble', valeur: text(report.building.name) },
        { indicateur: 'Unites totales', valeur: report.units_total },
        { indicateur: 'Unites occupees', valeur: report.occupied_units },
        { indicateur: 'Unites libres', valeur: report.vacant_units },
        { indicateur: 'Taux occupation', valeur: `${report.occupancy_rate}%` },
        { indicateur: 'Factures periode', valeur: report.finances.invoices },
        { indicateur: 'Factures payees', valeur: report.finances.paid_invoices },
        { indicateur: 'Factures partielles', valeur: report.finances.partial_invoices },
        { indicateur: 'Factures non payees', valeur: report.finances.unpaid_invoices },
        { indicateur: 'Factures en retard', valeur: report.finances.overdue_invoices },
        { indicateur: 'Total loyers factures', montant: report.finances.total_rent_invoiced, devise: 'USD' },
        { indicateur: 'Total syndic facture', montant: report.finances.total_syndic_invoiced, devise: 'USD' },
        { indicateur: 'Total facture', montant: report.finances.total_invoiced, devise: 'USD' },
        { indicateur: 'Total encaisse', montant: report.finances.total_paid, devise: 'USD' },
        { indicateur: 'Reste a encaisser', montant: report.finances.remaining, devise: 'USD' },
      ],
    },
    { name: 'Locataires', rows: tenants.map(tenantExportRow) },
    { name: 'Unites occupees', rows: occupiedUnits.map(unitExportRow) },
    { name: 'Factures periode', rows: invoices.map(invoiceExportRow) },
    { name: 'Locataires payes', rows: report.tenants_paid.map(simpleTenantExportRow) },
    { name: 'Locataires non payes', rows: report.tenants_unpaid.map(simpleTenantExportRow) },
    { name: 'Factures en retard', rows: report.overdue_invoices.map(invoiceExportRow) },
  ];
}

function tenantExportRow(row: ReportRow) {
  return {
    locataire: text(row.tenant_name),
    telephone: text(row.phone),
    unite: text(row.unit_number),
    bail_actif: text(row.lease_status),
    loyer: amount(leaseRentAmount(row)),
    syndic: amount(row.monthly_syndic_amount),
    statut_paiement: text(row.payment_status),
    total_facture: amount(row.total_invoiced),
    total_paye: amount(row.total_paid),
    reste: amount(row.remaining_amount),
    devise: 'USD',
  };
}

function unitExportRow(row: ReportRow) {
  return {
    unite: text(row.number),
    type: text(row.type),
    statut: text(row.status),
    loyer: amount(leaseRentAmount(row)),
    syndic: amount(row.monthly_syndic_amount),
    total_mensuel: amount(leaseRentAmount(row) + Number(row.monthly_syndic_amount ?? 0)),
    devise: 'USD',
  };
}

function invoiceExportRow(row: ReportRow) {
  return {
    facture: text(row.invoice_number),
    locataire: text(row.tenant_name),
    telephone: text(row.phone),
    email: text(row.email),
    unite: text(row.unit_number),
    periode: periodText(row.month, row.year),
    date_facture: date(row.issue_date),
    echeance: date(row.due_date),
    statut: invoiceDisplayStatus(String(row.status ?? ''), String(row.due_date ?? '')),
    loyer: amount(row.rent_amount),
    syndic: amount(row.syndic_amount),
    montant: amount(row.total),
    paye: amount(row.paid_amount),
    reste: amount(row.remaining_amount),
    devise: 'USD',
    derniere_relance: reminderDate(row.last_reminder_at),
    nombre_relances: Number(row.reminder_count ?? 0),
  };
}

function simpleTenantExportRow(row: ReportRow) {
  return {
    locataire: text(row.tenant_name),
    telephone: text(row.phone),
    email: text(row.email),
    unite: text(row.unit_number),
    facture: text(row.invoice_number),
    reste: row.remaining_amount == null ? '' : amount(row.remaining_amount),
    devise: row.remaining_amount == null ? '' : 'USD',
    derniere_relance: reminderDate(row.last_reminder_at),
    nombre_relances: Number(row.reminder_count ?? 0),
  };
}

function exportReportExcel(filename: string, sheets: ExportSheet[]) {
  const workbook = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 ${sheets.map(sheetToXml).join('')}
</Workbook>`;
  downloadBlob(filename.endsWith('.xls') ? filename : `${filename}.xls`, new Blob([workbook], { type: 'application/vnd.ms-excel;charset=utf-8;' }));
}

function sheetToXml(sheet: ExportSheet) {
  const rows = sheet.rows.length ? sheet.rows : [{ Information: 'Aucune donnee' }];
  const headers = Array.from(rows.reduce((set, row) => {
    Object.keys(row).forEach((key) => set.add(key));
    return set;
  }, new Set<string>()));
  return `<Worksheet ss:Name="${xml(sheet.name.slice(0, 31))}"><Table>
    <Row>${headers.map((header) => `<Cell><Data ss:Type="String">${xml(header)}</Data></Cell>`).join('')}</Row>
    ${rows.map((row) => `<Row>${headers.map((header) => `<Cell><Data ss:Type="String">${xml(row[header])}</Data></Cell>`).join('')}</Row>`).join('')}
  </Table></Worksheet>`;
}

function exportReportCsv(filename: string, sheets: ExportSheet[]) {
  const escape = (value: unknown) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const lines = sheets.flatMap((sheet) => {
    const rows = sheet.rows.length ? sheet.rows : [{ Information: 'Aucune donnee' }];
    const headers = Array.from(rows.reduce((set, row) => {
      Object.keys(row).forEach((key) => set.add(key));
      return set;
    }, new Set<string>()));
    return [
      escape(sheet.name),
      headers.map(escape).join(';'),
      ...rows.map((row) => headers.map((header) => escape(row[header])).join(';')),
      '',
    ];
  });
  downloadBlob(filename, new Blob([`\uFEFF${lines.join('\n')}`], { type: 'text/csv;charset=utf-8;' }));
}

function downloadBlob(filename: string, blob: Blob) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function xml(value: unknown) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function amount(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function date(value: unknown) {
  return value ? shortDate(String(value)) : '-';
}

function reminderDate(value: unknown) {
  return value ? shortDate(String(value)) : 'Jamais relance';
}

function leaseRentAmount(row: ReportRow) {
  return Number(row.monthly_rent ?? 0) + Number(row.maintenance_fee_amount ?? 0);
}

function periodText(month: unknown, year: unknown) {
  if (!month || !year) return '-';
  return `${monthName(Number(month))} ${year}`;
}

function monthName(month: number) {
  return ['Janvier', 'Février', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Août', 'Septembre', 'Octobre', 'Novembre', 'Décembre'][month - 1] ?? String(month);
}

function text(value: unknown, fallback = '-') {
  return value == null || value === '' ? fallback : String(value);
}
