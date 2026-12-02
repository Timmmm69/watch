import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ShopPickupPoint, ShopPresentation, ShopSettings, ShopSettingsInput } from "@watch/contracts";
import { inventoryTransaction } from "../inventory/native.js";

const profileLock = "SELECT pg_advisory_xact_lock(1463899203,3)";
const sharedProfileLock = "SELECT pg_advisory_xact_lock_shared(1463899203,3)";
type Queryable = Pick<Pool, "query">;

interface ShopRow {
  version: number;
  shop_name: string;
  catalog_label: string;
  currency: string;
  timezone: string;
  fulfillment: ShopSettings["fulfillment"];
  pickup_points: ShopPickupPoint[];
  partners_enabled: boolean;
  effective_at: Date;
}

export class ShopSettingsConflict extends Error {
  constructor(readonly code: "EDIT_CONFLICT" | "CURRENCY_BLOCKED" | "RUB_PARTNERS_UNAVAILABLE",
    readonly details: Record<string, number | string> = {}) {
    super(code);
  }
}

export async function lockShopSettings(client: PoolClient, write = false): Promise<void> {
  await client.query(write ? profileLock : sharedProfileLock);
}

export async function shopCurrency(db: Queryable, fallback: string): Promise<string> {
  const result = await db.query<{ currency: string }>("SELECT currency FROM shop_settings WHERE singleton_id = 1");
  return result.rows[0]?.currency ?? fallback;
}

export async function shopPartnersEnabled(db: Queryable): Promise<boolean> {
  const result = await db.query<{ partners_enabled: boolean }>("SELECT partners_enabled FROM shop_settings WHERE singleton_id = 1");
  return result.rows[0]?.partners_enabled ?? true;
}

export async function shopCheckoutProfile(db: Queryable) {
  return (await db.query<Pick<ShopRow, "currency" | "fulfillment" | "partners_enabled" | "pickup_points">>(
    "SELECT currency,fulfillment,partners_enabled,pickup_points FROM shop_settings WHERE singleton_id = 1"
  )).rows[0];
}

function readRow(row: ShopRow): ShopSettings {
  return {
    version: row.version, shopName: row.shop_name, catalogLabel: row.catalog_label,
    currency: row.currency, timezone: row.timezone, fulfillment: row.fulfillment, pickupPoints: row.pickup_points,
    partnersEnabled: row.partners_enabled, effectiveAt: row.effective_at.toISOString(),
  };
}

export class ShopSettingsService {
  constructor(private readonly pool: Pool, private readonly currency: string, private readonly timezone: string) {}

  async get(db: Queryable = this.pool): Promise<ShopSettings> {
    const result = await db.query<ShopRow>("SELECT * FROM shop_settings WHERE singleton_id = 1");
    if (result.rows[0]) return readRow(result.rows[0]);
    const supplier = (await db.query<{ name: string }>("SELECT name FROM suppliers WHERE status = 'ACTIVE' LIMIT 1")).rows[0];
    return {
      version: 0, effectiveAt: null, shopName: supplier?.name.slice(0, 120) ?? "Watch", catalogLabel: "Часы",
      currency: this.currency, timezone: this.timezone, fulfillment: "DELIVERY", pickupPoints: [], partnersEnabled: true,
    };
  }

  async presentation(): Promise<ShopPresentation | undefined> {
    const row = (await this.pool.query<ShopRow>("SELECT * FROM shop_settings WHERE singleton_id = 1")).rows[0];
    if (!row) return undefined;
    const { version, effectiveAt, pickupPoints, ...settings } = readRow(row);
    return { ...settings, pickupPoints: settings.fulfillment === "DELIVERY" ? [] :
      pickupPoints?.filter(point => point.enabled).map(({ enabled, ...point }) => point) };
  }

