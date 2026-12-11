import { AlertTriangle, BarChart3, Eye, FilePlus, FileSpreadsheet, FileText, LayoutGrid, Pencil, Phone, Plus, Rows3, ScrollText, Search, Trash2, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, exportCsv, exportXlsxWorkbook, includesText, shortDate, statusLabel } from '../api';
import { useAuth } from '../auth';
import { EmptyState, Modal, PageHeader, StatusBadge, SuccessMessage } from '../components';
import { useApiList } from '../hooks';
import { formatLeaseReference } from '../utils/lease-reference';
import { LeaseEndBadge } from './Units';

type Tenant = {
  id: number;
  tenant_number?: number | null;
  client_reference?: string;
  tenant_type?: string;
  civility?: string;
  first_name?: string;
  last_name?: string;
  post_name?: string;
  company_name?: string;
  legal_form?: string;
  rccm?: string;
  national_id_number?: string;
  tax_number?: string;
  business_sector?: string;
  legal_representative_name?: string;
  legal_representative_civility?: string;
  representative_post_name?: string;
  representative_first_name?: string;
  legal_representative_role?: string;
  legal_representative_phone?: string;
  legal_representative_email?: string;
  company_document_name?: string;
  phone: string;
  secondary_phone?: string;
  email?: string;
  profession?: string;
  address?: string;
  commune?: string;
  city?: string;
  country?: string;
  id_document_type?: string;
  id_number?: string;
  id_document_file_name?: string;
  nationality?: string;
  emergency_contact_name?: string;
  emergency_contact_phone?: string;
  notes?: string;
  unit_number?: string;
  building_name?: string;
  monthly_rent?: number;
  total_rent_amount?: number;
  total_syndic_amount?: number;
  total_general_amount?: number;
  active_lease_id?: number;
  active_lease_number?: number;
  active_lease_end_date?: string;
  active_lease_status?: string;
  active_lease_count?: number;
  active_leases_count?: number;
  occupied_units_count?: number;
  occupied_unit_labels?: string;
  occupied_building_names?: string;
  last_payment_date?: string;
  remaining_amount?: number;
  last_reminder_at?: string;
  reminder_count?: number;
  overdue_invoices?: number;
  created_at?: string;
  status: string;
};

const tenantStatuses = [
  { value: 'ACTIVE', label: 'Actif' },
  { value: 'NOTICE', label: 'Preavis' },
  { value: 'LEFT', label: 'Parti' },
  { value: 'SUSPENDED', label: 'Suspendu' },
  { value: 'ARCHIVED', label: 'Archive' },
];

const idDocumentTypes = ['Carte d identite', 'Passeport', 'Permis de conduire', 'Carte d electeur', 'Autre'];
const civilities = [
  { value: 'MR', label: 'Monsieur' },
  { value: 'MRS', label: 'Madame' },
];

