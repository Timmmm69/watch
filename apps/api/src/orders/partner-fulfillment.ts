import type { Pool } from "pg";
import { adminOrderTransitions, type OrderStatus, type PickupPoint } from "@watch/contracts";
import { returnableQuantitySql } from "../returns/availability.js";
import { FulfillmentRoleError } from "../shop/fulfillment-roles.js";

type TaskRow = {
  id: string; publicNumber: string; status: OrderStatus; pickupPoint: PickupPoint | null;
  totalMinor: number; currency: string; pickupReadyAt: Date | null;
  fulfiller: boolean; canReceiveReturn: boolean; contact: {
    recipientName: string | null; phone: string | null; address: string | null; comment: string | null;
  } | null;
  items: { id: string; title: string; quantity: number; returnableQuantity: number }[];
  returns: { id: string; status: string; items: {
    id: string; orderItemId: string; title: string; quantity: number; inspectedQuantity: number
  }[] }[];
};

export class PartnerFulfillmentService {
  constructor(private readonly pool: Pool, private readonly overdueSeconds?: number) {}

  private async partnerId(userId: string) {
    const row = (await this.pool.query<{ id: string }>("SELECT id FROM partners WHERE user_id=$1", [userId])).rows[0];
    if (!row) throw new FulfillmentRoleError("NOT_FOUND");
    return row.id;
  }

  private async stocks(partnerId: string, id?: string) {
    return (await this.pool.query(`
      SELECT v.id AS "variantId",v.sku,p.title,COALESCE(i.native_on_hand,0) AS "onHand",
        COALESCE(i.native_reserved_quantity,0) AS reserved,
        greatest(0,COALESCE(i.native_on_hand-i.native_reserved_quantity-i.safety_buffer,0)) AS available
      FROM product_fulfillment_roles r JOIN products p ON p.id=r.product_id
      JOIN product_variants v ON v.product_id=p.id LEFT JOIN inventory_items i ON i.variant_id=v.id
      WHERE r.stock_owner_partner_id=$1 AND ($2::uuid IS NULL OR v.id=$2)
      ORDER BY p.title,v.sku,v.id`, [partnerId, id ?? null])).rows;
  }

  private async orders(partnerId: string, id?: string) {
    const { rows } = await this.pool.query<TaskRow>(`
      SELECT o.id,o.public_number AS "publicNumber",o.status,o.pickup_point AS "pickupPoint",
        o.total_minor AS "totalMinor",o.currency,o.pickup_ready_at AS "pickupReadyAt",
        r.fulfiller_partner_id=$1 AS fulfiller,
        r.return_receiver_partner_id=$1 AND o.status IN ('SHIPPED','DELIVERED','COMPLETED') AS "canReceiveReturn",
        CASE WHEN d.redacted_at IS NULL AND ((r.fulfiller_partner_id=$1 AND
          o.status IN ('PLACED','CONFIRMED','FULFILLING','READY_FOR_PICKUP','SHIPPED'))
          OR (r.return_receiver_partner_id=$1 AND EXISTS
            (SELECT 1 FROM returns pending WHERE pending.order_id=o.id AND pending.status='REQUESTED')))
        THEN jsonb_build_object(
          'recipientName', d.recipient_name,
          'phone', CASE WHEN o.pickup_point IS NULL OR EXISTS
            (SELECT 1 FROM returns pending WHERE pending.order_id=o.id AND pending.status='REQUESTED') THEN d.phone END,
          'address', CASE WHEN r.fulfiller_partner_id=$1 AND o.status IN ('PLACED','CONFIRMED','FULFILLING','SHIPPED') THEN d.address END,
          'comment', CASE WHEN r.fulfiller_partner_id=$1 AND o.status IN ('PLACED','CONFIRMED','FULFILLING','READY_FOR_PICKUP','SHIPPED') THEN d.comment END
        ) END AS contact,
        (SELECT jsonb_agg(jsonb_build_object('id',i.id,'title',i.title_snapshot,'quantity',i.quantity,
          'returnableQuantity', CASE WHEN r.return_receiver_partner_id=$1 THEN ${returnableQuantitySql} ELSE 0 END) ORDER BY i.id)
          FROM order_items i WHERE i.order_id=o.id) AS items,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('id',rt.id,'status',rt.status,'items',(
          SELECT jsonb_agg(jsonb_build_object('id',ri.id,'orderItemId',ri.order_item_id,'title',i.title_snapshot,
            'quantity',ri.quantity,'inspectedQuantity',COALESCE((SELECT sum(m.quantity) FROM inventory_movements m WHERE m.return_item_id=ri.id),0))
            ORDER BY ri.id) FROM return_items ri JOIN order_items i ON i.id=ri.order_item_id WHERE ri.return_id=rt.id))
          ORDER BY rt.created_at,rt.id) FROM returns rt WHERE rt.order_id=o.id AND r.return_receiver_partner_id=$1),'[]'::jsonb) AS returns
      FROM order_role_snapshots r JOIN orders o ON o.id=r.order_id
      LEFT JOIN order_fulfillment_details d ON d.order_id=o.id
      WHERE (r.fulfiller_partner_id=$1 OR r.return_receiver_partner_id=$1 OR r.stock_owner_partner_id=$1)
        AND ($2::uuid IS NULL OR o.id=$2)
      ORDER BY (o.status IN ('PLACED','CONFIRMED','FULFILLING','READY_FOR_PICKUP','SHIPPED')) DESC,o.created_at DESC,o.id`,
    [partnerId, id ?? null]);
    const now = Date.now();
    return rows.map(({ fulfiller, pickupReadyAt, contact, pickupPoint, ...row }) => ({
      ...row, ...(contact ? { contact } : {}), ...(pickupPoint ? { pickupPoint } : {}),
      allowedActions: fulfiller ? adminOrderTransitions(row.status, !!pickupPoint) : [],
      overduePickup: !!(this.overdueSeconds !== undefined && pickupReadyAt && row.status === "READY_FOR_PICKUP"
        && now - pickupReadyAt.getTime() >= this.overdueSeconds * 1000)
    }));
  }

  async overview(userId: string) {
    const id = await this.partnerId(userId);
    const [stock, orders] = await Promise.all([this.stocks(id), this.orders(id)]);
    return { stock, orders };
  }

  async order(userId: string, orderId: string) {
    const order = (await this.orders(await this.partnerId(userId), orderId))[0];
    if (!order) throw new FulfillmentRoleError("NOT_FOUND");
    return order;
  }

  async stock(userId: string, variantId: string) {
    const row = (await this.stocks(await this.partnerId(userId), variantId))[0];
    if (!row) throw new FulfillmentRoleError("NOT_FOUND");
    return row;
  }
}