  async update(actor: string, input: ShopSettingsInput): Promise<ShopSettings> {
    return inventoryTransaction(this.pool, async (client) => {
      await lockShopSettings(client, true);
      const previous = await this.get(client);
      if (previous.version !== input.version) throw new ShopSettingsConflict("EDIT_CONFLICT", { version: previous.version });
      if (input.currency === "RUB" && input.partnersEnabled) throw new ShopSettingsConflict("RUB_PARTNERS_UNAVAILABLE");
      const now = (await client.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now;
      if (previous.currency !== input.currency) {
        await this.changeCurrency(client, previous.currency, input.currency, now);
      }
      const result = await client.query<ShopRow>(`INSERT INTO shop_settings
        (singleton_id, version, shop_name, catalog_label, currency, timezone, fulfillment, partners_enabled, effective_at, changed_by, pickup_points)
        VALUES (1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (singleton_id) DO UPDATE SET
          version=EXCLUDED.version, shop_name=EXCLUDED.shop_name, catalog_label=EXCLUDED.catalog_label,
          currency=EXCLUDED.currency, timezone=EXCLUDED.timezone, fulfillment=EXCLUDED.fulfillment,
          partners_enabled=EXCLUDED.partners_enabled, effective_at=EXCLUDED.effective_at, changed_by=EXCLUDED.changed_by,
          pickup_points=EXCLUDED.pickup_points
        RETURNING *`, [previous.version + 1, input.shopName, input.catalogLabel, input.currency,
        input.timezone, input.fulfillment, input.partnersEnabled, now, actor, JSON.stringify(input.pickupPoints ?? previous.pickupPoints ?? [])]);
      const next = readRow(result.rows[0]!);
      await client.query(`INSERT INTO audit_logs(id,actor_user_id,action,entity_type,entity_id,metadata)
        VALUES($1,$2,'SHOP_SETTINGS_CHANGED','ShopSettings','1',$3)`, [randomUUID(), actor, JSON.stringify({ previous, next })]);
      return next;
    });
  }

  private async changeCurrency(client: PoolClient, current: string, next: string, now: Date): Promise<void> {
    const { rows: [outstanding] } = await client.query<{ orders: number; refunds: number; returns: number; partnerAccounts: number; valuedStock: number }>(`
      SELECT
        (SELECT count(*)::int FROM orders WHERE currency=$1 AND status NOT IN ('COMPLETED','CANCELLED','DELIVERY_FAILED')) AS orders,
        (SELECT count(*)::int FROM returns r JOIN orders o ON o.id=r.order_id WHERE o.currency=$1 AND r.status='REQUESTED') AS returns,
        (SELECT count(*)::int FROM customer_obligations d JOIN orders o ON o.id=d.order_id
          WHERE o.currency=$1 AND d.kind<>'ADJUSTMENT' AND d.amount_minor+
            COALESCE((SELECT sum(a.amount_minor) FROM customer_obligations a WHERE a.adjusts_obligation_id=d.id),0)+
            COALESCE((SELECT sum(m.amount_minor) FROM order_money_entries m WHERE m.obligation_id=d.id),0)>0) AS refunds,
        (SELECT count(*)::int FROM (
          SELECT l.partner_id FROM ledger_entries l LEFT JOIN commissions c ON c.id=l.commission_id
          LEFT JOIN orders o ON o.id=c.order_id LEFT JOIN payouts p ON p.id=l.payout_id
          WHERE COALESCE(o.currency,p.currency)=$1 AND l.bucket IN ('PENDING','AVAILABLE','PAYOUT_LOCKED')
          GROUP BY l.partner_id, l.bucket HAVING sum(l.amount_minor)<>0
        ) balances) AS "partnerAccounts",
        (SELECT count(*)::int FROM inventory_items s JOIN product_variants v ON v.id=s.variant_id
          WHERE v.currency=$1 AND (COALESCE(s.native_free_value_minor,0)>0
            OR s.native_reserved_known_value_minor>0)) AS "valuedStock"`, [current]);
    if (Object.values(outstanding!).some((count) => count > 0)) {
      throw new ShopSettingsConflict("CURRENCY_BLOCKED", { ...outstanding!,
        suggestedEffectiveAt: new Date(now.getTime() + 86_400_000).toISOString() });
    }
    await client.query("INSERT INTO shop_currencies(currency) VALUES($1) ON CONFLICT DO NOTHING", [next]);
    await client.query("UPDATE products SET status='DRAFT', updated_at=clock_timestamp() WHERE status='ACTIVE'");
    await client.query("DELETE FROM cart_items");
  }
}