export function Tenants() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const { data, reload } = useApiList<Tenant>('/tenants');
  const [editing, setEditing] = useState<Partial<Tenant> | null>(null);
  const [identityFileName, setIdentityFileName] = useState('');
  const [tenantFormDirty, setTenantFormDirty] = useState(false);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState({ status: '', building: '', unit: '', leaseType: '', paymentStatus: '', leaseExpiry: '', profession: '', nationality: '', reminder: '' });
  const [success, setSuccess] = useState('');
  const [view, setView] = useState<'table' | 'cards'>(initialTenantView);
  const [sortKey, setSortKey] = useState<TenantSortKey>('name');
  const [error, setError] = useState('');
  const [trashTarget, setTrashTarget] = useState<Tenant | null>(null);
  const [trashReason, setTrashReason] = useState('');
  const [trashError, setTrashError] = useState('');
  const [trashSubmitting, setTrashSubmitting] = useState(false);

  const buildings = uniqueValues(data.flatMap((tenant) => splitLabels(tenant.occupied_building_names ?? tenant.building_name)));
  const units = uniqueValues(data.flatMap((tenant) => splitLabels(tenant.occupied_unit_labels ?? tenant.unit_number)));
  const professions = uniqueValues(data.map((tenant) => tenant.profession ?? tenant.business_sector));
  const nationalities = uniqueValues(data.map((tenant) => tenant.nationality));

  const filtered = data
    .filter((tenant) => includesText(tenant, query))
    .filter((tenant) => !filters.status || tenant.status === filters.status)
    .filter((tenant) => !filters.building || matchesLabelFilter(tenant.occupied_building_names ?? tenant.building_name, filters.building))
    .filter((tenant) => !filters.unit || matchesLabelFilter(tenant.occupied_unit_labels ?? tenant.unit_number, filters.unit))
    .filter((tenant) => !filters.leaseType || leaseType(tenant) === filters.leaseType)
    .filter((tenant) => !filters.paymentStatus || paymentStatus(tenant) === filters.paymentStatus)
    .filter((tenant) => !filters.leaseExpiry || matchesLeaseExpiry(tenant, filters.leaseExpiry))
    .filter((tenant) => !filters.profession || tenant.profession === filters.profession || tenant.business_sector === filters.profession)
    .filter((tenant) => !filters.nationality || tenant.nationality === filters.nationality)
    .filter((tenant) => !filters.reminder || matchesReminder(tenant, filters.reminder));

  const sorted = [...filtered].sort((a, b) => compareTenants(a, b, sortKey));
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    data.forEach((tenant) => { counts[tenant.status] = (counts[tenant.status] ?? 0) + 1; });
    return counts;
  }, [data]);
  const hasActiveFilters = Boolean(query || Object.values(filters).some(Boolean));
  const emptyFilters = { status: '', building: '', unit: '', leaseType: '', paymentStatus: '', leaseExpiry: '', profession: '', nationality: '', reminder: '' };
  const kpis = useMemo(() => ({
    total: sorted.length,
    activeLeases: sorted.reduce((sum, tenant) => sum + Number(tenant.active_lease_count ?? tenant.active_leases_count ?? 0), 0),
    notice: sorted.filter((tenant) => tenant.status === 'NOTICE').length,
    left: sorted.filter((tenant) => tenant.status === 'LEFT' || tenant.status === 'INACTIVE').length,
    withoutLease: sorted.filter((tenant) => !tenant.active_lease_id).length,
    withDebt: sorted.filter((tenant) => Number(tenant.remaining_amount ?? 0) > 0).length,
    totalRents: sorted.reduce((sum, tenant) => sum + Number(tenant.total_rent_amount ?? 0), 0),
    totalSyndic: sorted.reduce((sum, tenant) => sum + Number(tenant.total_syndic_amount ?? 0), 0),
    totalGeneral: sorted.reduce((sum, tenant) => sum + Number(tenant.total_general_amount ?? 0), 0),
  }), [sorted]);

  async function save(form: FormData) {
    const tenantType = textValue(form.get('tenant_type')) || 'PHYSICAL';
    const payload = {
      tenant_type: tenantType,
      civility: tenantType === 'PHYSICAL' ? optionalText(form.get('civility')) : null,
      first_name: optionalText(form.get('first_name')),
      last_name: optionalText(form.get('last_name')),
      post_name: optionalText(form.get('post_name')),
      company_name: optionalText(form.get('company_name')),
      legal_form: optionalText(form.get('legal_form')),
      rccm: optionalText(form.get('rccm')),
      national_id_number: optionalText(form.get('national_id_number')),
      tax_number: optionalText(form.get('tax_number')),
      business_sector: optionalText(form.get('business_sector')),
      legal_representative_name: optionalText(form.get('legal_representative_name')),
      legal_representative_civility: tenantType === 'COMPANY' ? optionalText(form.get('legal_representative_civility')) : null,
      representative_post_name: optionalText(form.get('representative_post_name')),
      representative_first_name: optionalText(form.get('representative_first_name')),
      legal_representative_role: optionalText(form.get('legal_representative_role')),
      legal_representative_phone: optionalText(form.get('legal_representative_phone')),
      legal_representative_email: optionalText(form.get('legal_representative_email')),
      company_document_name: tenantType === 'COMPANY' ? identityFileName || null : null,
      phone: textValue(form.get('phone')),
      secondary_phone: optionalText(form.get('secondary_phone')),
      email: optionalText(form.get('email')),
      profession: optionalText(form.get('profession')),
      address: optionalText(form.get('address')),
      commune: optionalText(form.get('commune')),
      city: optionalText(form.get('city')),
      country: optionalText(form.get('country')),
      id_document_type: optionalText(form.get('id_document_type')),
      id_number: optionalText(form.get('id_number')),
      id_document_file_name: tenantType === 'PHYSICAL' ? identityFileName || null : null,
      id_document_file_url: null,
      nationality: optionalText(form.get('nationality')),
      emergency_contact_name: optionalText(form.get('emergency_contact_name')),
      emergency_contact_phone: optionalText(form.get('emergency_contact_phone')),
      notes: optionalText(form.get('notes')),
      status: textValue(form.get('status')) || 'ACTIVE',
    };
    setError('');
    try {
      if (editing?.id) await api.put(`/tenants/${editing.id}`, payload);
      else await api.post('/tenants', payload);
      setSuccess(editing?.id ? 'Locataire modifie avec succes.' : 'Locataire cree avec succes.');
      setTenantFormDirty(false);
      setEditing(null);
      setIdentityFileName('');
      await reload();
    } catch (err) {
      setError(extractApiErrorMessage(err));
    }
  }

  async function createInvoice(tenant: Tenant) {
    const now = new Date();
    const response = await api.post('/invoices', {
      tenant_id: tenant.id,
      lease_id: tenant.active_lease_id,
      month: now.getMonth() + 1,
      year: now.getFullYear(),
      issue_date: now.toISOString().slice(0, 10),
      due_date: new Date(now.getFullYear(), now.getMonth(), 10).toISOString().slice(0, 10),
      items: [{ description: 'Loyer mensuel', amount: Number(tenant.monthly_rent ?? 0) }],
    });
    navigate(`/invoices/${response.data.id}`);
  }

  function openForm(tenant?: Tenant) {
    setError('');
    setIdentityFileName(tenant?.tenant_type === 'COMPANY' ? tenant.company_document_name ?? '' : tenant?.id_document_file_name ?? '');
    setTenantFormDirty(false);
    setEditing(tenant ?? { tenant_type: 'PHYSICAL' });
  }

  function closeForm() {
    if (tenantFormDirty && !window.confirm('Vous avez des modifications non enregistrées. Voulez-vous vraiment quitter ?')) {
      return;
    }
    setError('');
    setEditing(null);
    setIdentityFileName('');
    setTenantFormDirty(false);
  }

  function openTrashDialog(tenant: Tenant) {
    setTrashTarget(tenant);
    setTrashReason('');
    setTrashError('');
  }

  async function confirmTrashTenant() {
    if (!trashTarget) return;
    const reason = trashReason.trim();
    if (!reason) {
      setTrashError('Le motif de suppression est obligatoire.');
      return;
    }
    setTrashSubmitting(true);
    setTrashError('');
    try {
      await api.patch(`/tenants/${trashTarget.id}/trash`, { reason });
      setSuccess('Locataire mis a la corbeille avec succes.');
      setTrashTarget(null);
      setTrashReason('');
      await reload();
    } catch (err) {
      setTrashError(extractApiErrorMessage(err));
    } finally {
      setTrashSubmitting(false);
    }
  }

  const changeView = (next: 'table' | 'cards') => {
    setView(next);
    try { window.localStorage.setItem('tenants.view', next); } catch { /* stockage indisponible */ }
  };

  const rowActions = (tenant: Tenant) => (
    <>
      <button className="icon-btn" title="Voir" onClick={() => navigate(`/tenants/${tenant.id}/situation`)}><Eye size={16} /></button>
      <button className="icon-btn" title="Situation" onClick={() => navigate(`/tenants/${tenant.id}/situation`)}><BarChart3 size={16} /></button>
      {can('tenants.update') && <button className="icon-btn" title="Modifier" onClick={() => openForm(tenant)}><Pencil size={16} /></button>}
      {can('documents.upload') && <button className="icon-btn" title="Nouveau bail" onClick={() => navigate(`/leases/new?tenantId=${tenant.id}`)}><ScrollText size={16} /></button>}
      {can('invoices.create') && <button className="icon-btn" title="Nouvelle facture" onClick={() => createInvoice(tenant)}><FilePlus size={16} /></button>}
      {can('tenants.delete') && <button className="icon-btn danger" title="Mettre à la corbeille" onClick={() => openTrashDialog(tenant)}><Trash2 size={16} /></button>}
    </>
  );

  return (
    <section className="tn2" data-view={view}>
      <PageHeader title="Locataires" action={can('tenants.create') ? <button onClick={() => openForm()}><Plus size={16} />Nouveau locataire</button> : undefined} />
      <SuccessMessage message={success} />

      <div className="tn2-hero">
        <div>
          <span>Locataires</span><strong>{kpis.total}</strong>
          <small>{kpis.activeLeases} {kpis.activeLeases > 1 ? 'baux actifs' : 'bail actif'}</small>
        </div>
        <div className={kpis.withDebt > 0 ? 'tn2-hero-alert' : ''}>
          <span>Avec impayés</span><strong>{kpis.withDebt}</strong>
          <small>{kpis.notice} préavis · {kpis.left} partis · {kpis.withoutLease} sans bail</small>
        </div>
        <div><span>Total loyers</span><strong>{amount(kpis.totalRents)}<em> USD</em></strong></div>
        <div><span>Total syndic</span><strong>{amount(kpis.totalSyndic)}<em> USD</em></strong></div>
        <div><span>Total général</span><strong>{amount(kpis.totalGeneral)}<em> USD</em></strong></div>
      </div>

      <div className="tn2-bar">
        <div className="tn2-search">
          <Search size={16} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Rechercher un locataire, un téléphone, une référence…" />
          {query && <button type="button" className="tn2-clear" title="Effacer la recherche" onClick={() => setQuery('')}><X size={14} /></button>}
        </div>
        <div className="tn2-bar-actions">
          <div className="tn2-view-toggle" role="group" aria-label="Mode d'affichage">
            <button type="button" className={view === 'table' ? 'is-active' : ''} onClick={() => changeView('table')}><Rows3 size={15} />Tableau</button>
            <button type="button" className={view === 'cards' ? 'is-active' : ''} onClick={() => changeView('cards')}><LayoutGrid size={15} />Cartes</button>
          </div>
          <button className="secondary" onClick={() => exportCsv('locataires.csv', exportTenantRows(sorted))}><FileText size={15} />CSV</button>
          <button className="secondary" onClick={() => exportTenantListWorkbook(sorted)}><FileSpreadsheet size={15} />Excel</button>
        </div>
      </div>

      <div className="tn2-chips" role="group" aria-label="Filtrer par statut">
        <button type="button" className={!filters.status ? 'is-active' : ''} onClick={() => setFilters({ ...filters, status: '' })}>Tous <b>{data.length}</b></button>
        {tenantStatuses.filter((status) => (statusCounts[status.value] ?? 0) > 0 || filters.status === status.value).map((status) => (
          <button key={status.value} type="button" className={`tn2-chip-${status.value.toLowerCase()} ${filters.status === status.value ? 'is-active' : ''}`} onClick={() => setFilters({ ...filters, status: filters.status === status.value ? '' : status.value })}>
            <i />{status.label} <b>{statusCounts[status.value] ?? 0}</b>
          </button>
        ))}
      </div>

      <div className="tn2-filters">
        <label><span>Statut</span><select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">Tous</option>{tenantStatuses.map((status) => <option key={status.value} value={status.value}>{status.label}</option>)}</select></label>
        <label><span>Immeuble</span><select value={filters.building} onChange={(event) => setFilters({ ...filters, building: event.target.value })}><option value="">Tous</option>{buildings.map((building) => <option key={building} value={building}>{building}</option>)}</select></label>
        <label><span>Appartement</span><select value={filters.unit} onChange={(event) => setFilters({ ...filters, unit: event.target.value })}><option value="">Tous</option>{units.map((unit) => <option key={unit} value={unit}>{unit}</option>)}</select></label>
        <label><span>Bail</span><select value={filters.leaseType} onChange={(event) => setFilters({ ...filters, leaseType: event.target.value })}><option value="">Tous</option><option value="ACTIVE">Actif</option><option value="NONE">Sans bail</option></select></label>
        <label><span>Paiement</span><select value={filters.paymentStatus} onChange={(event) => setFilters({ ...filters, paymentStatus: event.target.value })}><option value="">Tous</option><option value="PAID">Payé</option><option value="UNPAID">Impayé</option><option value="OVERDUE">En retard</option><option value="NONE">Non facturé</option></select></label>
        <label><span>Échéance du bail</span><select value={filters.leaseExpiry} onChange={(event) => setFilters({ ...filters, leaseExpiry: event.target.value })}><option value="">Toutes</option><option value="30">Moins de 30 jours</option><option value="60">Moins de 60 jours</option><option value="90">Moins de 90 jours</option></select></label>
        <label><span>Profession</span><select value={filters.profession} onChange={(event) => setFilters({ ...filters, profession: event.target.value })}><option value="">Toutes</option>{professions.map((profession) => <option key={profession} value={profession}>{profession}</option>)}</select></label>
        <label><span>Nationalité</span><select value={filters.nationality} onChange={(event) => setFilters({ ...filters, nationality: event.target.value })}><option value="">Toutes</option>{nationalities.map((item) => <option key={item} value={item}>{item}</option>)}</select></label>
        <label><span>Dernière relance</span><select value={filters.reminder} onChange={(event) => setFilters({ ...filters, reminder: event.target.value })}><option value="">Toutes</option><option value="NEVER">Jamais</option><option value="YES">Déjà relancé</option><option value="30">Moins de 30 jours</option></select></label>
        <label><span>Trier par</span>
          <select value={sortKey} onChange={(event) => setSortKey(event.target.value as TenantSortKey)}>
            <option value="name">Nom A → Z</option>
            <option value="balance">Solde restant ↓</option>
            <option value="lease_end">Fin de bail proche</option>
            <option value="rent">Loyer ↓</option>
          </select>
        </label>
      </div>

      <div className="tn2-count">
        <span><strong>{sorted.length}</strong> locataire{sorted.length > 1 ? 's' : ''}{sorted.length !== data.length ? ` sur ${data.length}` : ''}</span>
        {hasActiveFilters && <button type="button" className="tn2-reset" onClick={() => { setQuery(''); setFilters(emptyFilters); }}><X size={13} />Réinitialiser les filtres</button>}
      </div>

      <div className="table-wrap tn2-table">
        <table>
          <thead><tr><th>Locataire</th><th>Téléphone</th><th className="right">Loyer (USD)</th><th>Fin du bail</th><th>Dernier paiement</th><th className="right">Solde restant (USD)</th><th>Dernière relance</th><th>Statut</th><th className="right">Actions</th></tr></thead>
          <tbody>
            {sorted.map((tenant) => (
              <tr key={tenant.id} className={`clickable-row tn2-row ${Number(tenant.remaining_amount ?? 0) > 0 ? 'has-debt' : ''}`} onClick={() => navigate(`/tenants/${tenant.id}/situation`)}>
                <td>
                  <div className="tn2-who">
                    <div className="tn2-avatar" aria-hidden="true">{tenantInitials(tenant)}</div>
                    <div className="tn2-who-main"><strong>{tenantName(tenant)}</strong><small>{tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number)} · {tenantTypeLabel(tenant.tenant_type)}</small></div>
                  </div>
                </td>
                <td>{tenant.phone}</td>
                <td className="right"><strong>{amount(tenant.total_rent_amount)}</strong></td>
                <td>{tenant.active_lease_end_date ? <LeaseEndBadge date={tenant.active_lease_end_date} /> : <span className="tn2-muted">-</span>}</td>
                <td>{tenant.last_payment_date ? dateText(tenant.last_payment_date) : <span className="tn2-muted">-</span>}</td>
                <td className={`right ${Number(tenant.remaining_amount ?? 0) > 0 ? 'tn2-debt' : 'tn2-muted'}`}>{amount(tenant.remaining_amount)}</td>
                <td>{tenant.last_reminder_at ? dateText(tenant.last_reminder_at) : <span className="tn2-muted">Jamais</span>}</td>
                <td><StatusBadge value={tenant.status} /></td>
                <td className="actions actions-compact tn2-actions" onClick={(event) => event.stopPropagation()}>{rowActions(tenant)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!sorted.length && <EmptyState title="Aucun locataire trouvé." />}
      </div>

      <div className="tn2-cards">
        {sorted.map((tenant) => (
          <article key={tenant.id} className={`tn2-card ${Number(tenant.remaining_amount ?? 0) > 0 ? 'has-debt' : ''}`} onClick={() => navigate(`/tenants/${tenant.id}/situation`)}>
            <header>
              <div className="tn2-who">
                <div className="tn2-avatar" aria-hidden="true">{tenantInitials(tenant)}</div>
                <div className="tn2-who-main"><strong>{tenantName(tenant)}</strong><small>{tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number)} · {tenantTypeLabel(tenant.tenant_type)}</small></div>
              </div>
              <StatusBadge value={tenant.status} />
            </header>
            <p className="tn2-card-phone"><Phone size={13} />{tenant.phone || '-'}</p>
            <div className="tn2-card-figures">
              <div><span>Loyer</span><strong>{amount(tenant.total_rent_amount)} <em>USD</em></strong></div>
              <div><span>Solde restant</span><strong className={Number(tenant.remaining_amount ?? 0) > 0 ? 'tn2-debt' : ''}>{amount(tenant.remaining_amount)} <em>USD</em></strong></div>
            </div>
            <div className="tn2-card-meta">
              <span>Fin du bail {tenant.active_lease_end_date ? <LeaseEndBadge date={tenant.active_lease_end_date} /> : <span className="tn2-muted">-</span>}</span>
              <span>Dernier paiement : {tenant.last_payment_date ? dateText(tenant.last_payment_date) : '-'}</span>
              <span>Relance : {tenant.last_reminder_at ? dateText(tenant.last_reminder_at) : 'Jamais'}</span>
            </div>
            <footer className="tn2-actions" onClick={(event) => event.stopPropagation()}>{rowActions(tenant)}</footer>
          </article>
        ))}
        {!sorted.length && <div className="tn2-cards-empty"><EmptyState title="Aucun locataire trouvé." /></div>}
      </div>

      {editing && (
        <Modal title={editing.id ? 'Modifier le locataire' : 'Nouveau locataire'} onClose={closeForm}>
          {error && <div className="error-message">{error.split('\n').map((line) => <div key={line}>{line}</div>)}</div>}
          <TenantForm
            editing={editing}
            identityFileName={identityFileName}
            onDirtyChange={setTenantFormDirty}
            onIdentityFile={setIdentityFileName}
            onSubmit={save}
          />
        </Modal>
      )}
      {trashTarget ? (
        <Modal
          title="Mettre le locataire a la corbeille"
          onClose={() => {
            if (!trashSubmitting) {
              setTrashTarget(null);
              setTrashReason('');
              setTrashError('');
            }
          }}
          footer={(
            <>
              <button type="button" className="secondary" onClick={() => setTrashTarget(null)} disabled={trashSubmitting}>Annuler</button>
              <button type="button" className="danger" onClick={() => void confirmTrashTenant()} disabled={trashSubmitting}>
                {trashSubmitting ? 'Suppression...' : 'Mettre a la corbeille'}
              </button>
            </>
          )}
        >
          <p>Le locataire <strong>{tenantName(trashTarget)}</strong> sera masque des listes actives et restera recuperable depuis la Corbeille.</p>
          <label style={{ display: 'grid', gap: 6, marginTop: 12 }}>
            Motif de suppression <em>*</em>
            <textarea rows={3} value={trashReason} onChange={(event) => setTrashReason(event.target.value)} placeholder="Exemple : doublon, dossier annule..." />
          </label>
          {trashError ? <div className="error-message" style={{ marginTop: 10 }}>{trashError}</div> : null}
        </Modal>
      ) : null}
    </section>
  );
}

