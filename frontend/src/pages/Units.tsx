import { AlertTriangle, Building2, Eye, FileSpreadsheet, FileText, LayoutGrid, Pencil, Plus, Printer, Rows3, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, exportCsv, exportExcel, includesText, shortDate } from '../api';
import { useAuth } from '../auth';
import { EmptyState, Modal, PageHeader, StatusBadge, SuccessMessage } from '../components';
import { useApiList } from '../hooks';

type Unit = {
  id: number;
  building_id: number;
  building_name: string;
  number: string;
  floor: number;
  type: string;
  monthly_rent: number;
  monthly_syndic_amount?: number;
  syndic_currency?: string;
  status: string;
  tenant_name?: string;
  tenant_phone?: string;
  active_lease_end_date?: string;
  current_lease_monthly_rent?: number;
  current_lease_maintenance_fee_amount?: number;
  surface_area?: number;
  bedrooms_count?: number;
  bathrooms_count?: number;
  has_balcony?: boolean;
  has_parking?: boolean;
  parking_spaces_count?: number;
  is_furnished?: boolean;
  has_air_conditioning?: boolean;
  has_equipped_kitchen?: boolean;
  has_internet?: boolean;
  has_water_meter?: boolean;
  water_meter_number?: string;
  has_electricity_meter?: boolean;
  electricity_meter_number?: string;
  description?: string;
  observations?: string;
  is_building_wide?: boolean;
};

type Building = { id: number; name: string };

const UNIT_TYPES = [
  'Studio',
  'Appartement 1 chambre',
  'Appartement 2 chambres',
  'Appartement 3 chambres',
  'Appartement 4 chambres',
  'Penthouse',
  'Duplex',
  'Villa',
  'Bureau',
  'Commerce',
  'Autre',
];

const UNIT_STATUSES = [
  { value: 'VACANT', label: 'Libre' },
  { value: 'OCCUPIED', label: 'Occupé' },
  { value: 'RESERVED', label: 'Réservé' },
  { value: 'MAINTENANCE', label: 'Maintenance' },
  { value: 'BLOCKED', label: 'Bloqué' },
];

const RENT_RANGES = [
  { value: 'lt500', label: '<500', min: 0, max: 499.999 },
  { value: '500-1000', label: '500-1000', min: 500, max: 1000 },
  { value: '1000-2000', label: '1000-2000', min: 1000, max: 2000 },
  { value: 'gt2000', label: '>2000', min: 2000.001, max: Number.POSITIVE_INFINITY },
];

