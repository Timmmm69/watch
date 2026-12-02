BEGIN;

-- Cash is immutable commercial evidence. NULL identifies the shop and a UUID identifies the partner who received/refunded it.
ALTER TABLE order_money_entries ADD COLUMN cash_holder_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
ALTER TABLE order_money_entries ADD CONSTRAINT order_money_cash_holder_correction CHECK (
  kind <> 'CORRECTION' OR corrects_entry_id IS NOT NULL
) NOT VALID;

CREATE TABLE partner_settlement_entries (
  id uuid PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  operation_key varchar(200) NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('OBLIGATION','TRANSFER')),
  debtor_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  creditor_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  amount_minor integer NOT NULL CHECK (amount_minor > 0),
  source_kind text CHECK (source_kind IN ('MONEY','RETURN','CANCEL')),
  source_id uuid,
  reference varchar(200),
  actor_user_id uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  occurred_at timestamptz(6) NOT NULL,
  created_at timestamptz(6) NOT NULL DEFAULT now(),
  CHECK (debtor_partner_id IS DISTINCT FROM creditor_partner_id),
  CHECK ((kind='TRANSFER') = (reference IS NOT NULL)),
  CHECK ((source_kind IS NULL) = (source_id IS NULL)),
  CHECK (kind='OBLIGATION' OR source_kind IS NULL)
);
CREATE UNIQUE INDEX partner_settlement_entry_source_key ON partner_settlement_entries(source_kind,source_id) WHERE source_id IS NOT NULL;
CREATE UNIQUE INDEX partner_settlement_transfer_reference_key ON partner_settlement_entries(reference) WHERE reference IS NOT NULL;
CREATE INDEX partner_settlement_order_occurred_idx ON partner_settlement_entries(order_id,occurred_at,id);

CREATE FUNCTION protect_partner_settlement_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Partner settlement entries are append only' USING ERRCODE='23514';
END $$;
CREATE TRIGGER partner_settlement_entries_immutable BEFORE UPDATE OR DELETE ON partner_settlement_entries
  FOR EACH ROW EXECUTE FUNCTION protect_partner_settlement_entry();

-- Corrections retain the receiving party from the fact they reverse. A separate assertion prevents cross-order links.
CREATE FUNCTION validate_order_money_cash_holder() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  original order_money_entries;
  payment_recipient uuid;
BEGIN
  IF NEW.kind='CORRECTION' THEN
    SELECT * INTO original FROM order_money_entries WHERE id=NEW.corrects_entry_id AND order_id=NEW.order_id;
    IF original.id IS NULL OR NEW.cash_holder_partner_id IS DISTINCT FROM original.cash_holder_partner_id THEN
      RAISE EXCEPTION 'Money correction must retain its cash holder' USING ERRCODE='23514';
    END IF;
  ELSE
    SELECT payment_recipient_partner_id INTO payment_recipient FROM order_role_snapshots WHERE order_id=NEW.order_id;
    IF NEW.cash_holder_partner_id IS DISTINCT FROM payment_recipient THEN
      RAISE EXCEPTION 'Cash holder must match the order payment recipient' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER order_money_cash_holder BEFORE INSERT ON order_money_entries
  FOR EACH ROW EXECUTE FUNCTION validate_order_money_cash_holder();

COMMIT;