function TenantForm({
  editing,
  identityFileName,
  onDirtyChange,
  onIdentityFile,
  onSubmit,
}: {
  editing: Partial<Tenant>;
  identityFileName: string;
  onDirtyChange: (value: boolean) => void;
  onIdentityFile: (value: string) => void;
  onSubmit: (form: FormData) => void;
}) {
  const [tenantType, setTenantType] = useState(editing.tenant_type ?? 'PHYSICAL');
  const isCompany = tenantType === 'COMPANY';
  const [fileInputKey, setFileInputKey] = useState(0);
  const requireCivilityForNewPhysical = !editing.id && !isCompany;

  function markDirty() {
    onDirtyChange(true);
  }

  function handleIdentityFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null;
    onIdentityFile(file?.name ?? '');
    if (file) {
      onDirtyChange(true);
    }
  }

  function clearIdentityFile() {
    onIdentityFile('');
    onDirtyChange(true);
    setFileInputKey((current) => current + 1);
  }

  return (
    <form
      className="tenant-form"
      onChangeCapture={markDirty}
      onSubmit={(event) => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)); }}
    >
      <FormSection title="Identite">
        <label><span>Type de locataire <em>*</em></span><select name="tenant_type" value={tenantType} onChange={(event) => setTenantType(event.target.value)}><option value="PHYSICAL">Personne physique</option><option value="COMPANY">Personne morale / Societe</option></select></label>
        {!isCompany && <label><span>Civilite {requireCivilityForNewPhysical ? <em>*</em> : <small>(optionnel)</small>}</span><select name="civility" defaultValue={editing.civility ?? ''} required={requireCivilityForNewPhysical}><option value="">Selectionner une civilite</option>{civilities.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>}
        {!isCompany && <label><span>Prenom <em>*</em></span><input name="first_name" defaultValue={editing.first_name ?? ''} required /></label>}
        {!isCompany && <label><span>Nom <em>*</em></span><input name="last_name" defaultValue={editing.last_name ?? ''} required /></label>}
        {!isCompany && <label><span>Post-nom <small>(optionnel)</small></span><input name="post_name" defaultValue={editing.post_name ?? ''} /></label>}
        {isCompany && <label><span>Raison sociale <em>*</em></span><input name="company_name" defaultValue={editing.company_name ?? ''} required /></label>}
        {isCompany && <label><span>Forme juridique <small>(optionnel)</small></span><input name="legal_form" defaultValue={editing.legal_form ?? ''} placeholder="SARL, SA, ONG..." /></label>}
        {isCompany && <label><span>RCCM <small>(optionnel)</small></span><input name="rccm" defaultValue={editing.rccm ?? ''} /></label>}
        {isCompany && <label><span>Identification nationale <small>(optionnel)</small></span><input name="national_id_number" defaultValue={editing.national_id_number ?? ''} /></label>}
        {isCompany && <label><span>Numero fiscal <small>(optionnel)</small></span><input name="tax_number" defaultValue={editing.tax_number ?? ''} /></label>}
        <label><span>Statut <em>*</em></span><select name="status" defaultValue={editing.status ?? 'ACTIVE'} required>{tenantStatuses.map((status) => <option key={status.value} value={status.value}>{status.label}</option>)}</select></label>
      </FormSection>
      <FormSection title="Contact">
        {isCompany && <label><span>Secteur d'activite <small>(optionnel)</small></span><input name="business_sector" defaultValue={editing.business_sector ?? ''} /></label>}
        <label><span>{isCompany ? 'Telephone societe' : 'Telephone'} <em>*</em></span><input name="phone" defaultValue={editing.phone ?? ''} required /></label>
        {!isCompany && <label><span>Telephone secondaire <small>(optionnel)</small></span><input name="secondary_phone" defaultValue={editing.secondary_phone ?? ''} /></label>}
        <label><span>{isCompany ? 'Email societe' : 'Email'} <small>(optionnel)</small></span><input name="email" placeholder="exemple@email.com" type="email" defaultValue={editing.email ?? ''} /></label>
        {isCompany && <label><span>Adresse siege <small>(optionnel)</small></span><input name="address" defaultValue={editing.address ?? ''} /></label>}
        <label><span>Commune <small>(optionnel)</small></span><input name="commune" defaultValue={editing.commune ?? ''} /></label>
        <label><span>Ville <small>(optionnel)</small></span><input name="city" defaultValue={editing.city ?? ''} /></label>
        <label><span>Pays <small>(optionnel)</small></span><input name="country" defaultValue={editing.country ?? ''} /></label>
      </FormSection>
      {!isCompany && <FormSection title="Profil">
        <label><span>Profession <small>(optionnel)</small></span><input name="profession" defaultValue={editing.profession ?? ''} /></label>
        <label><span>Nationalite <small>(optionnel)</small></span><input name="nationality" placeholder="Congolaise" defaultValue={editing.nationality ?? ''} /></label>
        <label><span>Adresse detaillee <small>(optionnel)</small></span><input name="address" defaultValue={editing.address ?? ''} /></label>
      </FormSection>}
      {isCompany && <FormSection title="Representant">
        <label><span>Civilite du representant <small>(optionnel)</small></span><select name="legal_representative_civility" defaultValue={editing.legal_representative_civility ?? ''}><option value="">Selectionner une civilite</option>{civilities.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
        <label><span>Nom representant <small>(optionnel)</small></span><input name="legal_representative_name" defaultValue={editing.legal_representative_name ?? ''} /></label>
        <label><span>Post-nom representant <small>(optionnel)</small></span><input name="representative_post_name" defaultValue={editing.representative_post_name ?? ''} /></label>
        <label><span>Prenom representant <small>(optionnel)</small></span><input name="representative_first_name" defaultValue={editing.representative_first_name ?? ''} /></label>
        <label><span>Fonction du representant <small>(optionnel)</small></span><input name="legal_representative_role" defaultValue={editing.legal_representative_role ?? ''} /></label>
        <label><span>Telephone representant <small>(optionnel)</small></span><input name="legal_representative_phone" defaultValue={editing.legal_representative_phone ?? ''} /></label>
        <label><span>Email representant <small>(optionnel)</small></span><input name="legal_representative_email" type="email" defaultValue={editing.legal_representative_email ?? ''} /></label>
      </FormSection>}
      <FormSection title={isCompany ? 'Document societe' : "Piece d'identite"}>
        {!isCompany && <label><span>Type de piece <small>(optionnel)</small></span><select name="id_document_type" defaultValue={editing.id_document_type ?? ''}><option value="">Choisir</option>{idDocumentTypes.map((type) => <option key={type} value={type}>{type}</option>)}</select></label>}
        {!isCompany && <label><span>Numero de piece <small>(optionnel)</small></span><input name="id_number" defaultValue={editing.id_number ?? ''} /></label>}
        <label className="tenant-file-field">
          <span>{isCompany ? 'Document societe / RCCM scanne' : 'Piece jointe identite'} <small>(optionnel)</small></span>
          <input key={fileInputKey} type="file" accept="application/pdf,image/*" onChange={handleIdentityFileChange} />
        </label>
        {identityFileName ? (
          <div className="tenant-file-row">
            <div className="locked-file-name"><span>Fichier selectionne</span><strong>{identityFileName}</strong></div>
            <button className="secondary" type="button" onClick={clearIdentityFile}>
              <Trash2 size={15} /> Supprimer
            </button>
          </div>
        ) : (
          <div className="tenant-file-hint">
            <AlertTriangle size={14} />
            <span>Le fichier reste local tant que vous n’avez pas cliqué sur Enregistrer.</span>
          </div>
        )}
      </FormSection>
      {!isCompany && <FormSection title="Contact d'urgence">
        <label><span>Contact d'urgence <small>(optionnel)</small></span><input name="emergency_contact_name" defaultValue={editing.emergency_contact_name ?? ''} /></label>
        <label><span>Telephone contact d'urgence <small>(optionnel)</small></span><input name="emergency_contact_phone" defaultValue={editing.emergency_contact_phone ?? ''} /></label>
      </FormSection>}
      <FormSection title="Observations">
        <label className="form-field-full"><span>Observations <small>(optionnel)</small></span><textarea name="notes" defaultValue={editing.notes ?? ''} /></label>
      </FormSection>
      <button type="submit">Enregistrer</button>
    </form>
  );
}

type TenantSortKey = 'name' | 'balance' | 'lease_end' | 'rent';

function initialTenantView(): 'table' | 'cards' {
  try {
    const saved = window.localStorage.getItem('tenants.view');
    if (saved === 'table' || saved === 'cards') return saved;
  } catch { /* stockage indisponible */ }
  return window.innerWidth < 760 ? 'cards' : 'table';
}

function compareTenants(a: Tenant, b: Tenant, key: TenantSortKey) {
  const byName = tenantName(a).localeCompare(tenantName(b));
  if (key === 'balance') return Number(b.remaining_amount ?? 0) - Number(a.remaining_amount ?? 0) || byName;
  if (key === 'rent') return Number(b.total_rent_amount ?? 0) - Number(a.total_rent_amount ?? 0) || byName;
  if (key === 'lease_end') {
    const da = a.active_lease_end_date ? String(a.active_lease_end_date).slice(0, 10) : '';
    const db = b.active_lease_end_date ? String(b.active_lease_end_date).slice(0, 10) : '';
    if (!da && !db) return byName;
    if (!da) return 1;
    if (!db) return -1;
    return da.localeCompare(db) || byName;
  }
  return byName;
}

function tenantInitials(tenant: Tenant) {
  return tenantName(tenant).split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('') || '?';
}

function FormSection({ title, children }: { title: string; children: ReactNode }) {
  const className = title === 'Identite' ? 'tenant-form-section cols-4' : title === 'Observations' ? 'tenant-form-section cols-1' : 'tenant-form-section cols-3';
  return <fieldset className={className}><legend>{title}</legend>{children}</fieldset>;
}

function exportTenantRows(rows: Tenant[]) {
  return rows.map((tenant) => ({
    reference_client: tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number),
    type: tenantTypeLabel(tenant.tenant_type),
    nom: tenantName(tenant),
    telephone: tenant.phone,
    email: tenant.email ?? '',
    profession: tenant.profession ?? tenant.business_sector ?? '',
    nationalite: tenant.nationality ?? '',
    immeuble: tenant.occupied_building_names ?? tenant.building_name ?? '',
    appartement: tenant.occupied_unit_labels ?? tenant.unit_number ?? '',
    loyer: tenant.total_rent_amount ?? 0,
    syndic: tenant.total_syndic_amount ?? 0,
    total_general: tenant.total_general_amount ?? 0,
    nombre_baux_actifs: tenant.active_lease_count ?? tenant.active_leases_count ?? 0,
    devise: 'USD',
    statut: statusLabel(tenant.status),
    fin_bail: dateText(tenant.active_lease_end_date),
    dernier_paiement: dateText(tenant.last_payment_date),
    solde_restant: tenant.remaining_amount ?? 0,
    derniere_relance: tenant.last_reminder_at ? dateText(tenant.last_reminder_at) : 'Jamais',
  }));
}