export function Units() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const { data, reload } = useApiList<Unit>('/units');
  const buildings = useApiList<Building>('/buildings');
  const [editing, setEditing] = useState<Partial<Unit> | null>(null);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState({ building_id: '', type: '', status: '', availability: '', rent_range: '' });
  const [success, setSuccess] = useState('');
  const [view, setView] = useState<'table' | 'cards'>(initialView);
  const [sortKey, setSortKey] = useState<SortKey>('default');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const physicalUnits = useMemo(() => data.filter((unit) => !unit.is_building_wide), [data]);

  const buildingOptions = useMemo(() => {
    const merged = [...buildings.data, ...physicalUnits.map((unit) => ({ id: unit.building_id, name: unit.building_name }))];
    return Array.from(new Map(merged.map((building) => [building.id, building])).values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [buildings.data, physicalUnits]);

  const filteredUnsorted = physicalUnits
    .filter((unit) => includesText(unit, query))
    .filter((unit) => !filters.building_id || Number(unit.building_id) === Number(filters.building_id))
    .filter((unit) => !filters.type || unit.type === filters.type)
    .filter((unit) => !filters.status || unit.status === filters.status)
    .filter((unit) => !filters.availability || unit.status === filters.availability)
    .filter((unit) => matchesRentRange(unit, filters.rent_range));
  const filtered = sortUnits(filteredUnsorted, sortKey, sortDir);
  const hasActiveFilters = Boolean(query || filters.building_id || filters.type || filters.status || filters.availability || filters.rent_range);
  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    physicalUnits.forEach((unit) => { counts[unit.status] = (counts[unit.status] ?? 0) + 1; });
    return counts;
  }, [physicalUnits]);

  const occupied = physicalUnits.filter((unit) => unit.status === 'OCCUPIED').length;
  const vacant = physicalUnits.filter((unit) => unit.status === 'VACANT').length;
  const occupancyRate = physicalUnits.length ? Math.round((occupied / physicalUnits.length) * 100) : 0;
  const averageRent = useMemo(() => physicalUnits.length ? physicalUnits.reduce((sum, unit) => sum + displayRentAmount(unit), 0) / physicalUnits.length : 0, [physicalUnits]);

  async function save(form: FormData) {
    const buildingId = Number(form.get('building_id'));
    const createMultiple = form.get('create_multiple') === 'on';
    const requestedParkingCount = optionalNumber(form.get('parking_spaces_count')) ?? 0;
    const hasParking = form.has('has_parking') || requestedParkingCount > 0;
    const parkingSpacesCount = hasParking ? Math.max(1, requestedParkingCount) : 0;
    const payload = {
      building_id: buildingId,
      number: String(form.get('number') ?? ''),
      floor: Number(form.get('floor') ?? 0),
      type: String(form.get('type') ?? 'Studio'),
      monthly_rent: Number(form.get('monthly_rent') ?? 0),
      monthly_syndic_amount: Number(form.get('monthly_syndic_amount') ?? 0),
      syndic_currency: 'USD',
      status: String(form.get('status') ?? 'VACANT'),
      surface_area: optionalNumber(form.get('surface_area')),
      bedrooms_count: optionalNumber(form.get('bedrooms_count')),
      bathrooms_count: optionalNumber(form.get('bathrooms_count')),
      has_balcony: form.has('has_balcony'),
      has_parking: hasParking,
      parking_spaces_count: parkingSpacesCount,
      is_furnished: form.has('is_furnished'),
      has_air_conditioning: form.has('has_air_conditioning'),
      has_equipped_kitchen: form.has('has_equipped_kitchen'),
      has_internet: form.has('has_internet'),
      has_water_meter: form.has('has_water_meter'),
      water_meter_number: optionalText(form.get('water_meter_number')),
      has_electricity_meter: form.has('has_electricity_meter'),
      electricity_meter_number: optionalText(form.get('electricity_meter_number')),
      description: optionalText(form.get('description')),
      observations: optionalText(form.get('observations')),
    };

    if (editing?.id) {
      await api.put(`/units/${editing.id}`, payload);
      setSuccess('Appartement modifié avec succès.');
    } else if (createMultiple) {
      const start = String(form.get('range_start') ?? '').trim();
      const end = String(form.get('range_end') ?? '').trim();
      const generated = generateUnitNumbers(start, end);
      if (!generated.length) throw new Error('La plage de numéros est invalide.');
      const existing = new Set(physicalUnits.filter((unit) => Number(unit.building_id) === buildingId).map((unit) => unit.number.toLowerCase()));
      const duplicates = generated.filter((value) => existing.has(value.toLowerCase()));
      if (duplicates.length) throw new Error(`Numéros déjà existants : ${duplicates.join(', ')}`);
      for (const number of generated) {
        await api.post('/units', { ...payload, number });
      }
      setSuccess(`${generated.length} appartements créés avec succès.`);
    } else {
      await api.post('/units', payload);
      setSuccess('Appartement créé avec succès.');
    }

    setEditing(null);
    reload();
  }

  function exportRows() {
    return filtered.map((unit) => ({
      immeuble: unit.building_name,
      numero: unit.number,
      etage: unit.floor,
      type: unit.type,
      loyer: displayRentAmount(unit),
      syndic: Number(unit.monthly_syndic_amount ?? 0),
      devise: 'USD',
      statut: unit.status,
      locataire: unit.tenant_name ?? '',
      telephone: unit.tenant_phone ?? 'Non occupe',
      fin_bail: unit.active_lease_end_date ? shortDate(unit.active_lease_end_date) : '',
    }));
  }

  const resetFilters = () => { setQuery(''); setFilters({ building_id: '', type: '', status: '', availability: '', rent_range: '' }); };
  const changeView = (next: 'table' | 'cards') => {
    setView(next);
    try { window.localStorage.setItem('units.view', next); } catch { /* stockage indisponible */ }
  };
  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((dir) => (dir === 'asc' ? 'desc' : 'asc'));
    else { setSortKey(key); setSortDir('asc'); }
  };
  const chipStatuses = UNIT_STATUSES.filter((status) => (statusCounts[status.value] ?? 0) > 0 || filters.status === status.value);

  return (
    <section className="apt2" data-view={view}>
      <PageHeader title="Appartements" action={can('units.create') ? <button onClick={() => setEditing({})}><Plus size={16} />Nouvel appartement</button> : undefined} />
      <SuccessMessage message={success} />

      <div className="apt2-hero">
        <div><span>Appartements</span><strong>{physicalUnits.length}</strong><small>{buildingOptions.length} immeuble{buildingOptions.length > 1 ? 's' : ''}</small></div>
        <div><span>Occupés</span><strong>{occupied}</strong></div>
        <div><span>Libres</span><strong>{vacant}</strong></div>
        <div className="apt2-hero-rate">
          <span>Taux d'occupation</span><strong>{occupancyRate}%</strong>
          <div className="apt2-progress" role="progressbar" aria-valuenow={occupancyRate} aria-valuemin={0} aria-valuemax={100}><div style={{ width: `${occupancyRate}%` }} /></div>
        </div>
        <div><span>Loyer moyen</span><strong>{amount(averageRent)}<em> USD</em></strong></div>
      </div>

      <div className="apt2-bar">
        <div className="apt2-search">
          <Search size={16} />
          <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Rechercher un appartement, un locataire, un immeuble…" />
          {query && <button type="button" className="apt2-clear" title="Effacer la recherche" onClick={() => setQuery('')}><X size={14} /></button>}
        </div>
        <div className="apt2-bar-actions">
          <div className="apt2-view-toggle" role="group" aria-label="Mode d'affichage">
            <button type="button" className={view === 'table' ? 'is-active' : ''} onClick={() => changeView('table')} title="Vue tableau"><Rows3 size={15} />Tableau</button>
            <button type="button" className={view === 'cards' ? 'is-active' : ''} onClick={() => changeView('cards')} title="Vue cartes"><LayoutGrid size={15} />Cartes</button>
          </div>
          <button className="secondary" onClick={() => exportCsv('appartements.csv', exportRows())}><FileText size={15} />CSV</button>
          <button className="secondary" onClick={() => exportExcel('appartements.xls', exportRows())}><FileSpreadsheet size={15} />Excel</button>
          <button className="secondary" onClick={() => window.print()}><Printer size={15} />PDF</button>
        </div>
      </div>

      <div className="apt2-chips" role="group" aria-label="Filtrer par statut">
        <button type="button" className={!filters.status ? 'is-active' : ''} onClick={() => setFilters({ ...filters, status: '' })}>Tous <b>{physicalUnits.length}</b></button>
        {chipStatuses.map((status) => (
          <button key={status.value} type="button" className={`apt2-chip-${status.value.toLowerCase()} ${filters.status === status.value ? 'is-active' : ''}`} onClick={() => setFilters({ ...filters, status: filters.status === status.value ? '' : status.value })}>
            <i />{status.label} <b>{statusCounts[status.value] ?? 0}</b>
          </button>
        ))}
      </div>

      <div className="apt2-filters">
        <label><span>Immeuble</span><select value={filters.building_id} onChange={(event) => setFilters({ ...filters, building_id: event.target.value })}><option value="">Tous les immeubles</option>{buildingOptions.map((building) => <option key={building.id} value={building.id}>{building.name}</option>)}</select></label>
        <label><span>Type</span><select value={filters.type} onChange={(event) => setFilters({ ...filters, type: event.target.value })}><option value="">Tous les types</option>{UNIT_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}</select></label>
        <label><span>Statut</span><select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">Tous les statuts</option>{UNIT_STATUSES.map((status) => <option key={status.value} value={status.value}>{status.label}</option>)}</select></label>
        <label><span>Occupation</span><select value={filters.availability} onChange={(event) => setFilters({ ...filters, availability: event.target.value })}><option value="">Toutes</option><option value="OCCUPIED">Occupé</option><option value="VACANT">Libre</option></select></label>
        <label><span>Loyer (USD)</span><select value={filters.rent_range} onChange={(event) => setFilters({ ...filters, rent_range: event.target.value })}><option value="">Toutes les tranches</option>{RENT_RANGES.map((range) => <option key={range.value} value={range.value}>{range.label}</option>)}</select></label>
        <label><span>Trier par</span>
          <select value={sortKey === 'default' ? 'default' : `${sortKey}:${sortDir}`} onChange={(event) => {
            const [key, dir] = event.target.value.split(':');
            setSortKey(key as SortKey);
            setSortDir(dir === 'desc' ? 'desc' : 'asc');
          }}>
            <option value="default">Ordre par défaut</option>
            <option value="apartment:asc">Immeuble / numéro</option>
            <option value="rent:desc">Loyer ↓ décroissant</option>
            <option value="rent:asc">Loyer ↑ croissant</option>
            <option value="lease_end:asc">Fin de bail proche</option>
            <option value="tenant:asc">Locataire A → Z</option>
          </select>
        </label>
      </div>

      <div className="apt2-count">
        <span><strong>{filtered.length}</strong> appartement{filtered.length > 1 ? 's' : ''}{filtered.length !== physicalUnits.length ? ` sur ${physicalUnits.length}` : ''}</span>
        {hasActiveFilters && <button type="button" className="apt2-reset" onClick={resetFilters}><X size={13} />Réinitialiser les filtres</button>}
      </div>

      <div className="table-wrap apt2-table">
        <table>
          <thead><tr>
            <SortTh label="Appartement" k="apartment" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
            <th>Étage</th>
            <th>Type</th>
            <SortTh label="Loyer (USD)" k="rent" className="right" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
            <th className="right">Syndic (USD)</th>
            <th>Statut</th>
            <SortTh label="Locataire actuel" k="tenant" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
            <SortTh label="Fin du bail" k="lease_end" sortKey={sortKey} sortDir={sortDir} onSort={toggleSort} />
            <th className="right">Actions</th>
          </tr></thead>
          <tbody>
            {filtered.map((unit) => (
              <tr key={unit.id} className={`clickable-row apt2-row apt2-s-${unit.status.toLowerCase()}`} onClick={() => navigate(`/rental-units/${unit.id}`)}>
                <td><div className="apt2-unit"><strong>{unit.number}</strong><small><Building2 size={11} />{unit.building_name}</small></div></td>
                <td>{unit.floor}</td>
                <td>{unit.type}</td>
                <td className="right"><strong>{amount(displayRentAmount(unit))}</strong></td>
                <td className="right apt2-muted">{amount(unit.monthly_syndic_amount)}</td>
                <td><StatusBadge value={unit.status} /></td>
                <td>
                  {unit.tenant_name
                    ? <div className="apt2-tenant"><strong>{unit.tenant_name}</strong><small>{unit.tenant_phone || 'Non occupé'}</small></div>
                    : <div className="apt2-tenant"><span className="apt2-muted">—</span><small>{unit.tenant_phone || 'Non occupé'}</small></div>}
                </td>
                <td><LeaseEndBadge date={unit.active_lease_end_date} /></td>
                <td className="actions apt2-actions" onClick={(event) => event.stopPropagation()}>
                  <button className="icon-btn" title="Voir" onClick={() => navigate(`/rental-units/${unit.id}`)}><Eye size={16} /></button>
                  {can('units.update') && <button className="icon-btn" title="Modifier" onClick={() => setEditing(unit)}><Pencil size={16} /></button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!filtered.length && <EmptyState />}
      </div>

      <div className="apt2-cards">
        {filtered.map((unit) => (
          <article key={unit.id} className={`apt2-card apt2-s-${unit.status.toLowerCase()}`} onClick={() => navigate(`/rental-units/${unit.id}`)}>
            <header>
              <div className="apt2-unit"><strong>{unit.number}</strong><small><Building2 size={11} />{unit.building_name}</small></div>
              <StatusBadge value={unit.status} />
            </header>
            <p className="apt2-card-meta">{unit.type} · Étage {unit.floor}</p>
            <div className="apt2-card-rent"><strong>{amount(displayRentAmount(unit))}</strong><span>USD / mois</span>{Number(unit.monthly_syndic_amount ?? 0) > 0 && <small>dont syndic séparé : {amount(unit.monthly_syndic_amount)}</small>}</div>
            <div className="apt2-card-tenant">
              {unit.tenant_name ? <><strong>{unit.tenant_name}</strong><small>{unit.tenant_phone || ''}</small></> : <span className="apt2-muted">Non occupé</span>}
            </div>
            <footer>
              <span className="apt2-card-end">{unit.active_lease_end_date ? <>Fin du bail <LeaseEndBadge date={unit.active_lease_end_date} /></> : <span className="apt2-muted">Aucun bail actif</span>}</span>
              <span className="apt2-actions" onClick={(event) => event.stopPropagation()}>
                <button className="icon-btn" title="Voir" onClick={() => navigate(`/rental-units/${unit.id}`)}><Eye size={16} /></button>
                {can('units.update') && <button className="icon-btn" title="Modifier" onClick={() => setEditing(unit)}><Pencil size={16} /></button>}
              </span>
            </footer>
          </article>
        ))}
        {!filtered.length && <div className="apt2-cards-empty"><EmptyState /></div>}
      </div>

      {editing && (
        <Modal title={editing.id ? "Modifier l'appartement" : 'Nouvel appartement'} onClose={() => setEditing(null)}>
          <UnitForm editing={editing} buildings={buildingOptions} onSubmit={save} />
        </Modal>
      )}
    </section>
  );
}

type SortKey = 'default' | 'apartment' | 'rent' | 'lease_end' | 'tenant';

function SortTh({ label, k, sortKey, sortDir, onSort, className }: { label: string; k: SortKey; sortKey: SortKey; sortDir: 'asc' | 'desc'; onSort: (key: SortKey) => void; className?: string }) {
  const active = sortKey === k;
  return (
    <th className={className} aria-sort={active ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className={`apt2-sort ${active ? 'is-active' : ''}`} onClick={() => onSort(k)}>{label}<span>{active ? (sortDir === 'asc' ? '↑' : '↓') : '↕'}</span></button>
    </th>
  );
}

function initialView(): 'table' | 'cards' {
  try {
    const saved = window.localStorage.getItem('units.view');
    if (saved === 'table' || saved === 'cards') return saved;
  } catch { /* stockage indisponible */ }
  return window.innerWidth < 760 ? 'cards' : 'table';
}

function sortUnits(list: Unit[], key: SortKey, dir: 'asc' | 'desc'): Unit[] {
  if (key === 'default') return list;
  const collator = new Intl.Collator('fr', { numeric: true, sensitivity: 'base' });
  const factor = dir === 'asc' ? 1 : -1;
  const value = (unit: Unit): string | number | null => {
    if (key === 'apartment') return `${unit.building_name} ${unit.number}`;
    if (key === 'rent') return displayRentAmount(unit);
    if (key === 'tenant') return unit.tenant_name ? unit.tenant_name : null;
    if (key === 'lease_end') return unit.active_lease_end_date ? unit.active_lease_end_date.slice(0, 10) : null;
    return null;
  };
  return [...list].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va === null && vb === null) return 0;
    if (va === null) return 1;
    if (vb === null) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * factor;
    return collator.compare(String(va), String(vb)) * factor;
  });
}

