import { Download, Eye, FileDown, FilePlus, LayoutGrid, Pencil, Receipt, Rows3, ScrollText, Search, Trash2, X } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, exportCsv, exportXlsxWorkbook, includesText, shortDate, statusLabel } from '../../../api';
import { useAuth } from '../../../auth';
import { EmptyState, Modal, PageHeader, SearchableSelect, StatusBadge, SuccessMessage, TenantSearchSelect } from '../../../components';
import { useApiList } from '../../../hooks';
import { openOrDownloadDocument } from '../../../core/utils/documentActions';
import { BILLING_FREQUENCY_OPTIONS } from '../../../utils/billing-frequency';
import { formatLeaseReference } from '../../../utils/lease-reference';

type Lease = {
  id: number;
  lease_number?: number;
  tenant_id: number;
  unit_id: number;
  tenant_name: string;
  building_name: string;
  unit_number: string;
  start_date: string;
  end_date?: string;
  monthly_rent: number;
  monthly_syndic_amount?: number;
  rental_guarantee_amount: number;
  rental_guarantee_paid: number;
  rental_guarantee_payment_date?: string;
  rental_guarantee_status: string;
  guarantee_months?: number;
  guarantee_amount?: number;
  guarantee_paid?: number;
  guarantee_status?: string;
  lease_usage?: string;
  lease_activity_description?: string;
  maintenance_fee_amount?: number;
  other_charges_amount?: number;
  notice_months?: number;
  billing_frequency_months?: number;
  signature_place?: string;
  signature_date?: string;
  contract_file_name?: string;
  contract_file_url?: string;
  notes?: string;
  contract_note?: string;
  status: string;
  deleted_at?: string | null;
  deleted_by?: number | null;
  deleted_by_name?: string | null;
  deletion_reason?: string | null;
  archived_at?: string | null;
  archived_by?: number | null;
  archived_by_name?: string | null;
  archive_reason?: string | null;
};

type LeaseDetail = Lease & {
  guarantee?: { amount?: number; paid_amount?: number; payment_date?: string; status?: string } | null;
};

const permanentDeleteConfirmationText = 'SUPPRIMER DÉFINITIVEMENT';

type Building = { id: number; name: string; city?: string; building_type?: string };
type Unit = { id: number; building_id: number; building_name: string; number: string; monthly_rent: number; monthly_syndic_amount?: number; status: string };
type Tenant = { id: number; first_name: string; last_name: string; phone?: string; building_name?: string; unit_number?: string; company_name?: string; tenant_type?: string };

const emptyFilters = { building: '', unit: '', tenant: '', status: '', guarantee: '', start: '', end: '', contract: '', expiring: '' };

