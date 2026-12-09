-- Hotfix : autoriser les écritures bancaires des transferts internes.
-- Ajoute uniquement TRANSFER_IN et TRANSFER_OUT aux types déjà autorisés en production.
BEGIN;

ALTER TABLE public.bank_transactions
  DROP CONSTRAINT IF EXISTS bank_transactions_transaction_type_check;

ALTER TABLE public.bank_transactions
  ADD CONSTRAINT bank_transactions_transaction_type_check
  CHECK (transaction_type IN (
    'OPENING_BALANCE',
    'MANUAL_ADJUSTMENT',
    'RENT_PAYMENT',
    'GUARANTEE_PAYMENT',
    'GUARANTEE_REFUND',
    'TENANT_CREDIT',
    'SHAREHOLDER_PAYOUT',
    'TRANSFER_IN',
    'TRANSFER_OUT'
  ));

COMMIT;
