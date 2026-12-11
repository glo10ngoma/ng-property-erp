import { ArrowLeft, BedDouble, Bath, Building2, Check, FileSpreadsheet, FileText, Layers, Maximize2, Minus, Printer } from 'lucide-react';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { api, exportCsv, exportXlsxWorkbook, invoiceDisplayStatus, paymentMethodLabel, shortDate, statusLabel } from '../api';
import { EmptyState, PageHeader, StatusBadge } from '../components';
import { LeaseEndBadge } from './Units';
import { formatLeaseReference } from '../utils/lease-reference';

type UnitDetailData = {
  id: number;
  building_name: string;
  building_address?: string;
  number: string;
  floor: number;
  type: string;
  monthly_rent: number;
  monthly_syndic_amount?: number;
  syndic_currency?: string;
  status: string;
  tenant_id?: number;
  tenant_name?: string;
  tenant_phone?: string;
  tenant_email?: string;
  active_lease_end_date?: string;
  current_lease_monthly_rent?: number;
  current_lease_maintenance_fee_amount?: number;
  current_lease_id?: number;
  current_lease_number?: number;
  current_lease_status?: string;
  current_lease_start_date?: string;
  current_lease_end_date?: string;
  created_at?: string;
  updated_at?: string;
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
  situation?: string;
  tenants: Array<{ id: number; first_name: string; last_name: string; post_name?: string; phone?: string; secondary_phone?: string; email?: string; profession?: string; nationality?: string; address?: string; id_number?: string; id_document_file_name?: string; move_in_date?: string; status: string }>;
  leases: Array<{ id: number; lease_number?: number; tenant_name: string; phone?: string; email?: string; start_date: string; end_date?: string; monthly_rent: number; maintenance_fee_amount?: number; monthly_syndic_amount?: number; guarantee_amount?: number; status: string }>;
  invoices: Array<{ id: number; invoice_number: string; tenant_name: string; month?: number; year?: number; issue_date: string; due_date: string; total: number; paid_amount: number; remaining_amount: number; rent_amount?: number; syndic_amount?: number; status: string }>;
  payments: Array<{ id: number; invoice_number: string; tenant_name: string; payment_date: string; amount: number; payment_method: string; receipt_number?: string; reference?: string; payer_name?: string }>;
  rent_history: Array<{ id: number; start_date: string; end_date?: string; monthly_rent: number; maintenance_fee_amount?: number; monthly_syndic_amount?: number; tenant_name: string }>;
  maintenance: Array<{ id: number; request_number?: string; title?: string; description?: string; status: string; priority?: string; reported_at: string; resolved_at?: string; external_provider?: string; cost?: number; resolution_comments?: string }>;
  documents: Array<{ id: number; name: string; type?: string; created_at?: string; author?: string }>;
  photos: Array<{ id: number; name: string; created_at?: string }>;
  timeline: Array<{ date: string; title: string }>;
};