export function LeasesPage() {
  const { can } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const { data, reload } = useApiList<Lease>('/leases');
  const buildings = useApiList<Building>('/buildings');
  const units = useApiList<Unit>('/units');
  const tenants = useApiList<Tenant>('/tenants');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(emptyFilters);
  const [view, setView] = useState<'table' | 'cards'>(initialLeaseView);
  const [sortKey, setSortKey] = useState<LeaseSortKey>('default');
  const [editing, setEditing] = useState<LeaseDetail | null>(null);
  const [success, setSuccess] = useState('');
  const [pageError, setPageError] = useState('');
  const [actionLeaseId, setActionLeaseId] = useState<number | null>(null);
  const [trashTarget, setTrashTarget] = useState<Lease | null>(null);
  const [trashReason, setTrashReason] = useState('');
  const [trashError, setTrashError] = useState('');
  const canTrashLease = can('leases.delete');
  const buildingOptions = useMemo(() => Array.from(new Set(data.map((lease) => lease.building_name).filter(Boolean))).sort(), [data]);
  const filtered = useMemo(
    () => sortLeases(data
      .filter((lease) => includesText(lease, query))
      .filter((lease) => !filters.building || lease.building_name === filters.building)
      .filter((lease) => !filters.unit || String(lease.unit_number ?? '').toLowerCase().includes(filters.unit.toLowerCase()))
      .filter((lease) => !filters.tenant || String(lease.tenant_name ?? '').toLowerCase().includes(filters.tenant.toLowerCase()))
      .filter((lease) => !filters.status || lease.status === filters.status)
      .filter((lease) => !filters.guarantee || guaranteeStatus(lease) === filters.guarantee)
      .filter((lease) => !filters.start || String(lease.start_date).slice(0, 10) >= filters.start)
      .filter((lease) => !filters.end || String(lease.end_date ?? lease.start_date).slice(0, 10) <= filters.end)
      .filter((lease) => !filters.contract || (filters.contract === 'PRESENT' ? Boolean(lease.contract_file_name) : !lease.contract_file_name))
      .filter((lease) => !filters.expiring || leaseExpiringSoon(lease)), sortKey),
    [data, filters, query, sortKey],
  );
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    data.forEach((lease) => { counts[lease.status] = (counts[lease.status] ?? 0) + 1; });
    return counts;
  }, [data]);
  const hasActiveFilters = Boolean(query || Object.values(filters).some(Boolean));
  const changeView = (next: 'table' | 'cards') => {
    setView(next);
    try { window.localStorage.setItem('leases.view', next); } catch { /* stockage indisponible */ }
  };

  const kpis = useMemo(() => ({
    total: filtered.length,
    active: filtered.filter(isCurrentActiveLease).length,
    expired: filtered.filter((lease) => lease.status === 'EXPIRED' || leaseExpired(lease)).length,
    terminated: filtered.filter((lease) => lease.status === 'TERMINATED').length,
    guaranteePaid: filtered.filter((lease) => guaranteeStatus(lease) === 'PAID').length,
    guaranteeUnpaid: filtered.filter((lease) => guaranteeStatus(lease) !== 'PAID').length,
    missingContracts: filtered.filter((lease) => !lease.contract_file_name).length,
    totalGuarantees: filtered.reduce((sum, lease) => sum + guaranteeAmount(lease), 0),
    totalActiveRents: filtered.filter(isCurrentActiveLease).reduce((sum, lease) => sum + leaseRentAmount(lease), 0),
  }), [filtered]);

  async function openEdit(leaseId: number) {
    setPageError('');
    try {
      const response = await api.get<LeaseDetail>(`/leases/${leaseId}`);
      setEditing({
        ...response.data,
        rental_guarantee_amount: Number(response.data.guarantee?.amount ?? response.data.rental_guarantee_amount ?? 0),
        rental_guarantee_paid: Number(response.data.guarantee?.paid_amount ?? response.data.rental_guarantee_paid ?? 0),
        rental_guarantee_payment_date: response.data.guarantee?.payment_date ?? response.data.rental_guarantee_payment_date,
        rental_guarantee_status: String(response.data.guarantee?.status ?? response.data.rental_guarantee_status ?? 'NOT_PAID'),
      });
    } catch (error) {
      console.error('[LEASES] edit load failed', error);
      const maybeError = error as { response?: { data?: { message?: unknown; error?: unknown }; status?: number }; message?: unknown };
      const message = maybeError.response?.data?.message;
      const readable = Array.isArray(message) ? message.join(' | ') : typeof message === 'string' ? message : typeof maybeError.response?.data?.error === 'string' ? maybeError.response.data.error : 'Impossible de charger ce bail pour modification.';
      setPageError(readable);
    }
  }

  async function terminate(id: number) {
    if (!window.confirm('Resilier ce bail ?')) return;
    await api.post(`/leases/${id}/terminate`, { reason: 'Resiliation depuis interface' });
    setSuccess('Bail resilie avec succes.');
    await reload();
  }

  async function invoice(id: number) {
    const response = await api.post(`/leases/${id}/invoice`);
    setSuccess(`Facture ${response.data.invoice_number} creee depuis le bail.`);
  }

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const legacyView = params.get('view');
    if (legacyView === 'trash') {
      navigate('/trash', { replace: true });
      return;
    }
    if (legacyView === 'archive' || legacyView === 'archives') {
      navigate('/archives', { replace: true });
    }
  }, [location.search, navigate]);

  async function confirmTrashLease() {
    if (!trashTarget) return;
    if (!trashReason.trim()) {
      setTrashError('Le motif de suppression est obligatoire.');
      return;
    }
    setActionLeaseId(trashTarget.id);
    setTrashError('');
    try {
      await api.patch(`/leases/${trashTarget.id}/trash`, { reason: trashReason.trim() });
      setSuccess('Le bail a ete deplace dans la corbeille.');
      setTrashTarget(null);
      setTrashReason('');
      await reload();
    } catch (err: any) {
      const message = err?.response?.data?.message;
      setTrashError(Array.isArray(message) ? message.join(' | ') : message || 'Impossible de placer ce bail dans la corbeille.');
    } finally {
      setActionLeaseId(null);
    }
  }

  function exportExcel() {
    exportXlsxWorkbook('Baux_contrats.xlsx', [
      { name: 'Liste baux', rows: filtered.map(leaseExportRow) },
      { name: 'Garanties', rows: filtered.map((lease) => ({ reference: leaseReference(lease), locataire: lease.tenant_name, garantie: amount(guaranteeAmount(lease)), paye: amount(guaranteePaid(lease)), devise: 'USD', statut: statusLabel(guaranteeStatus(lease)) })) },
      { name: 'Contrats absents', rows: filtered.filter((lease) => !lease.contract_file_name).map(leaseExportRow) },
      { name: 'Baux expirant bientot', rows: filtered.filter(leaseExpiringSoon).map(leaseExportRow) },
      { name: 'Baux resilies', rows: filtered.filter((lease) => lease.status === 'TERMINATED').map(leaseExportRow) },
    ]);
  }

  const leaseStatusChips = [
    { value: 'ACTIVE', label: 'Actifs' },
    { value: 'DRAFT', label: 'Brouillons' },
    { value: 'EXPIRED', label: 'Expirés' },
    { value: 'TERMINATED', label: 'Résiliés' },
  ];

  const rowActions = (lease: Lease) => (
    <>
      <button className="icon-btn" title="Voir" onClick={() => navigate(`/leases/${lease.id}`)}><Eye size={16} /></button>
      {can('documents.upload') && <button className="icon-btn" title="Modifier" onClick={() => void openEdit(lease.id)}><Pencil size={16} /></button>}
      {can('documents.upload') && lease.status === 'ACTIVE' && <button className="icon-btn danger" title="Résilier" onClick={() => void terminate(lease.id)}><Trash2 size={16} /></button>}
      {canTrashLease && (
        <button
          className="icon-btn danger"
          title={actionLeaseId === lease.id ? 'Suppression en cours' : 'Supprimer'}
          onClick={() => { setTrashTarget(lease); setTrashReason(''); setTrashError(''); }}
          disabled={actionLeaseId === lease.id}
        >
          <Trash2 size={16} />
        </button>
      )}
      {can('invoices.create') && <button className="icon-btn" title="Facturer" onClick={() => void invoice(lease.id)}><Receipt size={16} /></button>}
      {lease.contract_file_name && <button className="icon-btn" title="Télécharger le contrat" onClick={() => downloadContract(lease)}><ScrollText size={16} /></button>}
    </>
  );

  return (
    <section className="ls2" data-view={view}>
      <PageHeader title="Baux & contrats" action={can('documents.upload') ? <button onClick={() => navigate('/leases/new')}><FilePlus size={16} />Créer un bail</button> : undefined} />
      <SuccessMessage message={success} />
      {pageError ? <div className="error-banner">{pageError}</div> : null}

      <div className="ls2-hero">
        <div><span>Baux</span><strong>{kpis.total}</strong><small>{kpis.active} actif{kpis.active > 1 ? 's' : ''}</small></div>
        <div><span>Loyers actifs</span><strong>{amount(kpis.totalActiveRents)}<em> USD</em></strong><small>par mois</small></div>
        <div><span>Garanties</span><strong>{amount(kpis.totalGuarantees)}<em> USD</em></strong><small>{kpis.guaranteePaid} payée{kpis.guaranteePaid > 1 ? 's' : ''} · {kpis.guaranteeUnpaid} non payée{kpis.guaranteeUnpaid > 1 ? 's' : ''}</small></div>
        <div><span>Échéances</span><strong>{kpis.expired + kpis.terminated}</strong><small>{kpis.expired} expiré{kpis.expired > 1 ? 's' : ''} · {kpis.terminated} résilié{kpis.terminated > 1 ? 's' : ''}</small></div>
        <div className={kpis.missingContracts > 0 ? 'ls2-hero-alert' : ''}><span>Sans contrat scanné</span><strong>{kpis.missingContracts}</strong><small>à compléter</small></div>
      </div>

      <div className="ls2-bar">
        <div className="ls2-search">
          <Search size={16} />
          <input placeholder="Rechercher un bail, un locataire, une unité…" value={query} onChange={(event) => setQuery(event.target.value)} />
          {query && <button type="button" className="ls2-clear" title="Effacer la recherche" onClick={() => setQuery('')}><X size={14} /></button>}
        </div>
        <div className="ls2-bar-actions">
          <div className="ls2-view-toggle" role="group" aria-label="Mode d'affichage">
            <button type="button" className={view === 'table' ? 'is-active' : ''} onClick={() => changeView('table')}><Rows3 size={15} />Tableau</button>
            <button type="button" className={view === 'cards' ? 'is-active' : ''} onClick={() => changeView('cards')}><LayoutGrid size={15} />Cartes</button>
          </div>
          <button type="button" className="secondary" onClick={() => exportCsv('baux.csv', filtered.map(leaseExportRow))}><Download size={16} />CSV</button>
          <button type="button" className="secondary" onClick={exportExcel}><FileDown size={16} />Exporter</button>
        </div>
      </div>

      <div className="ls2-chips" role="group" aria-label="Filtrer par statut">
        <button type="button" className={!filters.status ? 'is-active' : ''} onClick={() => setFilters({ ...filters, status: '' })}>Tous <b>{data.length}</b></button>
        {leaseStatusChips.filter((chip) => (statusCounts[chip.value] ?? 0) > 0 || filters.status === chip.value).map((chip) => (
          <button key={chip.value} type="button" className={`ls2-chip-${chip.value.toLowerCase()} ${filters.status === chip.value ? 'is-active' : ''}`} onClick={() => setFilters({ ...filters, status: filters.status === chip.value ? '' : chip.value })}>
            <i />{chip.label} <b>{statusCounts[chip.value] ?? 0}</b>
          </button>
        ))}
      </div>

      <div className="ls2-filters">
        <label><span>Immeuble</span><select value={filters.building} onChange={(event) => setFilters({ ...filters, building: event.target.value })}><option value="">Tous</option>{buildingOptions.map((building) => <option key={building} value={building}>{building}</option>)}</select></label>
        <label><span>Unité</span><input placeholder="Ex. 4-01" value={filters.unit} onChange={(event) => setFilters({ ...filters, unit: event.target.value })} /></label>
        <label><span>Locataire</span><input placeholder="Nom" value={filters.tenant} onChange={(event) => setFilters({ ...filters, tenant: event.target.value })} /></label>
        <label><span>Statut</span><select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">Tous</option><option value="DRAFT">Brouillon</option><option value="ACTIVE">Actif</option><option value="TERMINATED">Résilié</option><option value="EXPIRED">Expiré</option></select></label>
        <label><span>Garantie</span><select value={filters.guarantee} onChange={(event) => setFilters({ ...filters, guarantee: event.target.value })}><option value="">Toutes</option><option value="PAID">Payée</option><option value="PARTIAL">Partielle</option><option value="NOT_PAID">Non payée</option></select></label>
        <label><span>Début à partir du</span><input type="date" value={filters.start} onChange={(event) => setFilters({ ...filters, start: event.target.value })} /></label>
        <label><span>Fin jusqu'au</span><input type="date" value={filters.end} onChange={(event) => setFilters({ ...filters, end: event.target.value })} /></label>
        <label><span>Contrat</span><select value={filters.contract} onChange={(event) => setFilters({ ...filters, contract: event.target.value })}><option value="">Tous</option><option value="PRESENT">Présent</option><option value="ABSENT">Absent</option></select></label>
        <label><span>Échéance</span><select value={filters.expiring} onChange={(event) => setFilters({ ...filters, expiring: event.target.value })}><option value="">Toutes</option><option value="SOON">Expire bientôt</option></select></label>
        <label><span>Trier par</span>
          <select value={sortKey} onChange={(event) => setSortKey(event.target.value as LeaseSortKey)}>
            <option value="default">Ordre par défaut</option>
            <option value="end">Fin de bail proche</option>
            <option value="rent">Loyer ↓</option>
            <option value="tenant">Locataire A → Z</option>
          </select>
        </label>
      </div>

      <div className="ls2-count">
        <span><strong>{filtered.length}</strong> {filtered.length > 1 ? 'baux' : 'bail'}{filtered.length !== data.length ? ` sur ${data.length}` : ''}</span>
        {hasActiveFilters && <button type="button" className="ls2-reset" onClick={() => { setQuery(''); setFilters(emptyFilters); }}><X size={13} />Réinitialiser les filtres</button>}
      </div>

      <div className="table-wrap ls2-table">
        <table>
          <thead>
            <tr><th>Bail</th><th>Locataire</th><th>Période</th><th className="right">Loyer (USD)</th><th className="right">Garantie payée / attendue</th><th>Contrat</th><th>Statut</th><th className="right">Actions</th></tr>
          </thead>
          <tbody>
            {filtered.map((lease) => (
              <tr key={lease.id} className="clickable-row ls2-row" onClick={() => navigate(`/leases/${lease.id}`)}>
                <td><div className="ls2-ref"><strong>{leaseReference(lease)}</strong><small>{lease.building_name} · {lease.unit_number}</small></div></td>
                <td>{lease.tenant_name}</td>
                <td><div className="ls2-ref"><span>{shortDate(lease.start_date)} → {lease.end_date ? shortDate(lease.end_date) : 'durée indéterminée'}</span><small>{lease.end_date ? leaseDurationLabel(lease) : 'sans date de fin'}</small></div></td>
                <td className="right"><strong>{amount(leaseRentAmount(lease))}</strong></td>
                <td className="right"><span className={guaranteePaid(lease) < guaranteeAmount(lease) ? 'ls2-warn' : ''}>{amount(guaranteePaid(lease))}</span> <span className="ls2-muted">/ {amount(guaranteeAmount(lease))}</span></td>
                <td><span className={lease.contract_file_name ? 'badge active' : 'badge unpaid'}>{lease.contract_file_name ? 'Présent' : 'Absent'}</span></td>
                <td><StatusBadge value={leaseDeadlineStatus(lease)} /></td>
                <td className="actions actions-compact ls2-actions" onClick={(event) => event.stopPropagation()}>{rowActions(lease)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!filtered.length && <EmptyState />}
      </div>

      <div className="ls2-cards">
        {filtered.map((lease) => (
          <article key={lease.id} className="ls2-card" onClick={() => navigate(`/leases/${lease.id}`)}>
            <header>
              <div className="ls2-ref"><strong>{leaseReference(lease)}</strong><small>{lease.building_name} · {lease.unit_number}</small></div>
              <StatusBadge value={leaseDeadlineStatus(lease)} />
            </header>
            <p className="ls2-card-tenant">{lease.tenant_name}</p>
            <p className="ls2-card-period">{shortDate(lease.start_date)} → {lease.end_date ? `${shortDate(lease.end_date)} · ${leaseDurationLabel(lease)}` : 'durée indéterminée'}</p>
            <div className="ls2-card-figures">
              <div><span>Loyer</span><strong>{amount(leaseRentAmount(lease))} <em>USD</em></strong></div>
              <div><span>Garantie</span><strong>{amount(guaranteePaid(lease))} <em>/ {amount(guaranteeAmount(lease))}</em></strong></div>
            </div>
            <footer>
              <span className={lease.contract_file_name ? 'badge active' : 'badge unpaid'}>Contrat {lease.contract_file_name ? 'présent' : 'absent'}</span>
              <span className="ls2-actions" onClick={(event) => event.stopPropagation()}>{rowActions(lease)}</span>
            </footer>
          </article>
        ))}
        {!filtered.length && <div className="ls2-cards-empty"><EmptyState /></div>}
      </div>

      {editing && (
        <LeaseEditModal
          lease={editing}
          buildings={buildings.data}
          units={units.data}
          tenants={tenants.data}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            setSuccess('Bail modifie avec succes.');
            await reload();
          }}
        />
      )}

      {trashTarget ? (
        <Modal
          title="Supprimer ce contrat ?"
          onClose={() => { setTrashTarget(null); setTrashReason(''); setTrashError(''); }}
          footer={(
            <>
              <button type="button" className="secondary" onClick={() => { setTrashTarget(null); setTrashReason(''); setTrashError(''); }}>Annuler</button>
              <button type="button" onClick={() => void confirmTrashLease()} disabled={actionLeaseId === trashTarget.id}>Confirmer la suppression</button>
            </>
          )}
        >
          <p>Le contrat sera deplace dans la corbeille. Il pourra etre restaure tant qu il n aura pas ete supprime definitivement ou archive.</p>
          <label style={{ display: 'grid', gap: 6 }}>
            Motif de suppression
            <textarea rows={4} value={trashReason} onChange={(event) => setTrashReason(event.target.value)} placeholder="Motif obligatoire" />
          </label>
          {trashError ? <div className="error-banner" style={{ marginTop: 10 }}>{trashError}</div> : null}
        </Modal>
      ) : null}

    </section>
  );
}

