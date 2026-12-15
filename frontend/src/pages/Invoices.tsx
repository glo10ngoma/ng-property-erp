import { Download, Eye, FileSpreadsheet, LayoutGrid, Pencil, Plus, Printer, Rows3, Search, Trash2, X } from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { api, exportCsv, exportXlsxWorkbook, includesText, invoiceDisplayStatus, itemLabel, money, shortDate, statusLabel } from '../api';
import { useAuth } from '../auth';
import { EmptyState, Modal, PageHeader, SearchableSelect, StatusBadge, SuccessMessage, TenantSearchSelect } from '../components';
import { useApiList } from '../hooks';
import { OtherChargeInvoiceModal } from '../modules/invoices/components/OtherChargeInvoiceModal';
import { addDaysToDateInputValue, todayDateInputValue } from '../modules/invoices/utils/dueDate';
import { formatLeaseReference } from '../utils/lease-reference';

type Invoice = {
  id: number;
  invoice_number: string;
  tenant_name?: string;
  first_name: string;
  last_name: string;
  building_name: string;
  unit_number: string;
  lease_id?: number;
  lease_number?: number;
  issue_date: string;
  due_date: string;
  month: number;
  year: number;
  billing_month?: number;
  billing_year?: number;
  total: number;
  paid_amount: number;
  remaining_amount: number;
  discount_amount?: number;
  attachment_file_name?: string;
  public_notes?: string;
  internal_notes?: string;
  status: string;
  invoice_type?: string;
  generated_automatically?: boolean;
  generation_source?: string;
  email_delivery_status?: string;
  whatsapp_delivery_status?: string;
};
type Tenant = { id: number; tenant_type?: string; company_name?: string; first_name: string; last_name: string; post_name?: string; phone?: string; monthly_rent: number; building_name: string; unit_number: string };
type Lease = { id: number; lease_number?: number; tenant_id: number; tenant_name: string; building_name: string; unit_number: string; monthly_rent: number; maintenance_fee_amount?: number; monthly_syndic_amount?: number; status: string };

const lineTypes = ['Water', 'Electricity', 'Maintenance', 'Parking', 'Internet', 'Common charges', 'Penalty', 'Other'];
const emptyFilters = { month: '', year: '', status: '', building: '', tenant: '', type: '', automatic: '', email: '', whatsapp: '' };

