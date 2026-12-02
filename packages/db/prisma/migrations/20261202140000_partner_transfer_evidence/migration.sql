BEGIN;

CREATE TABLE partner_settlement_transfer_allocations (
  transfer_id uuid NOT NULL REFERENCES partner_settlement_entries(id) ON DELETE RESTRICT,
  obligation_id uuid NOT NULL REFERENCES partner_settlement_entries(id) ON DELETE RESTRICT,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  PRIMARY KEY (transfer_id,obligation_id)
);
CREATE INDEX partner_settlement_allocation_obligation ON partner_settlement_transfer_allocations(obligation_id);
CREATE TRIGGER partner_settlement_allocations_immutable BEFORE UPDATE OR DELETE ON partner_settlement_transfer_allocations
FOR EACH ROW EXECUTE FUNCTION protect_partner_settlement_entry();

CREATE FUNCTION validate_partner_settlement_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE partner_id uuid;
BEGIN
  SELECT stock_owner_partner_id INTO partner_id FROM order_role_snapshots WHERE order_id=NEW.order_id;
  IF partner_id IS NULL OR COALESCE(NEW.debtor_partner_id, NEW.creditor_partner_id) IS DISTINCT FROM partner_id THEN
    RAISE EXCEPTION 'Settlement must reference the stock owner' USING ERRCODE='23514';
  END IF;
  IF NEW.kind='OBLIGATION' AND NOT (CASE NEW.source_kind
    WHEN 'MONEY' THEN EXISTS (SELECT 1 FROM order_money_entries WHERE id=NEW.source_id AND order_id=NEW.order_id)
    WHEN 'RETURN' THEN EXISTS (SELECT 1 FROM returns WHERE id=NEW.source_id AND order_id=NEW.order_id AND status='COMPLETED')
    WHEN 'CANCEL' THEN NEW.source_id=NEW.order_id AND EXISTS (SELECT 1 FROM orders WHERE id=NEW.order_id AND status='CANCELLED')
    ELSE false END) THEN
    RAISE EXCEPTION 'Settlement obligation must reference an order fact' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER partner_settlement_source BEFORE INSERT ON partner_settlement_entries
FOR EACH ROW EXECUTE FUNCTION validate_partner_settlement_source();

CREATE FUNCTION validate_partner_settlement_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  transfer partner_settlement_entries;
  obligation partner_settlement_entries;
BEGIN
  SELECT * INTO transfer FROM partner_settlement_entries WHERE id=NEW.transfer_id FOR UPDATE;
  SELECT * INTO obligation FROM partner_settlement_entries WHERE id=NEW.obligation_id FOR UPDATE;
  IF transfer.kind IS DISTINCT FROM 'TRANSFER' OR obligation.kind IS DISTINCT FROM 'OBLIGATION'
    OR transfer.order_id IS DISTINCT FROM obligation.order_id
    OR transfer.debtor_partner_id IS DISTINCT FROM obligation.debtor_partner_id
    OR transfer.creditor_partner_id IS DISTINCT FROM obligation.creditor_partner_id
    OR NEW.amount_minor + COALESCE((SELECT sum(amount_minor) FROM partner_settlement_transfer_allocations
      WHERE transfer_id=NEW.transfer_id),0) > transfer.amount_minor
    OR NEW.amount_minor + COALESCE((SELECT sum(amount_minor) FROM partner_settlement_transfer_allocations
      WHERE obligation_id=NEW.obligation_id),0) > obligation.amount_minor THEN
    RAISE EXCEPTION 'Invalid settlement allocation' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER partner_settlement_allocation BEFORE INSERT ON partner_settlement_transfer_allocations
FOR EACH ROW EXECUTE FUNCTION validate_partner_settlement_allocation();

COMMIT;
