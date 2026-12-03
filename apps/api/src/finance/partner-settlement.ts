import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { safeFinancialReferenceSchema, settlementAmount } from "@watch/contracts";

export class PartnerSettlementError extends Error {
  constructor(readonly code: "NOT_FOUND" | "VALIDATION_ERROR" | "IDEMPOTENCY_CONFLICT" | "NO_SETTLEMENT_DUE") { super(code); }
}

type RoleRow = {
  settlement_partner_id: string | null;
  payment_recipient_partner_id: string | null;
};

type SettlementDirection = { debtorPartnerId: string | null; creditorPartnerId: string | null };

const settlementRole = `SELECT COALESCE(r.stock_owner_partner_id, CASE WHEN EXISTS (
  SELECT 1 FROM order_items i JOIN order_item_shop_shares s ON i.id=s.order_item_id WHERE i.order_id=r.order_id
) THEN r.introduced_by_partner_id END) AS settlement_partner_id, r.payment_recipient_partner_id
FROM order_role_snapshots r WHERE r.order_id=$1`;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Confirmation = { operationKey: string; reference: string; occurredAt: Date; amountMinor: number;
  debtorPartnerId: string | null; creditorPartnerId: string | null };
const confirmationSchema = { safeParse(input: unknown): { success: true; data: Confirmation } | { success: false } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { success: false };
  const value = input as Record<string, unknown>, occurredAt = value.occurredAt;
  if (Object.keys(value).some(key => !["operationKey","reference","occurredAt","confirmed","amountMinor","debtorPartnerId","creditorPartnerId"].includes(key))
    || value.confirmed !== true || typeof value.operationKey !== "string" || !uuid.test(value.operationKey)
    || typeof value.reference !== "string" || !safeFinancialReferenceSchema.safeParse(value.reference).success
    || typeof occurredAt !== "string" || Number.isNaN(Date.parse(occurredAt)) || typeof value.amountMinor !== "number"
    || !Number.isInteger(value.amountMinor) || value.amountMinor <= 0 || value.amountMinor > 2_000_000_000
    || !(value.debtorPartnerId === null || typeof value.debtorPartnerId === "string" && uuid.test(value.debtorPartnerId))
    || !(value.creditorPartnerId === null || typeof value.creditorPartnerId === "string" && uuid.test(value.creditorPartnerId))
    || value.debtorPartnerId === value.creditorPartnerId) return { success: false };
  return { success: true, data: { operationKey: value.operationKey.toLowerCase(), reference: value.reference,
    occurredAt: new Date(occurredAt), amountMinor: value.amountMinor, debtorPartnerId: value.debtorPartnerId,
    creditorPartnerId: value.creditorPartnerId } as Confirmation };
} };

async function currentTarget(client: PoolClient, orderId: string, roles: RoleRow) {
  if (!roles.settlement_partner_id) return { amountMinor: 0, direction: null as SettlementDirection | null };
  const shares = await client.query<{ customer_minor: string; shop_minor: string; cash_minor: string; status: string }>(`
    SELECT COALESCE(sum(oi.unit_price_minor::bigint*(oi.quantity-COALESCE((SELECT sum(ri.quantity) FROM return_items ri
      JOIN returns r ON r.id=ri.return_id WHERE ri.order_item_id=oi.id AND r.status='COMPLETED'),0))),0)::text AS customer_minor,
      COALESCE(sum(s.unit_minor::bigint*(oi.quantity-COALESCE((SELECT sum(ri.quantity) FROM return_items ri
      JOIN returns r ON r.id=ri.return_id WHERE ri.order_item_id=oi.id AND r.status='COMPLETED'),0))),0)::text AS shop_minor
      ,COALESCE((SELECT sum(amount_minor) FROM order_money_entries WHERE order_id=$1
        AND cash_holder_partner_id IS NOT DISTINCT FROM $2),0)::text AS cash_minor
      ,(SELECT status::text FROM orders WHERE id=$1) AS status
    FROM order_items oi JOIN order_item_shop_shares s ON s.order_item_id=oi.id WHERE oi.order_id=$1`, [orderId, roles.payment_recipient_partner_id]);
  const active = !["CANCELLED", "DELIVERY_FAILED"].includes(shares.rows[0]!.status);
  const customer = active ? Number(shares.rows[0]!.customer_minor) : 0, shop = active ? Number(shares.rows[0]!.shop_minor) : 0;
  const partnerCollected = roles.payment_recipient_partner_id === roles.settlement_partner_id;
  return {
    amountMinor: settlementAmount(customer, shop, Number(shares.rows[0]!.cash_minor), partnerCollected),
    direction: partnerCollected
      ? { debtorPartnerId: roles.settlement_partner_id, creditorPartnerId: null }
      : { debtorPartnerId: null, creditorPartnerId: roles.settlement_partner_id },
  };
}

