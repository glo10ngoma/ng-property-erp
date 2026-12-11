import { ArrowLeft, Save, ScrollText } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, money, statusLabel } from '../api';
import { PageHeader, SearchableSelect, SuccessMessage, TenantSearchSelect } from '../components';
import type { TenantSearchOption } from '../components';
import { useApiList } from '../hooks';
import { BILLING_FREQUENCY_OPTIONS } from '../utils/billing-frequency';

type Building = { id: number; name: string; city?: string; commune?: string; building_type?: string; address?: string };
type Unit = {
  id: number;
  building_id: number;
  building_name: string;
  number: string;
  monthly_rent: number;
  monthly_syndic_amount?: number;
  status: string;
  usage_type?: string;
  is_building_wide?: boolean;
};
type Tenant = {
  id: number;
  first_name?: string;
  last_name?: string;
  post_name?: string;
  company_name?: string;
  tenant_type?: string;
  phone?: string;
  building_name?: string;
  unit_number?: string;
};

type CompanySettingsDefaults = {
  default_lease_duration_months?: number;
  default_notice_months?: number;
  default_guarantee_months?: number;
  default_signature_place?: string;
  default_lease_usage?: string;
};

const LEASE_USAGE_OPTIONS = [
  { value: 'RESIDENTIAL', label: 'Résidentiel' },
  { value: 'COMMERCIAL', label: 'Commercial' },
  { value: 'PROFESSIONAL', label: 'Professionnel' },
  { value: 'MIXED', label: 'Mixte' },
] as const;

