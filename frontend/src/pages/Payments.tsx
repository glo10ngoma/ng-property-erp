import { ChevronRight, FileSpreadsheet, LayoutGrid, Pencil, Plus, Rows3, Search, Trash2, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, exportXlsxWorkbook, includesText, money, paymentMethodLabel, shortDate } from '../api';
import { useAuth } from '../auth';
import { EmptyState, Modal, PageHeader, SuccessMessage } from '../components';
import { useApiList } from '../hooks';
import { formatLeaseReference } from '../utils/lease-reference';
import { getPaymentsBranding } from '../core/utils/payments-branding';

type Payment = {
  id: number;
  invoice_id?: number;
  payment_type?: string;
  invoice_number: string;
  invoice_status?: string;
  tenant_id?: number;
  tenant_name: string;
  tenant_phone?: string;
  tenant_email?: string;
  unit_number?: string;
  payment_date: string;
  amount: number;
  payment_method: string;
  reference?: string;
  notes?: string;
  receipt_number?: string;
  payer_name?: string;
  status?: string;
};

type Invoice = {
  id: number;
  invoice_number: string;
  tenant_id: number;
  tenant_name: string;
  building_id?: number;
  building_name?: string;
  unit_id?: number;
  remaining_amount: number;
  total: number;
  status: string;
  unit_number?: string;
  lease_id?: number;
  lease_number?: number;
  tenant_phone?: string;
  tenant_email?: string;
  paid_amount?: number;
};

type BankAccount = {
  id: number;
  bank_name: string;
  account_name: string;
  currency: 'USD' | 'CDF';
  status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
};

type ExchangeRate = {
  fromCurrency?: string;
  toCurrency?: string;
  rate: number;
  effectiveDate?: string;
};

const paymentMethods = [
  ['CASH', 'Espèces'],
  ['BANK', 'Banque'],
  ['MOBILE_MONEY', 'Mobile Money'],
];

