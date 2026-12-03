BEGIN;

ALTER TABLE shop_settings ADD COLUMN store_model jsonb;
ALTER TABLE product_fulfillment_roles
  ADD COLUMN model_pricing boolean NOT NULL DEFAULT false,
  ADD COLUMN inherited_model_version integer CHECK (inherited_model_version > 0),
  DROP CONSTRAINT product_fulfillment_roles_check,
  ADD CONSTRAINT product_fulfillment_commercial_roles CHECK (
    (stock_owner_partner_id IS NULL AND NOT fulfiller_is_partner AND (
      (model_pricing AND shop_share_unit_minor IS NOT NULL AND shop_share_unit_minor >= 0)
      OR (NOT model_pricing AND NOT payment_recipient_is_partner AND shop_share_unit_minor IS NULL)))
    OR (stock_owner_partner_id IS NOT NULL AND shop_share_unit_minor IS NOT NULL AND shop_share_unit_minor >= 0)
  );

ALTER TABLE order_role_snapshots
  DROP CONSTRAINT order_role_snapshots_check2,
  ADD CONSTRAINT order_payment_recipient CHECK (
    payment_recipient_partner_id IS NULL
    OR payment_recipient_partner_id IS NOT DISTINCT FROM COALESCE(stock_owner_partner_id, introduced_by_partner_id)
  );

-- Legacy referrals without a settlement-priced line stay on the commission ledger.
CREATE FUNCTION order_settlement_partner(order_id uuid) RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT COALESCE(r.stock_owner_partner_id, CASE WHEN EXISTS (
    SELECT 1 FROM order_items i JOIN order_item_shop_shares s ON s.order_item_id=i.id WHERE i.order_id=$1
  ) THEN r.introduced_by_partner_id END)
  FROM order_role_snapshots r WHERE r.order_id=$1
$$;

CREATE OR REPLACE FUNCTION validate_partner_settlement_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE partner_id uuid;
BEGIN
  SELECT order_settlement_partner(NEW.order_id) INTO partner_id;
  IF partner_id IS NULL OR COALESCE(NEW.debtor_partner_id, NEW.creditor_partner_id) IS DISTINCT FROM partner_id THEN
    RAISE EXCEPTION 'Settlement must reference the order settlement partner' USING ERRCODE='23514';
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

COMMIT;
