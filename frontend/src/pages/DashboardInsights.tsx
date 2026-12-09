import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';

type Aging = { bucket: string; invoice_count: number; amount: number };
type Debtor = { tenant_id: number; tenant_name: string; overdue_count: number; overdue_amount: number; oldest_days: number; total_overdue: number; debtors_count: number };
type VacancyBuilding = { building_id: number; building_name: string; vacant_units: number; total_units: number; vacant_rent: number };
type Upcoming = { lease_id: number; lease_number?: number | null; end_date: string; days_left: number; tenant_name: string; unit_number: string; building_name: string; rent: number };
type Insights = {
  available: { aging: boolean; debtors: boolean; vacancy: boolean; expirations: boolean };
  aging: Aging[];
  top_debtors: Debtor[];
  vacancy: { vacant_units: number; total_units: number; vacant_rent: number; theoretical_rent: number; by_building: VacancyBuilding[] } | null;
  lease_expirations: {
    months: Array<{ month: string; lease_count: number; rent_amount: number }>;
    expired_active_count: number;
    expired_active_rent: number;
    upcoming: Upcoming[];
  };
};
type Treasury = {
  bankUsd: number | null;
  bankCdf: number | null;
  cashUsd: number | null;
  cashCdf: number | null;
  guaranteeUsd: number | null;
};

const AGING_LABELS: Record<string, string> = {
  NOT_DUE: 'Non échu',
  D1_30: '1 – 30 j',
  D31_60: '31 – 60 j',
  D61_90: '61 – 90 j',
  D90_PLUS: '> 90 j',
};
const AGING_COLORS: Record<string, string> = {
  NOT_DUE: '#5b9a8b',
  D1_30: '#e0b04a',
  D31_60: '#d98b3a',
  D61_90: '#cf6a4a',
  D90_PLUS: '#b23a3a',
};

function fmt(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 0 });
}
function monthShort(value: string) {
  const [year, month] = value.split('-').map(Number);
  return new Date(year, (month || 1) - 1, 1).toLocaleDateString('fr-FR', { month: 'short' }).replace('.', '');
}

/**
 * Analyses décisionnelles du Dashboard. Composant autonome : charge ses propres données
 * (lecture seule) et n'affecte pas le reste du Dashboard en cas d'erreur.
 */