function exportTenantListWorkbook(rows: Tenant[]) {
  const totalInvoiced = rows.reduce((sum, tenant) => sum + Number(tenant.total_rent_amount ?? 0), 0);
  const totalSyndic = rows.reduce((sum, tenant) => sum + Number(tenant.total_syndic_amount ?? 0), 0);
  const totalGeneral = rows.reduce((sum, tenant) => sum + Number(tenant.total_general_amount ?? 0), 0);
  const totalUnpaid = rows.reduce((sum, tenant) => sum + Number(tenant.remaining_amount ?? 0), 0);
  exportXlsxWorkbook('Locataires.xlsx', [
    { name: 'Informations locataire', rows: exportTenantRows(rows) },
    { name: 'Baux', rows: rows.map((tenant) => ({ reference_client: tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number), type: tenantTypeLabel(tenant.tenant_type), nom: tenantName(tenant), bail: tenant.active_lease_id ? leaseReference(tenant.active_lease_id, tenant.active_lease_number) : 'Sans bail', nombre_baux_actifs: tenant.active_lease_count ?? tenant.active_leases_count ?? 0, fin_bail: dateText(tenant.active_lease_end_date), statut: tenant.active_lease_status ?? '' })) },
    { name: 'Factures', rows: rows.map((tenant) => ({ reference_client: tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number), nom: tenantName(tenant), solde_restant: tenant.remaining_amount ?? 0, factures_retard: tenant.overdue_invoices ?? 0 })) },
    { name: 'Paiements', rows: rows.map((tenant) => ({ reference_client: tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number), nom: tenantName(tenant), dernier_paiement: dateText(tenant.last_payment_date) })) },
    { name: 'Garanties', rows: [] },
    { name: 'Relances', rows: rows.map((tenant) => ({ reference_client: tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number), nom: tenantName(tenant), derniere_relance: tenant.last_reminder_at ? dateText(tenant.last_reminder_at) : 'Jamais', nombre_relances: tenant.reminder_count ?? 0 })) },
    { name: 'Documents', rows: rows.filter((tenant) => tenant.id_document_file_name || tenant.company_document_name).map((tenant) => ({ reference_client: tenant.client_reference ?? clientReference(tenant.id, tenant.tenant_number), nom: tenantName(tenant), document: tenant.id_document_file_name ?? tenant.company_document_name })) },
    { name: 'Timeline', rows: rows.map((tenant) => ({ date: dateText(tenant.created_at), evenement: 'Locataire cree', description: tenantName(tenant), utilisateur: '' })) },
    { name: 'Rentabilite', rows: [{ total_loyers_factures: totalInvoiced, total_syndic: totalSyndic, total_general: totalGeneral, total_encaisse: 'Non disponible', total_impayes: totalUnpaid, nombre_baux: rows.reduce((sum, tenant) => sum + Number(tenant.active_lease_count ?? tenant.active_leases_count ?? 0), 0), nombre_relances: rows.reduce((sum, tenant) => sum + Number(tenant.reminder_count ?? 0), 0), date_dernier_paiement: latestDate(rows.map((tenant) => tenant.last_payment_date)), solde_restant: totalUnpaid }] },
  ]);
}