async function balance(client: PoolClient, orderId: string, direction: SettlementDirection, obligationsOnly = false) {
  const row = (await client.query<{ amount: string }>(`SELECT COALESCE(sum(CASE
      WHEN debtor_partner_id IS NOT DISTINCT FROM $2 AND creditor_partner_id IS NOT DISTINCT FROM $3
        THEN CASE WHEN kind='TRANSFER' THEN -amount_minor ELSE amount_minor END
      WHEN debtor_partner_id IS NOT DISTINCT FROM $3 AND creditor_partner_id IS NOT DISTINCT FROM $2
        THEN CASE WHEN kind='TRANSFER' THEN amount_minor ELSE -amount_minor END
      ELSE 0 END),0)::text AS amount
    FROM partner_settlement_entries WHERE order_id=$1${obligationsOnly ? " AND kind='OBLIGATION'" : ""}`,
  [orderId, direction.debtorPartnerId, direction.creditorPartnerId])).rows[0]!;
  return Number(row.amount);
}

/** Appends only the delta required by current cash, returns and immutable order-role snapshots. Caller holds the order lock. */
export async function reconcilePartnerSettlement(client: PoolClient, orderId: string, actorUserId: string,
  source: { kind: "MONEY" | "RETURN" | "CANCEL"; id: string }) {
  const roles = (await client.query<RoleRow>(settlementRole, [orderId])).rows[0];
  if (!roles || !roles.settlement_partner_id) return;
  const target = await currentTarget(client, orderId, roles);
  if (!target.direction) return;
  const prior = await client.query<{ id: string }>("SELECT id FROM partner_settlement_entries WHERE source_kind=$1 AND source_id=$2", [source.kind, source.id]);
  if (prior.rowCount) return;
  // Adjust commercial obligations independently from confirmed transfers. A late return or
  // cancellation after a paid transfer appends reverse debt and never rewrites the transfer.
  const obligations = await balance(client, orderId, target.direction, true);
  const delta = target.amountMinor - obligations;
  if (!delta) return;
  const direction = delta > 0 ? target.direction : { debtorPartnerId: target.direction.creditorPartnerId, creditorPartnerId: target.direction.debtorPartnerId };
  await client.query(`INSERT INTO partner_settlement_entries(id,order_id,operation_key,kind,debtor_partner_id,creditor_partner_id,amount_minor,
    source_kind,source_id,actor_user_id,occurred_at) VALUES($1,$2,$3,'OBLIGATION',$4,$5,$6,$7,$8,$9,clock_timestamp())`,
  [randomUUID(), orderId, `settlement:${source.kind.toLowerCase()}:${source.id}`, direction.debtorPartnerId, direction.creditorPartnerId,
    Math.abs(delta), source.kind, source.id, actorUserId]);
}

export class PartnerSettlementService {
  constructor(private readonly pool: Pool) {}

  async partnerOrderSummary(orderId: string, partnerId: string) {
    const role = (await this.pool.query<RoleRow>(settlementRole, [orderId])).rows[0];
    if (role?.settlement_partner_id !== partnerId) return undefined;
    const price = (await this.pool.query<{ earnings: number }>(`SELECT COALESCE(sum((i.unit_price_minor::bigint-s.unit_minor)*i.quantity),0)::int AS earnings
      FROM order_items i JOIN order_item_shop_shares s ON i.id=s.order_item_id WHERE i.order_id=$1`, [orderId])).rows[0]!;
    const { due } = await this.get(orderId);
    return {
      earningsAtCheckoutMinor: price.earnings,
      partnerReceivedPayment: role.payment_recipient_partner_id === partnerId,
      due: due ? { amountMinor: due.amountMinor, partnerOwesShop: due.debtorPartnerId === partnerId } : null,
    };
  }