export function UnitDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [unit, setUnit] = useState<UnitDetailData | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<TabKey>('overview');

  useEffect(() => {
    setLoading(true);
    api.get<UnitDetailData>(`/units/${id}`).then((response) => setUnit(response.data)).finally(() => setLoading(false));
  }, [id]);

  if (loading) return <section><PageHeader title="Fiche appartement" /></section>;
  if (!unit) return <section><PageHeader title="Fiche appartement" /><EmptyState title="Appartement introuvable." /></section>;

  const oldTenants = unit.tenants.filter((tenant) => tenant.id !== unit.tenant_id);
  const exportRows = unit.leases.map((lease) => ({
    section: 'Historique des baux',
    locataire: lease.tenant_name,
    debut: dateText(lease.start_date),
    fin: dateText(lease.end_date),
    loyer: amount(leaseRentAmount(lease)),
    syndic: amount(lease.monthly_syndic_amount),
    total_mensuel: amount(leaseRentAmount(lease) + Number(lease.monthly_syndic_amount ?? 0)),
    devise: 'USD',
    statut: lease.status,
  }));

  const finance = unitProfitability(unit);
  const monthlyTotal = displayUnitRentAmount(unit) + Number(unit.monthly_syndic_amount ?? 0);
  const tabs: Array<{ key: TabKey; label: string; count?: number }> = [
    { key: 'overview', label: 'Aperçu' },
    { key: 'leases', label: 'Baux et locataires', count: unit.leases.length },
    { key: 'finance', label: 'Finances', count: unit.invoices.length },
    { key: 'maintenance', label: 'Maintenance', count: unit.maintenance.length },
    { key: 'documents', label: 'Documents et photos', count: unit.documents.length + unit.photos.length },
    { key: 'timeline', label: 'Historique', count: unit.timeline.length },
  ];

  return (
    <section className="ud2">
      <PageHeader
        title="Fiche appartement"
        action={
          <div className="toolbar-actions">
            <button className="secondary" onClick={() => navigate('/rental-units')}><ArrowLeft size={15} />Retour</button>
            <button className="secondary" onClick={() => navigate(`/statements/unit/${id}`)}><FileText size={15} />Relevé de compte</button>
            <button className="secondary" onClick={() => exportCsv(`appartement-${unit.number}.csv`, exportRows)}><FileText size={15} />CSV</button>
            <button className="secondary" onClick={() => exportUnitWorkbook(unit)}><FileSpreadsheet size={15} />Excel</button>
            <button className="secondary" onClick={() => window.print()}><Printer size={15} />PDF</button>
          </div>
        }
      />

      <div className="ud2-hero">
        <div className="ud2-hero-title">
          <span><Building2 size={14} />{unit.building_name}</span>
          <h3>Appartement {unit.number}</h3>
          <small>{unit.type} · Étage {text(unit.floor)}{unit.surface_area ? ` · ${unit.surface_area} m²` : ''}{unit.bedrooms_count != null ? ` · ${unit.bedrooms_count} ch.` : ''}{unit.bathrooms_count != null ? ` · ${unit.bathrooms_count} sdb` : ''}</small>
          <div className="ud2-hero-status"><StatusBadge value={unit.status} />{unit.active_lease_end_date && <span>Fin du bail <LeaseEndBadge date={unit.active_lease_end_date} /></span>}</div>
        </div>
        <div className="ud2-hero-figures">
          <div><span>Loyer mensuel</span><strong>{amount(displayUnitRentAmount(unit))}<em> USD</em></strong></div>
          <div><span>Syndic mensuel</span><strong>{amount(unit.monthly_syndic_amount)}<em> USD</em></strong></div>
          <div><span>Total mensuel</span><strong>{amount(monthlyTotal)}<em> USD</em></strong></div>
          <div><span>Locataire actuel</span><strong className="ud2-hero-tenant">{unit.tenant_name || 'Non occupé'}</strong></div>
        </div>
      </div>

      <div className="ud2-tabs" role="tablist" aria-label="Rubriques de la fiche">
        {tabs.map((item) => (
          <button key={item.key} type="button" role="tab" aria-selected={tab === item.key} className={tab === item.key ? 'is-active' : ''} onClick={() => setTab(item.key)}>
            {item.label}{item.count !== undefined && item.count > 0 && <b>{item.count}</b>}
          </button>
        ))}
      </div>

      <div className="ud2-panel" data-active={tab === 'overview'} data-tab="Aperçu">
        <div className="ud2-overview">
          <div className="ud2-card">
            <h4>Caractéristiques</h4>
            <div className="ud2-facts">
              <div className="ud2-fact"><Layers size={18} /><strong>{text(unit.floor)}</strong><span>Étage</span></div>
              <div className="ud2-fact"><Maximize2 size={18} /><strong>{unit.surface_area ? `${unit.surface_area} m²` : '-'}</strong><span>Surface</span></div>
              <div className="ud2-fact"><BedDouble size={18} /><strong>{text(unit.bedrooms_count)}</strong><span>Chambres</span></div>
              <div className="ud2-fact"><Bath size={18} /><strong>{text(unit.bathrooms_count)}</strong><span>Salles de bain</span></div>
            </div>
            <h4>Équipements</h4>
            <div className="ud2-amenities">
              <Amenity label="Balcon" on={unit.has_balcony} />
              <Amenity label={unit.has_parking ? `Parking (${unit.parking_spaces_count ?? 1} place${Number(unit.parking_spaces_count ?? 1) > 1 ? 's' : ''})` : 'Parking'} on={unit.has_parking} />
              <Amenity label="Meublé" on={unit.is_furnished} />
              <Amenity label="Climatisation" on={unit.has_air_conditioning} />
              <Amenity label="Cuisine équipée" on={unit.has_equipped_kitchen} />
              <Amenity label="Internet" on={unit.has_internet} />
            </div>
            <h4>Compteurs</h4>
            <div className="ud2-meters">
              <div className={`ud2-meter ${unit.has_water_meter ? 'is-on' : ''}`}><span>Compteur d'eau</span><strong>{meterLabel(unit.has_water_meter, unit.water_meter_number)}</strong></div>
              <div className={`ud2-meter ${unit.has_electricity_meter ? 'is-on' : ''}`}><span>Compteur d'électricité</span><strong>{meterLabel(unit.has_electricity_meter, unit.electricity_meter_number)}</strong></div>
            </div>
            {(unit.description || unit.observations) && (
              <div className="ud2-notes">
                {unit.description && <div><span>Description</span><p>{unit.description}</p></div>}
                {unit.observations && <div><span>Observations</span><p>{unit.observations}</p></div>}
              </div>
            )}
          </div>

          <div className="ud2-card ud2-tenant-card">
            <h4>Locataire actuel</h4>
            {unit.tenant_name ? (
              <>
                <div className="ud2-tenant-head">
                  <div className="ud2-avatar" aria-hidden="true">{initials(unit.tenant_name)}</div>
                  <div><strong>{unit.tenant_name}</strong><small>{unit.situation ? `Situation : ${unit.situation}` : ' '}</small></div>
                </div>
                <dl className="ud2-dl">
                  <div><dt>Téléphone</dt><dd>{unit.tenant_phone || '-'}</dd></div>
                  <div><dt>Email</dt><dd>{unit.tenant_email || '-'}</dd></div>
                  <div><dt>Bail</dt><dd>{unit.current_lease_id ? leaseReference({ id: unit.current_lease_id, lease_number: unit.current_lease_number }) : '-'}</dd></div>
                  <div><dt>Statut du bail</dt><dd>{unit.current_lease_status ? <StatusBadge value={unit.current_lease_status} /> : '-'}</dd></div>
                  <div><dt>Début du bail</dt><dd>{dateText(unit.current_lease_start_date)}</dd></div>
                  <div><dt>Fin du bail</dt><dd>{dateText(unit.current_lease_end_date)}</dd></div>
                </dl>
              </>
            ) : <EmptyState title="Appartement non occupé." />}
          </div>
        </div>
      </div>

      <div className="ud2-panel" data-active={tab === 'leases'} data-tab="Baux et locataires">
        <div className="ud2-card">
          <h4>Historique des baux</h4>
          {unit.leases.length ? (
            <div className="ud2-stack">
              {unit.leases.map((lease) => (
                <div className="ud2-row-card" key={lease.id}>
                  <div className="ud2-row-main">
                    <strong>{lease.tenant_name}</strong>
                    <small>{leaseReference(lease)} · du {dateText(lease.start_date)} au {lease.end_date ? dateText(lease.end_date) : 'en cours'} · {leaseDuration(lease.start_date, lease.end_date)}</small>
                  </div>
                  <div className="ud2-row-figures">
                    <div><span>Loyer</span><strong>{amount(leaseRentAmount(lease))}</strong></div>
                    <div><span>Syndic</span><strong>{amount(lease.monthly_syndic_amount)}</strong></div>
                    <div><span>Total mensuel</span><strong>{amount(leaseRentAmount(lease) + Number(lease.monthly_syndic_amount ?? 0))} <em>USD</em></strong></div>
                  </div>
                  <StatusBadge value={lease.status} />
                </div>
              ))}
            </div>
          ) : <p className="ud2-empty">Aucun bail pour cet appartement.</p>}
        </div>

        <div className="ud2-two">
          <div className="ud2-card">
            <h4>Anciens locataires</h4>
            {oldTenants.length ? (
              <div className="ud2-stack">
                {oldTenants.map((tenant) => (
                  <div className="ud2-person" key={tenant.id}>
                    <div className="ud2-avatar ud2-avatar-sm" aria-hidden="true">{initials(`${tenant.first_name} ${tenant.last_name}`)}</div>
                    <div className="ud2-person-main">
                      <strong>{tenant.first_name} {tenant.last_name}</strong>
                      <small>{tenant.phone || '-'} · {tenant.email || '-'}</small>
                      <small>Entrée : {dateText(tenant.move_in_date)}</small>
                    </div>
                    <StatusBadge value={tenant.status} />
                  </div>
                ))}
              </div>
            ) : <p className="ud2-empty">Aucun ancien locataire.</p>}
          </div>

          <div className="ud2-card">
            <h4>Évolution des loyers</h4>
            {unit.rent_history.length ? (
              <div className="ud2-timeline">
                {unit.rent_history.map((row, index) => {
                  const previous = unit.rent_history[index + 1];
                  const current = leaseRentAmount(row);
                  const delta = previous ? current - leaseRentAmount(previous) : 0;
                  return (
                    <div className="ud2-tl-item" key={row.id}>
                      <i />
                      <div>
                        <strong>{amount(current)} USD <span className="ud2-muted-inline">+ syndic {amount(row.monthly_syndic_amount)}</span>{previous && delta !== 0 && <b className={delta > 0 ? 'ud2-up' : 'ud2-down'}>{delta > 0 ? '+' : ''}{amount(delta)}</b>}</strong>
                        <small>{row.tenant_name} · depuis le {dateText(row.start_date)}{row.end_date ? ` jusqu'au ${dateText(row.end_date)}` : ''}</small>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : <p className="ud2-empty">Aucun historique de loyer.</p>}
          </div>
        </div>
      </div>

      <div className="ud2-panel" data-active={tab === 'finance'} data-tab="Finances">
        <div className="ud2-kpis">
          <div className="ud2-kpi"><span>Total facturé</span><strong>{amount(finance.totalInvoiced)}<em> USD</em></strong></div>
          <div className="ud2-kpi is-good"><span>Total encaissé</span><strong>{amount(finance.totalCollected)}<em> USD</em></strong></div>
          <div className={`ud2-kpi ${finance.totalUnpaid > 0 ? 'is-bad' : ''}`}><span>Impayés</span><strong>{amount(finance.totalUnpaid)}<em> USD</em></strong></div>
          <div className={`ud2-kpi ${finance.overdueInvoices > 0 ? 'is-bad' : ''}`}><span>Factures en retard</span><strong>{finance.overdueInvoices}</strong></div>
        </div>

        <div className="ud2-card">
          <h4>Factures liées</h4>
          {unit.invoices.length ? (
            <div className="table-wrap ud2-table">
              <table>
                <thead><tr><th>Facture</th><th>Locataire</th><th>Émission</th><th>Échéance</th><th className="right">Loyer</th><th className="right">Syndic</th><th className="right">Total</th><th className="right">Payé</th><th className="right">Reste</th><th>Statut</th></tr></thead>
                <tbody>
                  {unit.invoices.map((invoice) => (
                    <tr key={invoice.id}>
                      <td><strong>{invoice.invoice_number}</strong></td>
                      <td>{invoice.tenant_name}</td>
                      <td>{dateText(invoice.issue_date)}</td>
                      <td>{dateText(invoice.due_date)}</td>
                      <td className="right">{amount(invoice.rent_amount)}</td>
                      <td className="right">{amount(invoice.syndic_amount)}</td>
                      <td className="right"><strong>{amount(invoice.total)}</strong></td>
                      <td className="right">{amount(invoice.paid_amount)}</td>
                      <td className={`right ${Number(invoice.remaining_amount) > 0 ? 'ud2-down' : ''}`}>{amount(invoice.remaining_amount)}</td>
                      <td><StatusBadge value={invoiceDisplayStatus(invoice.status, invoice.due_date)} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <p className="ud2-empty">Aucune facture.</p>}
        </div>

        <div className="ud2-card">
          <h4>Historique des paiements</h4>
          {unit.payments.length ? (
            <div className="ud2-stack">
              {unit.payments.map((payment) => (
                <div className="ud2-pay" key={payment.id}>
                  <div className="ud2-pay-date"><strong>{dateText(payment.payment_date)}</strong></div>
                  <div className="ud2-row-main">
                    <strong>{payment.invoice_number}</strong>
                    <small>{payment.tenant_name} · {paymentMethodLabel(payment.payment_method)}{payment.receipt_number ? ` · Reçu ${payment.receipt_number}` : ''}</small>
                  </div>
                  <div className="ud2-pay-amount">{amount(payment.amount)} <em>USD</em></div>
                </div>
              ))}
            </div>
          ) : <p className="ud2-empty">Aucun paiement.</p>}
        </div>
      </div>

      <div className="ud2-panel" data-active={tab === 'maintenance'} data-tab="Maintenance">
        <div className="ud2-card">
          <h4>Historique maintenance</h4>
          {unit.maintenance.length ? (
            <div className="ud2-stack">
              {unit.maintenance.map((item) => (
                <div className="ud2-row-card" key={item.id}>
                  <div className="ud2-row-main">
                    <strong>{item.title || item.request_number || `#${item.id}`}</strong>
                    <small>{item.request_number || `#${item.id}`} · signalé le {dateText(item.reported_at)}{item.resolved_at ? ` · résolu le ${dateText(item.resolved_at)}` : ''}</small>
                  </div>
                  <div className="ud2-row-figures">
                    <div><span>Priorité</span><strong>{item.priority || '-'}</strong></div>
                  </div>
                  <StatusBadge value={item.status} />
                </div>
              ))}
            </div>
          ) : <p className="ud2-empty">Aucune intervention de maintenance.</p>}
        </div>
      </div>

      <div className="ud2-panel" data-active={tab === 'documents'} data-tab="Documents et photos">
        <div className="ud2-two">
          <div className="ud2-card">
            <h4>Documents</h4>
            {unit.documents.length ? (
              <div className="ud2-stack">
                {unit.documents.map((document) => (
                  <div className="ud2-person" key={document.id}>
                    <div className="ud2-avatar ud2-avatar-sm ud2-avatar-doc" aria-hidden="true"><FileText size={16} /></div>
                    <div className="ud2-person-main"><strong>{document.name}</strong><small>{document.type || '-'} · {dateText(document.created_at)}</small></div>
                  </div>
                ))}
              </div>
            ) : <p className="ud2-empty">Aucun document lié.</p>}
          </div>
          <div className="ud2-card">
            <h4>Photos</h4>
            {unit.photos.length ? (
              <div className="ud2-stack">
                {unit.photos.map((photo) => (
                  <div className="ud2-person" key={photo.id}>
                    <div className="ud2-avatar ud2-avatar-sm ud2-avatar-doc" aria-hidden="true"><FileText size={16} /></div>
                    <div className="ud2-person-main"><strong>{photo.name}</strong><small>{dateText(photo.created_at)}</small></div>
                  </div>
                ))}
              </div>
            ) : <p className="ud2-empty">Aucune photo pour le moment (fonction prévue).</p>}
          </div>
        </div>
      </div>

      <div className="ud2-panel" data-active={tab === 'timeline'} data-tab="Historique">
        <div className="ud2-card">
          <h4>Chronologie</h4>
          {unit.timeline.length ? (
            <div className="ud2-timeline">
              {unit.timeline.map((event, index) => (
                <div className="ud2-tl-item" key={`${event.date}-${index}`}>
                  <i />
                  <div><strong>{event.title}</strong><small>{dateText(event.date)}</small></div>
                </div>
              ))}
            </div>
          ) : <p className="ud2-empty">Aucun événement.</p>}
        </div>
      </div>
    </section>
  );
}

type TabKey = 'overview' | 'leases' | 'finance' | 'maintenance' | 'documents' | 'timeline';

function Amenity({ label, on }: { label: string; on?: boolean }) {
  return <span className={`ud2-amenity ${on ? 'is-on' : ''}`}>{on ? <Check size={14} /> : <Minus size={14} />}{label}</span>;
}

function initials(name: string) {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase()).join('') || '?';
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return <div className="report-section"><h4>{title}</h4>{children}</div>;
}

function SummaryItem({ label, value }: { label: string; value: ReactNode }) {
  return <div className="summary-item"><span>{label}</span><strong>{value}</strong></div>;
}

function Table({ headers, rows, emptyLabel = 'Aucun element.' }: { headers: string[]; rows: ReactNode[][]; emptyLabel?: string }) {
  if (!rows.length) return <EmptyState title={emptyLabel} />;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr>{headers.map((header, index) => <th key={`${header}-${index}`}>{header}</th>)}</tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, cellIndex) => <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function amount(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function dateText(value?: string) {
  return value ? shortDate(value) : '-';
}

function text(value: unknown) {
  return value === null || value === undefined || value === '' ? '-' : String(value);
}

function yesNo(value?: boolean) {
  return value ? 'Oui' : 'Non';
}

function meterLabel(enabled?: boolean, number?: string) {
  if (!enabled) return 'Non';
  return number ? `Oui - ${number}` : 'Oui';
}

function exportUnitWorkbook(unit: UnitDetailData) {
  const currentTenant = unit.tenants.find((tenant) => tenant.id === unit.tenant_id);
  const profitability = unitProfitability(unit);
  const filename = `Appartement_${safeFilePart(unit.number)}_${safeFilePart(unit.building_name)}.xlsx`;
  exportXlsxWorkbook(filename, [
    {
      name: 'Informations appartement',
      rows: [{
        Immeuble: unit.building_name,
        Appartement: unit.number,
        'Reference interne': unit.id,
        Type: unit.type,
        Surface: unit.surface_area ?? '',
        'Nombre chambres': unit.bedrooms_count ?? '',
        'Nombre salles de bain': unit.bathrooms_count ?? '',
        Etage: unit.floor,
        Loyer: amount(displayUnitRentAmount(unit)),
        'Syndic mensuel': amount(unit.monthly_syndic_amount),
        'Total mensuel contractuel': amount(displayUnitRentAmount(unit) + Number(unit.monthly_syndic_amount ?? 0)),
        Devise: 'USD',
        Statut: statusLabel(unit.status),
        Meuble: yesNo(unit.is_furnished),
        Balcon: yesNo(unit.has_balcony),
        Parking: yesNo(unit.has_parking),
        Climatisation: yesNo(unit.has_air_conditioning),
        'Cuisine equipee': yesNo(unit.has_equipped_kitchen),
        Internet: yesNo(unit.has_internet),
        'Compteur eau': yesNo(unit.has_water_meter),
        'Compteur electricite': yesNo(unit.has_electricity_meter),
        'Numero compteur eau': unit.water_meter_number ?? '',
        'Numero compteur electricite': unit.electricity_meter_number ?? '',
        'Date creation': dateText(unit.created_at),
        'Derniere modification': dateText(unit.updated_at),
        Observations: unit.observations ?? '',
      }],
    },
    {
      name: 'Locataire actuel',
      rows: currentTenant ? [{
        Nom: currentTenant.last_name,
        'Post-nom': currentTenant.post_name ?? '',
        Prenom: currentTenant.first_name,
        Telephone: currentTenant.phone ?? '',
        'Telephone secondaire': currentTenant.secondary_phone ?? '',
        Email: currentTenant.email ?? '',
        Profession: currentTenant.profession ?? '',
        Nationalite: currentTenant.nationality ?? '',
        Adresse: currentTenant.address ?? '',
        "Piece d'identite": currentTenant.id_document_file_name ?? currentTenant.id_number ?? '',
        'Date entree': dateText(currentTenant.move_in_date),
        'Date sortie prevue': dateText(unit.active_lease_end_date),
      }] : [],
    },
    {
      name: 'Historique des baux',
      rows: unit.leases.map((lease) => ({
        'Numero bail': leaseReference(lease),
        Debut: dateText(lease.start_date),
        Fin: dateText(lease.end_date),
        Duree: leaseDuration(lease.start_date, lease.end_date),
        Loyer: amount(leaseRentAmount(lease)),
        Syndic: amount(lease.monthly_syndic_amount),
        'Total mensuel': amount(leaseRentAmount(lease) + Number(lease.monthly_syndic_amount ?? 0)),
        Garantie: amount(lease.guarantee_amount),
        Statut: statusLabel(lease.status),
      })),
    },
    {
      name: 'Historique des loyers',
      rows: unit.rent_history.map((row, index) => ({
        Date: dateText(row.start_date),
        'Ancien loyer': index < unit.rent_history.length - 1 ? amount(leaseRentAmount(unit.rent_history[index + 1])) : '',
        'Nouveau loyer': amount(leaseRentAmount(row)),
        'Ancien syndic': index < unit.rent_history.length - 1 ? amount(unit.rent_history[index + 1].monthly_syndic_amount) : '',
        'Nouveau syndic': amount(row.monthly_syndic_amount),
        Motif: index < unit.rent_history.length - 1 ? 'Revision du loyer' : 'Loyer initial',
      })),
    },
    {
      name: 'Factures',
      rows: unit.invoices.map((invoice) => ({
        Numero: invoice.invoice_number,
        Periode: invoice.month && invoice.year ? `${String(invoice.month).padStart(2, '0')}/${invoice.year}` : '',
        Emission: dateText(invoice.issue_date),
        Echeance: dateText(invoice.due_date),
        Montant: amount(invoice.total),
        Loyer: amount(invoice.rent_amount),
        Syndic: amount(invoice.syndic_amount),
        Devise: 'USD',
        Paye: amount(invoice.paid_amount),
        Reste: amount(invoice.remaining_amount),
        Statut: statusLabel(invoiceDisplayStatus(invoice.status, invoice.due_date)),
      })),
    },
    {
      name: 'Paiements',
      rows: unit.payments.map((payment) => ({
        Date: dateText(payment.payment_date),
        Reference: payment.reference ?? payment.receipt_number ?? payment.invoice_number,
        'Mode paiement': paymentMethodLabel(payment.payment_method),
        Montant: amount(payment.amount),
        Devise: 'USD',
        Utilisateur: payment.payer_name ?? '',
      })),
    },
    {
      name: 'Maintenance',
      rows: unit.maintenance.map((item) => ({
        Date: dateText(item.reported_at),
        Intervention: item.title ?? item.request_number ?? `#${item.id}`,
        Prestataire: item.external_provider ?? '',
        Cout: amount(item.cost),
        Statut: statusLabel(item.status),
        Observations: item.resolution_comments ?? item.description ?? '',
      })),
    },
    {
      name: 'Documents',
      rows: unit.documents.map((document) => ({
        Nom: document.name,
        Type: document.type ?? '',
        Date: dateText(document.created_at),
        Auteur: document.author ?? '',
      })),
    },
    {
      name: 'Timeline',
      rows: unit.timeline.map((event) => ({
        Date: dateText(event.date),
        Evenement: event.title,
        Description: event.title,
        Utilisateur: '',
      })),
    },
    {
      name: 'Rentabilite',
      rows: [{
        'Total loyers factures': amount(profitability.totalRentInvoiced),
        'Total syndic facture': amount(profitability.totalSyndicInvoiced),
        'Total mensuel contractuel': amount(displayUnitRentAmount(unit) + Number(unit.monthly_syndic_amount ?? 0)),
        'Total encaisse': amount(profitability.totalCollected),
        'Total impayes': amount(profitability.totalUnpaid),
        'Total depenses maintenance': amount(profitability.totalMaintenanceExpenses),
        'Revenu net': amount(profitability.netRevenue),
        "Taux d'occupation": profitability.occupancyRate,
        'Nombre de changements de locataires': profitability.tenantChanges,
        'Nombre interventions maintenance': profitability.maintenanceCount,
        'Nombre de factures en retard': profitability.overdueInvoices,
        "Duree moyenne d'occupation": profitability.averageOccupancyDuration,
        'Dernier loyer applique': profitability.lastRent,
        'Date dernier paiement': profitability.lastPaymentDate,
      }],
    },
  ]);
}

function unitProfitability(unit: UnitDetailData) {
  const totalInvoiced = unit.invoices.reduce((sum, invoice) => sum + Number(invoice.total ?? 0), 0);
  const totalRentInvoiced = unit.invoices.reduce((sum, invoice) => sum + Number(invoice.rent_amount ?? 0), 0);
  const totalSyndicInvoiced = unit.invoices.reduce((sum, invoice) => sum + Number(invoice.syndic_amount ?? 0), 0);
  const totalCollected = unit.payments.reduce((sum, payment) => sum + Number(payment.amount ?? 0), 0);
  const totalUnpaid = unit.invoices.reduce((sum, invoice) => sum + Number(invoice.remaining_amount ?? 0), 0);
  const totalMaintenanceExpenses = unit.maintenance.reduce((sum, item) => sum + Number(item.cost ?? 0), 0);
  const sortedLeases = [...unit.leases].sort((a, b) => new Date(a.start_date).getTime() - new Date(b.start_date).getTime());
  const latestRentRow = [...unit.rent_history].sort((a, b) => new Date(b.start_date).getTime() - new Date(a.start_date).getTime())[0];
  const latestRent = latestRentRow ? leaseRentAmount(latestRentRow) : displayUnitRentAmount(unit);
  const lastPayment = [...unit.payments].sort((a, b) => new Date(b.payment_date).getTime() - new Date(a.payment_date).getTime())[0];
  const occupancyDurations = sortedLeases
    .map((lease) => occupancyMonths(lease.start_date, lease.end_date))
    .filter((duration) => duration > 0);
  return {
    totalInvoiced,
    totalRentInvoiced,
    totalSyndicInvoiced,
    totalCollected,
    totalUnpaid,
    totalMaintenanceExpenses,
    netRevenue: totalCollected - totalMaintenanceExpenses,
    occupancyRate: occupancyRateLabel(sortedLeases),
    tenantChanges: Math.max(0, new Set(sortedLeases.map((lease) => lease.tenant_name)).size - 1),
    maintenanceCount: unit.maintenance.length,
    overdueInvoices: unit.invoices.filter((invoice) => invoiceDisplayStatus(invoice.status, invoice.due_date) === 'OVERDUE').length,
    averageOccupancyDuration: occupancyDurations.length ? `${Math.round(occupancyDurations.reduce((sum, value) => sum + value, 0) / occupancyDurations.length)} mois` : 'Non disponible',
    lastRent: latestRent !== undefined && latestRent !== null ? `${amount(latestRent)} USD` : 'Non disponible',
    lastPaymentDate: lastPayment ? dateText(lastPayment.payment_date) : 'Non disponible',
  };
}

function leaseRentAmount(lease: { monthly_rent?: number; maintenance_fee_amount?: number }) {
  return Number(lease.monthly_rent ?? 0) + Number(lease.maintenance_fee_amount ?? 0);
}

function leaseReference(lease: { id: number; lease_number?: number | null }) {
  return formatLeaseReference(lease.lease_number, lease.id);
}

function displayUnitRentAmount(unit: UnitDetailData) {
  if (unit.current_lease_monthly_rent != null || unit.current_lease_maintenance_fee_amount != null) {
    return Number(unit.current_lease_monthly_rent ?? 0) + Number(unit.current_lease_maintenance_fee_amount ?? 0);
  }
  return Number(unit.monthly_rent ?? 0);
}

function occupancyRateLabel(leases: Array<{ start_date: string; end_date?: string }>) {
  if (!leases.length) return '0%';
  const starts = leases.map((lease) => new Date(lease.start_date).getTime()).filter(Number.isFinite);
  if (!starts.length) return 'Non disponible';
  const periodStart = new Date(Math.min(...starts));
  const today = new Date();
  const totalMonths = Math.max(1, occupancyMonths(periodStart.toISOString(), today.toISOString()));
  const occupiedMonths = leases.reduce((sum, lease) => sum + occupancyMonths(lease.start_date, lease.end_date ?? today.toISOString()), 0);
  return `${Math.min(100, Math.round((occupiedMonths / totalMonths) * 100))}%`;
}

function occupancyMonths(startDate?: string, endDate?: string) {
  if (!startDate) return 0;
  const start = new Date(startDate);
  const end = endDate ? new Date(endDate) : new Date();
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  return Math.max(1, (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth() + 1);
}

function leaseDuration(startDate?: string, endDate?: string) {
  if (!startDate || !endDate) return endDate ? '-' : 'En cours';
  const start = new Date(startDate);
  const end = new Date(endDate);
  const months = Math.max(0, (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth());
  return `${months} mois`;
}

function safeFilePart(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Appartement';
}
