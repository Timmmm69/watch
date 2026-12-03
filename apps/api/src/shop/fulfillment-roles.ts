import type { Pool, PoolClient } from "pg";
import type { OrderRoleSnapshot, ProductFulfillmentInput } from "@watch/contracts";
import { inventoryTransaction } from "../inventory/native.js";
import { lockShopSettings, shopCheckoutProfile } from "./settings.js";

type Queryable = Pick<Pool, "query">;

export class FulfillmentRoleError extends Error {
  constructor(readonly code: "NOT_FOUND" | "EDIT_CONFLICT" | "PARTNER_UNAVAILABLE" | "STOCK_OWNER_LOCKED"
    | "SHARE_EXCEEDS_PRICE" | "PARTNER_FULFILLMENT_UNAVAILABLE") { super(code); }
}

export type ProductRole = {
  product_id: string;
  version: number;
  stock_owner_partner_id: string | null;
  fulfiller_is_partner: boolean;
  payment_recipient_is_partner: boolean;
  shop_share_unit_minor: number | null;
  model_pricing?: boolean;
  inherited_model_version?: number | null;
  partner_name: string | null;
  partner_active: boolean;
};

export async function fulfillmentRolesAvailable(db: Queryable) {
  return (await db.query<{ available: boolean }>(
    "SELECT to_regclass('order_role_snapshots') IS NOT NULL AS available")).rows[0]!.available;
}

export async function readProductFulfillmentRoles(db: Queryable, ids: string[]) {
  const rows = (await db.query<ProductRole>(`
    SELECT r.*, u.first_name AS partner_name, (p.status='ACTIVE' AND NOT u.is_blocked) IS TRUE AS partner_active
    FROM product_fulfillment_roles r LEFT JOIN partners p ON p.id=r.stock_owner_partner_id
    LEFT JOIN users u ON u.id=p.user_id WHERE r.product_id=ANY($1::uuid[])`, [ids])).rows;
  return new Map(rows.map(row => [row.product_id, row]));
}

export function partnerRole(role: ProductRole | undefined): role is ProductRole & {
  stock_owner_partner_id: string; shop_share_unit_minor: number;
} {
  return !!role?.stock_owner_partner_id;
}

export function modelSettlement(role: ProductRole | undefined, referrer: string | null) {
  return !!role?.model_pricing && (partnerRole(role) || referrer !== null);
}

export function modelReferralReward(role: ProductRole | undefined, referrer: string | null, priceMinor: number) {
  if (!referrer || !role?.model_pricing || (role.stock_owner_partner_id ?? referrer) !== referrer) return null;
  return Math.max(0, priceMinor - (role.shop_share_unit_minor ?? 0));
}

export function cartFulfillment(lines: { variantId: string; productId: string; priceMinor: number }[],
  roles: Map<string, ProductRole>, partnersEnabled: boolean, referrer: string | null = null) {
  const groups = new Map<string, { variantIds: string[]; fulfiller: string; paymentRecipient: string }>();
  let unavailable = false;
  for (const line of lines) {
    const role = roles.get(line.productId);
    const settled = modelSettlement(role, referrer);
    const owner = role?.stock_owner_partner_id;
    const partnerPayment = !!role?.payment_recipient_is_partner && (owner || settled);
    const key = [owner ?? "SHOP", !!role?.fulfiller_is_partner, !!partnerPayment, settled].join("/");
    const partner = role?.partner_name || "Партнёр";
    const group = groups.get(key) ?? { variantIds: [],
      fulfiller: role?.fulfiller_is_partner ? partner : "Магазин",
      paymentRecipient: partnerPayment ? partner : "Магазин" };
    group.variantIds.push(line.variantId);
    groups.set(key, group);
    if ((owner && (!partnersEnabled || !role?.partner_active)) ||
      ((owner || settled) && (role?.shop_share_unit_minor ?? 0) > line.priceMinor))
      unavailable = true;
  }
  return { groups: [...groups.values()], issue: groups.size > 1 ? "SEPARATE_ORDERS" as const
    : unavailable ? "PARTNER_FULFILLMENT_UNAVAILABLE" as const : null };
}