export function Invoices() {
  const { can } = useAuth();
  const { data, reload } = useApiList<Invoice>('/invoices');
  const tenants = useApiList<Tenant>('/tenants');
  const leases = useApiList<Lease>('/leases');
  const [open, setOpen] = useState(false);
  const [otherChargeOpen, setOtherChargeOpen] = useState(false);
  const [tenantId, setTenantId] = useState<number | null>(null);
  const [leaseId, setLeaseId] = useState<number | null>(null);
  const [rent, setRent] = useState(0);
  const [syndicAmount, setSyndicAmount] = useState(0);
  const [invoiceForm, setInvoiceForm] = useState(() => createRentInvoiceFormDefaults());
  const [extraLines, setExtraLines] = useState([{ item_type: 'Water', amount: 0 }]);
  const [discount, setDiscount] = useState(0);
  const [publicNotes, setPublicNotes] = useState('');
  const [internalNotes, setInternalNotes] = useState('');
  const [attachmentName, setAttachmentName] = useState('');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(emptyFilters);
  const [success, setSuccess] = useState('');
  const [rentSubmitting, setRentSubmitting] = useState(false);
  const [rentError, setRentError] = useState('');
  const [view, setView] = useState<'table' | 'cards'>(() => {
    try { return window.localStorage.getItem('invoices.view') === 'cards' ? 'cards' : 'table'; } catch { return 'table'; }
  });
  const [params] = useSearchParams();
  const navigate = useNavigate();

  const tenant = tenants.data.find((item) => item.id === tenantId) ?? tenants.data[0];
  const selectedTenantId = tenantId ?? tenant?.id ?? null;
  const tenantLeases = leases.data.filter((lease) => Number(lease.tenant_id) === Number(selectedTenantId) && lease.status === 'ACTIVE');
  const selectedLease = tenantLeases.find((lease) => lease.id === leaseId) ?? tenantLeases[0];
  const invoiceRent = Number(rent ?? 0);
  const invoiceSyndic = Number(syndicAmount ?? 0);
  const subtotal = Number(invoiceRent ?? 0) + Number(invoiceSyndic ?? 0) + extraLines.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  const total = Math.max(0, subtotal - Number(discount || 0));
  const rentValidationError = rentInvoiceValidationError({
    tenant,
    selectedLease,
    invoiceForm,
    invoiceRent,
    invoiceSyndic,
  });
  const leaseOptions = tenantLeases.map((lease) => ({ value: lease.id, label: formatLeaseReference(lease.lease_number, lease.id), meta: `${lease.building_name} - ${lease.unit_number} - Loyer ${money(leaseRentAmount(lease))} - Syndic ${money(lease.monthly_syndic_amount ?? 0)}` }));
  const buildingOptions = Array.from(new Set(data.map((invoice) => invoice.building_name).filter(Boolean)));
  const tenantOptions = Array.from(new Set(data.map(invoiceTenantName).filter(Boolean)));

  useEffect(() => {
    if (selectedLease) {
      setRent(leaseRentAmount(selectedLease));
      setSyndicAmount(Number(selectedLease.monthly_syndic_amount ?? 0));
      if (!leaseId) setLeaseId(selectedLease.id);
    }
  }, [selectedLease?.id]);

  useEffect(() => {
    if (!open) return;
    setInvoiceForm(createRentInvoiceFormDefaults());
    setRentError('');
    setRentSubmitting(false);
  }, [open]);

  const filtered = data.filter((invoice) => {
    const displayStatus = invoiceDisplayStatus(invoice.status, invoice.due_date);
    if (params.get('filter') === 'impayes' && displayStatus === 'PAID') return false;
    const tenantName = invoiceTenantName(invoice);
    return includesText({ ...invoice, displayStatus: statusLabel(displayStatus), tenant: tenantName }, query)
      && (!filters.month || Number(invoice.billing_month ?? invoice.month) === Number(filters.month))
      && (!filters.year || Number(invoice.billing_year ?? invoice.year) === Number(filters.year))
      && (!filters.status || displayStatus === filters.status)
      && (!filters.building || invoice.building_name === filters.building)
      && (!filters.tenant || tenantName === filters.tenant)
      && (!filters.type || invoiceTypeGroup(invoice) === filters.type)
      && (!filters.automatic || String(Boolean(invoice.generated_automatically)) === filters.automatic)
      && (!filters.email || deliveryStatus(invoice.email_delivery_status) === filters.email)
      && (!filters.whatsapp || deliveryStatus(invoice.whatsapp_delivery_status) === filters.whatsapp);
  });

  const kpis = {
    total: data.length,
    draft: data.filter((invoice) => invoice.status === 'DRAFT').length,
    paid: data.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'PAID').length,
    partial: data.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'PARTIAL').length,
    unpaid: data.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'UNPAID').length,
    overdue: data.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'OVERDUE').length,
    totalAmount: data.reduce((sum, invoice) => sum + Number(invoice.total ?? 0), 0),
    remaining: data.reduce((sum, invoice) => sum + Number(invoice.remaining_amount ?? 0), 0),
  };
  const exportRows = filtered.map(invoiceExportRow);

  async function save() {
    const validationError = rentInvoiceValidationError({ tenant, selectedLease, invoiceForm, invoiceRent, invoiceSyndic });
    if (validationError) {
      setRentError(validationError);
      return;
    }
    setRentSubmitting(true);
    setRentError('');
    try {
      const response = await api.post('/invoices', {
        tenant_id: tenant!.id,
        lease_id: selectedLease!.id,
        invoice_type: 'RENT',
        month: Number(invoiceForm.month),
        year: Number(invoiceForm.year),
        billing_month: Number(invoiceForm.month),
        billing_year: Number(invoiceForm.year),
        issue_date: invoiceForm.issue_date,
        due_date: invoiceForm.due_date,
        period_start: periodStart(invoiceForm.month, invoiceForm.year),
        period_end: periodEnd(invoiceForm.month, invoiceForm.year),
        discount_amount: Number(discount || 0),
        public_notes: publicNotes || null,
        internal_notes: internalNotes || null,
        attachment_file_name: attachmentName || null,
        attachment_file_url: null,
        items: buildInvoiceItems(invoiceForm.month, invoiceForm.year, invoiceRent, invoiceSyndic, extraLines),
      });
      const invoiceId = extractCreatedInvoiceId(response.data);
      setOpen(false);
      reload();
      navigate(`/invoices/${invoiceId}`);
    } catch (nextError) {
      setRentError(apiErrorMessage(nextError, 'Impossible de creer la facture de loyer.'));
    } finally {
      setRentSubmitting(false);
    }
  }

  async function remove(id: number) {
    if (!window.confirm('Supprimer cette facture ?')) return;
    await api.delete(`/invoices/${id}`);
    setSuccess('Facture supprimee avec succes.');
    reload();
  }

  const statusChips: Array<{ value: string; label: string; count: number }> = [
    { value: 'PAID', label: 'Payées', count: kpis.paid },
    { value: 'PARTIAL', label: 'Partielles', count: kpis.partial },
    { value: 'UNPAID', label: 'Non payées', count: kpis.unpaid },
    { value: 'OVERDUE', label: 'En retard', count: kpis.overdue },
  ];
  const activeFilterCount = Object.values(filters).filter(Boolean).length + (query ? 1 : 0);
  const paidTotal = data.reduce((sum, invoice) => sum + Number(invoice.paid_amount ?? 0), 0);
  const changeView = (next: 'table' | 'cards') => {
    setView(next);
    try { window.localStorage.setItem('invoices.view', next); } catch { /* stockage indisponible */ }
  };
  const rowActions = (invoice: Invoice) => (
    <>
      <Link className="icon-btn" title="Voir" to={`/invoices/${invoice.id}`}><Eye size={16} /></Link>
      {can('invoices.update') && <Link className="icon-btn" title="Modifier" to={`/invoices/${invoice.id}?edit=1`}><Pencil size={16} /></Link>}
      <Link className="icon-btn" title="Imprimer" to={`/invoices/${invoice.id}/print`}><Printer size={16} /></Link>
      {can('invoices.delete') && <button className="icon-btn danger" title="Supprimer" onClick={() => remove(invoice.id)}><Trash2 size={16} /></button>}
    </>
  );

  return (
    <section className="apt2 iv2" data-view={view}>
      <PageHeader
        title="Factures"
        action={can('invoices.create') ? (
          <div className="actions">
            <button onClick={() => setOpen(true)}><Plus size={16} />Nouvelle facture</button>
            <button className="secondary" aria-label="Nouvelle facture autres charges" onClick={() => setOtherChargeOpen(true)}><Plus size={16} />Nouvelle facture autres charges</button>
          </div>
        ) : undefined}
      />
      <SuccessMessage message={success} />

      <div className="apt2-hero">
        <div><span>Factures</span><strong>{kpis.total}</strong><small>{kpis.draft} brouillon{kpis.draft > 1 ? 's' : ''}</small></div>
        <div><span>Total facturé</span><strong>{amount(kpis.totalAmount)}<em> USD</em></strong></div>
        <div><span>Encaissé</span><strong>{amount(paidTotal)}<em> USD</em></strong><small>{kpis.paid} facture{kpis.paid > 1 ? 's' : ''} payée{kpis.paid > 1 ? 's' : ''}</small></div>
        <div className="iv2-hero-due"><span>Restant dû</span><strong>{amount(kpis.remaining)}<em> USD</em></strong><small>{kpis.partial} partielle{kpis.partial > 1 ? 's' : ''} · {kpis.unpaid} non payée{kpis.unpaid > 1 ? 's' : ''}</small></div>
        <div className="iv2-hero-late"><span>En retard</span><strong>{kpis.overdue}</strong><small>facture{kpis.overdue > 1 ? 's' : ''} échue{kpis.overdue > 1 ? 's' : ''}</small></div>
      </div>

      <div className="apt2-bar">
        <div className="apt2-search">
          <Search size={16} />
          <input aria-label="Recherche" placeholder="Rechercher une facture, un locataire, un immeuble…" value={query} onChange={(event) => setQuery(event.target.value)} />
          {query && <button type="button" className="apt2-clear" title="Effacer la recherche" onClick={() => setQuery('')}><X size={14} /></button>}
        </div>
        <div className="apt2-bar-actions">
          <div className="apt2-view-toggle" role="group" aria-label="Mode d'affichage">
            <button type="button" className={view === 'table' ? 'is-active' : ''} onClick={() => changeView('table')} title="Vue tableau"><Rows3 size={15} />Tableau</button>
            <button type="button" className={view === 'cards' ? 'is-active' : ''} onClick={() => changeView('cards')} title="Vue cartes"><LayoutGrid size={15} />Cartes</button>
          </div>
          <button type="button" className="secondary" onClick={() => exportCsv('factures.csv', exportRows)}><Download size={16} />CSV</button>
          <button type="button" className="secondary" onClick={() => exportInvoicesExcel(filtered)}><FileSpreadsheet size={16} />Excel</button>
        </div>
      </div>

      <div className="apt2-chips" role="group" aria-label="Filtrer par statut">
        <button type="button" className={!filters.status ? 'is-active' : ''} onClick={() => setFilters({ ...filters, status: '' })}>Toutes <b>{kpis.total}</b></button>
        {statusChips.map((chip) => (
          <button key={chip.value} type="button" className={`iv2-chip-${chip.value.toLowerCase()} ${filters.status === chip.value ? 'is-active' : ''}`} onClick={() => setFilters({ ...filters, status: filters.status === chip.value ? '' : chip.value })}>
            <i />{chip.label} <b>{chip.count}</b>
          </button>
        ))}
      </div>

      <div className="apt2-filters iv2-filters" aria-label="Filtres des factures">
        <label><span>Mois</span><input type="number" min="1" max="12" placeholder="Mois" value={filters.month} onChange={(event) => setFilters({ ...filters, month: event.target.value })} /></label>
        <label><span>Année</span><input type="number" placeholder="Annee" value={filters.year} onChange={(event) => setFilters({ ...filters, year: event.target.value })} /></label>
        <label><span>Type</span><select value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}><option value="">Tous</option><option value="RENT">Loyer</option><option value="OTHER_CHARGE">Autres charges</option></select></label>
        <label><span>Immeuble</span><select value={filters.building} onChange={(event) => setFilters({ ...filters, building: event.target.value })}><option value="">Tous</option>{buildingOptions.map((building) => <option key={building} value={building}>{building}</option>)}</select></label>
        <label><span>Locataire</span><select value={filters.tenant} onChange={(event) => setFilters({ ...filters, tenant: event.target.value })}><option value="">Tous</option>{tenantOptions.map((tenantName) => <option key={tenantName} value={tenantName}>{tenantName}</option>)}</select></label>
        <label><span>Automatique</span><select value={filters.automatic} onChange={(event) => setFilters({ ...filters, automatic: event.target.value })}><option value="">Toutes</option><option value="true">Oui</option><option value="false">Non</option></select></label>
        <label><span>État e-mail</span><select value={filters.email} onChange={(event) => setFilters({ ...filters, email: event.target.value })}><option value="">Tous</option><option value="SENT">SENT</option><option value="SIMULATED">SIMULATED</option><option value="SKIPPED">SKIPPED</option><option value="FAILED">FAILED</option></select></label>
        <label><span>État WhatsApp</span><select value={filters.whatsapp} onChange={(event) => setFilters({ ...filters, whatsapp: event.target.value })}><option value="">Tous</option><option value="SENT">SENT</option><option value="SIMULATED">SIMULATED</option><option value="SKIPPED">SKIPPED</option><option value="FAILED">FAILED</option></select></label>
      </div>

      <div className="apt2-count">
        <span><strong>{filtered.length}</strong> facture{filtered.length > 1 ? 's' : ''}{filtered.length !== data.length ? ` sur ${data.length}` : ''}</span>
        {(activeFilterCount > 0) && <button type="button" className="apt2-reset" onClick={() => { setQuery(''); setFilters(emptyFilters); }}><X size={13} />Réinitialiser les filtres</button>}
      </div>

      <div className="table-wrap apt2-table iv2-table">
        <table>
          <thead><tr><th>Numero</th><th>Type</th><th>Locataire</th><th>Bail</th><th>Immeuble</th><th>Unite</th><th>Emission</th><th>Echeance</th><th>Periode</th><th className="right">Total</th><th className="right">Paye</th><th className="right">Restant</th><th>Devise</th><th>Email</th><th>WhatsApp</th><th>Auto</th><th>Piece</th><th>Statut</th><th>Actions</th></tr></thead>
          <tbody>
            {filtered.map((invoice) => {
              const displayStatus = invoiceDisplayStatus(invoice.status, invoice.due_date);
              return (
                <tr key={invoice.id} className={`clickable-row apt2-row iv2-s-${displayStatus.toLowerCase()}`} onClick={() => navigate(`/invoices/${invoice.id}`)}>
                  <td><strong className="iv2-number">{invoice.invoice_number}</strong></td>
                  <td>{invoiceTypeLabel(invoiceTypeGroup(invoice))}</td>
                  <td>{invoiceTenantName(invoice)}</td>
                  <td>{invoice.lease_id ? formatLeaseReference(invoice.lease_number, invoice.lease_id) : '-'}</td>
                  <td>{invoice.building_name}</td>
                  <td>{invoice.unit_number}</td>
                  <td>{shortDate(invoice.issue_date)}</td>
                  <td>{shortDate(invoice.due_date)}</td>
                  <td>{periodLabel(invoice.billing_month ?? invoice.month, invoice.billing_year ?? invoice.year)}</td>
                  <td className="right">{amount(invoice.total)}</td>
                  <td className="right">{amount(invoice.paid_amount)}</td>
                  <td className={`right ${Number(invoice.remaining_amount ?? 0) > 0 ? 'iv2-due' : 'iv2-settled'}`}>{amount(invoice.remaining_amount)}</td>
                  <td>USD</td>
                  <td><span className={`iv2-delivery iv2-d-${deliveryStatus(invoice.email_delivery_status).toLowerCase().replace(/\s+/g, '-')}`}>{deliveryStatus(invoice.email_delivery_status)}</span></td>
                  <td><span className={`iv2-delivery iv2-d-${deliveryStatus(invoice.whatsapp_delivery_status).toLowerCase().replace(/\s+/g, '-')}`}>{deliveryStatus(invoice.whatsapp_delivery_status)}</span></td>
                  <td><span className={invoice.generated_automatically ? 'badge active' : 'badge'}>{invoice.generated_automatically ? 'Oui' : 'Non'}</span></td>
                  <td><span className={invoice.attachment_file_name ? 'badge active' : 'badge'}>{invoice.attachment_file_name ? 'Presente' : 'Absente'}</span></td>
                  <td><StatusBadge value={displayStatus} /></td>
                  <td className="actions actions-compact" onClick={(event) => event.stopPropagation()}>{rowActions(invoice)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!filtered.length && <EmptyState />}
      </div>

      <div className="apt2-cards iv2-cards">
        {filtered.map((invoice) => {
          const displayStatus = invoiceDisplayStatus(invoice.status, invoice.due_date);
          const remaining = Number(invoice.remaining_amount ?? 0);
          return (
            <article key={invoice.id} className={`apt2-card iv2-card iv2-s-${displayStatus.toLowerCase()}`} onClick={() => navigate(`/invoices/${invoice.id}`)}>
              <header>
                <div className="apt2-unit"><strong>{invoice.invoice_number}</strong><small>{invoiceTypeLabel(invoiceTypeGroup(invoice))} · {periodLabel(invoice.billing_month ?? invoice.month, invoice.billing_year ?? invoice.year)}</small></div>
                <StatusBadge value={displayStatus} />
              </header>
              <div className="apt2-card-tenant"><strong>{invoiceTenantName(invoice) || '—'}</strong><small>{[invoice.building_name, invoice.unit_number].filter(Boolean).join(' · ') || '—'}{invoice.lease_id ? ` · ${formatLeaseReference(invoice.lease_number, invoice.lease_id)}` : ''}</small></div>
              <div className="iv2-card-amounts">
                <div><span>Total</span><strong>{amount(invoice.total)}</strong></div>
                <div><span>Payé</span><strong>{amount(invoice.paid_amount)}</strong></div>
                <div className={remaining > 0 ? 'iv2-due' : 'iv2-settled'}><span>Restant</span><strong>{amount(remaining)}</strong></div>
              </div>
              <footer>
                <span className="apt2-muted">Émise {shortDate(invoice.issue_date)} · échéance {shortDate(invoice.due_date)}</span>
                <span className="apt2-actions" onClick={(event) => event.stopPropagation()}>{rowActions(invoice)}</span>
              </footer>
            </article>
          );
        })}
        {!filtered.length && <div className="apt2-cards-empty"><EmptyState /></div>}
      </div>

      {open && (
        <Modal title="Nouvelle facture" onClose={() => setOpen(false)}>
          <div className="invoice-modal-body iv2-form">
            <section className="iv2-step">
              <h4><b>1</b>Locataire et bail</h4>
              <div className="iv2-grid">
                <label className="iv2-full">Locataire<TenantSearchSelect tenants={tenants.data} value={selectedTenantId} onChange={(value) => { setTenantId(value); setLeaseId(null); setRent(0); setSyndicAmount(0); }} required /></label>
                <label className="iv2-full">Bail actif<SearchableSelect options={leaseOptions} value={selectedLease?.id ?? null} onChange={(value) => { setLeaseId(value ? Number(value) : null); const lease = leases.data.find((item) => item.id === value); if (lease) { setRent(leaseRentAmount(lease)); setSyndicAmount(Number(lease.monthly_syndic_amount ?? 0)); } }} placeholder="Rechercher un bail" emptyMessage="Aucun bail actif trouve" /></label>
              </div>
              {selectedLease && (
                <div className="iv2-lease-tiles">
                  <div><span>Immeuble</span><strong>{selectedLease.building_name}</strong></div>
                  <div><span>Unité</span><strong>{selectedLease.unit_number}</strong></div>
                  <div><span>Loyer</span><strong>{money(leaseRentAmount(selectedLease))}</strong></div>
                  <div><span>Syndic</span><strong>{money(selectedLease.monthly_syndic_amount ?? 0)}</strong></div>
                  <div><span>Total mensuel</span><strong>{money(leaseRentAmount(selectedLease) + Number(selectedLease.monthly_syndic_amount ?? 0))}</strong></div>
                </div>
              )}
            </section>

            <section className="iv2-step">
              <h4><b>2</b>Dates et période</h4>
              <div className="iv2-grid iv2-grid-4">
                <label>Date de facture<input type="date" value={invoiceForm.issue_date} onChange={(event) => setInvoiceForm((current) => ({ ...current, issue_date: event.target.value, due_date: addDaysToDateInputValue(event.target.value, 5) }))} required /></label>
                <label>Date d'echeance<input type="date" value={invoiceForm.due_date} onChange={(event) => setInvoiceForm({ ...invoiceForm, due_date: event.target.value })} required /></label>
                <label>Mois du loyer<input type="number" min="1" max="12" value={invoiceForm.month} onChange={(event) => setInvoiceForm((current) => ({ ...current, month: event.target.value }))} required /></label>
                <label>Annee du loyer<input type="number" min="2000" max="2100" value={invoiceForm.year} onChange={(event) => setInvoiceForm((current) => ({ ...current, year: event.target.value }))} required /></label>
                <label>Periode debut<input className="locked-field" type="date" value={periodStart(invoiceForm.month, invoiceForm.year)} readOnly /></label>
                <label>Periode fin<input className="locked-field" type="date" value={periodEnd(invoiceForm.month, invoiceForm.year)} readOnly /></label>
              </div>
            </section>

            <section className="iv2-step">
              <h4><b>3</b>Montants</h4>
              <div className="iv2-grid iv2-grid-4">
                <label>Loyer<input type="number" value={invoiceRent} onChange={(event) => setRent(Number(event.target.value))} /></label>
                <label>Syndic mensuel<input type="number" min="0" value={invoiceSyndic} onChange={(event) => setSyndicAmount(Number(event.target.value))} /></label>
                <label>Total mensuel<input className="locked-field" value={money(Number(invoiceRent ?? 0) + Number(invoiceSyndic ?? 0))} readOnly /></label>
                <label>Remise<input type="number" min="0" value={discount} onChange={(event) => setDiscount(Number(event.target.value))} /></label>
              </div>
              <div className="iv2-lines-head"><span>Charges supplémentaires</span></div>
              <div className="invoice-lines">
                {extraLines.map((line, index) => (
                  <div className="invoice-line" key={index}>
                    <select aria-label="Description charge" value={line.item_type} onChange={(event) => setExtraLines((lines) => lines.map((item, i) => i === index ? { ...item, item_type: event.target.value } : item))}>{lineTypes.map((type) => <option key={type} value={type}>{itemLabel(type)}</option>)}</select>
                    <input aria-label="Montant charge" type="number" value={line.amount} onChange={(event) => setExtraLines((lines) => lines.map((item, i) => i === index ? { ...item, amount: Number(event.target.value) } : item))} />
                    <button type="button" className="icon-btn danger" aria-label="Supprimer la charge" onClick={() => setExtraLines((lines) => lines.filter((_, i) => i !== index))}><X size={16} /></button>
                  </div>
                ))}
              </div>
              <button type="button" className="secondary invoice-add-line iv2-add-line" onClick={() => setExtraLines([...extraLines, { item_type: 'Other', amount: 0 }])}><Plus size={15} />Ajouter une charge</button>
            </section>

            <details className="invoice-advanced iv2-advanced">
              <summary>Options avancees</summary>
              <div className="invoice-two-col">
                <label>Notes visibles<textarea rows={2} value={publicNotes} onChange={(event) => setPublicNotes(event.target.value)} placeholder="Texte affiche sur la facture" /></label>
                <label>Notes internes<textarea rows={2} value={internalNotes} onChange={(event) => setInternalNotes(event.target.value)} placeholder="Note non imprimee" /></label>
              </div>
              <div className="invoice-two-col">
                <label>Piece jointe prevue<input type="file" accept="application/pdf,image/*" onChange={(event) => setAttachmentName(event.target.files?.[0]?.name ?? '')} /></label>
                <label>Nom fichier<input className="locked-field" value={attachmentName} readOnly placeholder="Aucun fichier selectionne" /></label>
              </div>
            </details>

            <div className="iv2-total">
              <div><span>Sous-total</span><strong>{money(subtotal)}</strong></div>
              <div><span>Remise</span><strong>{money(discount)}</strong></div>
              <div className="iv2-total-main"><span>Total à facturer</span><strong>{money(total)}</strong></div>
            </div>
            {(rentError || rentValidationError) ? <div className="error-message">{rentError || rentValidationError}</div> : null}
          </div>
          <div className="modal-sticky-actions">
            <button
              onClick={save}
              disabled={rentSubmitting || Boolean(rentValidationError)}
              title={rentValidationError || undefined}
            >
              {rentSubmitting ? 'Creation...' : 'Creer la facture'}
            </button>
          </div>
        </Modal>
      )}

      <OtherChargeInvoiceModal
        open={otherChargeOpen}
        onClose={() => setOtherChargeOpen(false)}
        tenants={tenants.data}
        leases={leases.data}
        onCreated={reload}
      />
    </section>
  );
}

function invoiceTenantName(invoice: Pick<Invoice, 'tenant_name' | 'first_name' | 'last_name'>) {
  return invoice.tenant_name || `${invoice.first_name ?? ''} ${invoice.last_name ?? ''}`.trim();
}

function leaseRentAmount(lease: Pick<Lease, 'monthly_rent' | 'maintenance_fee_amount'>) {
  return Number(lease.monthly_rent ?? 0) + Number(lease.maintenance_fee_amount ?? 0);
}

function rentInvoiceValidationError({
  tenant,
  selectedLease,
  invoiceForm,
  invoiceRent,
  invoiceSyndic,
}: {
  tenant?: Tenant | null;
  selectedLease?: Lease | null;
  invoiceForm: ReturnType<typeof createRentInvoiceFormDefaults>;
  invoiceRent: number;
  invoiceSyndic: number;
}) {
  const month = Number(invoiceForm.month);
  const year = Number(invoiceForm.year);
  if (!tenant?.id) return 'Selectionnez un locataire.';
  if (!selectedLease?.id) return 'Selectionnez un bail actif.';
  if (!invoiceForm.issue_date) return 'La date de facture est obligatoire.';
  if (!invoiceForm.due_date) return "La date d'echeance est obligatoire.";
  if (!Number.isInteger(month) || month < 1 || month > 12) return 'Le mois du loyer est invalide.';
  if (!Number.isInteger(year) || year < 2000) return "L'annee du loyer est invalide.";
  if (!periodStart(invoiceForm.month, invoiceForm.year) || !periodEnd(invoiceForm.month, invoiceForm.year)) return 'La periode du loyer est invalide.';
  if (!Number.isFinite(invoiceRent) || invoiceRent <= 0) return 'Le montant du loyer est invalide.';
  if (!Number.isFinite(invoiceSyndic) || invoiceSyndic < 0) return 'Le montant du syndic est invalide.';
  return '';
}

function extractCreatedInvoiceId(responseBody: unknown) {
  const id = Number((responseBody as { id?: unknown })?.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error('INVOICE_CREATE_RESPONSE_INVALID');
  }
  return id;
}

function apiErrorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === 'INVOICE_CREATE_RESPONSE_INVALID') {
    return 'La facture a peut-etre ete creee, mais la reponse API ne contient pas un ID valide.';
  }
  const responseMessage = (error as { response?: { data?: { message?: string | string[] } } })?.response?.data?.message;
  if (Array.isArray(responseMessage)) return responseMessage.join(' ');
  return responseMessage || (error instanceof Error ? error.message : fallback);
}