export function Payments() {
  const { can, user } = useAuth();
  const navigate = useNavigate();
  const paymentsBranding = getPaymentsBranding(user?.organization_id);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [paymentsLoading, setPaymentsLoading] = useState(true);
  const [paymentsError, setPaymentsError] = useState('');
  const invoices = useApiList<Invoice>('/invoices');
  const bankAccounts = useApiList<BankAccount>('/bank-accounts');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState({
    month: '',
    year: '',
    payment_method: '',
    tenant: '',
    status: '',
    invoice: '',
    start: '',
    end: '',
    min: '',
    max: '',
    receipt: '',
    reference: '',
  });
  const [success, setSuccess] = useState('');
  const [view, setView] = useState<'table' | 'cards'>(() => {
    try { return window.localStorage.getItem('payments.view') === 'cards' ? 'cards' : 'table'; } catch { return 'table'; }
  });
  const [deleteTarget, setDeleteTarget] = useState<Payment | null>(null);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState<number | null>(null);
  const [exchangeRate, setExchangeRate] = useState<ExchangeRate | null>(null);

  const reloadPayments = useCallback(async () => {
    setPaymentsLoading(true);
    setPaymentsError('');
    try {
      const response = await api.get<Payment[]>('/payments');
      setPayments(response.data);
    } catch (error) {
      setPaymentsError(apiErrorMessage(error, paymentsBranding.errorLoading));
    } finally {
      setPaymentsLoading(false);
    }
  }, []);

  async function refreshExchangeRate() {
    try {
      const response = await api.get<ExchangeRate | null>('/settings/exchange-rate');
      setExchangeRate(response.data ?? null);
    } catch {
      setExchangeRate(null);
    }
  }

  useEffect(() => {
    refreshExchangeRate();
  }, []);

  useEffect(() => {
    reloadPayments();
  }, [reloadPayments]);

  const invoiceOptions = useMemo(
    () => invoices.data.filter((invoice) => ['UNPAID', 'PARTIAL', 'OVERDUE'].includes(invoice.status) && Number(invoice.remaining_amount) > 0),
    [invoices.data],
  );

  const selectedInvoice = useMemo(
    () => invoiceOptions.find((invoice) => invoice.id === selectedInvoiceId) ?? null,
    [invoiceOptions, selectedInvoiceId],
  );

  const filtered = payments.filter((payment) => {
    const date = payment.payment_date.slice(0, 10);
    return (
      includesText(
        {
          ...payment,
          payment_method_label: paymentMethodLabel(payment.payment_method),
          invoice_status_label: payment.status ?? payment.invoice_status ?? '',
        },
        query,
      )
      && (!filters.month || new Date(payment.payment_date).getMonth() + 1 === Number(filters.month))
      && (!filters.year || new Date(payment.payment_date).getFullYear() === Number(filters.year))
      && (!filters.payment_method || payment.payment_method === filters.payment_method)
      && (!filters.tenant || payment.tenant_name === filters.tenant)
      && (!filters.status || (payment.status ?? payment.invoice_status ?? '') === filters.status)
      && (!filters.invoice || payment.invoice_number?.toLowerCase().includes(filters.invoice.toLowerCase()))
      && (!filters.start || date >= filters.start)
      && (!filters.end || date <= filters.end)
      && (!filters.min || Number(payment.amount) >= Number(filters.min))
      && (!filters.max || Number(payment.amount) <= Number(filters.max))
      && (!filters.receipt || String(payment.receipt_number ?? '').toLowerCase().includes(filters.receipt.toLowerCase()))
      && (!filters.reference || String(payment.reference ?? '').toLowerCase().includes(filters.reference.toLowerCase()))
    );
  });

  function paymentReference(payment: Payment) {
    const direct = String(payment.reference ?? '').trim();
    return direct || '—';
  }

  const totals = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10);
    const month = new Date().getMonth() + 1;
    const year = new Date().getFullYear();
    return {
      total: payments.length,
      today: payments.filter((payment) => payment.payment_date.slice(0, 10) === today).length,
      month: payments.filter((payment) => new Date(payment.payment_date).getMonth() + 1 === month && new Date(payment.payment_date).getFullYear() === year).length,
      cash: payments.filter((payment) => payment.payment_method === 'CASH').length,
      bank: payments.filter((payment) => payment.payment_method === 'BANK').length,
      mobile: payments.filter((payment) => payment.payment_method === 'MOBILE_MONEY').length,
      partial: payments.filter((payment) => payment.status === 'PARTIAL' || payment.invoice_status === 'PARTIAL').length,
      collected: payments.reduce((sum, payment) => sum + Number(payment.amount ?? 0), 0),
    };
  }, [payments]);

  async function save(form: FormData) {
    const payload = {
      invoice_id: Number(form.get('invoice_id')),
      payment_date: form.get('payment_date'),
      amount: Number(form.get('amount')),
      payment_currency: String(form.get('payment_currency') ?? 'USD'),
      amount_usd: Number(form.get('amount_usd') ?? 0),
      amount_cdf: Number(form.get('amount_cdf') ?? 0),
      exchange_rate_used: Number(form.get('exchange_rate_used') ?? 0) || undefined,
      exchange_rate_date: form.get('exchange_rate_date'),
      payment_method: String(form.get('payment_method') ?? 'CASH'),
      bank_account_id: form.get('bank_account_id') ? Number(form.get('bank_account_id')) : undefined,
      reference: form.get('reference'),
      notes: form.get('notes'),
      payer_name: form.get('payer_name'),
    };
    await api.post('/payments', payload);
    setSuccess(paymentsBranding.recordedMessage);
    setOpen(false);
    setSelectedInvoiceId(null);
    reloadPayments();
    invoices.reload();
  }

  function exportRows() {
    return filtered.map((payment) => ({
      reference_paiement: payment.receipt_number ?? `PAY-${payment.id}`,
      facture: payment.invoice_number,
      locataire: payment.tenant_name,
      appartement: payment.unit_number ?? '-',
      date: shortDate(payment.payment_date),
      montant: money(payment.amount),
      mode: paymentMethodLabel(payment.payment_method),
      reference_externe: payment.reference ?? '-',
      statut: payment.status ?? payment.invoice_status ?? '-',
    }));
  }

  const emptyFilters = { month: '', year: '', payment_method: '', tenant: '', status: '', invoice: '', start: '', end: '', min: '', max: '', receipt: '', reference: '' };
  const activeFilterCount = Object.values(filters).filter(Boolean).length + (query ? 1 : 0);
  const methodChips: Array<{ value: string; label: string; count: number }> = [
    { value: 'CASH', label: 'Espèces', count: totals.cash },
    { value: 'BANK', label: 'Banque', count: totals.bank },
    { value: 'MOBILE_MONEY', label: 'Mobile Money', count: totals.mobile },
  ];
  const changeView = (next: 'table' | 'cards') => {
    setView(next);
    try { window.localStorage.setItem('payments.view', next); } catch { /* stockage indisponible */ }
  };
  const rowActions = (payment: Payment) => (
    <div className="row-actions">
      <button type="button" className="icon-btn" title="Voir" onClick={(event) => { event.stopPropagation(); navigate(`/payments/${payment.id}`); }}><ChevronRight size={16} /></button>
      {can('payments.update') && <button type="button" className="icon-btn" title="Modifier" onClick={(event) => { event.stopPropagation(); navigate(`/payments/${payment.id}?edit=1`); }}><Pencil size={16} /></button>}
      {can('payments.delete') && <button type="button" className="icon-btn danger" title="Supprimer" onClick={(event) => { event.stopPropagation(); setDeleteTarget(payment); }}><Trash2 size={16} /></button>}
    </div>
  );

  return (
    <section className="apt2 pm2" data-view={view}>
      <PageHeader title={paymentsBranding.modulePlural} action={can('payments.create') ? <button onClick={() => { bankAccounts.reload(); setOpen(true); refreshExchangeRate(); }}><Plus size={16} />{paymentsBranding.newActionLabel}</button> : undefined} />
      <SuccessMessage message={success} />
      {paymentsError ? <div className="error-banner">{paymentsError}</div> : null}

      <div className="apt2-hero">
        <div><span>Total {paymentsBranding.modulePlural.toLowerCase()}</span><strong>{totals.total}</strong><small>{totals.partial} sur facture partielle</small></div>
        <div><span>Total encaissé</span><strong>{Number(totals.collected).toLocaleString('fr-FR', { maximumFractionDigits: 2 })}<em> USD</em></strong></div>
        <div><span>Ce mois</span><strong>{totals.month}</strong><small>paiement{totals.month > 1 ? 's' : ''} enregistré{totals.month > 1 ? 's' : ''}</small></div>
        <div><span>Aujourd'hui</span><strong>{totals.today}</strong><small>paiement{totals.today > 1 ? 's' : ''}</small></div>
        <div><span>Espèces · banque · mobile</span><strong>{totals.cash}<em> / {totals.bank} / {totals.mobile}</em></strong></div>
      </div>

      <div className="apt2-bar">
        <div className="apt2-search">
          <Search size={16} />
          <input aria-label="Rechercher" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Rechercher un paiement, une facture, un locataire…" />
          {query && <button type="button" className="apt2-clear" title="Effacer la recherche" onClick={() => setQuery('')}><X size={14} /></button>}
        </div>
        <div className="apt2-bar-actions">
          <div className="apt2-view-toggle" role="group" aria-label="Mode d'affichage">
            <button type="button" className={view === 'table' ? 'is-active' : ''} onClick={() => changeView('table')} title="Vue tableau"><Rows3 size={15} />Tableau</button>
            <button type="button" className={view === 'cards' ? 'is-active' : ''} onClick={() => changeView('cards')} title="Vue cartes"><LayoutGrid size={15} />Cartes</button>
          </div>
          <button type="button" className="secondary" onClick={() => exportXlsxWorkbook(`${paymentsBranding.modulePlural}.xlsx`, [{ name: paymentsBranding.modulePlural, rows: exportRows() }])}><FileSpreadsheet size={16} />Exporter</button>
        </div>
      </div>

      <div className="apt2-chips" role="group" aria-label="Filtrer par mode de paiement">
        <button type="button" className={!filters.payment_method ? 'is-active' : ''} onClick={() => setFilters({ ...filters, payment_method: '' })}>Tous <b>{totals.total}</b></button>
        {methodChips.map((chip) => (
          <button key={chip.value} type="button" className={`pm2-chip-${chip.value.toLowerCase()} ${filters.payment_method === chip.value ? 'is-active' : ''}`} onClick={() => setFilters({ ...filters, payment_method: filters.payment_method === chip.value ? '' : chip.value })}>
            <i />{chip.label} <b>{chip.count}</b>
          </button>
        ))}
      </div>

      <div className="apt2-filters pm2-filters" aria-label="Filtres des paiements">
        <label><span>Mois</span><input type="number" min="1" max="12" placeholder="Mois" value={filters.month} onChange={(event) => setFilters({ ...filters, month: event.target.value })} /></label>
        <label><span>Année</span><input type="number" min="2000" max="2100" placeholder="Année" value={filters.year} onChange={(event) => setFilters({ ...filters, year: event.target.value })} /></label>
        <label><span>Locataire</span>
          <select value={filters.tenant} onChange={(event) => setFilters({ ...filters, tenant: event.target.value })}>
            <option value="">Tous</option>
            {Array.from(new Set(invoices.data.map((invoice) => invoice.tenant_name).filter(Boolean))).map((tenant) => (
              <option key={tenant} value={tenant}>{tenant}</option>
            ))}
          </select>
        </label>
        <label><span>Statut</span>
          <select value={filters.status} onChange={(event) => setFilters({ ...filters, status: event.target.value })}>
            <option value="">Tous</option>
            <option value="PAID">Payée</option>
            <option value="PARTIAL">Paiement partiel</option>
            <option value="UNPAID">Non payée</option>
          </select>
        </label>
        <label><span>Facture</span><input placeholder="Facture" value={filters.invoice} onChange={(event) => setFilters({ ...filters, invoice: event.target.value })} /></label>
        <label><span>Reçu</span><input placeholder="Reçu" value={filters.receipt} onChange={(event) => setFilters({ ...filters, receipt: event.target.value })} /></label>
        <label><span>Du</span><input type="date" value={filters.start} onChange={(event) => setFilters({ ...filters, start: event.target.value })} /></label>
        <label><span>Au</span><input type="date" value={filters.end} onChange={(event) => setFilters({ ...filters, end: event.target.value })} /></label>
        <label><span>Montant min.</span><input type="number" placeholder="Montant min." value={filters.min} onChange={(event) => setFilters({ ...filters, min: event.target.value })} /></label>
        <label><span>Montant max.</span><input type="number" placeholder="Montant max." value={filters.max} onChange={(event) => setFilters({ ...filters, max: event.target.value })} /></label>
        <label><span>Référence</span><input placeholder="Référence" value={filters.reference} onChange={(event) => setFilters({ ...filters, reference: event.target.value })} /></label>
      </div>

      <div className="apt2-count">
        <span><strong>{filtered.length}</strong> paiement{filtered.length > 1 ? 's' : ''}{filtered.length !== payments.length ? ` sur ${payments.length}` : ''}</span>
        {activeFilterCount > 0 && <button type="button" className="apt2-reset" onClick={() => { setQuery(''); setFilters(emptyFilters); }}><X size={13} />Réinitialiser les filtres</button>}
      </div>

      <div className="table-wrap apt2-table pm2-table">
        <table>
          <thead>
            <tr>
              <th>Facture</th>
              <th>Locataire</th>
              <th>Appartement</th>
              <th>Date</th>
              <th className="right">Montant</th>
              <th>Mode</th>
              <th>Référence</th>
              <th>Statut</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filtered.map((payment) => {
              const status = payment.status ?? payment.invoice_status ?? 'PAID';
              return (
                <tr key={payment.id} className={`clickable-row apt2-row pm2-s-${String(status).toLowerCase()}`} onClick={() => navigate(`/payments/${payment.id}`)}>
                  <td><strong className="pm2-number">{payment.invoice_number}</strong></td>
                  <td>{payment.tenant_name}</td>
                  <td>{payment.unit_number ?? '-'}</td>
                  <td>{shortDate(payment.payment_date)}</td>
                  <td className="right"><strong>{money(payment.amount)}</strong></td>
                  <td><span className={`pm2-method pm2-m-${String(payment.payment_method).toLowerCase()}`}>{paymentMethodLabel(payment.payment_method)}</span></td>
                  <td>{paymentReference(payment)}</td>
                  <td><span className={`badge ${String(status).toLowerCase()}`}>{statusLabel(status)}</span></td>
                  <td>{rowActions(payment)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {paymentsLoading ? <EmptyState message={paymentsBranding.loadingMessage} /> : null}
        {!paymentsLoading && !paymentsError && !payments.length ? (
          <EmptyState title={paymentsBranding.emptyStateTitle} message={paymentsBranding.emptyStateDescription} />
        ) : null}
      </div>

      <div className="apt2-cards pm2-cards">
        {filtered.map((payment) => {
          const status = payment.status ?? payment.invoice_status ?? 'PAID';
          return (
            <article key={payment.id} className={`apt2-card pm2-card pm2-s-${String(status).toLowerCase()}`} onClick={() => navigate(`/payments/${payment.id}`)}>
              <header>
                <div className="apt2-unit"><strong>{money(payment.amount)}</strong><small>{shortDate(payment.payment_date)} · {payment.invoice_number}</small></div>
                <span className={`badge ${String(status).toLowerCase()}`}>{statusLabel(status)}</span>
              </header>
              <div className="apt2-card-tenant"><strong>{payment.tenant_name || '—'}</strong><small>{payment.unit_number ? `Appartement ${payment.unit_number}` : '—'}</small></div>
              <footer>
                <span className="apt2-card-end"><span className={`pm2-method pm2-m-${String(payment.payment_method).toLowerCase()}`}>{paymentMethodLabel(payment.payment_method)}</span>{paymentReference(payment) !== '—' && <span className="apt2-muted">{paymentReference(payment)}</span>}</span>
                <span className="apt2-actions" onClick={(event) => event.stopPropagation()}>{rowActions(payment)}</span>
              </footer>
            </article>
          );
        })}
        {!filtered.length && !paymentsLoading && payments.length > 0 && <div className="apt2-cards-empty"><EmptyState /></div>}
      </div>

      {open && (
        <PaymentModal
          invoices={invoiceOptions}
          bankAccounts={bankAccounts.data}
          selectedInvoice={selectedInvoice}
          selectedInvoiceId={selectedInvoiceId}
          exchangeRate={exchangeRate}
          paymentsBranding={paymentsBranding}
          onSelectInvoice={setSelectedInvoiceId}
          onClose={() => {
            setOpen(false);
            setSelectedInvoiceId(null);
          }}
          onSubmit={save}
        />
      )}
      {deleteTarget ? (
        <PaymentDeleteModal
          payment={deleteTarget}
          confirmLabel={`Mettre ${paymentsBranding.moduleSingular.toLowerCase()} dans la corbeille`}
          onClose={() => setDeleteTarget(null)}
          onConfirm={async (reason) => {
            await cancelPayment(deleteTarget.id, reason);
            setDeleteTarget(null);
          }}
        />
      ) : null}
    </section>
  );

  async function cancelPayment(paymentId: number, reason: string) {
    await api.delete(`/payments/${paymentId}`, { data: { reason } });
    reloadPayments();
    invoices.reload();
    setSuccess('Paiement déplacé dans la corbeille.');
  }
}

function PaymentDeleteModal({
  payment,
  confirmLabel,
  onClose,
  onConfirm,
}: {
  payment: Payment;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: (reason: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setError('Le motif de suppression est obligatoire.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await onConfirm(trimmedReason);
    } catch (nextError) {
      setError(apiErrorMessage(nextError, 'Impossible de supprimer ce paiement.'));
      setSubmitting(false);
      return;
    }
    setSubmitting(false);
  }

  return (
    <Modal title={confirmLabel} onClose={onClose}>
      <div className="modal-section">
        <h3>Impact</h3>
        <p>Cette opération placera le paiement et les écritures de caisse liées dans la corbeille, puis recalculera le statut de la facture.</p>
        <div className="mini-stats">
          <div className="mini-stat"><span>Facture</span><strong>{payment.invoice_number}</strong></div>
          <div className="mini-stat"><span>Date</span><strong>{shortDate(payment.payment_date)}</strong></div>
          <div className="mini-stat"><span>Montant</span><strong>{money(payment.amount)}</strong></div>
          <div className="mini-stat"><span>Mode</span><strong>{paymentMethodLabel(payment.payment_method)}</strong></div>
        </div>
        <label className="form-field-full">
          Motif de suppression *
          <textarea rows={3} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Ex. paiement saisi en double" />
        </label>
        {error ? <div className="error-message">{error}</div> : null}
      </div>
      <div className="modal-footer-sticky">
        <button type="button" className="secondary" onClick={onClose} disabled={submitting}>Annuler</button>
        <button type="button" className="danger" onClick={() => void submit()} disabled={submitting}>
          {submitting ? 'Suppression...' : 'Mettre dans la corbeille'}
        </button>
      </div>
    </Modal>
  );
}

function PaymentModal({
  invoices,
  bankAccounts,
  selectedInvoice,
  selectedInvoiceId,
  exchangeRate,
  paymentsBranding,
  onSelectInvoice,
  onClose,
  onSubmit,
}: {
  invoices: Invoice[];
  bankAccounts: BankAccount[];
  selectedInvoice: Invoice | null;
  selectedInvoiceId: number | null;
  exchangeRate: ExchangeRate | null;
  paymentsBranding: { newActionLabel: string };
  onSelectInvoice: (value: number | null) => void;
  onClose: () => void;
  onSubmit: (form: FormData) => Promise<void>;
}) {
  const remaining = Number(selectedInvoice?.remaining_amount ?? 0);
  const [paymentCurrency, setPaymentCurrency] = useState<'USD' | 'CDF' | 'MIXED'>('USD');
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'BANK' | 'MOBILE_MONEY'>('CASH');
  const [bankAccountId, setBankAccountId] = useState('');
  const [usdAmount, setUsdAmount] = useState<string>(remaining ? String(remaining) : '');
  const [cdfAmount, setCdfAmount] = useState<string>('');
  const [rateInput, setRateInput] = useState<string>(exchangeRate?.rate ? String(exchangeRate.rate) : '');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const rate = Number(rateInput || exchangeRate?.rate || 0);
  const compatibleBankAccounts = useMemo(
    () => (paymentCurrency === 'MIXED' ? [] : bankAccounts.filter((account) => account.status === 'ACTIVE' && account.currency === paymentCurrency)),
    [bankAccounts, paymentCurrency],
  );
  const cdfEquivalentUsd = paymentCurrency === 'USD' || rate <= 0 ? 0 : Number((Number(cdfAmount || 0) / rate).toFixed(2));
  const totalEquivalentUsd = Number(
    (
      paymentCurrency === 'USD'
        ? Number(usdAmount || 0)
        : paymentCurrency === 'CDF'
          ? cdfEquivalentUsd
          : Number(usdAmount || 0) + cdfEquivalentUsd
    ).toFixed(2),
  );
  const validationError = paymentValidationError({
    selectedInvoice,
    paymentCurrency,
    paymentMethod,
    bankAccountId,
    compatibleBankAccounts,
    usdAmount,
    cdfAmount,
    rate,
    totalEquivalentUsd,
    remaining,
  });

  useEffect(() => {
    setError('');
    if (!selectedInvoice) {
      setUsdAmount('');
      setCdfAmount('');
      return;
    }
    if (paymentCurrency === 'USD') {
      setUsdAmount(remaining ? remaining.toFixed(2) : '');
      setCdfAmount('');
      return;
    }
    if (paymentCurrency === 'CDF') {
      setUsdAmount('0');
      setCdfAmount(rate > 0 && remaining > 0 ? String(Math.round(remaining * rate)) : '');
      return;
    }
    setUsdAmount(remaining ? remaining.toFixed(2) : '');
    setCdfAmount('');
  }, [selectedInvoice?.id, paymentCurrency, remaining]);

  useEffect(() => {
    setRateInput(exchangeRate?.rate ? String(exchangeRate.rate) : '');
  }, [exchangeRate?.rate]);

  useEffect(() => {
    if (paymentCurrency === 'MIXED' && paymentMethod === 'BANK') {
      setPaymentMethod('CASH');
      setBankAccountId('');
    }
  }, [paymentCurrency, paymentMethod]);

  useEffect(() => {
    if (paymentMethod !== 'BANK') {
      setBankAccountId('');
      return;
    }
    if (paymentCurrency === 'MIXED') {
      setBankAccountId('');
      return;
    }
    if (bankAccountId && !compatibleBankAccounts.some((account) => String(account.id) === bankAccountId)) {
      setBankAccountId('');
    }
  }, [bankAccountId, compatibleBankAccounts, paymentCurrency, paymentMethod]);

  useEffect(() => {
    if (!selectedInvoice || paymentCurrency !== 'CDF') return;
    setCdfAmount(rate > 0 && remaining > 0 ? String(Math.round(remaining * rate)) : '');
  }, [rate, paymentCurrency, remaining, selectedInvoice]);

  const contextPlaceholder = 'Sélectionnez d’abord une facture';
  const contextFallback = 'Non renseigné';
  const invoiceTenantLabel = (invoice: Invoice) => invoice.tenant_name || contextFallback;
  const tenantDisplay = selectedInvoice ? invoiceTenantLabel(selectedInvoice) : contextPlaceholder;
  const buildingDisplay = selectedInvoice ? selectedInvoice.building_name || contextFallback : contextPlaceholder;
  const unitDisplay = selectedInvoice ? selectedInvoice.unit_number || contextFallback : contextPlaceholder;
  const leaseDisplay = !selectedInvoice
    ? contextPlaceholder
    : selectedInvoice.lease_id
      ? formatLeaseReference(selectedInvoice.lease_number, selectedInvoice.lease_id)
      : contextFallback;

  return (
    <Modal title={paymentsBranding.newActionLabel} onClose={onClose}>
      <form
        className="pm2-form"
        onSubmit={async (event) => {
          event.preventDefault();
          const nextError = paymentValidationError({
            selectedInvoice,
            paymentCurrency,
            paymentMethod,
            bankAccountId,
            compatibleBankAccounts,
            usdAmount,
            cdfAmount,
            rate,
            totalEquivalentUsd,
            remaining,
          });
          if (nextError) {
            setError(nextError);
            return;
          }
          setSubmitting(true);
          setError('');
          try {
            await onSubmit(new FormData(event.currentTarget));
          } catch (nextError) {
            setError(apiErrorMessage(nextError, 'Impossible d enregistrer le paiement.'));
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <section className="iv2-step">
          <h4><b>1</b>Facture à encaisser</h4>
          <div className="iv2-grid">
            <label className="iv2-full">
              Facture
              <select
                name="invoice_id"
                required
                value={selectedInvoiceId ?? ''}
                onChange={(event) => onSelectInvoice(event.target.value ? Number(event.target.value) : null)}
              >
                <option value="">Sélectionnez d’abord une facture</option>
                {invoices.map((invoice) => (
                  <option key={invoice.id} value={invoice.id}>
                    {invoice.invoice_number} — {invoiceTenantLabel(invoice)} — {invoice.unit_number ?? contextFallback} — {money(invoice.remaining_amount)} USD
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="iv2-grid iv2-grid-4">
            <label>
              Locataire
              <input value={tenantDisplay} readOnly className="locked-field" />
            </label>
            <label>
              Immeuble
              <input value={buildingDisplay} readOnly className="locked-field" />
            </label>
            <label>
              Appartement / Unité
              <input value={unitDisplay} readOnly className="locked-field" />
            </label>
            <label>
              Bail
              <input value={leaseDisplay} readOnly className="locked-field" />
            </label>
          </div>
          {selectedInvoice && (
            <div className="pm2-invoice-tiles">
              <div><span>Facture</span><strong>{selectedInvoice.invoice_number}</strong></div>
              <div><span>Montant facture</span><strong>{money(selectedInvoice.total)}</strong></div>
              <div><span>Déjà payé</span><strong>{money(selectedInvoice.paid_amount ?? Math.max(0, Number(selectedInvoice.total) - Number(selectedInvoice.remaining_amount)))}</strong></div>
              <div className="pm2-tile-due"><span>Reste dû</span><strong>{money(remaining)}</strong></div>
            </div>
          )}
        </section>

        <section className="iv2-step">
          <h4><b>2</b>Paiement</h4>
          <div className="iv2-grid iv2-grid-4">
            <label>
              Mode de règlement
              <select
                value={paymentCurrency}
                onChange={(event) => {
                  const next = event.target.value as 'USD' | 'CDF' | 'MIXED';
                  setPaymentCurrency(next);
                  if (next === 'USD') {
                    setUsdAmount(remaining ? String(remaining) : '');
                    setCdfAmount('');
                  }
                  if (next === 'CDF') {
                    setUsdAmount('0');
                    setCdfAmount(rate > 0 && remaining > 0 ? String(Math.round(remaining * rate)) : '');
                  }
                  if (next === 'MIXED') {
                    setUsdAmount(remaining ? String(remaining) : '');
                    setCdfAmount('');
                  }
                }}
              >
                <option value="USD">USD uniquement</option>
                <option value="CDF">CDF uniquement</option>
                <option value="MIXED">Mixte USD + CDF</option>
              </select>
            </label>
            <label>Reste dû<input value={selectedInvoice ? money(remaining) : contextPlaceholder} readOnly className="locked-field" /></label>
            <label>Date<input name="payment_date" type="date" required defaultValue={new Date().toISOString().slice(0, 10)} /></label>
            <label>Mode de paiement
              <select name="payment_method" value={paymentMethod} onChange={(event) => setPaymentMethod(event.target.value as 'CASH' | 'BANK' | 'MOBILE_MONEY')}>
                <option value="CASH">Espèces</option>
                <option value="BANK" disabled={paymentCurrency === 'MIXED' || !compatibleBankAccounts.length}>Banque</option>
                <option value="MOBILE_MONEY">Mobile Money</option>
              </select>
            </label>
            <label>Montant USD<input name="amount_usd" type="number" step="0.01" min="0" value={paymentCurrency === 'CDF' ? '0' : usdAmount} onChange={(event) => setUsdAmount(event.target.value)} disabled={paymentCurrency === 'CDF'} /></label>
            <label>Montant CDF<input name="amount_cdf" type="number" step="1" min="0" value={paymentCurrency === 'USD' ? '' : cdfAmount} onChange={(event) => setCdfAmount(event.target.value)} disabled={paymentCurrency === 'USD'} /></label>
            <label>Taux appliqué<input name="exchange_rate_used" type="number" step="0.000001" min="0" value={rateInput} onChange={(event) => setRateInput(event.target.value)} className={paymentCurrency === 'USD' ? 'locked-field' : ''} readOnly={paymentCurrency === 'USD'} /></label>
            <label>Équivalent USD du CDF<input value={cdfEquivalentUsd.toFixed(2)} readOnly className="locked-field" /></label>
            <label>Total équivalent USD<input name="amount" type="number" value={totalEquivalentUsd || usdAmount || cdfEquivalentUsd || ''} readOnly className="locked-field" /></label>
            {paymentMethod === 'BANK' ? (
              <label className="iv2-span-2">
                Compte bancaire de destination *
                <select
                  name="bank_account_id"
                  value={bankAccountId}
                  onChange={(event) => setBankAccountId(event.target.value)}
                  required
                  disabled={!compatibleBankAccounts.length}
                >
                  <option value="">{compatibleBankAccounts.length ? 'Sélectionner un compte bancaire' : 'Aucun compte bancaire compatible'}</option>
                  {compatibleBankAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.bank_name} - {account.account_name}
                    </option>
                  ))}
                </select>
                {compatibleBankAccounts.length === 0 && <small role="alert">Aucun compte bancaire actif en {paymentCurrency} disponible. Vérifiez la configuration des comptes bancaires.</small>}
              </label>
            ) : null}
            <label className={paymentMethod === 'BANK' ? 'iv2-span-2' : 'iv2-span-3'}>Référence<input name="reference" placeholder="Référence" /></label>
            <input type="hidden" name="payment_currency" value={paymentCurrency} />
            <input type="hidden" name="exchange_rate_date" value={exchangeRate?.effectiveDate ?? new Date().toISOString().slice(0, 10)} />
          </div>
          <div className="iv2-total pm2-total">
            <div><span>USD reçu</span><strong>{Number(usdAmount || 0).toFixed(2)}</strong></div>
            <div><span>CDF reçu</span><strong>{Number(cdfAmount || 0).toLocaleString('fr-FR')}</strong></div>
            <div><span>Taux</span><strong>{rate ? `1 USD = ${rate.toLocaleString('fr-FR')} CDF` : 'Non disponible'}</strong></div>
            <div className="iv2-total-main"><span>Total encaissé</span><strong>{totalEquivalentUsd.toFixed(2)} USD</strong></div>
            <div><span>Reste après paiement</span><strong>{Math.max(remaining - totalEquivalentUsd, 0).toFixed(2)} USD</strong></div>
          </div>
          {(error || validationError) ? <div className="error-message">{error || validationError}</div> : null}
        </section>

        <section className="iv2-step">
          <h4><b>3</b>Informations complémentaires</h4>
          <div className="iv2-grid iv2-grid-4">
            <label>Banque émettrice / payeur<input name="payer_name" placeholder="Banque émettrice / payeur (facultatif)" /></label>
            <label>Numéro transaction<input name="transaction_number" placeholder="Numéro transaction" /></label>
            <label>Chèque<input name="check_number" placeholder="Chèque" /></label>
            <label>Observations<textarea name="notes" rows={2} placeholder="Observations" /></label>
          </div>
        </section>

        <button type="submit" disabled={submitting || Boolean(validationError)}>
          {submitting ? 'Enregistrement...' : 'Enregistrer'}
        </button>
      </form>
    </Modal>
  );
}

function paymentValidationError({
  selectedInvoice,
  paymentCurrency,
  paymentMethod,
  bankAccountId,
  compatibleBankAccounts,
  usdAmount,
  cdfAmount,
  rate,
  totalEquivalentUsd,
  remaining,
}: {
  selectedInvoice: Invoice | null;
  paymentCurrency: 'USD' | 'CDF' | 'MIXED';
  paymentMethod: 'CASH' | 'BANK' | 'MOBILE_MONEY';
  bankAccountId: string;
  compatibleBankAccounts: BankAccount[];
  usdAmount: string;
  cdfAmount: string;
  rate: number;
  totalEquivalentUsd: number;
  remaining: number;
}) {
  const amountUsd = Number(usdAmount || 0);
  const amountCdf = Number(cdfAmount || 0);
  if (!selectedInvoice?.id) return 'Selectionnez une facture.';
  if (!Number.isFinite(amountUsd) || amountUsd < 0 || !Number.isFinite(amountCdf) || amountCdf < 0 || !Number.isFinite(totalEquivalentUsd)) return 'Montant invalide.';
  if (amountUsd <= 0 && amountCdf <= 0) return 'Le paiement doit contenir au moins un montant USD ou CDF.';
  if (paymentMethod === 'BANK' && paymentCurrency === 'MIXED') return 'Les paiements bancaires ne sont pas compatibles avec un paiement mixte.';
  if (paymentMethod === 'BANK' && !compatibleBankAccounts.length) return 'Aucun compte bancaire actif compatible n\'est disponible pour cette devise.';
  if (paymentMethod === 'BANK' && !bankAccountId) return 'Un compte bancaire actif compatible est requis pour un paiement par banque.';
  if (paymentMethod === 'BANK' && !compatibleBankAccounts.some((account) => String(account.id) === bankAccountId)) return 'Le compte bancaire sélectionné est invalide ou incompatible avec la devise choisie.';
  if ((paymentCurrency === 'CDF' || paymentCurrency === 'MIXED' || amountCdf > 0) && rate <= 0) return 'Aucun taux de change disponible pour un paiement CDF.';
  if (totalEquivalentUsd > remaining + 0.01) return `Le montant dépasse le restant dû (${money(remaining)} USD).`;
  return '';
}

function apiErrorMessage(error: unknown, fallback: string) {
  const responseMessage = (error as { response?: { data?: { message?: string | string[] } } })?.response?.data?.message;
  if (Array.isArray(responseMessage)) return responseMessage.join(' ');
  return responseMessage || (error instanceof Error ? error.message : fallback);
}

function statusLabel(value: string) {
  return ({ PAID: 'Payée', PARTIAL: 'Paiement partiel', UNPAID: 'Non payée', OVERDUE: 'En retard', DRAFT: 'Brouillon', CANCELLED: 'Annulée' } as Record<string, string>)[value] ?? value;
}