export async function insertPartnerOrderRoles(client: PoolClient, orderId: string, introducedBy: string | null,
  role: ProductRole) {
  const owner = role.stock_owner_partner_id;
  await client.query(`INSERT INTO order_role_snapshots (order_id,introduced_by_partner_id,stock_owner_partner_id,
    fulfiller_partner_id,payment_recipient_partner_id,return_receiver_partner_id) VALUES ($1,$2,$3,$4,$5,$4)`,
  [orderId, introducedBy, owner, role.fulfiller_is_partner ? owner : null,
    role.payment_recipient_is_partner ? owner ?? introducedBy : null]);
}

export async function inheritProductRoles(client: PoolClient, productId: string) {
  const profile = await shopCheckoutProfile(client);
  const scheme = profile?.store_model?.scheme;
  if (!profile?.store_model) return;
  const partnerId = scheme?.stockOwner === "PARTNER" ? scheme.partnerId : null;
  if (partnerId && !(await activePartner(client, partnerId)).rowCount) throw new FulfillmentRoleError("PARTNER_UNAVAILABLE");
  await client.query(`INSERT INTO product_fulfillment_roles (product_id,version,stock_owner_partner_id,
    fulfiller_is_partner,payment_recipient_is_partner,shop_share_unit_minor,model_pricing,inherited_model_version)
    VALUES ($1,1,$2,$3,$4,$5,$6,$7)`, [productId, partnerId, partnerId !== null,
    scheme?.paymentRecipient === "PARTNER", scheme?.shopShareUnitMinor ?? null, !!scheme, profile.version]);
}

function activePartner(client: PoolClient, partnerId: string) {
  return client.query(`SELECT p.id FROM partners p JOIN users u ON u.id=p.user_id
    WHERE p.id=$1 AND p.status='ACTIVE' AND NOT u.is_blocked FOR SHARE OF p`, [partnerId]);
}

export async function readOrderRoles(db: Queryable, orderId: string) {
  if (!await fulfillmentRolesAvailable(db)) return undefined;
  return (await db.query<OrderRoleSnapshot>(`
    SELECT introduced_by_partner_id AS "introducedByPartnerId", stock_owner_partner_id AS "stockOwnerPartnerId",
      fulfiller_partner_id AS "fulfillerPartnerId", payment_recipient_partner_id AS "paymentRecipientPartnerId",
      return_receiver_partner_id AS "returnReceiverPartnerId"
    FROM order_role_snapshots WHERE order_id=$1`, [orderId])).rows[0];
}

export async function partnerOwnsRole(db: Queryable, userId: string, partnerId: string | null | undefined) {
  return !!partnerId && (await db.query("SELECT 1 FROM partners WHERE id=$1 AND user_id=$2", [partnerId, userId])).rowCount === 1;
}

export class FulfillmentRolesService {
  constructor(private readonly pool: Pool) {}

  async get(id: string, db: Queryable = this.pool) {
    if (!(await db.query("SELECT 1 FROM products WHERE id=$1", [id])).rowCount)
      throw new FulfillmentRoleError("NOT_FOUND");
    const roles = (await readProductFulfillmentRoles(db, [id])).get(id);
    const partners = (await db.query<{ id: string; name: string }>(`
      SELECT p.id, concat_ws(' ', u.first_name, u.last_name) AS name FROM partners p JOIN users u ON u.id=p.user_id
      WHERE (p.status='ACTIVE' AND NOT u.is_blocked) OR p.id=$1 ORDER BY name,p.id`, [roles?.stock_owner_partner_id ?? null])).rows;
    const locked = (await db.query<{ locked: boolean }>(`
      SELECT EXISTS(SELECT 1 FROM product_variants v WHERE v.product_id=$1 AND
        (EXISTS(SELECT 1 FROM order_items oi WHERE oi.variant_id=v.id) OR
         EXISTS(SELECT 1 FROM inventory_items i WHERE i.variant_id=v.id AND
          (COALESCE(i.native_on_hand,0)>0 OR COALESCE(i.native_reserved_quantity,0)>0)))) AS locked`, [id])).rows[0]!.locked;
    return { partners, stockOwnerLocked: locked, modelConfigured: !!(await shopCheckoutProfile(db))?.store_model,
      modelSource: roles?.inherited_model_version ? "INHERITED" : roles ? "OVERRIDE" : "EXISTING",
      settings: partnerRole(roles)
      ? { version: roles.version, stockOwner: "PARTNER" as const, partnerId: roles.stock_owner_partner_id,
        fulfiller: roles.fulfiller_is_partner ? "PARTNER" as const : "SHOP" as const,
        paymentRecipient: roles.payment_recipient_is_partner ? "PARTNER" as const : "SHOP" as const,
        shopShareUnitMinor: roles.shop_share_unit_minor }
      : { version: roles?.version ?? 0, stockOwner: "SHOP" as const,
        ...(roles?.model_pricing && roles.shop_share_unit_minor !== null ? { settlement: {
          paymentRecipient: roles.payment_recipient_is_partner ? "PARTNER" as const : "SHOP" as const,
          shopShareUnitMinor: roles.shop_share_unit_minor,
        } } : {}) } };
  }