function uniqueValues(values: Array<string | undefined>) {
  return Array.from(new Set(values.filter(Boolean) as string[])).sort((a, b) => a.localeCompare(b));
}

function splitLabels(value?: string) {
  if (!value) return [];
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function matchesLabelFilter(value: string | undefined, expected: string) {
  return splitLabels(value).includes(expected);
}

function tenantName(tenant: Tenant) {
  if (tenant.tenant_type === 'COMPANY') return tenant.company_name || 'Societe sans nom';
  return `${tenant.first_name ?? ''} ${tenant.last_name ?? ''}${tenant.post_name ? ` ${tenant.post_name}` : ''}`.trim() || 'Locataire sans nom';
}

function tenantTypeLabel(value?: string) {
  return value === 'COMPANY' ? 'Societe' : 'Physique';
}

function clientReference(id: number, tenantNumber?: number | null) {
  return `CLI-${String(tenantNumber ?? id).padStart(6, '0')}`;
}

function leaseReference(id: number, leaseNumber?: number | null) {
  return formatLeaseReference(leaseNumber, id);
}

function leaseType(tenant: Tenant) {
  return tenant.active_lease_id ? 'ACTIVE' : 'NONE';
}

function paymentStatus(tenant: Tenant) {
  if (!tenant.monthly_rent && !tenant.remaining_amount) return 'NONE';
  if (Number(tenant.overdue_invoices ?? 0) > 0) return 'OVERDUE';
  return Number(tenant.remaining_amount ?? 0) > 0 ? 'UNPAID' : 'PAID';
}

function matchesLeaseExpiry(tenant: Tenant, days: string) {
  if (!tenant.active_lease_end_date) return false;
  return daysUntil(tenant.active_lease_end_date) <= Number(days);
}

function matchesReminder(tenant: Tenant, value: string) {
  if (value === 'NEVER') return !tenant.last_reminder_at;
  if (value === 'YES') return Boolean(tenant.last_reminder_at);
  if (value === '30') return Boolean(tenant.last_reminder_at) && daysUntil(tenant.last_reminder_at) >= -30;
  return true;
}

function daysUntil(date?: string) {
  if (!date) return Number.POSITIVE_INFINITY;
  return Math.ceil((new Date(`${date.slice(0, 10)}T00:00:00`).getTime() - new Date().getTime()) / 86400000);
}

function latestDate(values: Array<string | undefined>) {
  const valid = values.filter(Boolean) as string[];
  if (!valid.length) return 'Non disponible';
  return dateText(valid.sort((a, b) => new Date(b).getTime() - new Date(a).getTime())[0]);
}

function dateText(value?: string) {
  return value ? shortDate(String(value)) : '-';
}

function textValue(value: FormDataEntryValue | null) {
  return String(value ?? '').trim();
}

function optionalText(value: FormDataEntryValue | null) {
  const text = textValue(value);
  return text ? text : null;
}

function amount(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function extractApiErrorMessage(error: unknown) {
  if (typeof error === 'object' && error !== null && 'response' in error) {
    const response = (error as { response?: { data?: unknown } }).response;
    const data = response?.data;
    if (typeof data === 'string') return data;
    if (data && typeof data === 'object') {
      const payload = data as Record<string, unknown>;
      const message = payload.message;
      if (Array.isArray(message)) return message.map(String).join('\n');
      if (typeof message === 'string') return message;
      if (message) return JSON.stringify(message);
      if (typeof payload.error === 'string') return payload.error;
    }
  }
  if (error instanceof Error) return error.message;
  return "Impossible d'enregistrer le locataire.";
}
