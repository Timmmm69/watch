CREATE TABLE partner_shop_rule_revisions (
  version integer PRIMARY KEY CHECK (version > 0),
  rule jsonb CHECK (jsonb_typeof(rule) = 'object'),
  hold_days integer NOT NULL CHECK (hold_days BETWEEN 0 AND 3650),
  minimum_payout_minor integer NOT NULL CHECK (minimum_payout_minor > 0),
  effective_at timestamptz(6) NOT NULL,
  changed_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE partner_product_rule_revisions (
  product_id uuid NOT NULL REFERENCES products(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  version integer NOT NULL CHECK (version > 0),
  rule jsonb CHECK (jsonb_typeof(rule) = 'object'),
  effective_at timestamptz(6) NOT NULL,
  changed_by uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  PRIMARY KEY (product_id, version)
);

ALTER TABLE cart_items ADD COLUMN accepted_offer text;
ALTER TABLE orders ADD COLUMN partner_hold_days_snapshot integer CHECK (partner_hold_days_snapshot BETWEEN 0 AND 3650);
ALTER TABLE order_items ADD COLUMN partner_rule_snapshot jsonb CHECK (jsonb_typeof(partner_rule_snapshot) = 'object');

CREATE FUNCTION protect_partner_rule_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    IF NEW.partner_hold_days_snapshot IS DISTINCT FROM OLD.partner_hold_days_snapshot THEN
      RAISE EXCEPTION 'Order partner hold snapshot is immutable' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.partner_rule_snapshot IS DISTINCT FROM OLD.partner_rule_snapshot
    OR (OLD.partner_rule_snapshot IS NOT NULL AND
      (NEW.partner_commission_unit_snapshot_minor, NEW.unit_price_minor, NEW.quantity)
      IS DISTINCT FROM (OLD.partner_commission_unit_snapshot_minor, OLD.unit_price_minor, OLD.quantity)) THEN
    RAISE EXCEPTION 'Order item partner rule snapshot is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER order_partner_hold_snapshot BEFORE UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION protect_partner_rule_snapshot();
CREATE TRIGGER order_items_partner_rule_snapshot BEFORE UPDATE ON order_items
  FOR EACH ROW EXECUTE FUNCTION protect_partner_rule_snapshot();