  async set(id: string, input: ProductFulfillmentInput) {
    return inventoryTransaction(this.pool, async client => {
      // Checkout and cart take this lock shared. A checkout sees one revision for all its lines.
      await lockShopSettings(client, true);
      await client.query("SELECT pg_advisory_xact_lock_shared(1463899203,2)");
      const partner = input.stockOwner === "PARTNER" ? input : null;
      const settlement = input.stockOwner === "SHOP" ? input.settlement : undefined;
      const profile = await shopCheckoutProfile(client);
      if (settlement && !profile?.store_model?.scheme) throw new FulfillmentRoleError("PARTNER_FULFILLMENT_UNAVAILABLE");
      if (partner || settlement) {
        if (!profile || profile.currency !== "BYN" || !profile.partners_enabled
          || !(await client.query("SELECT 1 FROM inventory_authority")).rowCount)
          throw new FulfillmentRoleError("PARTNER_FULFILLMENT_UNAVAILABLE");
        if (partner && !(await activePartner(client, partner.partnerId)).rowCount)
          throw new FulfillmentRoleError("PARTNER_UNAVAILABLE");
      }
      await client.query("SELECT id FROM products WHERE id=$1 FOR UPDATE", [id]);
      const current = await this.get(id, client);
      if (current.settings.version !== input.version) throw new FulfillmentRoleError("EDIT_CONFLICT");
      const existingOwner = current.settings.stockOwner === "PARTNER" ? current.settings.partnerId : null;
      if (current.stockOwnerLocked && existingOwner !== (partner?.partnerId ?? null))
        throw new FulfillmentRoleError("STOCK_OWNER_LOCKED");
      const share = partner?.shopShareUnitMinor ?? settlement?.shopShareUnitMinor ?? null;
      if (share !== null && (await client.query(`SELECT 1 FROM product_variants WHERE product_id=$1 AND status<>'ARCHIVED' AND price_minor<$2`,
        [id, share])).rowCount) throw new FulfillmentRoleError("SHARE_EXCEEDS_PRICE");
      await client.query(`INSERT INTO product_fulfillment_roles (product_id,version,stock_owner_partner_id,
        fulfiller_is_partner,payment_recipient_is_partner,shop_share_unit_minor,model_pricing) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (product_id) DO UPDATE SET version=EXCLUDED.version, stock_owner_partner_id=EXCLUDED.stock_owner_partner_id,
          fulfiller_is_partner=EXCLUDED.fulfiller_is_partner, payment_recipient_is_partner=EXCLUDED.payment_recipient_is_partner,
          shop_share_unit_minor=EXCLUDED.shop_share_unit_minor, model_pricing=EXCLUDED.model_pricing,
          inherited_model_version=NULL`,
      [id, input.version+1, partner?.partnerId ?? null, partner?.fulfiller === "PARTNER",
        (partner?.paymentRecipient ?? settlement?.paymentRecipient) === "PARTNER",
        share, !!settlement || (!!partner && !!profile?.store_model?.scheme)]);
      return this.get(id, client);
    });
  }
}
