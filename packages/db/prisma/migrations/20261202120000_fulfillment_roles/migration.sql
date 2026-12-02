CREATE TABLE product_fulfillment_roles (
  product_id uuid PRIMARY KEY REFERENCES products(id) ON DELETE RESTRICT,
  version integer NOT NULL CHECK (version > 0),
  stock_owner_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT,
  fulfiller_is_partner boolean NOT NULL,
  payment_recipient_is_partner boolean NOT NULL,
  shop_share_unit_minor integer,
  CHECK (
    (stock_owner_partner_id IS NULL AND NOT fulfiller_is_partner AND NOT payment_recipient_is_partner
      AND shop_share_unit_minor IS NULL)
    OR (stock_owner_partner_id IS NOT NULL AND shop_share_unit_minor IS NOT NULL AND shop_share_unit_minor >= 0)
  )
);
CREATE INDEX product_fulfillment_stock_owner ON product_fulfillment_roles(stock_owner_partner_id);

-- NULL in an operating role means the shop. Attribution retains its original meaning.
CREATE TABLE order_role_snapshots (
  order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  introduced_by_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT,
  stock_owner_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT,
  fulfiller_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT,
  payment_recipient_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT,
  return_receiver_partner_id uuid REFERENCES partners(id) ON DELETE RESTRICT,
  CHECK (fulfiller_partner_id IS NOT DISTINCT FROM return_receiver_partner_id),
  CHECK (fulfiller_partner_id IS NULL OR fulfiller_partner_id IS NOT DISTINCT FROM stock_owner_partner_id),
  CHECK (payment_recipient_partner_id IS NULL
    OR payment_recipient_partner_id IS NOT DISTINCT FROM stock_owner_partner_id)
);
CREATE INDEX order_roles_fulfiller ON order_role_snapshots(fulfiller_partner_id);
CREATE INDEX order_roles_stock_owner ON order_role_snapshots(stock_owner_partner_id);

CREATE TABLE order_item_shop_shares (
  order_item_id uuid PRIMARY KEY REFERENCES order_items(id) ON DELETE RESTRICT,
  unit_minor integer NOT NULL CHECK (unit_minor >= 0)
);

INSERT INTO order_role_snapshots (order_id, introduced_by_partner_id)
SELECT id, partner_id_snapshot FROM orders;

CREATE FUNCTION immutable_fulfillment_roles() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' AND TG_TABLE_NAME='order_role_snapshots' THEN
    IF NOT EXISTS (SELECT 1 FROM orders WHERE id=OLD.order_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'Order fulfillment roles and shares are immutable' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER immutable_order_roles BEFORE UPDATE OR DELETE ON order_role_snapshots
FOR EACH ROW EXECUTE FUNCTION immutable_fulfillment_roles();
CREATE TRIGGER immutable_order_item_shop_share BEFORE UPDATE OR DELETE ON order_item_shop_shares
FOR EACH ROW EXECUTE FUNCTION immutable_fulfillment_roles();

CREATE FUNCTION default_order_roles() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO order_role_snapshots (order_id, introduced_by_partner_id)
  VALUES (NEW.id, NEW.partner_id_snapshot)
  ON CONFLICT (order_id) DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER orders_default_roles AFTER INSERT ON orders
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION default_order_roles();
