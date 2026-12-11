import { ArrowLeft, Building2, Download, FileSpreadsheet, Info, Printer, Receipt, RefreshCcw, ScrollText, ShieldCheck, Upload } from 'lucide-react';
import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { api, exportCsv, exportXlsxWorkbook, money, shortDate, statusLabel } from '../api';
import { EmptyState, Modal, PageHeader, StatusBadge, SuccessMessage } from '../components';
import { useApiList } from '../hooks';
import { useAuth } from '../core/auth/AuthContext';
import { billingFrequencyLabel } from '../utils/billing-frequency';
import { formatLeaseReference } from '../utils/lease-reference';

type Lease = Record<string, any>;

type LeaseContractGeneration = {
  id: number;
  lease_id?: number;
  template_version?: number;
  template_code?: string;
  template_hash?: string;
  generated_content?: string;
  generated_html?: string;
  docx_file_name?: string;
  docx_file_url?: string;
  docx_storage_path?: string;
  docx_file_hash?: string;
  docx_mime_type?: string;
  pdf_file_name?: string;
  pdf_file_url?: string;
  signed_contract_file_name?: string;
  signed_contract_file_url?: string;
  generated_at?: string;
  printed_at?: string;
  signed_at?: string;
  status?: string;
};

type LeaseDetailData = Lease & {
  guarantee?: { amount: number; paid_amount: number; status: string; payment_date?: string };
  guarantee_payments?: Array<{ id: number; payment_date: string; amount: number; payment_method: string; reference?: string; receipt_number?: string; cash_movement_id?: number; guarantee_cash_movement_id?: number; amount_usd?: number; amount_cdf?: number; total_equivalent_usd?: number }>;
  tenant_credit_summary?: {
    total_usd: number;
    total_cdf: number;
    used_usd?: number;
    used_cdf?: number;
    history_count?: number;
    credits: Array<{ id: number; source_payment_id: number; receipt_number?: string; currency: string; remaining_amount: number }>;
  };
  documents: Array<{ id: number; document_type: string; file_name: string; file_url?: string; uploaded_at?: string }>;
  history: Lease[];
  latest_contract?: LeaseContractGeneration | null;
  active_contract_template_version?: number | null;
};

type ExchangeRate = {
  rate: number;
  effectiveDate?: string;
};

type BankAccount = {
  id: number;
  bank_name: string;
  account_name: string;
  currency: 'USD' | 'CDF';
  status: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
};