function UnitForm({ editing, buildings, onSubmit }: { editing: Partial<Unit>; buildings: Building[]; onSubmit: (form: FormData) => void }) {
  const [createMultiple, setCreateMultiple] = useState(false);

  return (
    <form className="form-grid unit-form apt2-form" onSubmit={(event) => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)); }}>
      <h4 className="form-field-full apt2-form-title">Identification</h4>
      <label>Immeuble<select name="building_id" required defaultValue={editing.building_id ?? ''}><option value="" disabled>Choisir</option>{buildings.map((building) => <option key={building.id} value={building.id}>{building.name}</option>)}</select></label>
      <label>Numéro<input name="number" placeholder="A-01" defaultValue={editing.number ?? ''} required /></label>
      <label>Type<select name="type" defaultValue={editing.type ?? 'Studio'}>{UNIT_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}</select></label>
      {!editing.id && (
        <label className="check-line form-field-full">
          <input type="checkbox" name="create_multiple" checked={createMultiple} onChange={(event) => setCreateMultiple(event.target.checked)} />
          Créer plusieurs appartements
        </label>
      )}
      {!editing.id && createMultiple && (
        <>
          <label>Début<input name="range_start" placeholder="A-01" required={createMultiple} /></label>
          <label>Fin<input name="range_end" placeholder="A-20" required={createMultiple} /></label>
          <div className="compact-empty form-field-full"><AlertTriangle size={15} /> La plage sera générée automatiquement à partir du préfixe et du numéro final.</div>
        </>
      )}
      <label>Statut<select name="status" defaultValue={editing.status ?? 'VACANT'}>{UNIT_STATUSES.map((status) => <option key={status.value} value={status.value}>{status.label}</option>)}</select></label>

      <h4 className="form-field-full apt2-form-title">Caractéristiques</h4>
      <label>Étage<input name="floor" type="number" defaultValue={editing.floor ?? 0} required /></label>
      <label>Surface (m²)<input name="surface_area" type="number" step="0.01" defaultValue={editing.surface_area ?? ''} /></label>
      <label>Nombre de chambres<input name="bedrooms_count" type="number" min="0" defaultValue={editing.bedrooms_count ?? ''} /></label>
      <label>Nombre de salles de bain<input name="bathrooms_count" type="number" min="0" defaultValue={editing.bathrooms_count ?? ''} /></label>
      <label>Nombre de places de parking<input name="parking_spaces_count" type="number" min="0" step="1" defaultValue={editing.parking_spaces_count ?? (editing.has_parking ? 1 : 0)} /></label>

      <h4 className="form-field-full apt2-form-title">Loyer et charges</h4>
      <label>Loyer<input name="monthly_rent" type="number" min="0" step="0.01" defaultValue={editing.monthly_rent ?? ''} required /></label>
      <label>Syndic<input name="monthly_syndic_amount" type="number" min="0" step="0.01" defaultValue={editing.monthly_syndic_amount ?? 0} /></label>
      <label>Devise<input className="locked-field" value="USD" readOnly /></label>

      <h4 className="form-field-full apt2-form-title">Équipements</h4>
      <div className="form-field-full unit-options">
        {[
          ['has_balcony', 'Balcon', editing.has_balcony],
          ['has_parking', 'Parking', editing.has_parking],
          ['is_furnished', 'Meublé', editing.is_furnished],
          ['has_air_conditioning', 'Climatisation', editing.has_air_conditioning],
          ['has_equipped_kitchen', 'Cuisine équipée', editing.has_equipped_kitchen],
          ['has_internet', 'Internet', editing.has_internet],
          ['has_water_meter', 'Compteur eau', editing.has_water_meter],
          ['has_electricity_meter', 'Compteur électricité', editing.has_electricity_meter],
        ].map(([name, label, checked]) => <label className="check-line" key={String(name)}><input type="checkbox" name={String(name)} defaultChecked={Boolean(checked)} />{label}</label>)}
      </div>

      <h4 className="form-field-full apt2-form-title">Compteurs et notes</h4>
      <label>Numéro compteur eau<input name="water_meter_number" defaultValue={editing.water_meter_number ?? ''} /></label>
      <label>Numéro compteur électricité<input name="electricity_meter_number" defaultValue={editing.electricity_meter_number ?? ''} /></label>
      <span className="apt2-form-spacer" />
      <label className="form-field-full">Description<textarea name="description" defaultValue={editing.description ?? ''} /></label>
      <label className="form-field-full">Observations<textarea name="observations" defaultValue={editing.observations ?? ''} /></label>
      <button>Enregistrer</button>
    </form>
  );
}

