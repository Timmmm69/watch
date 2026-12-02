BEGIN;

ALTER TYPE "OrderStatus" ADD VALUE 'READY_FOR_PICKUP';
ALTER TABLE shop_settings ADD COLUMN pickup_points jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(pickup_points) = 'array');
ALTER TABLE orders ADD COLUMN pickup_point jsonb, ADD COLUMN pickup_ready_at timestamptz(6);
ALTER TABLE orders ADD CONSTRAINT order_pickup_shape CHECK (
  (pickup_point IS NULL AND pickup_ready_at IS NULL AND status::text <> 'READY_FOR_PICKUP') OR
  (pickup_point IS NOT NULL AND inventory_mode IS NOT DISTINCT FROM 'native' AND origin <> 'DROPSHIPPER'
    AND jsonb_typeof(pickup_point) = 'object'
    AND pickup_point ?& ARRAY['id','name','address','hours']
    AND shipped_at IS NULL
    AND (status::text NOT IN ('READY_FOR_PICKUP','DELIVERED','COMPLETED') OR pickup_ready_at IS NOT NULL))
);

CREATE OR REPLACE FUNCTION validate_native_commercial_facts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE line order_items; parent orders;
BEGIN
  IF TG_TABLE_NAME='orders' THEN
    IF TG_OP='DELETE' THEN
      IF order_uses_native_inventory(OLD.id) THEN
        RAISE EXCEPTION 'Native Order history is immutable' USING ERRCODE='23514';
      END IF;
      RETURN OLD;
    END IF;
    IF NEW.inventory_mode IS DISTINCT FROM OLD.inventory_mode OR NEW.economic_regime IS DISTINCT FROM OLD.economic_regime OR NEW.origin IS DISTINCT FROM OLD.origin
      OR (order_uses_native_inventory(OLD.id) AND
        (to_jsonb(NEW)-ARRAY['status','updated_at','confirmed_at','fulfilling_at','shipped_at','delivered_at',
          'completed_at','cancelled_at','delivery_failed_at','completion_eligible_at','pickup_ready_at'])
        IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','updated_at','confirmed_at','fulfilling_at','shipped_at','delivered_at',
          'completed_at','cancelled_at','delivery_failed_at','completion_eligible_at','pickup_ready_at'])) THEN
      RAISE EXCEPTION 'Order regime/ownership/commercial facts are immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.pickup_ready_at IS DISTINCT FROM OLD.pickup_ready_at AND NOT (
      OLD.pickup_ready_at IS NULL AND NEW.pickup_ready_at IS NOT NULL
      AND OLD.status::text = 'FULFILLING' AND NEW.status::text = 'READY_FOR_PICKUP'
    ) THEN
      RAISE EXCEPTION 'Pickup readiness timestamp can only be recorded once' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP<>'INSERT' THEN
    IF order_uses_native_inventory(OLD.order_id) AND
      (TG_OP='DELETE' OR TG_TABLE_NAME='order_items'
        OR (to_jsonb(NEW)-ARRAY['status','released_at','consumed_at'])
          IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['status','released_at','consumed_at'])) THEN
      RAISE EXCEPTION 'Native commercial allocation is immutable' USING ERRCODE='23514';
    END IF;
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    IF NEW.economic_regime IS DISTINCT FROM OLD.economic_regime THEN
      RAISE EXCEPTION 'Cannot relabel historical economics' USING ERRCODE='23514';
    END IF;
  END IF;
  SELECT * INTO parent FROM orders WHERE id=NEW.order_id;
  IF NEW.economic_regime IS DISTINCT FROM parent.economic_regime THEN
    RAISE EXCEPTION 'Order and child regimes must match' USING ERRCODE='23514';
  END IF;
  IF NOT order_uses_native_inventory(NEW.order_id) AND NEW.allocated_procurement_cost_minor IS NOT NULL THEN
    RAISE EXCEPTION 'External orders cannot acquire native procurement allocations' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='inventory_reservations' AND order_uses_native_inventory(NEW.order_id) THEN
    SELECT * INTO line FROM order_items WHERE order_id=NEW.order_id AND variant_id=NEW.variant_id;
    IF NEW.quantity<>line.quantity OR NEW.allocated_procurement_cost_minor IS DISTINCT FROM line.allocated_procurement_cost_minor THEN
      RAISE EXCEPTION 'Reservation must preserve line allocation' USING ERRCODE='23514';
    END IF;
    IF TG_OP='UPDATE' AND OLD.status<>'ACTIVE' AND NEW.status<>OLD.status THEN
      RAISE EXCEPTION 'Terminal native reservation cannot reactivate' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION check_native_order_shape() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent orders; fulfillment order_fulfillment_details; target uuid; line_count bigint; line_total bigint;
BEGIN
  IF TG_TABLE_NAME='orders' THEN target:=COALESCE(NEW.id,OLD.id);
  ELSE target:=COALESCE(NEW.order_id,OLD.order_id); END IF;
  SELECT * INTO parent FROM orders WHERE id=target;
  IF order_uses_native_inventory(parent.id) THEN
    SELECT count(*),COALESCE(sum(line_total_minor),0) INTO line_count,line_total FROM order_items WHERE order_id=target;
    SELECT * INTO fulfillment FROM order_fulfillment_details WHERE order_id=target;
    IF line_count=0 OR line_total<>parent.subtotal_minor OR fulfillment.order_id IS NULL
      OR (fulfillment.redacted_at IS NULL AND (COALESCE(length(btrim(fulfillment.recipient_name)),0)=0
        OR COALESCE(length(btrim(fulfillment.phone)),0)=0
        OR (parent.pickup_point IS NULL AND COALESCE(length(btrim(fulfillment.address)),0)=0)
        OR (parent.pickup_point IS NOT NULL AND fulfillment.address IS NOT NULL))) THEN
      RAISE EXCEPTION 'Native Order requires matching lines and a real recipient' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END $$;

COMMIT;