export function LeaseNew() {
  const navigate = useNavigate();
  const location = useLocation();
  const buildings = useApiList<Building>('/buildings');
  const units = useApiList<Unit>('/units');
  const tenants = useApiList<Tenant>('/tenants');

  const [buildingId, setBuildingId] = useState('');
  const [unitId, setUnitId] = useState('');
  const [leaseScope, setLeaseScope] = useState<'UNIT' | 'BUILDING'>('UNIT');
  const [tenantId, setTenantId] = useState<number | null>(null);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [durationMonths, setDurationMonths] = useState('12');
  const [rent, setRent] = useState(0);
  const [maintenanceFee, setMaintenanceFee] = useState(0);
  const [syndicAmount, setSyndicAmount] = useState(0);
  const [otherCharges, setOtherCharges] = useState(0);
  const [guaranteeMonths, setGuaranteeMonths] = useState('3');
  const [noticeMonths, setNoticeMonths] = useState('1');
  const [billingFrequencyMonths, setBillingFrequencyMonths] = useState('1');
  const [signaturePlace, setSignaturePlace] = useState('Kinshasa');
  const [signatureDate, setSignatureDate] = useState(new Date().toISOString().slice(0, 10));
  const [leaseUsage, setLeaseUsage] = useState('RESIDENTIAL');
  const [leaseActivityDescription, setLeaseActivityDescription] = useState('');
  const [contractNote, setContractNote] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const availableUnits = useMemo(
    () => units.data.filter((unit) => !unit.is_building_wide && (!buildingId || Number(unit.building_id) === Number(buildingId))),
    [units.data, buildingId],
  );
  const selectedUnit = availableUnits.find((unit) => Number(unit.id) === Number(unitId));
  const selectedBuilding = buildings.data.find((building) => Number(building.id) === Number(buildingId));
  const rentAmount = Number(rent || 0) + Number(maintenanceFee || 0);
  const totalMonthly = rentAmount + Number(syndicAmount || 0) + Number(otherCharges || 0);
  const guaranteeAmount = rentAmount * Number(guaranteeMonths || 0);
  const contractTemplateCode = leaseTemplateCode(leaseUsage);
  const contractTemplateLabel = leaseTemplateLabel(leaseUsage);
  const activityLabel = leaseUsage === 'COMMERCIAL'
    ? 'Activité ou destination commerciale'
    : leaseUsage === 'PROFESSIONAL'
      ? 'Activité ou destination professionnelle'
      : 'Activité ou destination mixte';
  const activityPlaceholder = leaseUsage === 'COMMERCIAL'
    ? 'Ex: Boutique de vente, restaurant, dépôt'
    : leaseUsage === 'PROFESSIONAL'
      ? 'Ex: Cabinet de conseil, bureau administratif, agence'
      : 'Ex: Activités commerciales et professionnelles';
  const requiresActivity = leaseUsage === 'COMMERCIAL' || leaseUsage === 'PROFESSIONAL' || leaseUsage === 'MIXED';

  const buildingOptions = buildings.data.map((building) => ({
    value: building.id,
    label: building.name,
    meta: [building.city, building.commune, building.building_type].filter(Boolean).join(' - '),
  }));
  const unitOptions = availableUnits.map((unit) => ({
    value: unit.id,
    label: unit.number,
    meta: `${unit.building_name} - Loyer ${money(unit.monthly_rent)} - Syndic ${money(unit.monthly_syndic_amount ?? 0)} - ${statusLabel(unit.status)}`,
  }));
  const tenantOptions: TenantSearchOption[] = tenants.data.map((tenant) => ({
    id: tenant.id,
    tenant_type: tenant.tenant_type,
    company_name: tenant.company_name,
    first_name: tenant.first_name ?? '',
    last_name: tenant.last_name ?? '',
    post_name: tenant.post_name,
    phone: tenant.phone,
    building_name: tenant.building_name,
    unit_number: tenant.unit_number,
  }));

  useEffect(() => {
    let active = true;
    api.get<CompanySettingsDefaults>('/settings/company')
      .then((response) => {
        if (!active) return;
        const defaults = response.data;
        if (defaults.default_lease_duration_months) setDurationMonths(String(defaults.default_lease_duration_months));
        if (defaults.default_notice_months !== undefined) setNoticeMonths(String(defaults.default_notice_months));
        if (defaults.default_guarantee_months !== undefined) setGuaranteeMonths(String(defaults.default_guarantee_months));
        if (defaults.default_signature_place) setSignaturePlace(defaults.default_signature_place);
        if (defaults.default_lease_usage) setLeaseUsage(normalizeLeaseUsage(defaults.default_lease_usage));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (selectedUnit) {
      setRent(Number(selectedUnit.monthly_rent ?? 0));
      setSyndicAmount(Number(selectedUnit.monthly_syndic_amount ?? 0));
      return;
    }
    setRent(0);
    setSyndicAmount(0);
  }, [selectedUnit?.id]);

  useEffect(() => {
    if (selectedBuilding?.city && !signaturePlace) {
      setSignaturePlace(selectedBuilding.city);
    }
  }, [selectedBuilding?.city, signaturePlace]);

  useEffect(() => {
    if (leaseUsage !== 'COMMERCIAL' && leaseUsage !== 'PROFESSIONAL' && leaseUsage !== 'MIXED') {
      setLeaseActivityDescription('');
    }
  }, [leaseUsage]);

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const tenantParam = params.get('tenantId');
    if (tenantParam) setTenantId(Number(tenantParam));
  }, [location.search]);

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

  async function save(form: FormData) {
    const tenantValue = Number(form.get('tenant_id') ?? 0);
    const unitValue = Number(form.get('unit_id') ?? 0);
    const startValue = String(form.get('start_date') ?? '').trim();
    const activityDescriptionValue = requiresActivity ? leaseActivityDescription.trim() : '';

    if (!tenantValue) return setError('Sélectionnez un locataire avant de créer le bail.');
    if (!buildingId) return setError('Sélectionnez un immeuble avant de créer le bail.');
    if (leaseScope === 'UNIT' && !unitValue) return setError('Sélectionnez une unité avant de créer le bail.');
    if (!startValue) return setError('Sélectionnez une date de début.');
    if (requiresActivity && !activityDescriptionValue) {
      return setError('Renseignez l’activité ou la destination des lieux.');
    }

    const payload = {
      tenant_id: tenantValue,
      unit_id: leaseScope === 'UNIT' ? unitValue : null,
      building_id: Number(buildingId),
      lease_scope: leaseScope,
      start_date: startValue,
      end_date: form.get('end_date') || null,
      monthly_rent: rent,
      maintenance_fee_amount: maintenanceFee,
      monthly_syndic_amount: syndicAmount,
      other_charges_amount: otherCharges,
      lease_total_amount: totalMonthly,
      guarantee_months: Number(guaranteeMonths || 0),
      rental_guarantee_amount: guaranteeAmount,
      rental_guarantee_paid: 0,
      rental_guarantee_payment_date: null,
      rental_guarantee_status: 'NOT_PAID',
      notice_months: Number(noticeMonths || 0),
      billing_frequency_months: Number(billingFrequencyMonths || 1),
      signature_place: signaturePlace || null,
      signature_date: signatureDate || null,
      lease_usage: leaseUsage || null,
      lease_activity_description: activityDescriptionValue || null,
      contract_template_code: contractTemplateCode || null,
      status: form.get('status') || 'DRAFT',
      notes: form.get('notes') || null,
      contract_note: contractNote.trim() ? contractNote.trim() : null,
    };

    setSubmitting(true);
    setError('');
    try {
      const response = await api.post('/leases', payload);
      setMessage('Bail créé avec succès.');
      setTimeout(() => navigate(`/leases/${response.data.id}`), 350);
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      const details = Array.isArray(responseMessage) ? responseMessage.filter(Boolean).map(String).join(' | ') : responseMessage;
      setError(details || 'Impossible de créer le bail.');
    } finally {
      setSubmitting(false);
    }
  }

  const selectedTenant = tenantOptions.find((tenant) => Number(tenant.id) === Number(tenantId));
  const tenantLabel = selectedTenant
    ? (selectedTenant.company_name || [selectedTenant.last_name, selectedTenant.post_name, selectedTenant.first_name].filter(Boolean).join(' ')).trim()
    : '';
  const usageLabel = LEASE_USAGE_OPTIONS.find((option) => option.value === leaseUsage)?.label ?? '';
  const billingLabel = BILLING_FREQUENCY_OPTIONS.find((option) => String(option.value) === String(billingFrequencyMonths))?.label ?? '';
  const propertyLabel = leaseScope === 'BUILDING'
    ? (selectedBuilding ? `${selectedBuilding.name} · immeuble entier` : '')
    : (selectedUnit ? `${selectedUnit.building_name} · ${selectedUnit.number}` : '');
  const checklist = [
    { label: 'Locataire', done: Boolean(tenantId) },
    { label: 'Immeuble', done: Boolean(buildingId) },
    ...(leaseScope === 'UNIT' ? [{ label: 'Unité', done: Boolean(unitId) }] : []),
    { label: 'Date de début', done: Boolean(startDate) },
    ...(requiresActivity ? [{ label: 'Activité des lieux', done: Boolean(leaseActivityDescription.trim()) }] : []),
  ];
  const missingCount = checklist.filter((item) => !item.done).length;
  const formatDate = (value: string) => {
    const parts = dateOnlyParts(value);
    return parts ? `${String(parts.day).padStart(2, '0')}/${String(parts.month).padStart(2, '0')}/${parts.year}` : '';
  };

  return (
    <section className="ln2">
      <PageHeader title="Nouveau bail" action={<button className="secondary" onClick={() => navigate('/leases')}><ArrowLeft size={16} />Retour</button>} />
      <div className="ln2-hero">
        <div className="ln2-hero-title">
          <span><ScrollText size={15} />Création d’un contrat de location</span>
          <h3>{tenantLabel || 'Nouveau bail'}</h3>
          <small>{propertyLabel || 'Choisissez le locataire, l’immeuble et l’unité pour commencer.'}</small>
        </div>
        <div className="ln2-hero-figures">
          <div><span>Loyer</span><strong>{money(rentAmount)}</strong></div>
          <div><span>Total mensuel</span><strong>{money(totalMonthly)}</strong></div>
          <div><span>Garantie ({guaranteeMonths || 0} mois)</span><strong>{money(guaranteeAmount)}</strong></div>
        </div>
      </div>
      <SuccessMessage message={message} />
      {error && <div className="error-banner">{error}</div>}
      <form className="lease-form ln2-form" onSubmit={(event) => { event.preventDefault(); void save(new FormData(event.currentTarget)); }}>
        <div className="ln2-main">
        <div className="detail-section report-section ln2-step">
          <h4><b>1</b>Parties concernées</h4>
          <div className="lease-section-grid">
            <label className="lease-field-wide">Type de location
              <select value={leaseScope} onChange={(event) => {
                const scope = event.target.value === 'BUILDING' ? 'BUILDING' : 'UNIT';
                setLeaseScope(scope);
                if (scope === 'BUILDING') setUnitId('');
              }}>
                <option value="UNIT">Une unité / un appartement</option>
                <option value="BUILDING">Immeuble entier</option>
              </select>
              <small>Un bail « immeuble entier » bloque automatiquement toutes les unités pendant la période du contrat.</small>
            </label>
            <label className="lease-field-wide">Immeuble<SearchableSelect options={buildingOptions} value={buildingId ? Number(buildingId) : null} onChange={(value) => { setBuildingId(value ? String(value) : ''); setUnitId(''); }} placeholder="Rechercher un immeuble" emptyMessage="Aucun immeuble trouvé" /></label>
            {leaseScope === 'UNIT' ? (
              <label className="lease-field-wide">Unité / Appartement<SearchableSelect options={unitOptions} value={unitId ? Number(unitId) : null} onChange={(value) => setUnitId(value ? String(value) : '')} placeholder="Sélectionner un appartement" emptyMessage="Aucune unité trouvée" /><input name="unit_id" value={unitId || ''} readOnly type="hidden" /></label>
            ) : (
              <div className="lease-field-wide info-banner">Le contrat et la facturation porteront sur l’ensemble de l’immeuble sélectionné.</div>
            )}
            <label className="lease-field-wide">Locataire<TenantSearchSelect tenants={tenantOptions} value={tenantId} onChange={setTenantId} required /></label>
            <input name="tenant_id" value={tenantId ?? ''} readOnly type="hidden" />
          </div>
        </div>

        <div className="detail-section report-section ln2-step">
          <h4><b>2</b>Durée et périodicité</h4>
          <div className="lease-section-grid">
            <label>Date début<input name="start_date" type="date" value={startDate} onChange={(event) => updateStartDate(event.target.value)} required /></label>
            <label>Date fin<input name="end_date" type="date" value={endDate} onChange={(event) => updateEndDate(event.target.value)} /></label>
            <label>Durée du bail (mois)<input name="duration" type="number" min="1" value={durationMonths} onChange={(event) => updateDuration(event.target.value)} placeholder="12" /></label>
            <label>Préavis (mois)<input name="notice_months" type="number" min="0" value={noticeMonths} onChange={(event) => setNoticeMonths(event.target.value)} /></label>
            <label className="lease-field-wide">
              Périodicité de paiement du loyer
              <select name="billing_frequency_months" value={billingFrequencyMonths} onChange={(event) => setBillingFrequencyMonths(event.target.value)} required>
                {BILLING_FREQUENCY_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <small>Détermine le nombre de mois regroupés dans chaque cycle de facturation.</small>
            </label>
            <label>Usage du bail<select name="lease_usage" value={leaseUsage} onChange={(event) => setLeaseUsage(normalizeLeaseUsage(event.target.value))}>{LEASE_USAGE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
            <label>Statut<select name="status" defaultValue="DRAFT"><option value="DRAFT">Brouillon</option><option value="ACTIVE">Actif</option></select></label>
            {requiresActivity ? (
              <label className="lease-field-full">{activityLabel}<input name="lease_activity_description" value={leaseActivityDescription} onChange={(event) => setLeaseActivityDescription(event.target.value)} placeholder={activityPlaceholder} required /></label>
            ) : null}
          </div>
        </div>

        <div className="detail-section report-section ln2-step">
          <h4><b>3</b>Loyer et charges (USD)</h4>
          <div className="lease-section-grid">
            <label>Loyer de base<input name="monthly_rent" type="number" required value={rent} onChange={(event) => setRent(Number(event.target.value))} /></label>
            <label>Frais d'entretien<input name="maintenance_fee_amount" type="number" min="0" value={maintenanceFee} onChange={(event) => setMaintenanceFee(Number(event.target.value))} /></label>
            <label>Frais syndic<input name="monthly_syndic_amount" type="number" min="0" value={syndicAmount} onChange={(event) => setSyndicAmount(Number(event.target.value))} /></label>
            <label>Autres charges<input name="other_charges_amount" type="number" min="0" value={otherCharges} onChange={(event) => setOtherCharges(Number(event.target.value))} /></label>
            <label className="lease-field-wide">Loyer (base + entretien)<input className="locked-field" value={money(rentAmount)} readOnly /></label>
            <label className="lease-field-wide">Total mensuel<input className="locked-field" name="lease_total_amount" value={money(totalMonthly)} readOnly /></label>
          </div>
        </div>

        <div className="detail-section report-section ln2-step">
          <h4><b>4</b>Garantie locative</h4>
          <div className="lease-section-grid">
            <label>Garantie (nombre de mois)<input name="guarantee_months" type="number" min="0" value={guaranteeMonths} onChange={(event) => setGuaranteeMonths(event.target.value)} /></label>
            <label>Montant garantie<input className="locked-field" name="rental_guarantee_amount" value={money(guaranteeAmount)} readOnly /></label>
            <label>Statut garantie<input className="locked-field" value="Non payée" readOnly /></label>
            <label>Date de paiement<input className="locked-field" value="" placeholder="Après paiement" readOnly /></label>
          </div>
        </div>

        <div className="detail-section report-section ln2-step">
          <h4><b>5</b>Signature et contrat</h4>
          <div className="lease-section-grid">
            <label>Lieu signature<input name="signature_place" value={signaturePlace} onChange={(event) => setSignaturePlace(event.target.value)} /></label>
            <label>Date signature<input name="signature_date" type="date" value={signatureDate} onChange={(event) => setSignatureDate(event.target.value)} /></label>
            <label>Modèle<input className="locked-field" name="contract_template_code" value={contractTemplateCode} readOnly /></label>
            <label>Contrat prévu<input className="locked-field" value={contractTemplateLabel} readOnly /></label>
          </div>
        </div>

        <div className="detail-section report-section ln2-step">
          <h4><b>6</b>Observations</h4>
          <div className="lease-section-grid">
            <label className="lease-field-full">Notes<textarea name="notes" rows={3} placeholder="Observations internes" /></label>
            <label className="lease-field-full">
              Note sur le contrat
              <textarea
                name="contract_note"
                rows={4}
                value={contractNote}
                onChange={(event) => setContractNote(event.target.value)}
                placeholder="Cette note apparaîtra dans le contrat imprimé sous la section « Observations »."
              />
            </label>
          </div>
        </div>

        <div className="actions ln2-actions">
          <button type="submit" disabled={submitting}><Save size={16} />{submitting ? 'Enregistrement...' : 'Enregistrer le bail'}</button>
          <button type="button" className="secondary" onClick={() => navigate('/leases')}>Annuler</button>
        </div>
        </div>

        <aside className="ln2-recap">
          <div className="ln2-recap-card">
            <h4>Récapitulatif</h4>
            <dl>
              <div><dt>Locataire</dt><dd>{tenantLabel || '—'}</dd></div>
              <div><dt>Bien loué</dt><dd>{propertyLabel || '—'}</dd></div>
              <div><dt>Période</dt><dd>{startDate ? `${formatDate(startDate)} → ${endDate ? formatDate(endDate) : 'durée indéterminée'}` : '—'}</dd></div>
              <div><dt>Durée · préavis</dt><dd>{durationMonths || 0} mois · {noticeMonths || 0} mois</dd></div>
              <div><dt>Facturation</dt><dd>{billingLabel || '—'}</dd></div>
              <div><dt>Usage</dt><dd>{usageLabel} · {contractTemplateLabel}</dd></div>
            </dl>
          </div>
          <div className="ln2-recap-card">
            <h4>Montants mensuels</h4>
            <dl className="ln2-amounts">
              <div><dt>Loyer de base</dt><dd>{money(Number(rent || 0))}</dd></div>
              <div><dt>Entretien</dt><dd>{money(Number(maintenanceFee || 0))}</dd></div>
              <div><dt>Syndic</dt><dd>{money(Number(syndicAmount || 0))}</dd></div>
              <div><dt>Autres charges</dt><dd>{money(Number(otherCharges || 0))}</dd></div>
              <div className="ln2-total"><dt>Total mensuel</dt><dd>{money(totalMonthly)}</dd></div>
              <div><dt>Garantie ({guaranteeMonths || 0} mois)</dt><dd>{money(guaranteeAmount)}</dd></div>
            </dl>
          </div>
          <div className="ln2-recap-card">
            <h4>À compléter</h4>
            <ul className="ln2-checklist">
              {checklist.map((item) => <li key={item.label} data-done={item.done}><span>{item.done ? '✓' : '○'}</span>{item.label}</li>)}
            </ul>
            <small>{missingCount === 0 ? 'Tous les champs obligatoires sont renseignés.' : `${missingCount} champ${missingCount > 1 ? 's' : ''} obligatoire${missingCount > 1 ? 's' : ''} à renseigner.`}</small>
          </div>
        </aside>
      </form>
    </section>
  );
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

function normalizeLeaseUsage(value?: string | null) {
  const normalized = String(value ?? '').trim().toUpperCase();
  if (normalized === 'COMMERCIAL') return 'COMMERCIAL';
  if (normalized === 'PROFESSIONAL' || normalized === 'PROFESSIONNEL') return 'PROFESSIONAL';
  if (normalized === 'MIXED' || normalized === 'MIXTE') return 'MIXED';
  return 'RESIDENTIAL';
}

function leaseTemplateCode(value?: string | null) {
  switch (normalizeLeaseUsage(value)) {
    case 'COMMERCIAL':
      return 'LEASE_COMMERCIAL';
    case 'PROFESSIONAL':
      return 'LEASE_PROFESSIONAL';
    case 'MIXED':
      return 'LEASE_MIXED';
    case 'RESIDENTIAL':
    default:
      return 'LEASE_RESIDENTIAL';
  }
}

function leaseTemplateLabel(value?: string | null) {
  switch (normalizeLeaseUsage(value)) {
    case 'COMMERCIAL':
      return 'Contrat commercial';
    case 'PROFESSIONAL':
      return 'Contrat professionnel';
    case 'MIXED':
      return 'Contrat mixte';
    case 'RESIDENTIAL':
    default:
      return 'Contrat résidentiel';
  }
}