export function LeaseEndBadge({ date }: { date?: string }) {
  if (!date) return <span>-</span>;
  const today = new Date();
  const end = new Date(`${date.slice(0, 10)}T00:00:00`);
  const days = Math.ceil((end.getTime() - today.getTime()) / 86400000);
  const className = days < 30 ? 'overdue' : days < 60 ? 'partial' : 'paid';
  return <span className={`badge ${className}`}>{shortDate(date)}</span>;
}

function matchesRentRange(unit: Unit, rangeValue: string) {
  if (!rangeValue) return true;
  const range = RENT_RANGES.find((item) => item.value === rangeValue);
  if (!range) return true;
  const rent = displayRentAmount(unit);
  return rent >= range.min && rent <= range.max;
}

function displayRentAmount(unit: Unit) {
  if (unit.current_lease_monthly_rent != null || unit.current_lease_maintenance_fee_amount != null) {
    return Number(unit.current_lease_monthly_rent ?? 0) + Number(unit.current_lease_maintenance_fee_amount ?? 0);
  }
  return Number(unit.monthly_rent ?? 0);
}

function optionalNumber(value: FormDataEntryValue | null) {
  return value === null || value === '' ? undefined : Number(value);
}

function optionalText(value: FormDataEntryValue | null) {
  return value === null || value === '' ? undefined : String(value);
}

function amount(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function generateUnitNumbers(start: string, end: string) {
  const startMatch = start.match(/^(.*?)(\d+)$/);
  const endMatch = end.match(/^(.*?)(\d+)$/);
  if (!startMatch || !endMatch || startMatch[1] !== endMatch[1]) return [];
  const prefix = startMatch[1];
  const startValue = Number(startMatch[2]);
  const endValue = Number(endMatch[2]);
  const width = Math.max(startMatch[2].length, endMatch[2].length);
  if (!Number.isFinite(startValue) || !Number.isFinite(endValue) || endValue < startValue) return [];
  return Array.from({ length: endValue - startValue + 1 }, (_, index) => `${prefix}${String(startValue + index).padStart(width, '0')}`);
}
