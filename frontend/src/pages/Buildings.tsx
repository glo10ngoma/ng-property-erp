import './buildings-dashboard.css';
import { BarChart3, Building2, Eye, FileSpreadsheet, FileText, LayoutGrid, MapPin, Pencil, Plus, Printer, Rows3, Search, Trash2, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, exportCsv, exportExcel, includesText } from '../api';
import { useAuth } from '../auth';
import { EmptyState, Modal, PageHeader, SuccessMessage } from '../components';
import { useApiList } from '../hooks';

type Building = {
  id: number;
  name: string;
  address: string;
  city: string;
  commune?: string;
  building_type?: string;
  state?: string;
  status?: string;
  unit_count: number;
  occupied_count?: number;
  vacant_count?: number;
  floors_count?: number;
  total_units?: number;
  observations?: string;
  description?: string;
};

type SortKey = 'name' | 'city' | 'commune' | 'building_type' | 'unit_count' | 'state' | 'address' | 'status';
type SortState = { key: SortKey; direction: 'asc' | 'desc' };

const DEFAULT_BUILDING_TYPES = [
  'Résidence',
  'Immeuble R+1',
  'Immeuble R+2',
  'Immeuble R+3',
  'Immeuble R+4',
  'Immeuble R+5',
  'Immeuble R+10',
  'Centre commercial',
  'Immeuble de bureaux',
  'Villa',
  'Maison individuelle',
  'Mixte',
  'Autre',
];

const BUILDING_STATES = [
  { value: 'EXPLOITED', label: 'Exploité' },
  { value: 'MAINTENANCE', label: 'Maintenance' },
  { value: 'CONSTRUCTION', label: 'Construction' },
  { value: 'CLOSED', label: 'Fermé' },
];

const STATUS_OPTIONS = [
  { value: 'ACTIVE', label: 'Actif' },
  { value: 'INACTIVE', label: 'Inactif' },
];

const OCCUPATION_OPTIONS = [
  { value: 'OCCUPIED', label: 'Avec unités occupées' },
  { value: 'VACANT', label: 'Avec unités libres' },
  { value: 'NO_UNITS', label: 'Sans unité' },
];

const initialFilters = {
  city: '',
  commune: '',
  building_type: '',
  status: '',
  state: '',
  occupation: '',
};

