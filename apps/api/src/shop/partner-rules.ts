import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { referralRewardUnit, type PartnerProductRule, type PartnerProductRuleInput, type PartnerRule,
  type PartnerRuleSnapshot, type PartnerShopRules, type PartnerShopRulesInput } from "@watch/contracts";
import { inventoryTransaction } from "../inventory/native.js";
import { lockShopSettings, shopCurrency } from "./settings.js";

type Queryable = Pick<Pool, "query">;
type Revision = { version: number; rule: PartnerRule | null; effective_at: Date };
type ShopRevision = Revision & { hold_days: number; minimum_payout_minor: number };

export class PartnerRulesError extends Error {
  constructor(readonly code: "EDIT_CONFLICT" | "NOT_FOUND" | "PARTNER_CURRENCY_UNAVAILABLE" | "SETTLEMENT_EXCEEDS_PRICE",
    readonly details: Record<string, number | string> = {}) {
    super(code);
  }
}

export async function readPartnerShopRevision(db: Queryable): Promise<ShopRevision | undefined> {
  return (await db.query<ShopRevision>(
    "SELECT version,rule,hold_days,minimum_payout_minor,effective_at FROM partner_shop_rule_revisions ORDER BY version DESC LIMIT 1"
  )).rows[0];
}

async function readProductRules(db: Queryable, ids: string[]) {
  const rows = (await db.query<Revision & { product_id: string }>(`
    SELECT DISTINCT ON (product_id) product_id,version,rule,effective_at FROM partner_product_rule_revisions
    WHERE product_id=ANY($1::uuid[]) ORDER BY product_id,version DESC`, [ids])).rows;
  return new Map(rows.map(row => [row.product_id, row]));
}

export async function currentPartnerRules(db: Queryable, productIds: string[]) {
  const shop = await readPartnerShopRevision(db);
  const products = await readProductRules(db, productIds);
  const effective = (id: string) => products.get(id)?.rule ? products.get(id) : shop;
  return { shop,
    productRule: (id: string) => effective(id)?.rule ?? null,
    snapshot: (id: string, unitBaseMinor: number): PartnerRuleSnapshot | null => {
      const revision = effective(id);
      return revision?.rule ? { source: products.get(id)?.rule ? "PRODUCT" : "SHOP", rule: revision.rule,
        version: revision.version, effectiveAt: revision.effective_at.toISOString(), unitBaseMinor } : null;
    },
  };
}

async function assertPartnerSettlement(db: PoolClient, rule: PartnerRule | null, productId?: string) {
  if (!rule) return;
  const rows = (await db.query<{ id: string; product_id: string; price_minor: number; settlement: number }>(`
    SELECT v.id,v.product_id,v.price_minor,v.supplier_settlement_unit_minor AS settlement
    FROM product_variants v JOIN products p ON p.id=v.product_id
    WHERE v.supplier_settlement_unit_minor IS NOT NULL AND v.status='ACTIVE' AND p.status='ACTIVE'
      AND ($1::uuid IS NULL OR v.product_id=$1)`, [productId ?? null])).rows;
  if (!rows.length) return;
  const overrides = productId ? undefined : await readProductRules(db, rows.map(row => row.product_id));
  const invalid = rows.find(row => !overrides?.get(row.product_id)?.rule
    && row.settlement + referralRewardUnit(rule, row.price_minor) > row.price_minor);
  if (invalid) throw new PartnerRulesError("SETTLEMENT_EXCEEDS_PRICE", { variantId: invalid.id });
}

export class PartnerRulesService {
  constructor(private readonly pool: Pool, private readonly currency: string,
    private readonly holdDays: number, private readonly minimumPayoutMinor: number) {}

  async shop(db: Queryable = this.pool): Promise<PartnerShopRules> {
    const currency = await shopCurrency(db, this.currency);
    const row = await readPartnerShopRevision(db);
    return { currency, version: row?.version ?? 0, rule: row?.rule ?? null,
      holdDays: row?.hold_days ?? this.holdDays, minimumPayoutMinor: row?.minimum_payout_minor ?? this.minimumPayoutMinor,
      effectiveAt: row?.effective_at.toISOString() ?? null };
  }