function LeaseEditModal({
  lease,
  buildings,
  units,
  tenants,
  onClose,
  onSaved,
}: {
  lease: LeaseDetail;
  buildings: Building[];
  units: Unit[];
  tenants: Tenant[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [buildingId, setBuildingId] = useState('');
  const [unitId, setUnitId] = useState(String(lease.unit_id));
  const [tenantId, setTenantId] = useState<number | null>(lease.tenant_id);
  const [startDate, setStartDate] = useState(lease.start_date?.slice(0, 10) ?? '');
  const [endDate, setEndDate] = useState(lease.end_date?.slice(0, 10) ?? '');
  const [durationMonths, setDurationMonths] = useState(leaseDurationNumber(lease));
  const [rent, setRent] = useState(Number(lease.monthly_rent ?? 0));
  const [maintenanceFeeAmount, setMaintenanceFeeAmount] = useState(
    lease.maintenance_fee_amount != null ? String(lease.maintenance_fee_amount) : '',
  );
  const [syndicAmount, setSyndicAmount] = useState(Number(lease.monthly_syndic_amount ?? 0));
  const [leaseUsage, setLeaseUsage] = useState(normalizeLeaseUsageCode(lease.lease_usage));
  const [leaseActivityDescription, setLeaseActivityDescription] = useState(String(lease.lease_activity_description ?? ''));
  const [guaranteeMonths, setGuaranteeMonths] = useState(String(Number(lease.guarantee_months ?? 0)));
  const [guaranteeAmountValue, setGuaranteeAmountValue] = useState(String(guaranteeAmount(lease)));
  const [guaranteePaidValue] = useState(String(guaranteePaid(lease)));
  const [guaranteeStatusValue] = useState(guaranteeStatus(lease));
  const [guaranteePaymentDate] = useState(lease.rental_guarantee_payment_date?.slice(0, 10) ?? '');
  const [billingFrequencyMonths, setBillingFrequencyMonths] = useState(String(Number(lease.billing_frequency_months ?? 1)));
  const [contractName, setContractName] = useState(lease.contract_file_name ?? '');
  const [notes, setNotes] = useState(lease.notes ?? '');
  const [contractNote, setContractNote] = useState(lease.contract_note ?? '');
  const [leaseStatus, setLeaseStatus] = useState(lease.status ?? 'DRAFT');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const building = buildings.find((entry) => entry.name === lease.building_name);
    if (building) setBuildingId(String(building.id));
  }, [buildings, lease.building_name]);

  const availableUnits = useMemo(
    () => units.filter((unit) => !buildingId || Number(unit.building_id) === Number(buildingId)),
    [units, buildingId],
  );
  const selectedUnit = availableUnits.find((unit) => Number(unit.id) === Number(unitId));
  const rentAmount = Number(rent || 0) + Number(maintenanceFeeAmount || 0);
  const totalMonthly = rentAmount + Number(syndicAmount ?? 0) + Number(lease.other_charges_amount ?? 0);
  const buildingOptions = buildings.map((building) => ({
    value: building.id,
    label: building.name,
    meta: [building.city, building.building_type].filter(Boolean).join(' - '),
  }));
  const unitOptions = availableUnits.map((unit) => ({
    value: unit.id,
    label: unit.number,
    meta: `${unit.building_name} - Loyer ${amount(unit.monthly_rent)} USD - Syndic ${amount(unit.monthly_syndic_amount)} USD - ${statusLabel(unit.status)}`,
  }));

  useEffect(() => {
    const monthsValue = Number(guaranteeMonths || 0);
    setGuaranteeAmountValue(String(rentAmount * monthsValue));
  }, [rentAmount, guaranteeMonths]);

  useEffect(() => {
    if (leaseUsage !== 'COMMERCIAL' && leaseUsage !== 'PROFESSIONAL') {
      setLeaseActivityDescription('');
    }
  }, [leaseUsage]);

  function updateStartDate(value: string) {
    setStartDate(value);
    if (value && durationMonths) setEndDate(addMonths(value, Number(durationMonths)));
    else if (value && endDate) setDurationMonths(String(monthDiff(value, endDate)));
  }

  function updateEndDate(value: string) {
    setEndDate(value);
    if (startDate && value) setDurationMonths(String(monthDiff(startDate, value)));
  }

  function updateDuration(value: string) {
    setDurationMonths(value);
    if (startDate && Number(value) > 0) setEndDate(addMonths(startDate, Number(value)));
  }

  async function submit() {
    if (!tenantId) return setError('Selectionnez un locataire.');
    if (!unitId) return setError('Selectionnez une unite.');
    if ((leaseUsage === 'COMMERCIAL' || leaseUsage === 'PROFESSIONAL' || leaseUsage === 'MIXED') && !leaseActivityDescription.trim()) {
      return setError('Renseignez l activite ou la destination des lieux.');
    }
    const guaranteeMonthsValue = Number(guaranteeMonths || 0);
    const calculatedGuaranteeAmount = rentAmount * guaranteeMonthsValue;
    const normalizedMaintenanceFeeAmount = Number(maintenanceFeeAmount === '' ? 0 : maintenanceFeeAmount);
    setSubmitting(true);
    setError('');
    try {
      await api.put(`/leases/${lease.id}`, {
        tenant_id: tenantId,
        unit_id: Number(unitId),
        start_date: startDate,
        end_date: endDate || null,
        monthly_rent: rent,
        monthly_syndic_amount: syndicAmount,
        maintenance_fee_amount: normalizedMaintenanceFeeAmount,
        other_charges_amount: Number(lease.other_charges_amount ?? 0),
        guarantee_months: guaranteeMonthsValue,
        billing_frequency_months: Number(billingFrequencyMonths || 1),
        lease_usage: leaseUsage,
        lease_activity_description: (leaseUsage === 'COMMERCIAL' || leaseUsage === 'PROFESSIONAL' || leaseUsage === 'MIXED') ? leaseActivityDescription.trim() : null,
        rental_guarantee_amount: calculatedGuaranteeAmount,
        notice_months: Number(lease.notice_months ?? 0),
        signature_place: lease.signature_place || null,
        signature_date: lease.signature_date ? String(lease.signature_date).slice(0, 10) : null,
        contract_file_name: contractName || null,
        contract_file_url: lease.contract_file_url ?? null,
        status: leaseStatus,
        notes: notes || null,
        contract_note: contractNote.trim() ? contractNote.trim() : null,
      });
      await onSaved();
    } catch (err: any) {
      const message = err?.response?.data?.message;
      setError(Array.isArray(message) ? message.join(' | ') : message || 'Impossible de modifier le bail.');
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
  }

  return (
    <Modal title="Modifier bail" onClose={onClose}>
      <form className="lease-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
        <div className="detail-section report-section">
          <h4>Parties concernees</h4>
          <div className="lease-section-grid">
            <label className="lease-field-wide">Immeuble<SearchableSelect options={buildingOptions} value={buildingId ? Number(buildingId) : null} onChange={(value) => { setBuildingId(value ? String(value) : ''); setUnitId(''); }} placeholder="Rechercher un immeuble" emptyMessage="Aucun immeuble trouve" /></label>
            <label className="lease-field-wide">Unite / Appartement<SearchableSelect options={unitOptions} value={unitId ? Number(unitId) : null} onChange={(value) => setUnitId(value ? String(value) : '')} placeholder="Rechercher une unite" emptyMessage="Aucune unite trouvee" /></label>
            <label className="lease-field-wide">Locataire<TenantSearchSelect tenants={tenants} value={tenantId} onChange={setTenantId} required /></label>
          </div>
        </div>

        <div className="detail-section report-section">
          <h4>Informations du bail</h4>
          <div className="lease-section-grid">
            <label>Date debut<input type="date" value={startDate} onChange={(event) => updateStartDate(event.target.value)} required /></label>
            <label>Date fin<input type="date" value={endDate} onChange={(event) => updateEndDate(event.target.value)} /></label>
            <label>Duree du bail (mois)<input type="number" min="1" value={durationMonths} onChange={(event) => updateDuration(event.target.value)} placeholder="12" /></label>
            <label>Jour limite paiement<input type="number" min="1" max="31" defaultValue="5" /></label>
            <label className="lease-field-wide">
              Periodicite de paiement du loyer
              <select value={billingFrequencyMonths} onChange={(event) => setBillingFrequencyMonths(event.target.value)} required>
                {BILLING_FREQUENCY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <small>Determine le nombre de mois regroupes dans chaque cycle de facturation.</small>
            </label>
            <label>Loyer de base<input type="number" value={rent} onChange={(event) => setRent(Number(event.target.value))} required /></label>
            <label>Frais d'entretien<input type="number" min="0" step="0.01" value={maintenanceFeeAmount} onChange={(event) => setMaintenanceFeeAmount(event.target.value)} /></label>
            <label>Montant syndic<input type="number" min="0" value={syndicAmount} onChange={(event) => setSyndicAmount(Number(event.target.value))} /></label>
            <label>Usage du bail<select value={leaseUsage} onChange={(event) => setLeaseUsage(normalizeLeaseUsageCode(event.target.value))}><option value="RESIDENTIAL">Residentiel</option><option value="COMMERCIAL">Commercial</option><option value="PROFESSIONAL">Professionnel</option><option value="MIXED">Mixte</option></select></label>
            {(leaseUsage === 'COMMERCIAL' || leaseUsage === 'PROFESSIONAL' || leaseUsage === 'MIXED') ? (
              <label className="lease-field-wide">{leaseUsage === 'COMMERCIAL' ? 'Activite ou destination commerciale' : leaseUsage === 'PROFESSIONAL' ? 'Activite ou destination professionnelle' : 'Activite ou destination mixte'}<input value={leaseActivityDescription} onChange={(event) => setLeaseActivityDescription(event.target.value)} placeholder={leaseUsage === 'COMMERCIAL' ? 'Ex: Boutique de vente' : leaseUsage === 'PROFESSIONAL' ? 'Ex: Cabinet de conseil' : 'Ex: Activites commerciales et professionnelles'} /></label>
            ) : null}
            <label>Loyer<input className="locked-field" value={`${amount(rentAmount)} USD`} readOnly /></label>
            <label>Total mensuel<input className="locked-field" value={`${amount(totalMonthly)} USD`} readOnly /></label>
            <label>Devise<input className="locked-field" value="USD" readOnly /></label>
            <label>Statut<select value={leaseStatus} onChange={(event) => setLeaseStatus(event.target.value)}><option value="DRAFT">Brouillon</option><option value="ACTIVE">Actif</option><option value="TERMINATED">Resilie</option></select></label>
          </div>
        </div>

        <div className="detail-section report-section">
          <h4>Garantie locative</h4>
          <div className="lease-section-grid">
            <label>Garantie (mois)<input type="number" min="0" value={guaranteeMonths} onChange={(event) => setGuaranteeMonths(event.target.value)} /></label>
            <label>Montant garantie<input className="locked-field" value={guaranteeAmountValue} readOnly /></label>
            <label>Devise<input className="locked-field" value="USD" readOnly /></label>
            <label>Garantie payee<input className="locked-field" value={guaranteeStatusValue === 'PAID' ? 'Oui' : 'Non'} readOnly /></label>
            <label>Montant paye<input className="locked-field" value={`${amount(guaranteePaidValue)} USD`} readOnly /></label>
            <label>Date paiement<input className="locked-field" type="date" value={guaranteePaymentDate} readOnly disabled /></label>
            <div className="info-message lease-field-full">Ce montant est calcule automatiquement a partir des paiements de garantie.</div>
          </div>
        </div>

        <div className="detail-section report-section">
          <h4>Contrat scanne</h4>
          <div className="lease-section-grid">
            <label className="lease-field-wide">Piece jointe contrat<input type="file" accept="application/pdf,image/*" onChange={(event) => setContractName(event.target.files?.[0]?.name ?? lease.contract_file_name ?? '')} /></label>
            <label className="lease-field-wide">Nom du fichier<input className="locked-field" value={contractName || 'Aucun fichier'} readOnly /></label>
          </div>
        </div>

        <div className="detail-section report-section">
          <h4>Observations</h4>
          <div className="lease-section-grid">
            <label className="lease-field-full">Notes<textarea rows={3} value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Observations internes" /></label>
            <label className="lease-field-full">
              Note sur le contrat
              <textarea
                rows={4}
                value={contractNote}
                onChange={(event) => setContractNote(event.target.value)}
                placeholder="Cette note apparaîtra dans le contrat imprimé sous la section « Observations »."
              />
            </label>
          </div>
        </div>

        {error && <div className="error-banner">{error}</div>}
        <div className="actions">
          <button disabled={submitting}>{submitting ? 'Enregistrement...' : 'Enregistrer le bail'}</button>
          <button type="button" className="secondary" onClick={onClose}>Annuler</button>
        </div>
      </form>
    </Modal>
  );
}

type LeaseSortKey = 'default' | 'end' | 'rent' | 'tenant';

function initialLeaseView(): 'table' | 'cards' {
  try {
    const saved = window.localStorage.getItem('leases.view');
    if (saved === 'table' || saved === 'cards') return saved;
  } catch { /* stockage indisponible */ }
  return window.innerWidth < 760 ? 'cards' : 'table';
}

function sortLeases(list: Lease[], key: LeaseSortKey): Lease[] {
  if (key === 'default') return list;
  const copy = [...list];
  if (key === 'rent') return copy.sort((a, b) => leaseRentAmount(b) - leaseRentAmount(a));
  if (key === 'tenant') return copy.sort((a, b) => String(a.tenant_name ?? '').localeCompare(String(b.tenant_name ?? '')));
  return copy.sort((a, b) => {
    const da = a.end_date ? String(a.end_date).slice(0, 10) : '';
    const db = b.end_date ? String(b.end_date).slice(0, 10) : '';
    if (!da && !db) return 0;
    if (!da) return 1;
    if (!db) return -1;
    return da.localeCompare(db);
  });
}

function leaseReference(lease: Lease) {
  return formatLeaseReference(lease.lease_number, lease.id);
}

function guaranteeStatus(lease: Lease | LeaseDetail) {
  const detailGuarantee = 'guarantee' in lease ? lease.guarantee : undefined;
  return String(lease.guarantee_status ?? lease.rental_guarantee_status ?? detailGuarantee?.status ?? 'NOT_PAID');
}

function guaranteeAmount(lease: Lease | LeaseDetail) {
  const detailGuarantee = 'guarantee' in lease ? lease.guarantee : undefined;
  const persistedAmount = lease.guarantee_amount ?? lease.rental_guarantee_amount ?? detailGuarantee?.amount;
  if (persistedAmount != null) {
    return Number(persistedAmount);
  }
  return leaseRentAmount(lease) * Number(lease.guarantee_months ?? 0);
}

function guaranteePaid(lease: Lease | LeaseDetail) {
  const detailGuarantee = 'guarantee' in lease ? lease.guarantee : undefined;
  return Number(lease.guarantee_paid ?? lease.rental_guarantee_paid ?? detailGuarantee?.paid_amount ?? 0);
}

function amount(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function leaseExpired(lease: Lease) {
  return Boolean(lease.end_date && new Date(lease.end_date).getTime() < startOfToday());
}

function isCurrentActiveLease(lease: Lease) {
  const startDate = lease.start_date ? new Date(`${String(lease.start_date).slice(0, 10)}T00:00:00`) : null;
  const endDate = lease.end_date ? new Date(`${String(lease.end_date).slice(0, 10)}T00:00:00`) : null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Boolean(
    startDate &&
    startDate.getTime() <= today.getTime() &&
    (!endDate || endDate.getTime() >= today.getTime()) &&
    !['DRAFT', 'CANCELLED', 'TERMINATED', 'EXPIRED'].includes(String(lease.status ?? '').toUpperCase()),
  );
}

function leaseExpiringSoon(lease: Lease) {
  if (!lease.end_date || lease.status !== 'ACTIVE') return false;
  const days = daysUntil(lease.end_date);
  return days >= 0 && days <= 60;
}

function leaseDeadlineStatus(lease: Lease) {
  if (lease.status === 'TERMINATED') return 'Resilie';
  if (leaseExpired(lease) || lease.status === 'EXPIRED') return 'Expire';
  if (leaseExpiringSoon(lease)) return 'Expire bientot';
  return statusLabel(lease.status);
}

function leaseDurationLabel(lease: Lease) {
  if (!lease.start_date || !lease.end_date) return '-';
  const start = new Date(lease.start_date);
  const end = new Date(lease.end_date);
  const months = Math.max(0, (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth());
  return `${months} mois`;
}

function leaseDurationNumber(lease: Lease) {
  if (!lease.start_date || !lease.end_date) return '';
  const start = new Date(lease.start_date);
  const end = new Date(lease.end_date);
  return String(Math.max(0, (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth()));
}

function daysUntil(value: string) {
  return Math.ceil((new Date(value).getTime() - startOfToday()) / 86400000);
}

function startOfToday() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return today.getTime();
}

function leaseExportRow(lease: Lease) {
  return {
    reference: leaseReference(lease),
    locataire: lease.tenant_name,
    immeuble: lease.building_name,
    unite: lease.unit_number,
    debut: shortDate(lease.start_date),
    fin: lease.end_date ? shortDate(lease.end_date) : '',
    duree: leaseDurationLabel(lease),
    loyer: amount(leaseRentAmount(lease)),
    syndic: amount(lease.monthly_syndic_amount),
    total_mensuel: amount(leaseRentAmount(lease) + Number(lease.monthly_syndic_amount ?? 0)),
    devise: 'USD',
    garantie: amount(guaranteeAmount(lease)),
    paye: amount(guaranteePaid(lease)),
    contrat: lease.contract_file_name ? 'Present' : 'Absent',
    statut: leaseDeadlineStatus(lease),
  };
}

function leaseRentAmount(lease: Pick<Lease, 'monthly_rent' | 'maintenance_fee_amount'>) {
  return Number(lease.monthly_rent ?? 0) + Number(lease.maintenance_fee_amount ?? 0);
}

function downloadContract(lease: Lease) {
  openOrDownloadDocument({
    fileName: lease.contract_file_name,
    fileUrl: lease.contract_file_url,
    title: 'Contrat de bail',
    context: `Bail ${leaseReference(lease)}`,
  });
}

function dateOnlyParts(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function addMonths(dateValue: string, months: number) {
  const parts = dateOnlyParts(dateValue);
  if (!parts || !Number.isFinite(months)) return dateValue;
  const targetMonthIndex = parts.year * 12 + (parts.month - 1) + Math.trunc(months);
  const targetYear = Math.floor(targetMonthIndex / 12);
  const targetMonth = targetMonthIndex - targetYear * 12 + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  return [
    targetYear,
    String(targetMonth).padStart(2, '0'),
    String(Math.min(parts.day, lastDay)).padStart(2, '0'),
  ].join('-');
}

function monthDiff(startValue: string, endValue: string) {
  const start = dateOnlyParts(startValue);
  const end = dateOnlyParts(endValue);
  if (!start || !end) return 0;
  const diff = (end.year - start.year) * 12 + end.month - start.month;
  return Math.max(diff, 0);
}

function normalizeLeaseUsageCode(value?: string | null) {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'COMMERCIAL') return 'COMMERCIAL';
  if (normalized === 'PROFESSIONAL' || normalized === 'PROFESSIONNEL') return 'PROFESSIONAL';
  if (normalized === 'MIXED' || normalized === 'MIXTE') return 'MIXED';
  return 'RESIDENTIAL';
}