function invoiceExportRow(invoice: Invoice) {
  return {
    numero: invoice.invoice_number,
    locataire: invoiceTenantName(invoice),
    bail: invoice.lease_id ? formatLeaseReference(invoice.lease_number, invoice.lease_id) : '',
    immeuble: invoice.building_name,
    unite: invoice.unit_number,
    emission: shortDate(invoice.issue_date),
    echeance: shortDate(invoice.due_date),
    periode: periodLabel(invoice.billing_month ?? invoice.month, invoice.billing_year ?? invoice.year),
    type: invoiceTypeLabel(invoiceTypeGroup(invoice)),
    total: amount(invoice.total),
    paye: amount(invoice.paid_amount),
    restant: amount(invoice.remaining_amount),
    devise: 'USD',
    email: deliveryStatus(invoice.email_delivery_status),
    whatsapp: deliveryStatus(invoice.whatsapp_delivery_status),
    automatique: invoice.generated_automatically ? 'Oui' : 'Non',
    piece_jointe: invoice.attachment_file_name ? 'Presente' : 'Absente',
    statut: statusLabel(invoiceDisplayStatus(invoice.status, invoice.due_date)),
  };
}

function exportInvoicesExcel(rows: Invoice[]) {
  exportXlsxWorkbook('Factures.xlsx', [
    { name: 'Liste factures', rows: rows.map(invoiceExportRow) },
    { name: 'Factures payees', rows: rows.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'PAID').map(invoiceExportRow) },
    { name: 'Factures partielles', rows: rows.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'PARTIAL').map(invoiceExportRow) },
    { name: 'Factures non payees', rows: rows.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'UNPAID').map(invoiceExportRow) },
    { name: 'Factures en retard', rows: rows.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'OVERDUE').map(invoiceExportRow) },
  ]);
}