  async product(id: string, db: Queryable = this.pool): Promise<PartnerProductRule> {
    if (!(await db.query("SELECT 1 FROM products WHERE id=$1", [id])).rowCount) throw new PartnerRulesError("NOT_FOUND");
    const revision = (await readProductRules(db, [id])).get(id);
    return { version: revision?.version ?? 0, rule: revision?.rule ?? null,
      effectiveAt: revision?.effective_at.toISOString() ?? null, shop: await this.shop(db) };
  }

  async updateShop(actor: string, input: PartnerShopRulesInput): Promise<PartnerShopRules> {
    return inventoryTransaction(this.pool, async (db) => {
      await lockShopSettings(db, true);
      const current = await this.shop(db);
      if (current.currency !== "BYN") throw new PartnerRulesError("PARTNER_CURRENCY_UNAVAILABLE");
      if (current.version !== input.version) throw new PartnerRulesError("EDIT_CONFLICT", { version: current.version });
      await assertPartnerSettlement(db, input.rule);
      await db.query(`INSERT INTO partner_shop_rule_revisions(version,rule,hold_days,minimum_payout_minor,effective_at,changed_by)
        VALUES ($1,$2,$3,$4,clock_timestamp(),$5)`,
      [current.version + 1, input.rule, input.holdDays, input.minimumPayoutMinor, actor]);
      return this.shop(db);
    });
  }

  async updateProduct(actor: string, id: string, input: PartnerProductRuleInput): Promise<PartnerProductRule> {
    return inventoryTransaction(this.pool, async (db) => {
      await lockShopSettings(db, true);
      const current = await this.product(id, db);
      if (current.shop.currency !== "BYN") throw new PartnerRulesError("PARTNER_CURRENCY_UNAVAILABLE");
      if (current.version !== input.version) throw new PartnerRulesError("EDIT_CONFLICT", { version: current.version });
      await assertPartnerSettlement(db, input.rule ?? current.shop.rule, id);
      await db.query(`INSERT INTO partner_product_rule_revisions(product_id,version,rule,effective_at,changed_by)
        VALUES ($1,$2,$3,clock_timestamp(),$4)`, [id, current.version + 1, input.rule, actor]);
      return this.product(id, db);
    });
  }
}

type OfferItem = {
  variantId: string; productId: string; priceMinor: number; quantity: number; legacyCommissionMinor: number;
  acceptedOffer: string | null; roleVersion?: number | undefined; useSettlement?: boolean;
};

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function cartOffer(db: PoolClient, currency: string, touchId: string | null, items: OfferItem[]) {
  const rules = touchId ? await currentPartnerRules(db, items.map(item => item.productId)) : undefined;
  const lines = items.map(item => {
    const snapshot = item.useSettlement ? null : rules?.snapshot(item.productId, item.priceMinor) ?? null;
    const rule = snapshot?.rule;
    const unitRewardMinor = touchId && !item.useSettlement
      ? rule ? referralRewardUnit(rule, item.priceMinor) : item.legacyCommissionMinor
      : 0;
    const token = digest([currency, touchId, item.variantId, item.priceMinor, rule?.kind, unitRewardMinor,
      rule?.kind === "PERCENT" ? rule.basisPoints : null, snapshot?.source,
      ...(item.roleVersion === undefined ? [] : [item.roleVersion])]);
    return { variantId: item.variantId, quantity: item.quantity, token, snapshot, unitRewardMinor,
      changed: item.acceptedOffer === null ? snapshot !== null || item.roleVersion !== undefined : item.acceptedOffer !== token };
  }).sort((a, b) => a.variantId.localeCompare(b.variantId));
  return { lines, holdDays: rules?.shop?.hold_days ?? null,
    token: digest(lines.map(line => [line.token, line.quantity])),
    confirmationRequired: lines.some(line => line.changed) };
}
