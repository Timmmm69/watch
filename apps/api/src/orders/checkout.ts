import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { lockShopSettings, shopChannels, shopCheckoutProfile } from "../shop/settings.js";
import { cartOffer } from "../shop/partner-rules.js";
import { cartFulfillment, fulfillmentRolesAvailable, insertPartnerOrderRoles, modelReferralReward, modelSettlement, partnerRole,
  readProductFulfillmentRoles, type ProductRole } from "../shop/fulfillment-roles.js";
import type { LegalDocumentRef, LegalDocumentType } from "@watch/config";
import { checkoutRequestSchema, MAX_CART_LINES, MAX_ORDER_TOTAL_MINOR, type CheckoutRequest, type CheckoutOrder, type PickupPoint } from "@watch/contracts";
import { computeInventoryAvailability, DEFAULT_INVENTORY_MAX_AGE_SECONDS, type InventorySourceStatus } from "../inventory/availability.js";
import { partnerProgramMutationAllowed, partnerTermsCurrent, type PartnerStatus } from "../partner/partner.js";
import { insertWithPublicNumberRetry } from "./order-number.js";
import { NativeInventoryService, allocateCost, type NativeStock } from "../inventory/native.js";
import { createOrderCommissions } from "../finance/commissions.js";

export class CheckoutError extends Error {
  constructor(public readonly code: "VALIDATION_ERROR" | "USER_BLOCKED" | "AUTH_REQUIRED" | "CART_EMPTY" | "CART_CHANGED"
    | "CART_LINE_LIMIT_EXCEEDED" | "ORDER_TOTAL_LIMIT_EXCEEDED" | "PRICE_CHANGED" | "OUT_OF_STOCK"
    | "INVENTORY_STALE" | "INVENTORY_UNKNOWN" | "TERMS_VERSION_CHANGED" | "IDEMPOTENCY_CONFLICT"
    | "PARTNER_REQUIRED" | "PARTNER_BLOCKED" | "TERMS_REACCEPT_REQUIRED" | "PRICE_BELOW_D" | "DELIVERY_UNAVAILABLE" | "PICKUP_POINT_UNAVAILABLE"
    | "INTERNAL_INVARIANT_VIOLATION", public readonly details: Record<string, unknown> = {}) { super(code); }
}

export function normalizeCheckout(input: unknown): CheckoutRequest {
  const parsed = checkoutRequestSchema.safeParse(input);
  if (!parsed.success) throw new CheckoutError("VALIDATION_ERROR");
  return parsed.data;
}

export function checkoutFingerprint(request: CheckoutRequest): string {
  // Re-parse so object insertion order, UUID case, optional comment and line order are canonical.
  return createHash("sha256").update(JSON.stringify(normalizeCheckout(request))).digest("hex");
}

interface StoredOrder {
  id: string; public_number: string; status: string; currency: string; subtotal_minor: number; total_minor: number;
  sales_terms_document_id: string; privacy_document_id: string; sales_terms_accepted_at: Date;
  privacy_acknowledged_at: Date; created_at: Date; request_fingerprint: string;
  pickup_point?: PickupPoint | null;
}
function project(row: StoredOrder): CheckoutOrder {
  return { id: row.id, publicNumber: row.public_number, status: row.status, currency: row.currency,
    subtotalMinor: row.subtotal_minor, totalMinor: row.total_minor, salesTermsDocumentId: row.sales_terms_document_id,
    privacyDocumentId: row.privacy_document_id, salesTermsAcceptedAt: row.sales_terms_accepted_at.toISOString(),
    privacyAcknowledgedAt: row.privacy_acknowledged_at.toISOString(), createdAt: row.created_at.toISOString(),
    ...(row.pickup_point ? { pickupPoint: row.pickup_point } : {}) };
}
interface Line { variant_id: string; quantity: number; accepted_offer?: string | null }
interface CommercialRow {
  id: string; product_id: string; sku: string; attributes: unknown; price_minor: number; currency: string;
  partner_commission_unit_minor: number; supplier_settlement_unit_minor: number | null; status: string;
  product_status: string; title: string; supplier_id: string;
}
interface InventoryRow {
  source_status: InventorySourceStatus; source_quantity: number | null; safety_buffer: number;
  last_successful_sync_at: Date | null;
}
function checkedMoney(value: bigint): number {
  if (value < 0n || value > 2_147_483_647n) throw new CheckoutError("ORDER_TOTAL_LIMIT_EXCEEDED");
  return Number(value);
}