function amount(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function periodLabel(month: number, year: number) {
  if (!month || !year) return '-';
  return `${monthName(Number(month))} ${year}`;
}

function monthName(month: number) {
  return ['Janvier', 'Fevrier', 'Mars', 'Avril', 'Mai', 'Juin', 'Juillet', 'Aout', 'Septembre', 'Octobre', 'Novembre', 'Decembre'][month - 1] ?? String(month);
}

function periodStart(month: string, year: string) {
  if (!month || !year) return '';
  return `${year}-${String(month).padStart(2, '0')}-01`;
}

function periodEnd(month: string, year: string) {
  if (!month || !year) return '';
  const date = new Date(Number(year), Number(month), 0);
  const issueDate = todayDateInputValue(date);
  return issueDate;
}

function createRentInvoiceFormDefaults(referenceDate = new Date()) {
  const issueDate = todayDateInputValue(referenceDate);
  return {
    issue_date: issueDate,
    due_date: addDaysToDateInputValue(issueDate, 5),
    month: String(referenceDate.getMonth() + 1),
    year: String(referenceDate.getFullYear()),
  };
}

function buildInvoiceItems(
  month: string,
  year: string,
  rentAmount: number,
  syndicAmount: number,
  extraLines: Array<{ item_type: string; amount: number }>,
) {
  const period = periodDescription(month, year);
  return [
    ...(Number(rentAmount) > 0 ? [{ item_type: 'Monthly rent', description: `Loyer ${period}`, amount: Number(rentAmount) }] : []),
    ...(Number(syndicAmount) > 0 ? [{ item_type: 'Syndic', description: `Syndic ${period}`, amount: Number(syndicAmount) }] : []),
    ...extraLines
      .filter((line) => Number(line.amount) > 0)
      .map((line) => ({ item_type: line.item_type, description: itemLabel(line.item_type), amount: Number(line.amount) })),
  ];
}

function periodDescription(month: string, year: string) {
  return `${monthName(Number(month)).toLowerCase()} ${year}`;
}

function invoiceTypeGroup(value: Pick<Invoice, 'invoice_type'>) {
  return String(value.invoice_type ?? '').toUpperCase() === 'RENT' ? 'RENT' : 'OTHER_CHARGE';
}

function invoiceTypeLabel(type: string) {
  return ({ RENT: 'Loyer', OTHER_CHARGE: 'Autres charges' } as Record<string, string>)[type] ?? type;
}

function deliveryStatus(value?: string) {
  return String(value ?? 'NON ENVOYE').toUpperCase();
}
