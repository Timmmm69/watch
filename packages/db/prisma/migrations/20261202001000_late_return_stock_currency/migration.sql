CREATE OR REPLACE FUNCTION validate_inventory_movement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev inventory_movements; stock inventory_items; reservation inventory_reservations;
  line order_items; returned return_items; free_q integer; free_v integer; known_v integer;
  unknown_q integer; allocated integer; cumulative_q bigint; item_q bigint;
BEGIN
  SELECT * INTO stock FROM inventory_items WHERE variant_id=NEW.variant_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing InventoryItem' USING ERRCODE='23503'; END IF;
  SELECT * INTO prev FROM inventory_movements WHERE variant_id=NEW.variant_id ORDER BY sequence DESC LIMIT 1;
  IF NEW.kind='INITIALIZATION' THEN
    IF prev.id IS NOT NULL OR NEW.sequence<>1 OR stock.native_initialization_id IS DISTINCT FROM NEW.initialization_id THEN
      RAISE EXCEPTION 'Initialization must be explicit and once' USING ERRCODE='23514';
    END IF;
    IF NEW.quantity=0 AND NEW.procurement_cost_minor IS DISTINCT FROM 0 THEN
      RAISE EXCEPTION 'Empty opening stock has known zero cost' USING ERRCODE='23514';
    END IF;
    free_q:=NEW.quantity; free_v:=NEW.procurement_cost_minor; known_v:=0; unknown_q:=0;
  ELSE
    IF prev.id IS NULL OR NEW.sequence::bigint<>prev.sequence::bigint+1
      OR NEW.on_hand_after::bigint<>prev.on_hand_after::bigint+NEW.on_hand_delta
      OR NEW.reserved_quantity_after::bigint<>prev.reserved_quantity_after::bigint+NEW.reserved_delta THEN
      RAISE EXCEPTION 'Movement must extend the native journal without gaps' USING ERRCODE='23514';
    END IF;
    free_q:=prev.on_hand_after-prev.reserved_quantity_after;
    free_v:=prev.free_value_after_minor; known_v:=prev.reserved_known_value_after_minor; unknown_q:=prev.reserved_unknown_quantity_after;
    IF NEW.kind IN ('RESERVE','RELEASE','SHIPMENT') THEN
      SELECT * INTO reservation FROM inventory_reservations WHERE id=NEW.reservation_id;
      IF reservation.variant_id IS DISTINCT FROM NEW.variant_id OR NOT order_uses_native_inventory(reservation.order_id)
        OR NEW.quantity<>reservation.quantity OR NEW.procurement_cost_minor IS DISTINCT FROM reservation.allocated_procurement_cost_minor THEN
        RAISE EXCEPTION 'Movement must match its original reservation' USING ERRCODE='23514';
      END IF;
      IF NEW.kind='RESERVE' THEN
        IF NEW.quantity>free_q OR free_q=0 THEN RAISE EXCEPTION 'Insufficient free stock' USING ERRCODE='23514'; END IF;
        allocated:=procurement_slice(free_v,free_q,0,NEW.quantity);
        IF NEW.procurement_cost_minor IS DISTINCT FROM allocated THEN
          RAISE EXCEPTION 'Reserve must use the free pool basis' USING ERRCODE='23514';
        END IF;
        free_v:=free_v-allocated; free_q:=free_q-NEW.quantity;
        known_v:=known_v+COALESCE(allocated,0);
        unknown_q:=unknown_q+CASE WHEN allocated IS NULL THEN NEW.quantity ELSE 0 END;
      ELSE
        IF NOT EXISTS (SELECT 1 FROM inventory_movements WHERE reservation_id=NEW.reservation_id AND kind='RESERVE') THEN
          RAISE EXCEPTION 'Terminal movement requires original reservation movement' USING ERRCODE='23514';
        END IF;
        known_v:=known_v-COALESCE(NEW.procurement_cost_minor,0);
        unknown_q:=unknown_q-CASE WHEN NEW.procurement_cost_minor IS NULL THEN NEW.quantity ELSE 0 END;
        IF NEW.kind='RELEASE' THEN
          free_v:=CASE WHEN free_q=0 THEN NEW.procurement_cost_minor ELSE free_v+NEW.procurement_cost_minor END;
          free_q:=free_q+NEW.quantity;
        END IF;
      END IF;
    ELSIF NEW.kind IN ('RETURN_INSPECTION','SHIPMENT_LOSS') THEN
      SELECT * INTO returned FROM return_items WHERE id=NEW.return_item_id;
      SELECT * INTO line FROM order_items WHERE id=returned.order_item_id FOR UPDATE;
      IF line.variant_id IS DISTINCT FROM NEW.variant_id OR NOT order_uses_native_inventory(line.order_id)
        OR NOT EXISTS (SELECT 1 FROM inventory_reservations r JOIN inventory_movements m ON m.reservation_id=r.id
          WHERE r.order_id=line.order_id AND r.variant_id=line.variant_id AND m.kind='SHIPMENT') THEN
        RAISE EXCEPTION 'Physical return requires a shipped native line' USING ERRCODE='23514';
      END IF;
      SELECT COALESCE(sum(m.quantity),0), COALESCE(sum(m.quantity) FILTER (WHERE m.return_item_id=NEW.return_item_id),0)
        INTO cumulative_q,item_q FROM inventory_movements m JOIN return_items ri ON ri.id=m.return_item_id
        WHERE ri.order_item_id=line.id AND m.kind IN ('RETURN_INSPECTION','SHIPMENT_LOSS');
      IF cumulative_q<>NEW.returned_quantity_before OR cumulative_q+NEW.quantity>line.quantity OR item_q+NEW.quantity>returned.quantity
        OR NEW.procurement_cost_minor IS DISTINCT FROM procurement_slice(line.allocated_procurement_cost_minor,line.quantity,cumulative_q::integer,NEW.quantity)
        OR NEW.saleable_cost_minor IS DISTINCT FROM procurement_slice(line.allocated_procurement_cost_minor,line.quantity,cumulative_q::integer,NEW.saleable_quantity) THEN
        RAISE EXCEPTION 'Physical return quantity/cumulative original cost mismatch' USING ERRCODE='23514';
      END IF;
      IF NEW.saleable_quantity>0 THEN
        -- Preserve the recovered value in the original order currency on the journal.
        -- A live stock pool in a different currency gets an unknown value.
        free_v:=CASE WHEN EXISTS (
          SELECT 1 FROM orders o JOIN shop_settings s ON s.singleton_id=1
          WHERE o.id=line.order_id AND o.currency<>s.currency
        ) THEN NULL WHEN free_q=0 THEN NEW.saleable_cost_minor ELSE free_v+NEW.saleable_cost_minor END;
        free_q:=free_q+NEW.saleable_quantity;
      END IF;
    ELSIF NEW.kind='VALUATION' THEN
      IF free_q=0 AND NEW.procurement_cost_minor<>0 THEN
        RAISE EXCEPTION 'Empty free pool has known zero cost' USING ERRCODE='23514';
      END IF;
      free_v:=NEW.procurement_cost_minor;
    ELSIF NEW.on_hand_delta>0 THEN
      free_v:=CASE WHEN free_q=0 THEN NEW.procurement_cost_minor ELSE free_v+NEW.procurement_cost_minor END;
      free_q:=free_q+NEW.quantity;
    ELSE
      IF -NEW.quantity>free_q OR free_q=0 THEN RAISE EXCEPTION 'Correction exceeds free quantity' USING ERRCODE='23514'; END IF;
      allocated:=procurement_slice(free_v,free_q,0,-NEW.quantity);
      IF NEW.procurement_cost_minor IS DISTINCT FROM allocated THEN RAISE EXCEPTION 'Correction cost mismatch' USING ERRCODE='23514'; END IF;
      free_v:=free_v-allocated; free_q:=free_q+NEW.quantity;
    END IF;
  END IF;
  IF free_q=0 THEN free_v:=0; END IF;
  IF NEW.on_hand_after-NEW.reserved_quantity_after<>free_q OR NEW.free_value_after_minor IS DISTINCT FROM free_v
    OR NEW.reserved_known_value_after_minor<>known_v OR NEW.reserved_unknown_quantity_after<>unknown_q THEN
    RAISE EXCEPTION 'Journal cost/quantity basis mismatch' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