export function Buildings() {
  const { can } = useAuth();
  const navigate = useNavigate();
  const { data, reload } = useApiList<Building>('/buildings');
  const [editing, setEditing] = useState<Partial<Building> | null>(null);
  const [filters, setFilters] = useState(initialFilters);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortState>({ key: 'name', direction: 'asc' });
  const [success, setSuccess] = useState('');
  const [error, setError] = useState('');
  const [view, setView] = useState<'table' | 'cards'>(initialBuildingView);

  const cities = useMemo(() => uniquePlaceOptions(data.map((building) => building.city)), [data]);
  const communes = useMemo(() => uniquePlaceOptions(data.map((building) => building.commune)), [data]);
  const typeValues = useMemo(() => uniqueValues([...DEFAULT_BUILDING_TYPES, ...data.map((building) => building.building_type)]), [data]);

  const filtered = data
    .filter((building) => includesText(building, query))
    .filter((building) => !filters.city || normalizePlace(building.city) === filters.city)
    .filter((building) => !filters.commune || normalizePlace(building.commune) === filters.commune)
    .filter((building) => !filters.building_type || building.building_type === filters.building_type)
    .filter((building) => !filters.status || (building.status ?? 'ACTIVE') === filters.status)
    .filter((building) => !filters.state || (building.state ?? 'EXPLOITED') === filters.state)
    .filter((building) => !filters.occupation || matchesOccupation(building, filters.occupation));

  const sorted = [...filtered].sort((a, b) => compareBuildings(a, b, sort));
  const summary = summarizeBuildings(filtered);
  const allSummary = summarizeBuildings(data);
  const activeFilters = Object.values(filters).filter(Boolean).length + (query.trim() ? 1 : 0);
  const maintenanceCount = filtered.filter((building) => building.state === 'MAINTENANCE').length;
  const activeCount = filtered.filter((building) => (building.status ?? 'ACTIVE') === 'ACTIVE').length;

  async function save(form: FormData) {
    const payload = cleanPayload(Object.fromEntries(form) as Record<string, string>);
    console.log('[Buildings] payload envoyé', payload);
    setError('');
    try {
      if (editing?.id) await api.put(`/buildings/${editing.id}`, payload);
      else await api.post('/buildings', payload);
      setSuccess(editing?.id ? 'Immeuble modifié avec succès.' : 'Immeuble créé avec succès.');
      setEditing(null);
      await reload();
    } catch (err) {
      console.error('[Buildings] réponse API complète', getApiErrorResponse(err) ?? err);
      setError(extractApiErrorMessage(err));
    }
  }

  async function remove(id: number) {
    await api.delete(`/buildings/${id}`);
    setSuccess('Immeuble supprimé avec succès.');
    reload();
  }

  function openReport(building: Building) {
    navigate(`/buildings/${building.id}/report`);
  }

  function toggleSort(key: SortKey) {
    setSort((current) => ({ key, direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc' }));
  }

  function exportRows() {
    return filtered.map((building) => ({
      id: building.id,
      nom: building.name,
      type: building.building_type ?? 'Résidence',
      etat: stateLabel(building.state),
      statut: building.status ?? 'ACTIVE',
      ville: building.city,
      commune: building.commune ?? '',
      adresse: building.address,
      unites: building.unit_count,
      occupees: building.occupied_count ?? 0,
      libres: building.vacant_count ?? 0,
    }));
  }

  const stateCounts = data.reduce<Record<string, number>>((acc, building) => {
    const key = building.state ?? 'EXPLOITED';
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  const chipStates = BUILDING_STATES.filter((option) => (stateCounts[option.value] ?? 0) > 0 || filters.state === option.value);
  const sortValue = `${sort.key}:${sort.direction}`;
  const changeView = (next: 'table' | 'cards') => {
    setView(next);
    try { window.localStorage.setItem('buildings.view', next); } catch { /* stockage indisponible */ }
  };
  const resetFilters = () => { setFilters(initialFilters); setQuery(''); };

  return (
    <section className="apt2 bd2" data-view={view}>
      <PageHeader title="Immeubles" action={can('buildings.create') ? <button onClick={() => { setError(''); setEditing({}); }}><Plus size={16} />Nouvel immeuble</button> : undefined} />
      <SuccessMessage message={success} />

      <div className="apt2-hero">
        <div><span>Immeubles</span><strong>{summary.buildings}</strong><small>{activeCount} actif{activeCount > 1 ? 's' : ''} · {cities.length} {cities.length > 1 ? 'villes' : 'ville'}</small></div>
        <div><span>Unités</span><strong>{summary.units}</strong><small>dans la sélection</small></div>
        <div><span>Occupées · libres</span><strong>{summary.occupied}<em> / {summary.vacant}</em></strong></div>
        <div className="apt2-hero-rate">
          <span>Taux d'occupation</span><strong>{summary.occupancyRate}%</strong>
          <div className="apt2-progress" role="progressbar" aria-label="Taux d'occupation" aria-valuenow={summary.occupancyRate} aria-valuemin={0} aria-valuemax={100}><div style={{ width: `${summary.occupancyRate}%` }} /></div>
        </div>
        <div><span>En maintenance</span><strong>{maintenanceCount}</strong><small>{allSummary.buildings} immeuble{allSummary.buildings > 1 ? 's' : ''} au total</small></div>
      </div>

      <div className="apt2-bar">
        <div className="apt2-search">
          <Search size={16} />
          <input aria-label="Rechercher un immeuble" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Rechercher un immeuble, une adresse…" />
          {query && <button type="button" className="apt2-clear" title="Effacer la recherche" onClick={() => setQuery('')}><X size={14} /></button>}
        </div>
        <div className="apt2-bar-actions">
          <div className="apt2-view-toggle" role="group" aria-label="Mode d'affichage">
            <button type="button" className={view === 'table' ? 'is-active' : ''} onClick={() => changeView('table')} title="Vue tableau"><Rows3 size={15} />Tableau</button>
            <button type="button" className={view === 'cards' ? 'is-active' : ''} onClick={() => changeView('cards')} title="Vue cartes"><LayoutGrid size={15} />Cartes</button>
          </div>
          <button type="button" className="secondary" title="Exporter CSV" onClick={() => exportCsv('immeubles.csv', exportRows())}><FileText size={15} />CSV</button>
          <button type="button" className="secondary" title="Exporter Excel" onClick={() => exportExcel('immeubles.xls', exportRows())}><FileSpreadsheet size={15} />Excel</button>
          <button type="button" className="secondary" title="Exporter PDF" onClick={() => window.print()}><Printer size={15} />PDF</button>
        </div>
      </div>

      <div className="apt2-chips" role="group" aria-label="Filtrer par état">
        <button type="button" className={!filters.state ? 'is-active' : ''} onClick={() => setFilters({ ...filters, state: '' })}>Tous <b>{data.length}</b></button>
        {chipStates.map((option) => (
          <button key={option.value} type="button" className={`bd2-chip-${option.value.toLowerCase()} ${filters.state === option.value ? 'is-active' : ''}`} onClick={() => setFilters({ ...filters, state: filters.state === option.value ? '' : option.value })}>
            <i />{option.label} <b>{stateCounts[option.value] ?? 0}</b>
          </button>
        ))}
      </div>

      <div className="apt2-filters bd2-filters" aria-label="Filtres des immeubles">
        <label><span>Ville</span><select value={filters.city} onChange={(event) => setFilters({ ...filters, city: event.target.value })}><option value="">Toutes les villes</option>{cities.map((city) => <option key={city.value} value={city.value}>{city.label}</option>)}</select></label>
        <label><span>Commune</span><select value={filters.commune} onChange={(event) => setFilters({ ...filters, commune: event.target.value })}><option value="">Toutes les communes</option>{communes.map((commune) => <option key={commune.value} value={commune.value}>{commune.label}</option>)}</select></label>
        <label><span>Type</span><select value={filters.building_type} onChange={(event) => setFilters({ ...filters, building_type: event.target.value })}><option value="">Tous les types</option>{typeValues.map((type) => <option key={type} value={type}>{type}</option>)}</select></label>
        <label><span>Statut</span><select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}><option value="">Tous les statuts</option>{STATUS_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
        <label><span>État</span><select value={filters.state} onChange={(event) => setFilters({ ...filters, state: event.target.value })}><option value="">Tous les états</option>{BUILDING_STATES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
        <label><span>Occupation</span><select value={filters.occupation} onChange={(event) => setFilters({ ...filters, occupation: event.target.value })}><option value="">Toutes</option>{OCCUPATION_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
        <label><span>Trier par</span>
          <select value={sortValue} onChange={(event) => {
            const [key, direction] = event.target.value.split(':');
            setSort({ key: key as SortKey, direction: direction === 'desc' ? 'desc' : 'asc' });
          }}>
            <option value="name:asc">Nom A → Z</option>
            <option value="name:desc">Nom Z → A</option>
            <option value="unit_count:desc">Unités ↓ décroissant</option>
            <option value="unit_count:asc">Unités ↑ croissant</option>
            <option value="city:asc">Ville A → Z</option>
            <option value="commune:asc">Commune A → Z</option>
            <option value="building_type:asc">Type A → Z</option>
            <option value="state:asc">État A → Z</option>
          </select>
        </label>
      </div>

      <div className="apt2-count">
        <span><strong>{sorted.length}</strong> immeuble{sorted.length > 1 ? 's' : ''}{sorted.length !== data.length ? ` sur ${data.length}` : ''}</span>
        {activeFilters > 0 && <button type="button" className="apt2-reset" onClick={resetFilters}><X size={13} />Réinitialiser les filtres</button>}
      </div>

      <div className="table-wrap apt2-table bd2-table">
        <table>
          <thead>
            <tr>
              <SortableTh label="Nom" column="name" sort={sort} onSort={toggleSort} />
              <SortableTh label="Type" column="building_type" sort={sort} onSort={toggleSort} />
              <SortableTh label="État" column="state" sort={sort} onSort={toggleSort} />
              <SortableTh label="Adresse" column="address" sort={sort} onSort={toggleSort} />
              <SortableTh label="Ville" column="city" sort={sort} onSort={toggleSort} />
              <SortableTh label="Commune" column="commune" sort={sort} onSort={toggleSort} />
              <SortableTh label="Unités" column="unit_count" sort={sort} onSort={toggleSort} alignRight />
              <th className="actions-col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((building) => (
              <tr key={building.id} className={`clickable-row apt2-row bd2-s-${stateClass(building.state)}`} onClick={() => openReport(building)}>
                <td><span className="buildings-name-cell"><span className="buildings-name-icon"><Building2 size={17} /></span><strong>{building.name}</strong></span></td>
                <td>{building.building_type ?? 'Résidence'}</td>
                <td><span className={`badge ${stateClass(building.state)}`}>{stateLabel(building.state)}</span></td>
                <td className="truncate-cell" title={building.address}>{building.address}</td>
                <td>{building.city}</td>
                <td>{building.commune ?? '-'}</td>
                <td className="right"><strong>{building.unit_count}</strong><span className="buildings-units-detail">{Number(building.occupied_count ?? 0)} occupées · {Number(building.vacant_count ?? 0)} libres</span></td>
                <td className="actions actions-compact" onClick={(event) => event.stopPropagation()}>
                  <button className="icon-btn" title="Voir" onClick={() => openReport(building)}><Eye size={16} /></button>
                  <button className="icon-btn" title="Rapport" onClick={() => openReport(building)}><BarChart3 size={16} /></button>
                  {can('buildings.update') && <button className="icon-btn" title="Modifier" onClick={() => { setError(''); setEditing(building); }}><Pencil size={16} /></button>}
                  {can('buildings.delete') && <button className="icon-btn danger" title="Supprimer" onClick={() => remove(building.id)}><Trash2 size={16} /></button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!sorted.length && <EmptyState />}
      </div>

      <div className="apt2-cards bd2-cards">
        {sorted.map((building) => {
          const units = Number(building.unit_count ?? 0);
          const occupied = Number(building.occupied_count ?? 0);
          const rate = units ? Math.round((occupied / units) * 100) : 0;
          return (
            <article key={building.id} className={`apt2-card bd2-card bd2-s-${stateClass(building.state)}`} onClick={() => openReport(building)}>
              <header>
                <div className="buildings-name-cell"><span className="buildings-name-icon"><Building2 size={17} /></span><div className="apt2-unit"><strong>{building.name}</strong><small>{building.building_type ?? 'Résidence'}</small></div></div>
                <span className={`badge ${stateClass(building.state)}`}>{stateLabel(building.state)}</span>
              </header>
              <p className="apt2-card-meta bd2-card-address"><MapPin size={13} />{[building.address, building.commune, building.city].filter(Boolean).join(', ') || '—'}</p>
              <div className="bd2-card-occ">
                <div><strong>{units}</strong><span>unité{units > 1 ? 's' : ''}</span></div>
                <div className="bd2-card-bar" role="progressbar" aria-label="Occupation" aria-valuenow={rate} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${rate}%` }} /></div>
                <small>{occupied} occupée{occupied > 1 ? 's' : ''} · {Number(building.vacant_count ?? 0)} libre{Number(building.vacant_count ?? 0) > 1 ? 's' : ''} · {rate}%</small>
              </div>
              <footer>
                <span className="apt2-muted">{(building.status ?? 'ACTIVE') === 'ACTIVE' ? 'Actif' : 'Inactif'}</span>
                <span className="apt2-actions" onClick={(event) => event.stopPropagation()}>
                  <button className="icon-btn" title="Voir" onClick={() => openReport(building)}><Eye size={16} /></button>
                  <button className="icon-btn" title="Rapport" onClick={() => openReport(building)}><BarChart3 size={16} /></button>
                  {can('buildings.update') && <button className="icon-btn" title="Modifier" onClick={() => { setError(''); setEditing(building); }}><Pencil size={16} /></button>}
                  {can('buildings.delete') && <button className="icon-btn danger" title="Supprimer" onClick={() => remove(building.id)}><Trash2 size={16} /></button>}
                </span>
              </footer>
            </article>
          );
        })}
        {!sorted.length && <div className="apt2-cards-empty"><EmptyState /></div>}
      </div>

      {editing && (
        <Modal title={editing.id ? 'Modifier immeuble' : 'Nouvel immeuble'} onClose={() => setEditing(null)}>
          {error && <div className="error-message">{error.split('\n').map((line) => <div key={line}>{line}</div>)}</div>}
          <BuildingForm editing={editing} onSubmit={save} />
        </Modal>
      )}
    </section>
  );
}

function BuildingForm({ editing, onSubmit }: { editing: Partial<Building>; onSubmit: (form: FormData) => void }) {
  return (
    <form className="form-grid building-form bd2-form" onSubmit={(event) => { event.preventDefault(); onSubmit(new FormData(event.currentTarget)); }}>
      <h5 className="bd2-form-title form-field-full">Identification</h5>
      <label>Nom<input name="name" placeholder="Résidence Lumumba" defaultValue={editing.name ?? ''} required /></label>
      <label>Type<select name="building_type" defaultValue={editing.building_type ?? 'Résidence'}>{DEFAULT_BUILDING_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}</select></label>
      <label>État<select name="state" defaultValue={editing.state ?? 'EXPLOITED'}>{BUILDING_STATES.map((state) => <option key={state.value} value={state.value}>{state.label}</option>)}</select></label>
      <h5 className="bd2-form-title form-field-full">Localisation</h5>
      <label>Ville<input name="city" placeholder="Kinshasa" defaultValue={editing.city ?? ''} required /></label>
      <label>Commune <span>optionnel</span><input name="commune" placeholder="Gombe" defaultValue={editing.commune ?? ''} /></label>
      <label className="form-field-full">Adresse<input name="address" placeholder="Adresse complète" defaultValue={editing.address ?? ''} required /></label>
      <h5 className="bd2-form-title form-field-full">Capacité</h5>
      <label>Nombre d'étages <span>optionnel</span><input type="number" min="0" name="floors_count" defaultValue={editing.floors_count ?? ''} /></label>
      <label>Nombre total d'unités <span>optionnel</span><input type="number" min="0" name="total_units" defaultValue={editing.total_units ?? ''} /></label>
      <h5 className="bd2-form-title form-field-full">Observations</h5>
      <label className="form-field-full">Observations <span>optionnel</span><textarea name="observations" placeholder="Notes internes" defaultValue={editing.observations ?? editing.description ?? ''} /></label>
      <button type="submit" className="form-submit">Enregistrer</button>
    </form>
  );
}

function SortableTh({ label, column, sort, onSort, alignRight }: { label: string; column: SortKey; sort: SortState; onSort: (key: SortKey) => void; alignRight?: boolean }) {
  const marker = sort.key === column ? (sort.direction === 'asc' ? '▲' : '▼') : '';
  return <th className={alignRight ? 'right' : undefined}><button type="button" className="table-sort" onClick={() => onSort(column)}>{label} {marker}</button></th>;
}

function initialBuildingView(): 'table' | 'cards' {
  try {
    const saved = window.localStorage.getItem('buildings.view');
    if (saved === 'table' || saved === 'cards') return saved;
  } catch { /* stockage indisponible */ }
  return window.innerWidth < 760 ? 'cards' : 'table';
}

function uniqueValues(values: Array<string | undefined>) {
  return Array.from(new Set(values.filter(Boolean) as string[])).sort((a, b) => a.localeCompare(b));
}

function uniquePlaceOptions(values: Array<string | undefined>) {
  const options = new Map<string, string>();
  values.filter(Boolean).forEach((rawValue) => {
    const value = String(rawValue);
    const normalized = normalizePlace(value);
    if (normalized && !options.has(normalized)) options.set(normalized, titleCasePlace(value));
  });
  return Array.from(options, ([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
}

function normalizePlace(value?: string) {
  return String(value ?? '').trim().toLocaleLowerCase('fr-FR');
}

function titleCasePlace(value: string) {
  return value.trim().toLocaleLowerCase('fr-FR').replace(/(^|\s|-)(\p{L})/gu, (_, separator: string, letter: string) => `${separator}${letter.toLocaleUpperCase('fr-FR')}`);
}

function matchesOccupation(building: Building, occupation: string) {
  if (occupation === 'OCCUPIED') return Number(building.occupied_count ?? 0) > 0;
  if (occupation === 'VACANT') return Number(building.vacant_count ?? 0) > 0;
  if (occupation === 'NO_UNITS') return Number(building.unit_count ?? 0) === 0;
  return true;
}

function summarizeBuildings(buildings: Building[]) {
  const units = buildings.reduce((sum, building) => sum + Number(building.unit_count ?? 0), 0);
  const occupied = buildings.reduce((sum, building) => sum + Number(building.occupied_count ?? 0), 0);
  const vacant = buildings.reduce((sum, building) => sum + Number(building.vacant_count ?? 0), 0);
  return {
    buildings: buildings.length,
    units,
    occupied,
    vacant,
    occupancyRate: units ? Math.round((occupied / units) * 100) : 0,
  };
}

function compareBuildings(a: Building, b: Building, sort: SortState) {
  const first = valueForSort(a, sort.key);
  const second = valueForSort(b, sort.key);
  const result = typeof first === 'number' && typeof second === 'number'
    ? first - second
    : String(first).localeCompare(String(second));
  return sort.direction === 'asc' ? result : -result;
}

function valueForSort(building: Building, key: SortKey) {
  if (key === 'unit_count') return Number(building.unit_count ?? 0);
  return String(building[key] ?? '');
}

function stateLabel(value?: string) {
  return BUILDING_STATES.find((state) => state.value === value)?.label ?? value ?? 'Exploité';
}

function stateClass(value?: string) {
  return String(value ?? 'EXPLOITED').toLowerCase();
}

function cleanPayload(payload: Record<string, string>) {
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, value === '' ? undefined : value]));
}

function getApiErrorResponse(error: unknown) {
  if (typeof error === 'object' && error !== null && 'response' in error) {
    return (error as { response?: unknown }).response;
  }
  return undefined;
}

function extractApiErrorMessage(error: unknown) {
  const response = getApiErrorResponse(error);
  const data = response && typeof response === 'object' && 'data' in response
    ? (response as { data?: unknown }).data
    : undefined;

  if (typeof data === 'string') return data;
  if (data && typeof data === 'object') {
    const payload = data as Record<string, unknown>;
    const message = payload.message;
    if (Array.isArray(message)) return message.map(String).join('\n');
    if (typeof message === 'string') return message;
    if (message) return JSON.stringify(message);

    const errorLabel = payload.error;
    if (Array.isArray(errorLabel)) return errorLabel.map(String).join('\n');
    if (typeof errorLabel === 'string') return errorLabel;
  }

  if (error instanceof Error) return error.message;
  return "Erreur inconnue pendant l'enregistrement de l'immeuble.";
}