  async get(orderId: string) {
    const order = (await this.pool.query<{ currency: string }>("SELECT currency FROM orders WHERE id=$1", [orderId])).rows[0];
    if (!order) throw new PartnerSettlementError("NOT_FOUND");
    const entries = (await this.pool.query(`SELECT id,kind,debtor_partner_id,creditor_partner_id,amount_minor,reference,source_kind,source_id,occurred_at
      FROM partner_settlement_entries WHERE order_id=$1 ORDER BY occurred_at,id`, [orderId])).rows;
    const allocations = (await this.pool.query<{ transfer_id: string; obligation_id: string; amount_minor: number }>(`SELECT a.transfer_id,a.obligation_id,a.amount_minor
      FROM partner_settlement_transfer_allocations a JOIN partner_settlement_entries e ON e.id=a.transfer_id WHERE e.order_id=$1 ORDER BY a.transfer_id,a.obligation_id`, [orderId])).rows;
    const balances = new Map<string, number>();
    for (const entry of entries) {
      const key = `${entry.debtor_partner_id ?? 'SHOP'}>${entry.creditor_partner_id ?? 'SHOP'}`;
      const sign = entry.kind === "TRANSFER" ? -1 : 1;
      balances.set(key, (balances.get(key) ?? 0) + sign * Number(entry.amount_minor));
    }
    const roles = (await this.pool.query<RoleRow>(settlementRole, [orderId])).rows[0];
    let due: { debtorPartnerId: string | null; creditorPartnerId: string | null; amountMinor: number } | null = null;
    if (roles?.settlement_partner_id) {
      const base = roles.payment_recipient_partner_id === roles.settlement_partner_id
        ? { debtorPartnerId: roles.settlement_partner_id, creditorPartnerId: null }
        : { debtorPartnerId: null, creditorPartnerId: roles.settlement_partner_id };
      const reverse = { debtorPartnerId: base.creditorPartnerId, creditorPartnerId: base.debtorPartnerId };
      const net = (balances.get(`${base.debtorPartnerId ?? 'SHOP'}>${base.creditorPartnerId ?? 'SHOP'}`) ?? 0)
        - (balances.get(`${reverse.debtorPartnerId ?? 'SHOP'}>${reverse.creditorPartnerId ?? 'SHOP'}`) ?? 0);
      if (net) due = { ...(net > 0 ? base : reverse), amountMinor: Math.abs(net) };
    }
    return { orderId, currency: order.currency, entries: entries.map(row => ({ id: row.id, kind: row.kind, debtorPartnerId: row.debtor_partner_id,
      creditorPartnerId: row.creditor_partner_id, amountMinor: Number(row.amount_minor), reference: row.reference, sourceKind: row.source_kind,
      sourceId: row.source_id, occurredAt: row.occurred_at.toISOString(), allocations: allocations.filter(a => a.transfer_id === row.id)
        .map(a => ({ obligationId: a.obligation_id, amountMinor: Number(a.amount_minor) })) })),
      settlements: [...balances.entries()].map(([direction, amountMinor]) => ({ direction, amountMinor })), due };
  }