export class CheckoutService {
  constructor(private readonly pool: Pool, private readonly currency: string,
    private readonly legal: Partial<Record<LegalDocumentType, LegalDocumentRef>>,
    private readonly maxAgeSeconds = DEFAULT_INVENTORY_MAX_AGE_SECONDS, private readonly configurableShop = false) {}

  private async currentDocument(client: PoolClient, type: LegalDocumentType, now: Date) {
    const ref = this.legal[type];
    if (!ref) throw new CheckoutError("TERMS_VERSION_CHANGED");
    const row = (await client.query<{ id: string; requires_reacceptance: boolean }>(`
      SELECT id, requires_reacceptance FROM legal_documents
      WHERE id = $1 AND type = $2::"LegalDocumentType" AND version = $3 AND effective_at <= $4`,
    [ref.id, type, ref.version, now])).rows[0];
    if (!row) throw new CheckoutError("TERMS_VERSION_CHANGED");
    return row;
  }

  async checkout(buyerId: string, key: unknown, input: unknown): Promise<{ order: CheckoutOrder; created: boolean }> {
    if (typeof key !== "string" || key.length < 1 || key.length > 100 || key.trim().length === 0) {
      throw new CheckoutError("VALIDATION_ERROR");
    }
    const request = normalizeCheckout(input);
    const fingerprint = checkoutFingerprint(request);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      if (this.configurableShop) await lockShopSettings(client);
      // Before Buyer/Partner/catalog locks: serialize legacy checkout with cutover.
      await client.query("SELECT pg_advisory_xact_lock_shared(1463899203,2)");
      const buyer = (await client.query<{ is_blocked: boolean }>("SELECT is_blocked FROM users WHERE id = $1 FOR UPDATE", [buyerId])).rows[0];
      if (!buyer) throw new CheckoutError("AUTH_REQUIRED");
      if (buyer.is_blocked) throw new CheckoutError("USER_BLOCKED");
      const existing = (await client.query<StoredOrder>("SELECT * FROM orders WHERE buyer_user_id = $1 AND idempotency_key = $2", [buyerId, key])).rows[0];
      if (existing) {
        if (existing.request_fingerprint !== fingerprint) throw new CheckoutError("IDEMPOTENCY_CONFLICT");
        await client.query("COMMIT");
        return { order: project(existing), created: false };
      }
      const native = (await client.query("SELECT 1 FROM inventory_authority")).rowCount !== 0;
      const profile = this.configurableShop ? await shopCheckoutProfile(client) : undefined;
      let pickupPoint: PickupPoint | undefined;
      if ("pickupPointId" in request) {
        const point = profile?.pickup_points.find(point => point.id === request.pickupPointId && point.enabled);
        if (!native || !profile || profile.fulfillment === "DELIVERY" || !point)
          throw new CheckoutError("PICKUP_POINT_UNAVAILABLE");
        const { enabled, ...snapshot } = point;
        pickupPoint = snapshot;
      } else if (profile?.fulfillment === "PICKUP") {
        throw new CheckoutError("DELIVERY_UNAVAILABLE");
      }
      const contextAwareNative = native && (await client.query<{ exists: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='carts'::regclass AND attname='purchase_channel' AND NOT attisdropped) AS exists")).rows[0]!.exists;
      const inventoryService = new NativeInventoryService(this.pool);
      // Use the serialization time after waiting for Buyer, rather than a stale BEGIN timestamp.
      const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      const cart = contextAwareNative
        ? (await client.query<{ id: string; purchase_channel: "DIRECT" | "REFERRAL"; attribution_touch_id: string | null; attribution_expires_at: Date | null }>("SELECT id,purchase_channel,attribution_touch_id,attribution_expires_at FROM carts WHERE buyer_user_id = $1 FOR UPDATE", [buyerId])).rows[0]
        : (await client.query<{ id: string; purchase_channel?: "DIRECT" | "REFERRAL"; attribution_touch_id?: string | null; attribution_expires_at?: Date | null }>("SELECT id FROM carts WHERE buyer_user_id = $1 FOR UPDATE", [buyerId])).rows[0];
      if (!cart) throw new CheckoutError("CART_EMPTY");
      const currency = profile?.currency ?? this.currency;
      const channels = shopChannels(profile);
      if (cart.purchase_channel === "REFERRAL" && !channels.REFERRAL) {
        throw new CheckoutError("CART_CHANGED", { reason: "REFERRAL_UNAVAILABLE" });
      }
      if (cart.purchase_channel !== "REFERRAL" && !channels.DIRECT)
        throw new CheckoutError("CART_CHANGED", { reason: "DIRECT_UNAVAILABLE" });
      const touch = contextAwareNative && cart.purchase_channel === "REFERRAL" && cart.attribution_touch_id && cart.attribution_expires_at && cart.attribution_expires_at > now
        ? (await client.query<{ id: string; partner_id: string }>(`SELECT t.id,t.partner_id FROM attribution_touches t JOIN referral_links l ON l.id=t.referral_link_id
            WHERE t.id=$1 AND t.buyer_user_id=$2 AND t.expires_at>$3 AND l.status='ACTIVE'`, [cart.attribution_touch_id,buyerId,now])).rows[0]
        : !contextAwareNative ? (await client.query<{ id: string; partner_id: string }>(`SELECT id,partner_id FROM attribution_touches WHERE buyer_user_id=$1 AND occurred_at <= $2 AND expires_at > $2 ORDER BY occurred_at DESC,id DESC LIMIT 1`,[buyerId,now])).rows[0] : undefined;
      if (contextAwareNative && cart.purchase_channel === "REFERRAL" && !touch) throw new CheckoutError("CART_CHANGED", { reason: "REFERRAL_UNAVAILABLE" });
      const quoteEnabled = this.configurableShop && contextAwareNative;
      const lines = (await client.query<Line>(`SELECT variant_id, quantity${quoteEnabled ? ", accepted_offer" : ""}
        FROM cart_items WHERE cart_id = $1 ORDER BY variant_id`, [cart.id])).rows;
      if (!lines.length) throw new CheckoutError("CART_EMPTY");
      if (lines.length > MAX_CART_LINES) throw new CheckoutError("CART_LINE_LIMIT_EXCEEDED");
      const ids = lines.map((line) => line.variant_id);
      const ownership = (await client.query<{ product_id: string }>("SELECT product_id FROM product_variants WHERE id = ANY($1::uuid[])", [ids])).rows;
      const products = [...new Set(ownership.map((row) => row.product_id))].sort();
      const supportsRoles = quoteEnabled && await fulfillmentRolesAvailable(client);
      let roles = supportsRoles ? await readProductFulfillmentRoles(client, products) : new Map<string, ProductRole>();
      const partnerIds = [...new Set([...roles.values()].flatMap(role => role.stock_owner_partner_id ?? [])
        .concat(touch ? [touch.partner_id] : []))].sort();
      if (partnerIds.length)
        await client.query("SELECT id FROM partners WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [partnerIds]);
      if (supportsRoles && partnerIds.length) roles = await readProductFulfillmentRoles(client, products);
      let eligible = false;
      if (touch) {
        const partner = (await client.query<{ id: string; user_id: string; status: PartnerStatus }>(
          "SELECT id, user_id, status FROM partners WHERE id = $1 FOR UPDATE", [touch.partner_id])).rows[0]!;
        const terms = await this.currentDocument(client, "PARTNER_TERMS", now);
        const accepted = (await client.query("SELECT 1 FROM partner_terms_acceptances WHERE partner_id = $1 AND legal_document_id = $2", [partner.id, terms.id])).rowCount !== 0;
        const user = (await client.query<{ is_blocked: boolean }>("SELECT is_blocked FROM users WHERE id = $1", [partner.user_id])).rows[0];
        eligible = partner.user_id !== buyerId && partnerProgramMutationAllowed({ userBlocked: user?.is_blocked ?? true,
          partnerStatus: partner.status, partnerTermsCurrent: partnerTermsCurrent(terms.requires_reacceptance, accepted) });
      }
      // Serialize a selected referral with revocation before any stock or money write.
      if (contextAwareNative && touch) {
        const activeLink = await client.query(`SELECT l.id FROM referral_links l
          JOIN attribution_touches t ON t.referral_link_id=l.id
          WHERE t.id=$1 AND l.status='ACTIVE' AND t.expires_at>clock_timestamp()
          FOR SHARE OF l`, [touch.id]);
        if (!activeLink.rowCount) throw new CheckoutError("CART_CHANGED", { reason: "REFERRAL_UNAVAILABLE" });
      }
      if (contextAwareNative && cart.purchase_channel === "REFERRAL" && !eligible) {
        throw new CheckoutError("CART_CHANGED", { reason: "REFERRAL_UNAVAILABLE" });
      }
      const referrer = eligible ? touch!.partner_id : null;
      await client.query("SELECT id FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [products]);
      await client.query("SELECT id FROM product_variants WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [ids]);
      const commercial = (await client.query<CommercialRow>(`SELECT v.*, p.status AS product_status, p.title, p.supplier_id
        FROM product_variants v JOIN products p ON p.id = v.product_id WHERE v.id = ANY($1::uuid[]) ORDER BY v.id`, [ids])).rows;
      const fulfillment = cartFulfillment(commercial.map(row => ({ variantId: row.id, productId: row.product_id, priceMinor: row.price_minor })),
        roles, profile?.partners_enabled !== false, referrer);
      if (fulfillment.issue)
        throw new CheckoutError("CART_CHANGED", { reason: fulfillment.issue, groups: fulfillment.groups });
      const stocks = native ? await inventoryService.lockStock(client, ids) : new Map<string, NativeStock>();
      if (!native) await client.query("SELECT variant_id FROM inventory_items WHERE variant_id = ANY($1::uuid[]) ORDER BY variant_id FOR UPDATE", [ids]);
      const unavailable = commercial.filter((row) => row.status !== "ACTIVE" || row.product_status !== "ACTIVE").map((row) => row.id);
      if (unavailable.length) throw new CheckoutError("CART_CHANGED", { reason: "ITEM_UNAVAILABLE", affectedVariantIds: unavailable });
      if (commercial.length !== lines.length || commercial.some((row) => !products.includes(row.product_id) || row.currency !== currency)
        || new Set(commercial.map((row) => row.supplier_id)).size !== 1) throw new CheckoutError("INTERNAL_INVARIANT_VIOLATION");
      for (const line of lines) {
        if (native) {
          const stock = stocks.get(line.variant_id)!;
          if (!stock.native_initialization_id) throw new CheckoutError("INVENTORY_UNKNOWN", { affectedVariantIds: [line.variant_id] });
          if (stock.native_on_hand - stock.native_reserved_quantity - stock.safety_buffer < line.quantity)
            throw new CheckoutError("OUT_OF_STOCK", { affectedVariantIds: [line.variant_id] });
          continue;
        }
        const inventory = (await client.query<InventoryRow>("SELECT * FROM inventory_items WHERE variant_id = $1", [line.variant_id])).rows[0];
        // No Reservation locks after InventoryItem; re-read committed sums after the shared stock lock.
        const reserved = (await client.query<{ quantity: string }>("SELECT COALESCE(SUM(quantity), 0)::text AS quantity FROM inventory_reservations WHERE variant_id = $1 AND status = 'ACTIVE'", [line.variant_id])).rows[0]!.quantity;
        const availability = computeInventoryAvailability({ sourceStatus: inventory?.source_status ?? null,
          sourceQuantity: inventory?.source_quantity ?? null, lastSuccessfulSyncAt: inventory?.last_successful_sync_at ?? null,
          safetyBuffer: inventory?.safety_buffer ?? 0, activeReservations: Number(reserved), maxAgeSeconds: this.maxAgeSeconds, now: new Date() });
        const details = { affectedVariantIds: [line.variant_id] };
        if (availability.availability === "UNKNOWN") throw new CheckoutError("INVENTORY_UNKNOWN", details);
        if (availability.availability === "STALE") throw new CheckoutError("INVENTORY_STALE", details);
        if (availability.sellable < line.quantity) throw new CheckoutError("OUT_OF_STOCK", details);
      }
      if (lines.length !== request.items.length || lines.some((line, index) => line.variant_id !== request.items[index]!.variantId
        || line.quantity !== request.items[index]!.quantity)) throw new CheckoutError("CART_CHANGED");
      const changedPrices = commercial.filter((row, index) => row.price_minor !== request.items[index]!.expectedUnitPriceMinor).map((row) => row.id);
      if (changedPrices.length) throw new CheckoutError("PRICE_CHANGED", { affectedVariantIds: changedPrices });
      const offer = quoteEnabled ? await cartOffer(client, currency, touch?.id ?? null, commercial.map((row, index) => ({
        variantId: row.id, productId: row.product_id, priceMinor: row.price_minor, quantity: lines[index]!.quantity,
        legacyCommissionMinor: row.partner_commission_unit_minor, acceptedOffer: lines[index]!.accepted_offer ?? null,
        roleVersion: roles.get(row.product_id)?.version,
        useSettlement: modelReferralReward(roles.get(row.product_id), referrer, row.price_minor) !== null,
      }))) : undefined;
      const role = roles.get(commercial[0]!.product_id);
      const settles = role && (partnerRole(role) || modelSettlement(role, referrer));
      if (offer && (offer.confirmationRequired || ((request.offerToken || settles) && request.offerToken !== offer.token))) {
        throw new CheckoutError("CART_CHANGED", { reason: "OFFER_CHANGED" });
      }
      const quoted = new Map(offer?.lines.map(line => [line.variantId, line]));
      const commissionUnits = commercial.map(row => quoted.get(row.id)?.unitRewardMinor
        ?? (contextAwareNative && !eligible ? 0 : row.partner_commission_unit_minor));
      const incompatible = commercial.filter((row, index) => quoted.get(row.id)?.snapshot
        && row.supplier_settlement_unit_minor !== null && row.supplier_settlement_unit_minor + commissionUnits[index]! > row.price_minor);
      if (settles) for (const [index, row] of commercial.entries()) {
        const share = roles.get(row.product_id)!.shop_share_unit_minor!;
        if ((row.supplier_settlement_unit_minor ?? 0) > 0 || commissionUnits[index]! > share) incompatible.push(row);
      }
      if (incompatible.length) throw new CheckoutError("CART_CHANGED", { reason: "SETTLEMENT_EXCEEDS_PRICE",
        affectedVariantIds: incompatible.map(row => row.id) });
      const holdDays = offer?.holdDays ?? null;
      let total = 0n;
      let commissionGross = 0n;
      let settlementGross = 0n;
      const totals = commercial.map((row, index) => {
        const quantity = BigInt(lines[index]!.quantity);
        const lineTotal = checkedMoney(BigInt(row.price_minor) * quantity);
        commissionGross += BigInt(commissionUnits[index]!) * quantity;
        checkedMoney(commissionGross);
        if (row.supplier_settlement_unit_minor !== null) {
          settlementGross += BigInt(row.supplier_settlement_unit_minor) * quantity;
          checkedMoney(settlementGross);
        }
        total += BigInt(lineTotal);
        return lineTotal;
      });
      if (total > BigInt(MAX_ORDER_TOTAL_MINOR)) throw new CheckoutError("ORDER_TOTAL_LIMIT_EXCEEDED");
      const sales = await this.currentDocument(client, "SALES_TERMS", now);
      const privacy = await this.currentDocument(client, "PRIVACY", now);
      if (sales.id !== request.salesTermsDocumentId || privacy.id !== request.privacyDocumentId) throw new CheckoutError("TERMS_VERSION_CHANGED");
      const id = randomUUID();
      const order = await insertWithPublicNumberRetry(async (publicNumber) => {
        await client.query("SAVEPOINT order_number_insert");
        try {
          const row = (await client.query<StoredOrder>(`INSERT INTO orders
            (id, public_number, buyer_user_id, supplier_id, attribution_touch_id, partner_id_snapshot, commission_eligible_snapshot,
             currency, subtotal_minor, total_minor, sales_terms_document_id, privacy_document_id, sales_terms_accepted_at,
             privacy_acknowledged_at, idempotency_key, request_fingerprint, created_at, updated_at${native ? ", inventory_mode" : ""}${pickupPoint ? ", pickup_point" : ""}${holdDays !== null ? ", partner_hold_days_snapshot" : ""})
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,$11,$12,$12,$13,$14,$12,$12${native ? ", 'native'" : ""}${pickupPoint ? ", $15" : ""}${holdDays !== null ? `, $${pickupPoint ? 16 : 15}` : ""}) RETURNING *`,
          [id, publicNumber, buyerId, commercial[0]!.supplier_id, touch?.id ?? null, touch?.partner_id ?? null, eligible,
            currency, checkedMoney(total), sales.id, privacy.id, now, key, fingerprint, ...(pickupPoint ? [JSON.stringify(pickupPoint)] : []),
            ...(holdDays !== null ? [holdDays] : [])])).rows[0]!;
          await client.query("RELEASE SAVEPOINT order_number_insert");
          return row;
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT order_number_insert"); throw error; }
      });
      if (settles) await insertPartnerOrderRoles(client, id, touch?.partner_id ?? null, role);
      await client.query(`INSERT INTO order_fulfillment_details (order_id, recipient_name, phone, address, comment, created_at, updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$6)`, [id, request.recipientName, request.phone, "address" in request ? request.address : null, request.comment, now]);
      for (const [index, row] of commercial.entries()) {
        const snapshot = quoted.get(row.id)?.snapshot;
        const itemId = randomUUID();
        await client.query(`INSERT INTO order_items (id, order_id, variant_id, sku_snapshot, title_snapshot, attributes_snapshot,
          quantity, unit_price_minor, partner_commission_unit_snapshot_minor, supplier_settlement_unit_snapshot_minor, line_total_minor${native ? ", allocated_procurement_cost_minor" : ""}${snapshot ? ", partner_rule_snapshot" : ""})
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11${native ? ",$12" : ""}${snapshot ? ",$13" : ""})`, [itemId, id, row.id, row.sku, row.title, JSON.stringify(row.attributes),
          lines[index]!.quantity, row.price_minor, commissionUnits[index], row.supplier_settlement_unit_minor, totals[index], ...(native ? [allocateCost(stocks.get(row.id)!.native_free_value_minor,
            stocks.get(row.id)!.native_on_hand - stocks.get(row.id)!.native_reserved_quantity, lines[index]!.quantity)] : []),
          ...(snapshot ? [snapshot] : [])]);
        if (settles) await client.query("INSERT INTO order_item_shop_shares (order_item_id,unit_minor) VALUES ($1,$2)",
          [itemId, roles.get(row.product_id)!.shop_share_unit_minor]);
        if (native) await inventoryService.reserve(client, { actorUserId: buyerId, operationKey: `order:${id}:reserve`,
          reason: "Buyer checkout", occurredAt: now }, stocks.get(row.id)!, id, lines[index]!.quantity);
        else await client.query("INSERT INTO inventory_reservations (id, order_id, variant_id, quantity, created_at) VALUES ($1,$2,$3,$4,$5)",
          [randomUUID(), id, row.id, lines[index]!.quantity, now]);
      }
      await createOrderCommissions(client,id,now);
      const payload = { v: 1, orderId: id, publicNumber: order.public_number,
        ...(touch ? { partnerIdSnapshot: touch.partner_id } : {}), commissionEligibleSnapshot: eligible };
      await client.query(`INSERT INTO events (id, type, aggregate_type, aggregate_id, dedupe_key, payload, created_at)
        VALUES ($1,'ORDER_CREATED','Order',$2,$3,$4,$5)`, [randomUUID(), id, `order:${id}:created`, JSON.stringify(payload), now]);
      await client.query("DELETE FROM cart_items WHERE cart_id = $1", [cart.id]);
      if (contextAwareNative) await client.query("UPDATE carts SET purchase_channel='DIRECT',attribution_touch_id=NULL,attribution_expires_at=NULL,pending_attribution_touch_id=NULL,updated_at = $2 WHERE id = $1", [cart.id, now]);
      else await client.query("UPDATE carts SET updated_at = $2 WHERE id = $1", [cart.id, now]);
      await client.query("COMMIT");
      return { order: project(order), created: true };
    } catch (error) { await client.query("ROLLBACK"); throw error; }
    finally { client.release(); }
  }
}
