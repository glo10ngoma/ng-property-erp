import { Download, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, exportCsv, money, shortDate } from '../api';
import { PageHeader } from '../components';
import { formatLeaseReference } from '../utils/lease-reference';

type LeaseRow = {
  lease_id: number;
  lease_number?: number | null;
  tenant_id: number;
  tenant_name: string;
  unit_number: string;
  building_name: string;
  start_date: string;
  end_date: string | null;
  days_left: number | null;
  rent: number;
};

type Filter = 'ALL' | 'EXPIRED' | '30' | '90' | '180';
type SortMode = 'END_DATE' | 'TENANT';

function remaining(row: LeaseRow) {
  if (row.days_left === null) return { label: 'Sans échéance', tone: '' };
  if (row.days_left < 0) return { label: `Expiré depuis ${-row.days_left} j`, tone: 'overdue' };
  if (row.days_left <= 30) return { label: `${row.days_left} j`, tone: 'overdue' };
  if (row.days_left <= 90) return { label: `${row.days_left} j`, tone: 'warning' };
  return { label: `${row.days_left} j`, tone: '' };
}

export function LeaseExpirationsPage() {
  const [leases, setLeases] = useState<LeaseRow[]>([]);
  const [available, setAvailable] = useState(true);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('ALL');
  const [sortMode, setSortMode] = useState<SortMode>('END_DATE');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  async function load() {
    setLoading(true);
    setError('');
    try {
      const response = await api.get<{ available: boolean; leases: LeaseRow[] }>('/dashboard/lease-schedule');
      setAvailable(response.data.available);
      setLeases(response.data.leases);
    } catch (requestError: any) {
      setError(requestError?.response?.data?.message ?? 'Impossible de charger les échéances de baux.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const rows = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase('fr');
    const filtered = leases.filter((row) => {
      if (filter === 'EXPIRED' && !(row.days_left !== null && row.days_left < 0)) return false;
      if (filter !== 'ALL' && filter !== 'EXPIRED' && !(row.days_left !== null && row.days_left >= 0 && row.days_left <= Number(filter))) return false;
      return !normalized
        || row.tenant_name.toLocaleLowerCase('fr').includes(normalized)
        || row.building_name.toLocaleLowerCase('fr').includes(normalized)
        || String(row.unit_number).toLocaleLowerCase('fr').includes(normalized)
        || String(row.lease_number ?? '').includes(normalized);
    });
    if (sortMode === 'TENANT') {
      return [...filtered].sort((a, b) => a.tenant_name.localeCompare(b.tenant_name, 'fr', { sensitivity: 'base', numeric: true })
        || (a.end_date ?? '9999').localeCompare(b.end_date ?? '9999'));
    }
    return filtered;
  }, [leases, query, filter, sortMode]);

  const expired = leases.filter((row) => row.days_left !== null && row.days_left < 0).length;
  const within30 = leases.filter((row) => row.days_left !== null && row.days_left >= 0 && row.days_left <= 30).length;
  const within90 = leases.filter((row) => row.days_left !== null && row.days_left >= 0 && row.days_left <= 90).length;

  function exportReport() {
    exportCsv('echeances-des-baux.csv', rows.map((row) => ({
      bail: formatLeaseReference(row.lease_number, row.lease_id),
      locataire: row.tenant_name,
      immeuble: row.building_name,
      unite: row.unit_number,
      debut: row.start_date,
      fin: row.end_date ?? '',
      jours_restants: row.days_left ?? '',
      loyer_usd: row.rent,
    })));
  }

  return (
    <section>
      <PageHeader
        title="Échéances des baux"
        action={(
          <div className="page-header-actions">
            <button type="button" className="secondary" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={16} /> Actualiser
            </button>
            <button type="button" onClick={exportReport} disabled={!rows.length}>
              <Download size={16} /> Exporter CSV
            </button>
          </div>
        )}
      />
      <p className="page-subtitle">
        Baux actifs classés par défaut de la date de fin la plus proche à la plus éloignée (baux expirés en premier). Vous pouvez aussi trier par locataire.
      </p>

      {error && <div className="error-message">{error}</div>}
      {!available && !error && <div className="error-message">Vous n’avez pas accès aux données des baux et des locataires.</div>}
      {available && (
        <>
          <div className="mini-stats">
            <div className="mini-stat"><span>Baux actifs</span><strong>{leases.length}</strong></div>
            <div className="mini-stat"><span>Déjà expirés</span><strong>{expired}</strong></div>
            <div className="mini-stat"><span>Fin sous 30 jours</span><strong>{within30}</strong></div>
            <div className="mini-stat"><span>Fin sous 90 jours</span><strong>{within90}</strong></div>
          </div>

          <div className="table-toolbar">
            <div className="toolbar-main">
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Rechercher un locataire, un immeuble, une unité ou un n° de bail" />
              <select value={sortMode} onChange={(event) => setSortMode(event.target.value as SortMode)} aria-label="Trier par">
                <option value="END_DATE">Tri : échéance la plus proche</option>
                <option value="TENANT">Tri : locataire (A → Z)</option>
              </select>
              <select value={filter} onChange={(event) => setFilter(event.target.value as Filter)}>
                <option value="ALL">Toutes les échéances</option>
                <option value="EXPIRED">Déjà expirés</option>
                <option value="30">Sous 30 jours</option>
                <option value="90">Sous 90 jours</option>
                <option value="180">Sous 6 mois</option>
              </select>
            </div>
            <div className="toolbar-actions">
              <button type="button" className="secondary" onClick={() => { setQuery(''); setFilter('ALL'); setSortMode('END_DATE'); }}>Réinitialiser</button>
            </div>
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>N° de bail</th>
                  <th>Locataire</th>
                  <th>Immeuble · Unité</th>
                  <th>Début</th>
                  <th>Fin du contrat</th>
                  <th className="right">Temps restant</th>
                  <th className="right">Loyer</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const status = remaining(row);
                  return (
                    <tr key={row.lease_id}>
                      <td>{formatLeaseReference(row.lease_number, row.lease_id)}</td>
                      <td><Link to={`/tenants/${row.tenant_id}/situation`}><strong>{row.tenant_name}</strong></Link></td>
                      <td>{row.building_name} · {row.unit_number}</td>
                      <td>{shortDate(row.start_date)}</td>
                      <td>{row.end_date ? shortDate(row.end_date) : '—'}</td>
                      <td className="right"><span className={`badge ${status.tone}`.trim()}>{status.label}</span></td>
                      <td className="right"><strong>{money(row.rent)}</strong></td>
                    </tr>
                  );
                })}
                {!rows.length && (
                  <tr><td colSpan={7}>{loading ? 'Chargement…' : 'Aucun bail ne correspond à ces critères.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
      {loading && !leases.length && available && <p>Chargement des échéances de baux…</p>}
    </section>
  );
}