  async confirm(actorUserId: string, orderId: string, input: unknown) {
    const parsed = confirmationSchema.safeParse(input);
    if (!parsed.success) throw new PartnerSettlementError("VALIDATION_ERROR");
    const data = parsed.data;
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      for (const key of [`partner-settlement:key:${data.operationKey}`, `partner-settlement:reference:${data.reference}`].sort())
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [key]);
      // Match the established Partner -> Order order. The Order row serializes settlement replay and reconciliation.
      const role = (await client.query<RoleRow>(settlementRole, [orderId])).rows[0];
      const partnerIds = [...new Set([role?.settlement_partner_id, role?.payment_recipient_partner_id].filter((id): id is string => !!id))].sort();
      if (partnerIds.length) await client.query("SELECT id FROM partners WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [partnerIds]);
      const order = (await client.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [orderId])).rows[0];
      if (!order) throw new PartnerSettlementError("NOT_FOUND");
      const { now } = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!;
      if (data.occurredAt > now) throw new PartnerSettlementError("VALIDATION_ERROR");
      const roles = (await client.query<RoleRow>(settlementRole, [orderId])).rows[0];
      if (!roles?.settlement_partner_id) throw new PartnerSettlementError("NO_SETTLEMENT_DUE");
      const existing = (await client.query("SELECT * FROM partner_settlement_entries WHERE operation_key=$1 OR reference=$2", [data.operationKey, data.reference])).rows;
      if (existing.length) {
        const old = existing[0];
        if (existing.length !== 1 || old.kind !== "TRANSFER" || old.order_id !== orderId || old.operation_key !== data.operationKey
          || old.amount_minor !== data.amountMinor || old.debtor_partner_id !== data.debtorPartnerId || old.creditor_partner_id !== data.creditorPartnerId
          || old.reference !== data.reference || new Date(old.occurred_at).getTime() !== data.occurredAt.getTime())
          throw new PartnerSettlementError("IDEMPOTENCY_CONFLICT");
        await client.query("COMMIT"); return this.get(orderId);
      }
      const target = await currentTarget(client, orderId, roles);
      if (!target.direction) throw new PartnerSettlementError("NO_SETTLEMENT_DUE");
      const normalized = await balance(client, orderId, target.direction);
      const direction = normalized >= 0 ? target.direction : { debtorPartnerId: target.direction.creditorPartnerId, creditorPartnerId: target.direction.debtorPartnerId };
      const amount = Math.abs(normalized);
      if (!amount || amount !== data.amountMinor || direction.debtorPartnerId !== data.debtorPartnerId
        || direction.creditorPartnerId !== data.creditorPartnerId) throw new PartnerSettlementError("NO_SETTLEMENT_DUE");
      const transferId = randomUUID();
      await client.query(`INSERT INTO partner_settlement_entries(id,order_id,operation_key,kind,debtor_partner_id,creditor_partner_id,amount_minor,
        reference,actor_user_id,occurred_at) VALUES($1,$2,$3,'TRANSFER',$4,$5,$6,$7,$8,$9)`,
      [transferId, orderId, data.operationKey, direction.debtorPartnerId, direction.creditorPartnerId, amount,
        data.reference, actorUserId, data.occurredAt]);
      let remaining = amount;
      const obligations = (await client.query<{ id: string; amount_minor: number }>(`SELECT id,amount_minor FROM partner_settlement_entries
        WHERE order_id=$1 AND kind='OBLIGATION' AND debtor_partner_id IS NOT DISTINCT FROM $2 AND creditor_partner_id IS NOT DISTINCT FROM $3
        ORDER BY occurred_at,id FOR UPDATE`, [orderId, direction.debtorPartnerId, direction.creditorPartnerId])).rows;
      for (const obligation of obligations) {
        const allocated = Number((await client.query<{ amount: string }>(`SELECT COALESCE(sum(amount_minor),0)::text AS amount
          FROM partner_settlement_transfer_allocations WHERE obligation_id=$1`, [obligation.id])).rows[0]!.amount);
        const available = obligation.amount_minor - allocated;
        const applied = Math.min(remaining, available);
        if (applied > 0) await client.query(`INSERT INTO partner_settlement_transfer_allocations(transfer_id,obligation_id,amount_minor)
          VALUES($1,$2,$3)`, [transferId, obligation.id, applied]);
        remaining -= applied;
        if (!remaining) break;
      }
      if (remaining) throw new PartnerSettlementError("NO_SETTLEMENT_DUE");
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK");
      if ((error as { code?: string }).code === "23505") throw new PartnerSettlementError("IDEMPOTENCY_CONFLICT");
      throw error; }
    finally { client.release(); }
    return this.get(orderId);
  }
}
