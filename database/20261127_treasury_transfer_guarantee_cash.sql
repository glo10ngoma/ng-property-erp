BEGIN;

-- Retrait bancaire vers la caisse des garanties locatives.
-- Migration additive : aucune donnee existante n'est modifiee.

ALTER TABLE treasury_transfers
  ADD COLUMN IF NOT EXISTS destination_guarantee_cash_movement_id INTEGER
    REFERENCES guarantee_cash_movements(id) ON DELETE SET NULL;

ALTER TABLE treasury_transfers
  DROP CONSTRAINT IF EXISTS treasury_transfers_destination_type_check;

ALTER TABLE treasury_transfers
  ADD CONSTRAINT treasury_transfers_destination_type_check
  CHECK (destination_type IN ('MAIN_CASH', 'BANK', 'GUARANTEE_CASH'));

COMMIT;