export function LeaseDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { can } = useAuth();
  const [lease, setLease] = useState<LeaseDetailData | null>(null);
  const bankAccounts = useApiList<BankAccount>('/bank-accounts');
  const [success, setSuccess] = useState('');
  const [error, setError] = useState('');
  const [previewOpen, setPreviewOpen] = useState(false);
  const [tab, setTab] = useState<'overview' | 'guarantee' | 'contract' | 'documents' | 'history'>('overview');
  const [loading, setLoading] = useState(true);
  const [contractBusy, setContractBusy] = useState(false);
  const [guaranteePaymentOpen, setGuaranteePaymentOpen] = useState(false);
  const [guaranteePaymentCurrency, setGuaranteePaymentCurrency] = useState<'USD' | 'CDF' | 'MIXED'>('USD');
  const [guaranteePaymentDate, setGuaranteePaymentDate] = useState(todayDate());
  const [guaranteePaymentUsdAmount, setGuaranteePaymentUsdAmount] = useState('');
  const [guaranteePaymentUsdMethod, setGuaranteePaymentUsdMethod] = useState('CASH');
  const [guaranteePaymentUsdReference, setGuaranteePaymentUsdReference] = useState('');
  const [guaranteePaymentCdfAmount, setGuaranteePaymentCdfAmount] = useState('');
  const [guaranteePaymentRate, setGuaranteePaymentRate] = useState('');
  const [guaranteePaymentCdfMethod, setGuaranteePaymentCdfMethod] = useState('CASH');
  const [guaranteePaymentCdfReference, setGuaranteePaymentCdfReference] = useState('');
  const [guaranteePaymentNotes, setGuaranteePaymentNotes] = useState('');
  const [guaranteePaymentBankAccountId, setGuaranteePaymentBankAccountId] = useState('');
  const [guaranteePaymentBusy, setGuaranteePaymentBusy] = useState(false);
  const [guaranteeRefundOpen, setGuaranteeRefundOpen] = useState(false);
  const [guaranteeRefundCurrency, setGuaranteeRefundCurrency] = useState<'USD' | 'CDF'>('USD');
  const [guaranteeRefundDate, setGuaranteeRefundDate] = useState(todayDate());
  const [guaranteeRefundAmount, setGuaranteeRefundAmount] = useState('');
  const [guaranteeRefundMethod, setGuaranteeRefundMethod] = useState('CASH');
  const [guaranteeRefundReference, setGuaranteeRefundReference] = useState('');
  const [guaranteeRefundNotes, setGuaranteeRefundNotes] = useState('');
  const [guaranteeRefundRate, setGuaranteeRefundRate] = useState('');
  const [guaranteeRefundBankAccountId, setGuaranteeRefundBankAccountId] = useState('');
  const [guaranteeRefundBusy, setGuaranteeRefundBusy] = useState(false);
  const [exchangeRate, setExchangeRate] = useState<ExchangeRate | null>(null);
  const [autoPreviewHandled, setAutoPreviewHandled] = useState(false);
  const [signedFileName, setSignedFileName] = useState('');
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState('');
  const [pdfPreviewBlob, setPdfPreviewBlob] = useState<Blob | null>(null);
  const [pdfPreviewFileName, setPdfPreviewFileName] = useState('');
  const [pdfPreviewCacheKey, setPdfPreviewCacheKey] = useState('');
  const pdfPreviewUrlRef = useRef('');

  const previewRequested = useMemo(() => new URLSearchParams(location.search).get('previewContract') === '1', [location.search]);
  const detailScope = useMemo(() => new URLSearchParams(location.search).get('scope'), [location.search]);
  const isReadOnlyLifecycleView = detailScope === 'trash' || detailScope === 'archive';
  const activeTemplateVersion = Number(lease?.active_contract_template_version ?? 0);
  const currentContractVersion = Number(lease?.latest_contract?.template_version ?? 0);
  const contractVersionOutdated = Boolean(lease?.latest_contract && activeTemplateVersion > 0 && currentContractVersion < activeTemplateVersion);
  const canManageLeaseContract = can('documents.upload') && !isReadOnlyLifecycleView;
  const canReadLeaseContract = can('documents.read');
  const hasGeneratedDocx = Boolean(lease?.latest_contract?.docx_file_name);
  const hasGeneratedPdf = Boolean(lease?.latest_contract?.pdf_file_name);
  const guaranteeRequired = Number(lease?.guarantee?.amount ?? lease?.rental_guarantee_amount ?? 0);
  const guaranteePaid = Number(lease?.guarantee?.paid_amount ?? lease?.rental_guarantee_paid ?? 0);
  const guaranteeRemaining = Math.max(guaranteeRequired - guaranteePaid, 0);
  const guaranteePayments = lease?.guarantee_payments ?? [];
  const hasGuaranteeReceipts = guaranteePayments.length > 0;
  const guaranteeDisplayStatus = guaranteeStatusFromAmounts(guaranteeRequired, guaranteePaid);
  const hasHistoricalPaidGuaranteeWithoutReceipt = !hasGuaranteeReceipts && guaranteeRequired > 0 && (guaranteePaid + 0.01 >= guaranteeRequired || guaranteeDisplayStatus === 'PAID');
  const tenantCreditSummary = lease?.tenant_credit_summary;
  const hasTenantCredits =
    Number(tenantCreditSummary?.total_usd ?? 0) > 0
    || Number(tenantCreditSummary?.total_cdf ?? 0) > 0
    || Number(tenantCreditSummary?.used_usd ?? 0) > 0
    || Number(tenantCreditSummary?.used_cdf ?? 0) > 0;
  const canPayGuarantee = Boolean(lease && can('payments.create') && !isReadOnlyLifecycleView && guaranteeRequired > 0 && guaranteeRemaining > 0 && ['DRAFT', 'ACTIVE'].includes(String(lease.status ?? '').toUpperCase()));
  const guaranteeRate = Number(guaranteePaymentRate || exchangeRate?.rate || 0);
  const guaranteeCdfEquivalentUsd = guaranteePaymentCurrency === 'USD' || guaranteeRate <= 0 ? 0 : Number((Number(guaranteePaymentCdfAmount || 0) / guaranteeRate).toFixed(2));
  const guaranteeTotalEquivalentUsd = Number(
    (
      guaranteePaymentCurrency === 'USD'
        ? Number(guaranteePaymentUsdAmount || 0)
        : guaranteePaymentCurrency === 'CDF'
          ? guaranteeCdfEquivalentUsd
          : Number(guaranteePaymentUsdAmount || 0) + guaranteeCdfEquivalentUsd
    ).toFixed(2),
  );
  const guaranteePaymentMethod = guaranteePaymentCurrency === 'USD'
    ? guaranteePaymentUsdMethod
    : guaranteePaymentCurrency === 'CDF'
      ? guaranteePaymentCdfMethod
      : '';
  const guaranteePaymentBankCurrency = guaranteePaymentCurrency === 'CDF' ? 'CDF' : 'USD';
  const guaranteeBankAccounts = useMemo(
    () => bankAccounts.data.filter((account) => account.status === 'ACTIVE' && account.currency === guaranteePaymentBankCurrency),
    [bankAccounts.data, guaranteePaymentBankCurrency],
  );
  const guaranteeBankPaymentSelected = guaranteePaymentCurrency !== 'MIXED' && guaranteePaymentMethod === 'BANK';
  const guaranteePaymentValidation = guaranteePaymentValidationError({
    paymentCurrency: guaranteePaymentCurrency,
    usdAmount: guaranteePaymentUsdAmount,
    cdfAmount: guaranteePaymentCdfAmount,
    rate: guaranteeRate,
    totalEquivalentUsd: guaranteeTotalEquivalentUsd,
    remaining: guaranteeRemaining,
    bankAccountId: guaranteePaymentBankAccountId,
    bankAccountRequired: guaranteeBankPaymentSelected,
    bankAccountAvailable: bankAccounts.loading || guaranteeBankAccounts.length > 0,
  });
  const guaranteeRefundRateValue = Number(guaranteeRefundRate || exchangeRate?.rate || 0);
  const guaranteeRefundEquivalentUsd = guaranteeRefundCurrency === 'USD' || guaranteeRefundRateValue <= 0
    ? Number(guaranteeRefundAmount || 0)
    : Number((Number(guaranteeRefundAmount || 0) / guaranteeRefundRateValue).toFixed(2));
  const guaranteeRefundBankAccounts = useMemo(
    () => bankAccounts.data.filter((account) => account.status === 'ACTIVE' && account.currency === guaranteeRefundCurrency),
    [bankAccounts.data, guaranteeRefundCurrency],
  );
  const guaranteeRefundBankPaymentSelected = guaranteeRefundMethod === 'BANK';
  const guaranteeRefundValidation = guaranteeRefundValidationError({
    amount: guaranteeRefundAmount,
    currency: guaranteeRefundCurrency,
    rate: guaranteeRefundRateValue,
    equivalentUsd: guaranteeRefundEquivalentUsd,
    refundable: guaranteePaid,
    bankAccountId: guaranteeRefundBankAccountId,
    bankAccountRequired: guaranteeRefundBankPaymentSelected,
    bankAccountAvailable: bankAccounts.loading || guaranteeRefundBankAccounts.length > 0,
  });

  async function load() {
    if (!id) return;
    setLoading(true);
    try {
      const response = await api.get<LeaseDetailData>(`/leases/${id}`, {
        params: detailScope ? { scope: detailScope } : undefined,
      });
      setLease(response.data);
      setSignedFileName(response.data.latest_contract?.signed_contract_file_name ?? response.data.signed_contract_file_name ?? '');
      setError('');
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage;
      setError(message || 'Impossible de charger le bail.');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!previewOpen || !lease?.latest_contract?.id || !hasGeneratedPdf) {
      clearPdfPreview();
      return;
    }
    let cancelled = false;
    setError('');
    setPdfPreviewUrl('');
    setPdfPreviewBlob(null);
    const previewCacheKey = leaseContractCacheKey(lease.id, lease.latest_contract.id);
    api.get(`/leases/${lease.id}/contracts/${lease.latest_contract.id}/download?disposition=inline`, { responseType: 'arraybuffer' })
      .then(async (response) => {
        if (cancelled) return;
        const blob = await pdfBlobFromResponse(response);
        if (cancelled) return;
        const nextUrl = window.URL.createObjectURL(blob);
        if (pdfPreviewUrlRef.current) window.URL.revokeObjectURL(pdfPreviewUrlRef.current);
        pdfPreviewUrlRef.current = nextUrl;
        setPdfPreviewBlob(blob);
        setPdfPreviewFileName(contentDispositionFileName(response) || leasePdfDownloadName(lease));
        setPdfPreviewCacheKey(previewCacheKey);
        setPdfPreviewUrl(nextUrl);
      })
      .catch((err: any) => {
        const responseMessage = err?.response?.data?.message;
        const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage;
        setError(message || formatPdfPreviewError(err));
      });
    return () => {
      cancelled = true;
    };
  }, [previewOpen, lease?.id, lease?.latest_contract?.id, lease?.latest_contract?.pdf_file_name, hasGeneratedPdf]);

  useEffect(() => {
    clearPdfPreview();
  }, [lease?.id, lease?.latest_contract?.id]);

  useEffect(() => () => clearPdfPreview(false), []);

  function clearPdfPreview(updateState = true) {
    if (pdfPreviewUrlRef.current) {
      window.URL.revokeObjectURL(pdfPreviewUrlRef.current);
      pdfPreviewUrlRef.current = '';
    }
    if (!updateState) return;
    setPdfPreviewUrl('');
    setPdfPreviewBlob(null);
    setPdfPreviewFileName('');
    setPdfPreviewCacheKey('');
  }

  async function loadLatestDocx() {
    if (!id) return null;
    const response = await api.get<LeaseContractGeneration | null>(`/leases/${id}/contracts/latest-docx`);
    const latestDocx = response.data;
    setLease((current) => {
      if (!current) return current;
      const shouldMerge = Boolean(current.latest_contract && latestDocx && current.latest_contract.id === latestDocx.id);
      const nextLatestContract: LeaseContractGeneration | null = shouldMerge && current.latest_contract && latestDocx
        ? { ...current.latest_contract, ...latestDocx }
        : (latestDocx ?? null);
      return {
        ...current,
        latest_contract: nextLatestContract,
      };
    });
    return latestDocx;
  }

  useEffect(() => {
    void load();
  }, [id, detailScope]);

  useEffect(() => {
    api.get<ExchangeRate | null>('/settings/exchange-rate')
      .then((response) => setExchangeRate(response.data ?? null))
      .catch(() => setExchangeRate(null));
  }, []);

  useEffect(() => {
    if (!previewRequested || autoPreviewHandled || !lease) return;
    setAutoPreviewHandled(true);
    if (lease.latest_contract && !contractVersionOutdated) {
      setPreviewOpen(true);
      return;
    }
    void generateContract(true);
  }, [previewRequested, autoPreviewHandled, lease?.id, lease?.latest_contract?.id, contractVersionOutdated]);

  async function invoice() {
    if (!lease) return;
    const response = await api.post(`/leases/${lease.id}/invoice`);
    setSuccess(`Facture ${response.data.invoice_number} creee depuis le bail.`);
  }

  function openGuaranteePayment() {
    const currentRate = exchangeRate?.rate ? String(exchangeRate.rate) : '';
    setGuaranteePaymentCurrency('USD');
    setGuaranteePaymentDate(todayDate());
    setGuaranteePaymentUsdAmount(guaranteeRemaining.toFixed(2));
    setGuaranteePaymentUsdMethod('CASH');
    setGuaranteePaymentUsdReference('');
    setGuaranteePaymentCdfAmount('');
    setGuaranteePaymentRate(currentRate);
    setGuaranteePaymentCdfMethod('CASH');
    setGuaranteePaymentCdfReference('');
    setGuaranteePaymentNotes('');
    setGuaranteePaymentBankAccountId('');
    setGuaranteePaymentOpen(true);
    setError('');
  }

  async function payGuarantee() {
    if (!lease) return;
    if (guaranteePaymentValidation) {
      setError(guaranteePaymentValidation);
      return;
    }
    const amountUsd = guaranteePaymentCurrency === 'CDF' ? 0 : Number(guaranteePaymentUsdAmount || 0);
    const amountCdf = guaranteePaymentCurrency === 'USD' ? 0 : Number(guaranteePaymentCdfAmount || 0);
    const reference = guaranteePaymentReference(guaranteePaymentUsdReference, guaranteePaymentCdfReference);
    const bankAccountRequired = guaranteeBankPaymentSelected;
    setGuaranteePaymentBusy(true);
    setError('');
    try {
      const response = await api.post(`/leases/${lease.id}/guarantee/pay`, {
        payment_date: guaranteePaymentDate,
        amount: guaranteeTotalEquivalentUsd,
        payment_currency: guaranteePaymentCurrency,
        amount_usd: amountUsd,
        amount_cdf: amountCdf,
        exchange_rate_used: guaranteeRate || undefined,
        exchange_rate_date: exchangeRate?.effectiveDate ?? todayDate(),
        payment_method: amountUsd > 0 ? guaranteePaymentUsdMethod : guaranteePaymentCdfMethod,
        payment_method_usd: guaranteePaymentUsdMethod,
        payment_method_cdf: guaranteePaymentCdfMethod,
        bank_account_id: bankAccountRequired ? Number(guaranteePaymentBankAccountId) : undefined,
        reference: reference || undefined,
        reference_usd: guaranteePaymentUsdReference.trim() || undefined,
        reference_cdf: guaranteePaymentCdfReference.trim() || undefined,
        notes: guaranteePaymentNotes.trim() || undefined,
      });
      setGuaranteePaymentOpen(false);
      setSuccess(response.data?.receipt_number ? `Paiement de garantie enregistre. Recu ${response.data.receipt_number}.` : 'Paiement de garantie enregistre.');
      await load();
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage;
      setError(message || 'Impossible d enregistrer le paiement de garantie.');
    } finally {
      setGuaranteePaymentBusy(false);
    }
  }

  function openGuaranteeRefund() {
    const currentRate = exchangeRate?.rate ? String(exchangeRate.rate) : '';
    setGuaranteeRefundCurrency('USD');
    setGuaranteeRefundDate(todayDate());
    setGuaranteeRefundAmount(guaranteePaid.toFixed(2));
    setGuaranteeRefundMethod('CASH');
    setGuaranteeRefundReference('');
    setGuaranteeRefundNotes('');
    setGuaranteeRefundRate(currentRate);
    setGuaranteeRefundBankAccountId('');
    setGuaranteeRefundOpen(true);
    setError('');
  }

  async function refundGuarantee() {
    if (!lease) return;
    if (guaranteeRefundValidation) {
      setError(guaranteeRefundValidation);
      return;
    }
    const amount = Number(guaranteeRefundAmount || 0);
    const amountUsd = guaranteeRefundCurrency === 'USD' ? amount : 0;
    const amountCdf = guaranteeRefundCurrency === 'CDF' ? amount : 0;
    const reference = guaranteeRefundReference.trim();
    const bankAccountRequired = guaranteeRefundBankPaymentSelected;
    setGuaranteeRefundBusy(true);
    setError('');
    try {
      const response = await api.post(`/leases/${lease.id}/guarantee/refund`, {
        payment_date: guaranteeRefundDate,
        payment_currency: guaranteeRefundCurrency,
        amount_usd: amountUsd,
        amount_cdf: amountCdf,
        exchange_rate_used: guaranteeRefundCurrency === 'CDF' ? guaranteeRefundRateValue : undefined,
        exchange_rate_date: exchangeRate?.effectiveDate ?? todayDate(),
        payment_method: guaranteeRefundMethod,
        bank_account_id: bankAccountRequired ? Number(guaranteeRefundBankAccountId) : undefined,
        reference: reference || undefined,
        notes: guaranteeRefundNotes.trim() || undefined,
      });
      setGuaranteeRefundOpen(false);
      setSuccess(response.data?.bank_transaction?.transaction_number
        ? `Remboursement de garantie enregistre. Transaction ${response.data.bank_transaction.transaction_number}.`
        : response.data?.movement?.id
          ? `Remboursement de garantie enregistre. Mouvement ${response.data.movement.id}.`
          : 'Remboursement de garantie enregistre.');
      await load();
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage;
      setError(message || 'Impossible d enregistrer le remboursement de garantie.');
    } finally {
      setGuaranteeRefundBusy(false);
    }
  }

  async function generateContract(openPreview = false) {
    if (!lease) return;
    setContractBusy(true);
    setError('');
    try {
      const generatedResponse = await api.post<LeaseContractGeneration>(`/leases/${lease.id}/contracts/generate`);
      const generatedContractId = generatedResponse.data?.id;
      await load();
      setSuccess(
        generatedContractId
          ? `Contrat PDF genere avec succes. ID ${generatedContractId}.`
          : 'Contrat genere avec succes.',
      );
      if (openPreview) setPreviewOpen(true);
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : (responseMessage || err?.message);
      setError(message || 'Impossible de generer le contrat.');
    } finally {
      setContractBusy(false);
    }
  }

  async function markPrinted() {
    if (!lease?.latest_contract) return;
    await api.post(`/leases/${lease.id}/contracts/${lease.latest_contract.id}/printed`);
    await load();
  }

  async function markSigned() {
    if (!lease?.latest_contract) return;
    setContractBusy(true);
    try {
      await api.post(`/leases/${lease.id}/contracts/${lease.latest_contract.id}/sign`);
      await load();
      setSuccess('Contrat marque comme signe.');
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      setError(Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage || 'Impossible de marquer le contrat comme signe.');
    } finally {
      setContractBusy(false);
    }
  }

  async function uploadSignedContract() {
    if (!lease?.latest_contract || !signedFileName.trim()) return;
    setContractBusy(true);
    try {
      await api.post(`/leases/${lease.id}/contracts/${lease.latest_contract.id}/upload-signed`, {
        file_name: signedFileName.trim(),
        file_url: null,
      });
      await load();
      setSuccess('Contrat signe enregistre.');
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      setError(Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage || 'Impossible d enregistrer le contrat signe.');
    } finally {
      setContractBusy(false);
    }
  }

  async function downloadGeneratedPdf() {
    if (!lease?.latest_contract?.id) return;
    await api.post(`/leases/${lease.id}/contracts/${lease.latest_contract.id}/printed`);
    const currentCacheKey = leaseContractCacheKey(lease.id, lease.latest_contract.id);
    const cachedFileName = pdfPreviewCacheKey === currentCacheKey ? pdfPreviewFileName : '';
    const fileName = cachedFileName || leasePdfDownloadName(lease);
    if (pdfPreviewBlob && pdfPreviewUrl && pdfPreviewCacheKey === currentCacheKey) {
      downloadFile(pdfPreviewUrl, fileName);
      await load();
      return;
    }
    try {
      const response = await api.get(`/leases/${lease.id}/contracts/${lease.latest_contract.id}/download`, { responseType: 'arraybuffer' });
      const blob = await pdfBlobFromResponse(response);
      const objectUrl = window.URL.createObjectURL(blob);
      downloadFile(objectUrl, contentDispositionFileName(response) || fileName);
      window.URL.revokeObjectURL(objectUrl);
      await load();
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage;
      setError(message || formatPdfPreviewError(err));
    }
  }

  async function downloadGeneratedDocx() {
    if (!lease) return;
    try {
      const latestDocx = await loadLatestDocx();
      if (!latestDocx?.id) {
        setError('Aucun contrat Word genere pour ce bail.');
        return;
      }
      await api.post(`/leases/${lease.id}/contracts/${latestDocx.id}/printed`);
      const response = await api.get(`/leases/${lease.id}/contracts/${latestDocx.id}/download`, { responseType: 'blob' });
      const objectUrl = window.URL.createObjectURL(response.data);
      downloadFile(objectUrl, `Contrat_bail_${leaseReference(lease)}.docx`);
      window.URL.revokeObjectURL(objectUrl);
      await load();
    } catch (err: any) {
      const responseMessage = err?.response?.data?.message;
      const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage;
      setError(message || 'Impossible de telecharger le contrat Word.');
    }
  }

  async function printGeneratedPreview() {
    const contract = lease?.latest_contract;
    if (!lease) return;
    if (contract?.pdf_file_name) {
      await markPrinted();
      if (pdfPreviewUrl) {
        window.open(pdfPreviewUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      try {
        const response = await api.get(`/leases/${lease.id}/contracts/${contract.id}/download?disposition=inline`, { responseType: 'arraybuffer' });
        const blob = await pdfBlobFromResponse(response);
        const objectUrl = window.URL.createObjectURL(blob);
        window.open(objectUrl, '_blank', 'noopener,noreferrer');
        window.setTimeout(() => window.URL.revokeObjectURL(objectUrl), 60000);
      } catch (err: any) {
        const responseMessage = err?.response?.data?.message;
        const message = Array.isArray(responseMessage) ? responseMessage.join(' | ') : responseMessage;
        setError(message || formatPdfPreviewError(err));
      }
      return;
    }
    if (!contract?.generated_html) return;
    await markPrinted();
    const printWindow = window.open('', '_blank', 'noopener,noreferrer');
    if (!printWindow) return;
    printWindow.document.write(`<!doctype html><html><head><meta charset="UTF-8" /><title>Contrat ${leaseReference(lease!)}</title><style>body{font-family:"Times New Roman",serif;margin:24px;color:#111}.lease-contract-preview-html{max-width:900px;margin:0 auto}.lease-contract-preview-html .contract-header{margin-bottom:12px}.lease-contract-preview-html .contract-header .contract-logo{display:flex;justify-content:center;margin:0 0 10px}.lease-contract-preview-html .contract-header .contract-logo img{max-width:120px;max-height:64px;object-fit:contain}.lease-contract-preview-html .contract-header-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px;border:1px solid #9aa7b1;padding:10px 12px;border-radius:6px}.lease-contract-preview-html .contract-header-item{display:grid;gap:2px}.lease-contract-preview-html .contract-header-item span,.lease-contract-preview-html .contract-footer span{color:#637783;font-size:10pt;font-weight:700;text-transform:uppercase}.lease-contract-preview-html .contract-header-item strong{font-size:10.5pt;font-weight:700;line-height:1.15}.lease-contract-preview-html table{width:100%;border-collapse:collapse;table-layout:fixed}.lease-contract-preview-html th,.lease-contract-preview-html td{border:1px solid #444;padding:6px 8px;vertical-align:top}.lease-contract-preview-html h1,.lease-contract-preview-html h3{text-align:center}.lease-contract-preview-html p{line-height:1.4;text-align:justify}.lease-contract-preview-html .lease-signatures{display:grid;gap:8px;margin-top:8px;break-inside:avoid;page-break-inside:avoid}.lease-contract-preview-html .lease-signature-table{width:100%;border-collapse:collapse;table-layout:fixed;break-inside:avoid;page-break-inside:avoid}.lease-contract-preview-html .lease-signature-table th,.lease-contract-preview-html .lease-signature-table td{border:1px solid #9aa7b1;text-align:center;vertical-align:top}.lease-contract-preview-html .lease-signature-table th{padding:8px 8px;font-size:11pt;font-weight:700;text-transform:uppercase;letter-spacing:0;color:#111827}.lease-contract-preview-html .lease-signature-table td{padding:6px 8px;height:190px}.lease-contract-preview-html .lease-signature-space{min-height:178px;width:100%}.lease-contract-preview-html .contract-footer{display:flex;gap:12px;justify-content:space-between;align-items:center;border-top:1px solid #dce5eb;padding-top:10px;margin-top:16px;color:#637783;font-size:10pt;font-weight:700;text-transform:uppercase}</style></head><body><div class="lease-contract-preview-html">${contract.generated_html}</div></body></html>`); // eslint-disable-line @typescript-eslint/no-non-null-assertion
    printWindow.document.close();
    printWindow.focus();
    printWindow.print();
  }

  if (loading) return <EmptyState message="Chargement..." />;
  if (!lease) return <EmptyState message={error || 'Bail introuvable.'} />;

  const rentAmount = Number(lease.monthly_rent ?? 0) + Number(lease.maintenance_fee_amount ?? 0);
  const totalMonthly = Number(lease.lease_total_amount ?? (rentAmount + Number(lease.monthly_syndic_amount ?? 0) + Number(lease.other_charges_amount ?? 0)));
  const exportRows = [
    {
      section: 'Bail',
      reference: leaseReference(lease),
      locataire: lease.tenant_name,
      type_locataire: lease.tenant_type === 'COMPANY' ? 'Personne morale' : 'Personne physique',
      immeuble: lease.building_name,
      unite: lease.unit_number,
      loyer: money(rentAmount),
      syndic: money(lease.monthly_syndic_amount ?? 0),
      autres_charges: money(lease.other_charges_amount ?? 0),
      total_mensuel: money(totalMonthly),
      garantie: money(lease.guarantee?.amount ?? lease.rental_guarantee_amount),
      statut: statusLabel(lease.status),
    },
    ...lease.history.map((row) => ({ section: 'Historique occupation', reference: leaseReference(row), locataire: row.tenant_name, debut: shortDate(row.start_date), fin: row.end_date ? shortDate(row.end_date) : '', statut: statusLabel(row.status) })),
    ...lease.documents.map((document) => ({ section: 'Document', type: document.document_type, fichier: document.file_name, date: document.uploaded_at ? shortDate(document.uploaded_at) : '' })),
  ];

  return (
    <section className="ld2">
      <PageHeader
        title={`Détail du bail ${leaseReference(lease)}`}
        action={(
          <div className="page-actions">
            <button className="secondary" onClick={() => navigate('/leases')}><ArrowLeft size={16} />Retour</button>
            {canManageLeaseContract && (
              <button className="secondary" onClick={() => { if (lease.latest_contract && !contractVersionOutdated) setPreviewOpen(true); else void generateContract(true); }} disabled={contractBusy}>
                <ScrollText size={16} />
                {lease.latest_contract && !contractVersionOutdated ? 'Previsualiser contrat' : 'Generer contrat PDF'}
              </button>
            )}
            {canReadLeaseContract && hasGeneratedPdf ? <button className="secondary" onClick={() => void downloadGeneratedPdf()} disabled={contractBusy}><Download size={16} />Telecharger PDF</button> : null}
            {canReadLeaseContract && !hasGeneratedPdf && hasGeneratedDocx ? <button className="secondary" onClick={() => void downloadGeneratedDocx()} disabled={contractBusy}><Download size={16} />Ancien format Word</button> : null}
            {!isReadOnlyLifecycleView && can('invoices.create') && <button className="secondary" onClick={invoice}><Receipt size={16} />Facturer</button>}
            <button className="secondary" onClick={() => exportCsv(`bail-${lease.id}.csv`, exportRows)}><Download size={16} />CSV</button>
            <button className="secondary" onClick={() => exportLeaseDetail(lease, totalMonthly)}><FileSpreadsheet size={16} />Excel</button>
            <button className="secondary" onClick={() => window.print()}><Printer size={16} />Imprimer</button>
          </div>
        )}
      />
      <SuccessMessage message={success} />
      {error && <div className="error-banner">{error}</div>}
      {lease.deleted_at && !lease.archived_at ? <div className="warning-banner">Ce bail se trouve actuellement dans la corbeille. Consultation en lecture seule.</div> : null}
      {lease.archived_at ? <div className="warning-banner">Ce bail est archive definitivement. Consultation en lecture seule.</div> : null}

      <div className="ld2-hero">
        <div className="ld2-hero-title">
          <span><Building2 size={14} />{lease.building_name} · Unité {lease.unit_number}</span>
          <h3>{lease.tenant_name}</h3>
          <small>{lease.tenant_type === 'COMPANY' ? 'Personne morale' : 'Personne physique'} · {leaseUsageLabel(lease.lease_usage ?? lease.usage_type)}{lease.lease_activity_description ? ` · ${lease.lease_activity_description}` : ''} · Paiement {String(billingFrequencyLabel(lease.billing_frequency_months)).toLowerCase()}</small>
          <div className="ld2-hero-status"><StatusBadge value={lease.status} /><span>Contrat : <b>{lease.latest_contract ? contractStatusLabel(lease.latest_contract.status) : 'Non généré'}</b></span><span>Du {shortDate(lease.start_date)} au {lease.end_date ? shortDate(lease.end_date) : 'durée indéterminée'}</span></div>
        </div>
        <div className="ld2-hero-figures">
          <div><span>Loyer</span><strong>{money(rentAmount)}</strong></div>
          <div><span>Total mensuel</span><strong>{money(totalMonthly)}</strong></div>
          <div><span>Garantie payée / exigée</span><strong>{money(lease.guarantee?.paid_amount ?? lease.rental_guarantee_paid)} <em>/ {money(lease.guarantee?.amount ?? lease.rental_guarantee_amount)}</em></strong></div>
        </div>
      </div>

      <div className="ld2-tabs" role="tablist" aria-label="Rubriques du bail">
        {([
          ['overview', 'Aperçu'],
          ['guarantee', hasTenantCredits ? 'Garantie et crédit' : 'Garantie'],
          ['contract', 'Contrat'],
          ['documents', 'Documents'],
          ['history', 'Historique'],
        ] as const).map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? 'is-active' : ''} onClick={() => setTab(key)}>
            {label}
            {key === 'documents' && lease.documents.length > 0 && <b>{lease.documents.length}</b>}
            {key === 'history' && lease.history.length > 0 && <b>{lease.history.length}</b>}
          </button>
        ))}
      </div>

      <div className="ld2-panel" data-active={tab === 'overview'} data-tab="Aperçu">
      <div className="detail-section report-section">
        <h4>Informations bail</h4>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Reference</th><th>Debut</th><th>Fin</th><th className="right">Loyer</th><th className="right">Syndic</th><th className="right">Autres</th><th className="right">Total</th><th>Devise</th><th>Statut</th></tr></thead>
            <tbody><tr><td>{leaseReference(lease)}</td><td>{shortDate(lease.start_date)}</td><td>{lease.end_date ? shortDate(lease.end_date) : 'En cours'}</td><td className="right">{amount(rentAmount)}</td><td className="right">{amount(lease.monthly_syndic_amount)}</td><td className="right">{amount(lease.other_charges_amount)}</td><td className="right">{amount(totalMonthly)}</td><td>USD</td><td><StatusBadge value={lease.status} /></td></tr></tbody>
          </table>
        </div>
      </div>

      <div className="detail-section report-section">
        <h4>Parties et bien loue</h4>
        <div className="summary-band">
          <SummaryItem label="Locataire" value={lease.tenant_name} />
          <SummaryItem label="Telephone" value={lease.tenant_phone || '-'} />
          <SummaryItem label="Email" value={lease.tenant_email || '-'} />
          <SummaryItem label="Adresse bien" value={lease.building_address || '-'} />
          <SummaryItem label="Commune" value={lease.building_commune || '-'} />
          <SummaryItem label="Quartier" value={lease.building_neighborhood || '-'} />
          <SummaryItem label="Ville" value={lease.building_city || '-'} />
          <SummaryItem label="Destination" value={lease.lease_activity_description || '-'} />
          <SummaryItem label="Chambres" value={lease.bedrooms_count ?? 0} />
          <SummaryItem label="Parkings" value={lease.parking_spaces_count ?? (lease.has_parking ? 1 : 0)} />
          <SummaryItem label="Meuble" value={lease.is_furnished ? 'Oui' : 'Non'} />
        </div>
      </div>

      </div>

      <div className="ld2-panel" data-active={tab === 'guarantee'} data-tab="Garantie et crédit">
      {hasTenantCredits ? (
        <div className="detail-section report-section tenant-credit-lease-card">
          <h4>Crédit locataire disponible</h4>
          <div className="summary-band">
            <SummaryItem label="Disponible USD" value={money(tenantCreditSummary?.total_usd ?? 0)} />
            <SummaryItem label="Disponible CDF" value={`${Number(tenantCreditSummary?.total_cdf ?? 0).toLocaleString('fr-FR')} CDF`} />
            <SummaryItem label="Utilisé USD" value={money(tenantCreditSummary?.used_usd ?? 0)} />
            <SummaryItem label="Utilisé CDF" value={`${Number(tenantCreditSummary?.used_cdf ?? 0).toLocaleString('fr-FR')} CDF`} />
            <SummaryItem label="Historique" value={tenantCreditSummary?.history_count ?? 0} />
          </div>
          <div className="actions" style={{ marginTop: 10 }}>
            <button type="button" className="secondary" onClick={() => navigate(`/tenant-credits?lease_id=${lease.id}`)}><Receipt size={16} />Voir les crédits</button>
          </div>
        </div>
      ) : null}

      <div className="detail-section report-section">
        <h4>Garantie locative</h4>
        <div className="summary-band">
          <SummaryItem label="Montant exige" value={money(guaranteeRequired)} />
          <SummaryItem label="Deja paye" value={money(guaranteePaid)} />
          <SummaryItem label="Reste a payer" value={money(guaranteeRemaining)} />
          <SummaryItem label="Statut" value={guaranteeStatusLabel(guaranteeDisplayStatus)} />
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr><th>Statut</th><th className="right">Nombre de mois</th><th className="right">Montant</th><th className="right">Paye</th><th>Devise</th><th>Date paiement</th></tr></thead>
            <tbody><tr><td><StatusBadge value={guaranteeDisplayStatus} /></td><td className="right">{lease.guarantee_months ?? 0}</td><td className="right">{amount(guaranteeRequired)}</td><td className="right">{amount(guaranteePaid)}</td><td>USD</td><td>{lease.guarantee?.payment_date ? shortDate(lease.guarantee.payment_date) : '-'}</td></tr></tbody>
          </table>
        </div>
        {canPayGuarantee || hasGuaranteeReceipts ? (
          <div className="actions" style={{ marginTop: 10 }}>
            {canPayGuarantee ? (
              <button type="button" className="secondary" onClick={openGuaranteePayment}><Receipt size={16} />Payer la garantie</button>
            ) : null}
            {can('payments.create') && !isReadOnlyLifecycleView && guaranteePaid > 0 ? (
              <button type="button" className="secondary" onClick={openGuaranteeRefund}><ArrowLeft size={16} />Rembourser la garantie</button>
            ) : null}
            {guaranteePayments.length === 1 ? (
              <button type="button" className="secondary" onClick={() => navigate(`/payments/${guaranteePayments[0].id}`)}><Printer size={16} />Imprimer le recu</button>
            ) : null}
            {guaranteePayments.length > 1 ? (
              <button type="button" className="secondary" onClick={() => document.getElementById('guarantee-receipts')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}><Receipt size={16} />Voir les recus</button>
            ) : null}
          </div>
        ) : null}
        {hasGuaranteeReceipts ? (
          <div className="compact-list" id="guarantee-receipts">
            <div className="compact-item"><span>{guaranteePayments.length === 1 ? 'Recu de garantie disponible' : 'Recus de garantie disponibles'}</span><strong>{guaranteePayments.length}</strong></div>
            {guaranteePayments.map((payment) => (
              <div className="compact-item" key={payment.id}>
                <span>{payment.receipt_number ?? `PAY-${payment.id}`} | {shortDate(payment.payment_date)} | USD {money(payment.amount_usd ?? payment.amount)} | CDF {money(payment.amount_cdf ?? 0)} | Eq. {money(payment.total_equivalent_usd ?? payment.amount)}</span>
                <div className="actions">
                  <button type="button" className="secondary" onClick={() => navigate(`/payments/${payment.id}`)}><Receipt size={16} />Recu</button>
                  <button type="button" className="secondary" onClick={() => navigate(`/guarantee-cash?payment_id=${payment.id}`)}>Mouvement</button>
                </div>
              </div>
            ))}
          </div>
        ) : null}
        {hasHistoricalPaidGuaranteeWithoutReceipt ? (
          <div className="info-message" style={{ display: 'flex', gap: 10, alignItems: 'flex-start', marginTop: 10 }}>
            <Info size={16} aria-hidden="true" style={{ flex: '0 0 auto', marginTop: 1 }} />
            <div>
              <strong>Historique des reçus</strong>
              <div>Cette garantie a été enregistrée avant la mise en place du système de reçus numériques.</div>
              <div>Aucun reçu numérique n'est disponible pour ce paiement historique.</div>
            </div>
          </div>
        ) : null}
      </div>

      </div>

      <div className="ld2-panel" data-active={tab === 'contract'} data-tab="Contrat">
      <SimpleSection title="Contrat genere" empty="Aucun contrat genere pour ce bail.">
        {lease.latest_contract ? (
          <div className="compact-list">
            <div className="compact-item"><span>Modele</span><strong>{contractTemplateLabel(lease.latest_contract.template_code)} v{lease.latest_contract.template_version ?? 1}</strong></div>
            <div className="compact-item"><span>Genere le</span><strong>{dateText(lease.latest_contract.generated_at)}</strong></div>
            <div className="compact-item"><span>Statut</span><strong>{contractStatusLabel(lease.latest_contract.status)}</strong></div>
            <div className="compact-item"><span>PDF</span><strong>{lease.latest_contract.pdf_file_name ?? '-'}</strong></div>
            {lease.latest_contract.docx_file_name ? <div className="compact-item"><span>Ancien format Word</span><strong>{lease.latest_contract.docx_file_name}</strong></div> : null}
            <div className="compact-item"><span>Contrat signe</span><strong>{lease.latest_contract.signed_contract_file_name ?? 'Non televerse'}</strong></div>
          </div>
        ) : null}
      </SimpleSection>

      <div className="detail-section report-section">
        <h4>Contrat de bail</h4>
        <div className="compact-list">
          <div className="compact-item">
            <span>PDF officiel</span>
            <strong>{hasGeneratedPdf ? (lease.latest_contract?.pdf_file_name ?? `Contrat_bail_${leaseReference(lease)}.pdf`) : 'Aucun PDF genere'}</strong>
          </div>
          {lease.latest_contract ? (
            <>
              <div className="compact-item"><span>ID</span><strong>{lease.latest_contract.id}</strong></div>
              <div className="compact-item"><span>Modele</span><strong>{contractTemplateLabel(lease.latest_contract.template_code)} v{lease.latest_contract.template_version ?? 1}</strong></div>
              <div className="compact-item"><span>Genere le</span><strong>{dateText(lease.latest_contract.generated_at)}</strong></div>
              <div className="compact-item"><span>Fichier</span><strong>{lease.latest_contract.pdf_file_name ?? lease.latest_contract.docx_file_name ?? '-'}</strong></div>
            </>
          ) : null}
          <div className="actions" style={{ marginTop: 10, display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {canManageLeaseContract && (
              <button type="button" className="secondary" onClick={() => void generateContract(false)} disabled={contractBusy}>
                {contractBusy ? <RefreshCcw size={16} /> : <ScrollText size={16} />}
                {hasGeneratedPdf ? 'Regenerer le contrat PDF' : 'Generer le contrat PDF'}
              </button>
            )}
            {canReadLeaseContract && hasGeneratedPdf ? (
              <button type="button" className="secondary" onClick={() => void downloadGeneratedPdf()} disabled={contractBusy}>
                <Download size={16} />
                Telecharger PDF
              </button>
            ) : null}
            {canReadLeaseContract && hasGeneratedDocx ? (
              <button type="button" className="secondary" onClick={() => void downloadGeneratedDocx()} disabled={!hasGeneratedDocx || contractBusy}>
                <Download size={16} />
                Ancien format Word
              </button>
            ) : null}
            {canReadLeaseContract && (hasGeneratedPdf || lease.latest_contract?.generated_html) ? (
              <button type="button" className="secondary" onClick={() => setPreviewOpen(true)} disabled={contractBusy}>
                <ScrollText size={16} />
                Voir l'aperçu
              </button>
            ) : null}
            {canReadLeaseContract && (hasGeneratedPdf || lease.latest_contract?.generated_html) ? (
              <button type="button" className="secondary" onClick={() => void printGeneratedPreview()} disabled={contractBusy}>
                <Printer size={16} />
                Imprimer
              </button>
            ) : null}
          </div>
        </div>
      </div>

      </div>

      <div className="ld2-panel" data-active={tab === 'documents'} data-tab="Documents">
      <SimpleSection title="Documents" empty="Aucun document trouve.">
        {lease.documents.map((document) => <div className="compact-item" key={document.id}><span>{document.document_type}</span><strong>{document.file_name}</strong></div>)}
      </SimpleSection>

      </div>

      <div className="ld2-panel" data-active={tab === 'history'} data-tab="Historique">
      <SimpleSection title="Historique occupation" empty="Aucun historique trouve.">
        {lease.history.map((row) => <div className="compact-item" key={row.id}><span>{row.tenant_name} - {shortDate(row.start_date)}</span><strong>{statusLabel(row.status)}</strong></div>)}
      </SimpleSection>

      <SimpleSection title="Factures / paiements / relances" empty="Les historiques financiers sont consultables depuis les fiches Factures et Situation locataire." />
      </div>

      {previewOpen && (
        <Modal
          title={`Contrat de bail ${leaseReference(lease)}`}
          className="lease-contract-modal"
          onClose={() => setPreviewOpen(false)}
          footer={
            <>
              <button type="button" className="secondary" onClick={() => setPreviewOpen(false)}>Retour au bail</button>
              {canManageLeaseContract ? <button type="button" className="secondary" onClick={() => void generateContract(true)} disabled={contractBusy}><RefreshCcw size={16} />Regenerer PDF</button> : null}
              {hasGeneratedPdf ? <button type="button" className="secondary" onClick={() => void downloadGeneratedPdf()} disabled={contractBusy}><Download size={16} />Telecharger PDF</button> : null}
              {!hasGeneratedPdf && hasGeneratedDocx ? <button type="button" className="secondary" onClick={() => void downloadGeneratedDocx()} disabled={contractBusy}><Download size={16} />Ancien format Word</button> : null}
              <button type="button" className="secondary" onClick={() => void printGeneratedPreview()} disabled={!hasGeneratedPdf && !lease.latest_contract?.generated_html}><Printer size={16} />Imprimer</button>
              {canManageLeaseContract ? <button type="button" className="secondary" onClick={() => void markSigned()} disabled={!lease.latest_contract}><ShieldCheck size={16} />Marquer comme signe</button> : null}
            </>
          }
        >
          {!lease.latest_contract || contractVersionOutdated ? (
            <div className="compact-empty">Aucun brouillon genere pour ce bail.</div>
          ) : (
            <div className="lease-contract-preview-wrap">
              <div className="summary-band">
                <SummaryItem label="Modele" value={`${contractTemplateLabel(lease.latest_contract.template_code)} v${lease.latest_contract.template_version ?? 1}${contractVersionOutdated ? ' (obsolete)' : ''}`} />
                <SummaryItem label="Genere le" value={dateText(lease.latest_contract.generated_at)} />
                <SummaryItem label="Statut" value={contractStatusLabel(lease.latest_contract.status)} />
                <SummaryItem label="PDF" value={lease.latest_contract.pdf_file_name ?? '-'} />
                {lease.latest_contract.docx_file_name ? <SummaryItem label="Ancien format Word" value={lease.latest_contract.docx_file_name} /> : null}
              </div>

              {hasGeneratedPdf ? (
                pdfPreviewUrl ? <iframe className="lease-contract-pdf-frame" title="Apercu PDF du contrat" src={pdfPreviewUrl} /> : <div className="compact-empty">Chargement du PDF...</div>
              ) : (
                <div className="lease-contract-preview-html" dangerouslySetInnerHTML={{ __html: lease.latest_contract.generated_html ?? '<p>Apercu indisponible.</p>' }} />
              )}

              {canManageLeaseContract ? <div className="detail-section report-section">
                <h4>Contrat signe</h4>
                <div className="lease-section-grid">
                  <label className="lease-field-wide">Televerser le contrat signe
                    <input type="file" accept="application/pdf,image/*" onChange={(event) => setSignedFileName(event.target.files?.[0]?.name ?? '')} />
                  </label>
                  <label className="lease-field-wide">Nom du fichier
                    <input className="locked-field" value={signedFileName || lease.latest_contract.signed_contract_file_name || 'Aucun fichier'} readOnly />
                  </label>
                </div>
                <div className="actions" style={{ marginTop: 10 }}>
                  <button type="button" onClick={() => void uploadSignedContract()} disabled={!signedFileName || contractBusy}><Upload size={16} />Televerser le contrat signe</button>
                </div>
              </div> : null}
            </div>
          )}
        </Modal>
      )}
      {guaranteePaymentOpen && lease ? (
        <Modal
          title={`Payer la garantie ${leaseReference(lease)}`}
          onClose={() => setGuaranteePaymentOpen(false)}
          footer={
            <>
              <button type="button" className="secondary" onClick={() => setGuaranteePaymentOpen(false)}>Annuler</button>
              <button type="button" onClick={() => void payGuarantee()} disabled={guaranteePaymentBusy}>{guaranteePaymentBusy ? 'Enregistrement...' : 'Enregistrer le paiement'}</button>
            </>
          }
        >
          <div className="summary-band">
            <SummaryItem label="Montant exige" value={money(guaranteeRequired)} />
            <SummaryItem label="Deja paye" value={money(guaranteePaid)} />
            <SummaryItem label="Reste a payer" value={money(guaranteeRemaining)} />
          </div>
          <div className="lease-section-grid">
            <label>
              Mode de reglement
              <select
                value={guaranteePaymentCurrency}
                onChange={(event) => {
                  const next = event.target.value as 'USD' | 'CDF' | 'MIXED';
                  setGuaranteePaymentCurrency(next);
                  setGuaranteePaymentBankAccountId('');
                  if (next === 'USD') {
                    setGuaranteePaymentUsdAmount(guaranteeRemaining.toFixed(2));
                    setGuaranteePaymentCdfAmount('');
                    setGuaranteePaymentUsdMethod('CASH');
                    setGuaranteePaymentCdfMethod('CASH');
                  }
                  if (next === 'CDF') {
                    setGuaranteePaymentUsdAmount('0');
                    setGuaranteePaymentCdfAmount(guaranteeRate > 0 ? String(Math.round(guaranteeRemaining * guaranteeRate)) : '');
                    setGuaranteePaymentUsdMethod('CASH');
                    setGuaranteePaymentCdfMethod('CASH');
                  }
                  if (next === 'MIXED') {
                    setGuaranteePaymentUsdAmount(guaranteeRemaining.toFixed(2));
                    setGuaranteePaymentCdfAmount('');
                    setGuaranteePaymentUsdMethod('CASH');
                    setGuaranteePaymentCdfMethod('CASH');
                  }
                }}
              >
                <option value="USD">USD uniquement</option>
                <option value="CDF">CDF uniquement</option>
                <option value="MIXED">Mixte USD + CDF</option>
              </select>
            </label>
            <label>Date paiement<input type="date" required value={guaranteePaymentDate} onChange={(event) => setGuaranteePaymentDate(event.target.value)} /></label>
            <label>Montant USD<input type="number" min="0" step="0.01" value={guaranteePaymentCurrency === 'CDF' ? '0' : guaranteePaymentUsdAmount} onChange={(event) => setGuaranteePaymentUsdAmount(event.target.value)} disabled={guaranteePaymentCurrency === 'CDF'} /></label>
            <label>Mode paiement USD
              <select value={guaranteePaymentUsdMethod} onChange={(event) => {
                const next = event.target.value;
                setGuaranteePaymentUsdMethod(next);
                if (next !== 'BANK') setGuaranteePaymentBankAccountId('');
              }} disabled={guaranteePaymentCurrency === 'CDF'}>
                <option value="CASH">Especes</option>
                <option value="BANK" disabled={guaranteePaymentCurrency === 'MIXED'}>Banque</option>
                <option value="MOBILE_MONEY">Mobile Money</option>
              </select>
            </label>
            <label>Reference USD<input value={guaranteePaymentUsdReference} onChange={(event) => setGuaranteePaymentUsdReference(event.target.value)} placeholder="Reference facultative" disabled={guaranteePaymentCurrency === 'CDF'} /></label>
            <label>Montant CDF<input type="number" min="0" step="1" value={guaranteePaymentCurrency === 'USD' ? '' : guaranteePaymentCdfAmount} onChange={(event) => setGuaranteePaymentCdfAmount(event.target.value)} disabled={guaranteePaymentCurrency === 'USD'} /></label>
            <label>Taux applique<input type="number" min="0" step="0.000001" value={guaranteePaymentRate} onChange={(event) => setGuaranteePaymentRate(event.target.value)} className={guaranteePaymentCurrency === 'USD' ? 'locked-field' : ''} readOnly={guaranteePaymentCurrency === 'USD'} /></label>
            <label>Equivalent USD<input value={guaranteeCdfEquivalentUsd.toFixed(2)} readOnly className="locked-field" /></label>
            <label>Mode paiement CDF
              <select value={guaranteePaymentCdfMethod} onChange={(event) => {
                const next = event.target.value;
                setGuaranteePaymentCdfMethod(next);
                if (next !== 'BANK') setGuaranteePaymentBankAccountId('');
              }} disabled={guaranteePaymentCurrency === 'USD'}>
                <option value="CASH">Especes</option>
                <option value="BANK" disabled={guaranteePaymentCurrency === 'MIXED'}>Banque</option>
                <option value="MOBILE_MONEY">Mobile Money</option>
              </select>
            </label>
            <label>Reference CDF<input value={guaranteePaymentCdfReference} onChange={(event) => setGuaranteePaymentCdfReference(event.target.value)} placeholder="Reference facultative" disabled={guaranteePaymentCurrency === 'USD'} /></label>
            {guaranteeBankPaymentSelected ? (
              <label className="lease-field-full">
                Compte bancaire
                <select value={guaranteePaymentBankAccountId} onChange={(event) => setGuaranteePaymentBankAccountId(event.target.value)} required>
                  <option value="">Selectionner un compte bancaire</option>
                  {guaranteeBankAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.bank_name} - {account.account_name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label>Total equivalent USD<input value={guaranteeTotalEquivalentUsd.toFixed(2)} readOnly className="locked-field" /></label>
            <label>Observations<textarea rows={2} value={guaranteePaymentNotes} onChange={(event) => setGuaranteePaymentNotes(event.target.value)} placeholder="Observations" /></label>
          </div>
          <div className="payment-summary-strip">
            <span>USD recu: <strong>{Number(guaranteePaymentUsdAmount || 0).toFixed(2)}</strong></span>
            <span>CDF recu: <strong>{Number(guaranteePaymentCdfAmount || 0).toLocaleString('fr-FR')}</strong></span>
            <span>Taux: <strong>{guaranteeRate ? `1 USD = ${guaranteeRate.toLocaleString('fr-FR')} CDF` : 'Non disponible'}</strong></span>
            <span>Total: <strong>{guaranteeTotalEquivalentUsd.toFixed(2)} USD</strong></span>
            <span>Reste: <strong>{Math.max(guaranteeRemaining - guaranteeTotalEquivalentUsd, 0).toFixed(2)} USD</strong></span>
          </div>
          {guaranteePaymentValidation ? <div className="error-message">{guaranteePaymentValidation}</div> : null}
        </Modal>
      ) : null}
      {guaranteeRefundOpen && lease ? (
        <Modal
          title={`Rembourser la garantie ${leaseReference(lease)}`}
          onClose={() => setGuaranteeRefundOpen(false)}
          footer={
            <>
              <button type="button" className="secondary" onClick={() => setGuaranteeRefundOpen(false)}>Annuler</button>
              <button type="button" onClick={() => void refundGuarantee()} disabled={guaranteeRefundBusy}>{guaranteeRefundBusy ? 'Enregistrement...' : 'Enregistrer le remboursement'}</button>
            </>
          }
        >
          <div className="summary-band">
            <SummaryItem label="Montant deja paye" value={money(guaranteePaid)} />
            <SummaryItem label="Montant remboursable" value={money(guaranteePaid)} />
          </div>
          <div className="lease-section-grid">
            <label>Date remboursement<input type="date" required value={guaranteeRefundDate} onChange={(event) => setGuaranteeRefundDate(event.target.value)} /></label>
            <label>Devise
              <select
                value={guaranteeRefundCurrency}
                onChange={(event) => {
                  const next = event.target.value as 'USD' | 'CDF';
                  setGuaranteeRefundCurrency(next);
                  setGuaranteeRefundBankAccountId('');
                  if (next === 'USD') {
                    setGuaranteeRefundAmount(guaranteePaid.toFixed(2));
                  } else {
                    setGuaranteeRefundAmount(guaranteePaid > 0 ? String(Math.round(guaranteePaid * (guaranteeRefundRateValue || exchangeRate?.rate || 0) || 0)) : '');
                  }
                }}
              >
                <option value="USD">USD</option>
                <option value="CDF">CDF</option>
              </select>
            </label>
            <label>Montant<input type="number" min="0" step="0.01" value={guaranteeRefundAmount} onChange={(event) => setGuaranteeRefundAmount(event.target.value)} /></label>
            <label>Mode de remboursement
              <select value={guaranteeRefundMethod} onChange={(event) => {
                const next = event.target.value;
                setGuaranteeRefundMethod(next);
                if (next !== 'BANK') setGuaranteeRefundBankAccountId('');
              }}>
                <option value="CASH">Especes</option>
                <option value="BANK">Banque</option>
                <option value="MOBILE_MONEY">Mobile Money</option>
              </select>
            </label>
            <label>Reference<input value={guaranteeRefundReference} onChange={(event) => setGuaranteeRefundReference(event.target.value)} placeholder="Reference facultative" /></label>
            <label>Taux applique<input type="number" min="0" step="0.000001" value={guaranteeRefundRate} onChange={(event) => setGuaranteeRefundRate(event.target.value)} className={guaranteeRefundCurrency === 'USD' ? 'locked-field' : ''} readOnly={guaranteeRefundCurrency === 'USD'} /></label>
            {guaranteeRefundBankPaymentSelected ? (
              <label className="lease-field-full">
                Compte bancaire
                <select value={guaranteeRefundBankAccountId} onChange={(event) => setGuaranteeRefundBankAccountId(event.target.value)} required>
                  <option value="">Selectionner un compte bancaire</option>
                  {guaranteeRefundBankAccounts.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.bank_name} - {account.account_name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label className="lease-field-full">Observations<textarea rows={2} value={guaranteeRefundNotes} onChange={(event) => setGuaranteeRefundNotes(event.target.value)} placeholder="Observations" /></label>
          </div>
          <div className="payment-summary-strip">
            <span>Equivalent USD: <strong>{guaranteeRefundEquivalentUsd.toFixed(2)} USD</strong></span>
            <span>Montant remboursable: <strong>{money(guaranteePaid)} USD</strong></span>
            <span>Taux: <strong>{guaranteeRefundCurrency === 'CDF' ? (guaranteeRefundRateValue ? `1 USD = ${guaranteeRefundRateValue.toLocaleString('fr-FR')} CDF` : 'Non disponible') : 'Non requis'}</strong></span>
          </div>
          {guaranteeRefundValidation ? <div className="error-message">{guaranteeRefundValidation}</div> : null}
        </Modal>
      ) : null}
    </section>
  );
}

function SummaryItem({ label, value }: { label: string; value: unknown }) {
  return <div className="summary-item"><span>{label}</span><strong>{String(value ?? '-')}</strong></div>;
}

function SimpleSection({ title, empty, children }: { title: string; empty: string; children?: React.ReactNode }) {
  return (
    <div className="detail-section report-section">
      <h4>{title}</h4>
      <div className="compact-list">{children || <div className="compact-empty">{empty}</div>}</div>
    </div>
  );
}

function leaseReference(lease: Lease) {
  return formatLeaseReference(lease.lease_number, lease.id);
}

function leaseContractCacheKey(leaseId: unknown, contractId: unknown) {
  return `${Number(leaseId)}:${Number(contractId)}`;
}

function leasePdfDownloadName(lease: Lease) {
  const leaseNumber = Number(lease.lease_number);
  const fallbackId = Number(lease.id);
  const reference = Number.isInteger(leaseNumber) && leaseNumber > 0
    ? `B-${String(leaseNumber).padStart(6, '0')}`
    : Number.isInteger(fallbackId) && fallbackId > 0
      ? `B-${String(fallbackId).padStart(6, '0')}`
      : leaseReference(lease);
  return `${safeDownloadFileName(reference)}.pdf`;
}

function amount(value: unknown) {
  return Number(value ?? 0).toLocaleString('fr-FR', { maximumFractionDigits: 2 });
}

function todayDate() {
  return new Date().toISOString().slice(0, 10);
}

function guaranteePaymentReference(referenceUsd: string, referenceCdf: string) {
  const usd = referenceUsd.trim();
  const cdf = referenceCdf.trim();
  if (usd && cdf) return `USD: ${usd} | CDF: ${cdf}`;
  return usd || cdf;
}

function guaranteePaymentValidationError({
  paymentCurrency,
  usdAmount,
  cdfAmount,
  rate,
  totalEquivalentUsd,
  remaining,
  bankAccountId,
  bankAccountRequired,
  bankAccountAvailable,
}: {
  paymentCurrency: 'USD' | 'CDF' | 'MIXED';
  usdAmount: string;
  cdfAmount: string;
  rate: number;
  totalEquivalentUsd: number;
  remaining: number;
  bankAccountId: string;
  bankAccountRequired: boolean;
  bankAccountAvailable: boolean;
}) {
  const amountUsd = Number(usdAmount || 0);
  const amountCdf = Number(cdfAmount || 0);
  if (!Number.isFinite(amountUsd) || amountUsd < 0 || !Number.isFinite(amountCdf) || amountCdf < 0 || !Number.isFinite(totalEquivalentUsd)) return 'Montant invalide.';
  if (amountUsd <= 0 && amountCdf <= 0) return 'Le paiement doit contenir au moins un montant USD ou CDF.';
  if ((paymentCurrency === 'CDF' || paymentCurrency === 'MIXED' || amountCdf > 0) && rate <= 0) return 'Aucun taux de change disponible pour un paiement CDF.';
  if (paymentCurrency === 'MIXED' && bankAccountRequired) return 'Le paiement mixte de garantie bancaire n est pas encore pris en charge.';
  if (bankAccountRequired && !bankAccountId) return 'Un compte bancaire actif est requis pour un paiement de garantie par banque.';
  if (bankAccountRequired && !bankAccountAvailable) return 'Aucun compte bancaire actif de la bonne devise n est disponible.';
  if (totalEquivalentUsd > remaining + 0.01) return `Le montant depasse le reste a payer (${money(remaining)} USD).`;
  return '';
}

function guaranteeRefundValidationError({
  amount,
  currency,
  rate,
  equivalentUsd,
  refundable,
  bankAccountId,
  bankAccountRequired,
  bankAccountAvailable,
}: {
  amount: string;
  currency: 'USD' | 'CDF';
  rate: number;
  equivalentUsd: number;
  refundable: number;
  bankAccountId: string;
  bankAccountRequired: boolean;
  bankAccountAvailable: boolean;
}) {
  const numericAmount = Number(amount || 0);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0 || !Number.isFinite(equivalentUsd)) return 'Montant invalide.';
  if (currency === 'CDF' && rate <= 0) return 'Aucun taux de change disponible pour un remboursement en CDF.';
  if (bankAccountRequired && !bankAccountId) return 'Un compte bancaire actif est requis pour un remboursement de garantie par banque.';
  if (bankAccountRequired && !bankAccountAvailable) return 'Aucun compte bancaire actif de la bonne devise n est disponible.';
  if (equivalentUsd > refundable + 0.01) return `Le montant depasse le montant deja paye (${money(refundable)} USD).`;
  return '';
}

function guaranteeStatusFromAmounts(required: number, paid: number) {
  if (paid <= 0) return 'NOT_PAID';
  if (required > 0 && paid + 0.01 < required) return 'PARTIAL';
  return 'PAID';
}

function guaranteeStatusLabel(status: string) {
  return ({ NOT_PAID: 'Non payee', UNPAID: 'Non payee', PARTIAL: 'Partiellement payee', PARTIALLY_PAID: 'Partiellement payee', PAID: 'Payee' } as Record<string, string>)[status] ?? status;
}

function dateText(value?: string) {
  return value ? shortDate(String(value)) : '-';
}

function contractStatusLabel(status?: string) {
  switch (status) {
    case 'DRAFT':
      return 'Brouillon';
    case 'GENERATED':
      return 'Genere';
    case 'PRINTED':
      return 'Imprime';
    case 'SIGNED':
      return 'Signe';
    case 'CANCELLED':
      return 'Annule';
    default:
      return status || '-';
  }
}

function leaseUsageLabel(value?: string | null) {
  switch (String(value ?? '').trim().toUpperCase()) {
    case 'COMMERCIAL':
      return 'Commercial';
    case 'PROFESSIONAL':
    case 'PROFESSIONNEL':
      return 'Professionnel';
    case 'MIXED':
    case 'MIXTE':
      return 'Mixte';
    case 'RESIDENTIAL':
    default:
      return 'Residentiel';
  }
}

function contractTemplateLabel(value?: string | null) {
  switch (String(value ?? '').trim().toUpperCase()) {
    case 'LEASE_COMMERCIAL':
      return 'Commercial';
    case 'LEASE_PROFESSIONAL':
      return 'Professionnel';
    case 'LEASE_MIXED':
      return 'Mixte';
    case 'LEASE_RESIDENTIAL':
      return 'Residentiel';
    default:
      return String(value ?? '-') || '-';
  }
}

function downloadDataUrl(url: string, fileName: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function downloadFile(url: string, fileName: string) {
  if (url.startsWith('data:')) {
    downloadDataUrl(url, fileName);
    return;
  }
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function contentDispositionFileName(response: any) {
  const header = String(response.headers?.['content-disposition'] ?? response.headers?.['Content-Disposition'] ?? '');
  const utf8Match = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      return safeDownloadFileName(decodeURIComponent(utf8Match[1]));
    } catch {
      return safeDownloadFileName(utf8Match[1]);
    }
  }
  const quotedMatch = header.match(/filename="([^"]+)"/i);
  if (quotedMatch?.[1]) return safeDownloadFileName(quotedMatch[1]);
  const plainMatch = header.match(/filename=([^;]+)/i);
  if (plainMatch?.[1]) return safeDownloadFileName(plainMatch[1]);
  return '';
}

function safeDownloadFileName(value: unknown) {
  const fileName = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\\/]/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/"/g, "'")
    .trim();
  return fileName || 'document.pdf';
}

async function pdfBlobFromResponse(response: any) {
  const contentType = String(response.headers?.['content-type'] ?? '').toLowerCase();
  const bytes = response.data instanceof ArrayBuffer
    ? new Uint8Array(response.data)
    : response.data instanceof Blob
      ? new Uint8Array(await response.data.arrayBuffer())
      : response.data?.buffer instanceof ArrayBuffer
        ? new Uint8Array(response.data.buffer)
        : new Uint8Array([]);

  const headerBytes = bytes.slice(0, 16);
  const headerHex = Array.from(headerBytes).map((value) => value.toString(16).padStart(2, '0')).join(' ');
  const headerAscii = new TextDecoder('ascii').decode(headerBytes).replace(/[^\x20-\x7E]/g, '.');
  const devInfo = {
    status: response.status,
    contentType,
    contentLength: String(response.headers?.['content-length'] ?? ''),
    isBlob: response.data instanceof Blob,
    constructorName: response.data?.constructor?.name ?? typeof response.data,
    byteLength: bytes.byteLength,
    blobType: response.data instanceof Blob ? response.data.type : '',
    headerHex,
    headerAscii,
  };

  if (import.meta.env.DEV) {
    console.debug('[lease-pdf-preview]', devInfo);
  }

  if (!bytes.byteLength) {
    throw new Error('PDF_EMPTY');
  }

  if (contentType && !contentType.includes('application/pdf')) {
    if (contentType.includes('application/json') || contentType.includes('text/json')) {
      throw new Error('PDF_RESPONSE_IS_JSON');
    }
    throw new Error('PDF_HTTP_CONTENT_TYPE_INVALID');
  }

  const headerText = new TextDecoder('ascii').decode(bytes.slice(0, 5));
  if (!headerText.startsWith('%PDF')) {
    throw new Error('PDF_SIGNATURE_INVALID');
  }

  return new Blob([bytes], { type: 'application/pdf' });
}

function formatPdfPreviewError(error: any) {
  const code = String(error?.message ?? '').trim();
  if (code === 'PDF_EMPTY') return 'Impossible de charger le PDF du contrat.';
  if (code === 'PDF_RESPONSE_IS_JSON') return 'Impossible de charger le PDF du contrat.';
  if (code === 'PDF_SIGNATURE_INVALID') return 'Impossible de charger le PDF du contrat.';
  if (code === 'PDF_HTTP_CONTENT_TYPE_INVALID') return 'Impossible de charger le PDF du contrat.';
  return 'Impossible de charger le PDF du contrat.';
}

function exportLeaseDetail(lease: LeaseDetailData, totalMonthly: number) {
  const rentAmount = Number(lease.monthly_rent ?? 0) + Number(lease.maintenance_fee_amount ?? 0);
  exportXlsxWorkbook(`Bail_${leaseReference(lease)}.xlsx`, [
    {
      name: 'Informations',
      rows: [{
        reference: leaseReference(lease),
        locataire: lease.tenant_name,
        type_locataire: lease.tenant_type === 'COMPANY' ? 'Personne morale' : 'Personne physique',
        immeuble: lease.building_name,
        unite: lease.unit_number,
        loyer: amount(rentAmount),
        syndic: amount(lease.monthly_syndic_amount),
        autres_charges: amount(lease.other_charges_amount),
        total_mensuel: amount(totalMonthly),
        devise: 'USD',
        statut: statusLabel(lease.status),
      }],
    },
    {
      name: 'Garanties',
      rows: [{
        montant: amount(lease.guarantee?.amount ?? lease.rental_guarantee_amount),
        paye: amount(lease.guarantee?.paid_amount ?? lease.rental_guarantee_paid),
        devise: 'USD',
        statut: statusLabel(lease.guarantee?.status ?? lease.rental_guarantee_status),
      }],
    },
    {
      name: 'Contrat',
      rows: [{
        statut: contractStatusLabel(lease.latest_contract?.status),
        pdf_genere: lease.latest_contract?.pdf_file_name ?? '',
        date_generation: dateText(lease.latest_contract?.generated_at),
        contrat_signe: lease.latest_contract?.signed_contract_file_name ?? '',
        date_signature: dateText(lease.latest_contract?.signed_at),
      }],
    },
    { name: 'Documents', rows: lease.documents },
    { name: 'Historique', rows: lease.history },
  ]);
}