export function DashboardInsights({ buildingId, city }: { buildingId: string; city: string }) {
  const { can } = useAuth();
  const navigate = useNavigate();
  const [data, setData] = useState<Insights | null>(null);
  const [treasury, setTreasury] = useState<Treasury | null>(null);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoaded(false);
    api.get<Insights>('/dashboard/insights', { params: { buildingId: buildingId || undefined, city: city || undefined } })
      .then((response) => { if (!cancelled) { setData(response.data); setFailed(false); } })
      .catch(() => { if (!cancelled) setFailed(true); })
      .finally(() => { if (!cancelled) setLoaded(true); });
    return () => { cancelled = true; };
  }, [buildingId, city]);

  useEffect(() => {
    let cancelled = false;
    const wantBank = can('bank_accounts.read');
    const wantGuarantee = can('guarantee_cash.read');
    const wantCash = can('cash.read');
    if (!wantBank && !wantGuarantee && !wantCash) { setTreasury(null); return; }
    Promise.allSettled([
      wantBank ? api.get('/bank-dashboard') : Promise.reject(new Error('skip')),
      wantGuarantee ? api.get('/guarantee-cash/overview') : Promise.reject(new Error('skip')),
      wantCash ? api.get('/cash/treasury-transfers/form-data') : Promise.reject(new Error('skip')),
    ]).then(([bank, guarantee, cash]) => {
      if (cancelled) return;
      setTreasury({
        bankUsd: bank.status === 'fulfilled' ? Number(bank.value.data?.totals?.usd ?? 0) : null,
        bankCdf: bank.status === 'fulfilled' ? Number(bank.value.data?.totals?.cdf ?? 0) : null,
        cashUsd: cash.status === 'fulfilled' ? Number(cash.value.data?.cash_balances?.USD ?? 0) : null,
        cashCdf: cash.status === 'fulfilled' ? Number(cash.value.data?.cash_balances?.CDF ?? 0) : null,
        guaranteeUsd: guarantee.status === 'fulfilled' ? Number(guarantee.value.data?.balance_usd ?? 0) : null,
      });
    });
    return () => { cancelled = true; };
  }, [can]);

  const showTreasury = treasury && [treasury.bankUsd, treasury.cashUsd, treasury.guaranteeUsd].some((v) => v !== null);
  const hasAnything = (data && (data.available.aging || data.available.debtors || data.available.vacancy || data.available.expirations)) || showTreasury;
  if (!hasAnything && loaded) return null;
  if (failed && !showTreasury) return null;
  if (!data && !showTreasury) return null;

  const aging = data?.aging ?? [];
  const agingTotal = aging.reduce((sum, row) => sum + row.amount, 0);
  const agingMax = Math.max(1, ...aging.map((row) => row.amount));
  const overdueTotal = aging.filter((row) => row.bucket !== 'NOT_DUE').reduce((sum, row) => sum + row.amount, 0);
  const critical = aging.find((row) => row.bucket === 'D90_PLUS')?.amount ?? 0;
  const debtors = data?.top_debtors ?? [];
  const debtorMax = Math.max(1, ...debtors.map((row) => row.overdue_amount));
  const vacancy = data?.vacancy ?? null;
  const exp = data?.lease_expirations;
  const expMax = Math.max(1, ...(exp?.months ?? []).map((m) => m.lease_count));
  const expTotal = (exp?.months ?? []).reduce((sum, m) => sum + m.lease_count, 0);
  const expRent = (exp?.months ?? []).reduce((sum, m) => sum + m.rent_amount, 0);

  return (
    <section className="ins2" aria-label="Analyses décisionnelles">
      <h2 className="dash2-section-title">Analyses décisionnelles</h2>

      {showTreasury && treasury ? (
        <article className="chart-card dash2-card ins2-treasury">
          <h3>Trésorerie consolidée</h3>
          <p className="dashboard-card-subtitle">Soldes actuels par support, tous comptes confondus.</p>
          <div className="ins2-treasury-grid">
            {treasury.bankUsd !== null ? <div><span>Banque</span><strong>{fmt(treasury.bankUsd)} USD</strong>{treasury.bankCdf ? <small>{fmt(treasury.bankCdf)} CDF</small> : null}</div> : null}
            {treasury.cashUsd !== null ? <div><span>Caisse principale</span><strong>{fmt(treasury.cashUsd)} USD</strong>{treasury.cashCdf ? <small>{fmt(treasury.cashCdf)} CDF</small> : null}</div> : null}
            {treasury.guaranteeUsd !== null ? <div><span>Caisse garanties</span><strong>{fmt(treasury.guaranteeUsd)} USD</strong><small>Fonds des locataires</small></div> : null}
            <div className="ins2-treasury-total">
              <span>Total USD</span>
              <strong>{fmt((treasury.bankUsd ?? 0) + (treasury.cashUsd ?? 0) + (treasury.guaranteeUsd ?? 0))} USD</strong>
              {(treasury.bankCdf || treasury.cashCdf) ? <small>+ {fmt((treasury.bankCdf ?? 0) + (treasury.cashCdf ?? 0))} CDF</small> : null}
            </div>
          </div>
        </article>
      ) : null}

      <div className="dash2-grid dash2-grid-2">
        {data?.available.aging ? (
          <article className="chart-card dash2-card">
            <h3>Balance âgée des impayés</h3>
            <p className="dashboard-card-subtitle">
              {overdueTotal > 0
                ? `${fmt(overdueTotal)} USD en retard, dont ${fmt(critical)} USD au-delà de 90 jours.`
                : 'Aucun impayé en retard.'}
            </p>
            <div className="ins2-bars">
              {aging.map((row) => (
                <div key={row.bucket} className="ins2-bar-row" title={`${row.invoice_count} facture(s)`}>
                  <span className="ins2-bar-label">{AGING_LABELS[row.bucket]}</span>
                  <div className="ins2-bar-track"><div className="ins2-bar-fill" style={{ width: `${Math.max(row.amount > 0 ? 2 : 0, (row.amount / agingMax) * 100)}%`, background: AGING_COLORS[row.bucket] }} /></div>
                  <strong>{fmt(row.amount)}</strong>
                  <em>{agingTotal ? Math.round((row.amount / agingTotal) * 100) : 0}%</em>
                </div>
              ))}
            </div>
            {can('invoices.read') ? <button type="button" className="secondary" onClick={() => navigate('/invoices?filter=impayes')}>Voir les impayés</button> : null}
          </article>
        ) : null}

        {data?.available.debtors ? (
          <article className="chart-card dash2-card">
            <h3>Top débiteurs</h3>
            <p className="dashboard-card-subtitle">
              {debtors.length
                ? `${debtors.length} premiers sur ${debtors[0].debtors_count} locataire(s) en retard — ${Math.round((debtors.reduce((s, d) => s + d.overdue_amount, 0) / (debtors[0].total_overdue || 1)) * 100)}% de l'encours en retard.`
                : 'Aucun locataire en retard.'}
            </p>
            <div className="ins2-bars">
              {debtors.map((row) => (
                <button
                  type="button"
                  key={row.tenant_id}
                  className="ins2-bar-row ins2-bar-button"
                  title={`${row.overdue_count} facture(s), plus ancienne : ${row.oldest_days} j`}
                  onClick={() => can('tenants.read') && navigate(`/tenants/${row.tenant_id}/situation`)}
                >
                  <span className="ins2-bar-label ins2-name">{row.tenant_name}</span>
                  <div className="ins2-bar-track"><div className="ins2-bar-fill" style={{ width: `${(row.overdue_amount / debtorMax) * 100}%`, background: row.oldest_days > 90 ? AGING_COLORS.D90_PLUS : row.oldest_days > 60 ? AGING_COLORS.D61_90 : row.oldest_days > 30 ? AGING_COLORS.D31_60 : AGING_COLORS.D1_30 }} /></div>
                  <strong>{fmt(row.overdue_amount)}</strong>
                  <em>{row.oldest_days} j</em>
                </button>
              ))}
            </div>
          </article>
        ) : null}

        {vacancy ? (
          <article className="chart-card dash2-card">
            <h3>Manque à gagner (vacance)</h3>
            <p className="dashboard-card-subtitle">Loyers théoriques des unités vacantes ou disponibles.</p>
            <div className="ins2-kpis">
              <div><span>Perte mensuelle</span><strong>{fmt(vacancy.vacant_rent)} USD</strong></div>
              <div><span>Perte annuelle</span><strong>{fmt(vacancy.vacant_rent * 12)} USD</strong></div>
              <div><span>Unités vacantes</span><strong>{vacancy.vacant_units} / {vacancy.total_units}</strong></div>
              <div><span>Part du loyer potentiel</span><strong>{vacancy.theoretical_rent ? Math.round((vacancy.vacant_rent / vacancy.theoretical_rent) * 100) : 0}%</strong></div>
            </div>
            {vacancy.by_building.length ? (
              <div className="ins2-bars">
                {vacancy.by_building.map((row) => (
                  <div key={row.building_id} className="ins2-bar-row" title={`${row.vacant_units} unité(s) vacante(s) sur ${row.total_units}`}>
                    <span className="ins2-bar-label ins2-name">{row.building_name}</span>
                    <div className="ins2-bar-track"><div className="ins2-bar-fill" style={{ width: `${(row.vacant_rent / Math.max(1, vacancy.by_building[0].vacant_rent)) * 100}%`, background: '#2d728f' }} /></div>
                    <strong>{fmt(row.vacant_rent)}</strong>
                    <em>{row.vacant_units} u.</em>
                  </div>
                ))}
              </div>
            ) : <p className="ins2-empty">Aucune unité vacante.</p>}
          </article>
        ) : null}

        {exp ? (
          <article className="chart-card dash2-card">
            <h3>Échéances de baux (6 mois)</h3>
            <p className="dashboard-card-subtitle">
              {expTotal ? `${expTotal} bail(s) à renouveler, soit ${fmt(expRent)} USD de loyer mensuel à sécuriser.` : 'Aucun bail n’arrive à échéance sur 6 mois.'}
              {exp.expired_active_count ? ` ${exp.expired_active_count} bail(s) actif(s) déjà expiré(s).` : ''}
            </p>
            <div className="ins2-months">
              {exp.months.map((m) => (
                <div key={m.month} className="ins2-month" title={`${m.lease_count} bail(s) — ${fmt(m.rent_amount)} USD`}>
                  <strong>{m.lease_count}</strong>
                  <div className="ins2-month-bar"><div style={{ height: `${(m.lease_count / expMax) * 100}%` }} /></div>
                  <span>{monthShort(m.month)}</span>
                </div>
              ))}
            </div>
            {exp.upcoming.length ? (
              <ul className="ins2-upcoming">
                {exp.upcoming.map((lease) => (
                  <li key={lease.lease_id}>
                    <span><b>{lease.tenant_name}</b> · {lease.building_name} {lease.unit_number}</span>
                    <em className={lease.days_left <= 30 ? 'ins2-soon' : ''}>{lease.days_left} j</em>
                  </li>
                ))}
              </ul>
            ) : null}
            {can('leases.read') ? <button type="button" className="secondary" onClick={() => navigate('/leases')}>Voir les baux</button> : null}
          </article>
        ) : null}
      </div>
    </section>
  );
}
