import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { dropshipFixture, disposableUrl } from "../../test/dropship-fixture.js";
import { createApp } from "../app.js";
import { SessionStore } from "../auth/session.js";
import { OwnerAnalyticsService } from "../analytics/owner.js";
import { CartService } from "../cart/cart.js";
import { CatalogService } from "../catalog/catalog.js";
import { OwnerCatalogService } from "../catalog/owner.js";
import { OrderMoneyService } from "../finance/money.js";
import { InitialInventoryImport, INVENTORY_HEADERS } from "../inventory/initial-import.js";
import { AdminOrderService } from "../orders/admin.js";
import { CheckoutService } from "../orders/checkout.js";
import { OrderCompletionWorker } from "../orders/completion.js";
import { AdminReturnService } from "../returns/returns.js";
import { ShopSettingsService } from "./settings.js";

const endpoint = "/api/v1/admin/shop-settings";
const appBaseUrl = process.env.WATCH_TEST_APP_BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";
let fixture: Awaited<ReturnType<typeof dropshipFixture>> | undefined;
let app: ReturnType<typeof createApp> | undefined;
afterEach(async () => {
  await app?.close();
  await fixture?.close();
  app = undefined;
  fixture = undefined;
});

async function setup(quantity = 2, cost = "") {
  const f = await dropshipFixture(quantity, cost, true);
  fixture = f;
  const { pool, docs } = f;
  const ids = new Set(["2", "3"]);
  const settings = new ShopSettingsService(pool, "BYN", "Europe/Minsk");
  const catalog = new CatalogService(pool, "BYN", undefined, undefined, undefined, true, true, true);
  const local = createApp({ checkReadiness: async () => {}, logger: false, nativeCommerce: true,
    shopSettings: settings, catalog: { service: catalog },
    ownerCatalog: new OwnerCatalogService(pool, "BYN", undefined, undefined, true),
    auth: { store: new SessionStore(pool, ids), csrfSecret: Buffer.alloc(32, 8),
      appBaseUrl, adminIds: () => ids, ownerTelegramId: "3" },
    cart: new CartService(pool, "BYN", undefined, true),
    buyerCheckout: new CheckoutService(pool, "BYN", docs, undefined, true),
  });
  app = local;
  const owner = f.owners[2]!;
  const buyer = f.owners[1]!;
  const input = { version: 0, shopName: "Сумки Аллея", catalogLabel: "Сумки", currency: "BYN",
    timezone: "Europe/Minsk", fulfillment: "DELIVERY", partnersEnabled: false };
  return { ...f, local, settings, catalog, owner, buyer, input };
}

describe.skipIf(!disposableUrl())("versioned retail profile against disposable PostgreSQL", () => {
  it("protects the owner, preserves concurrent edits and previews without effects", async () => {
    const { local, input, buyer, owner, pool } = await setup();
    const forbidden = await local.inject({ method: "PUT", url: endpoint, headers: buyer.headers, payload: input });
    expect(forbidden.statusCode).toBe(403);
    const invalid = await local.inject({ method: "PUT", url: endpoint, headers: { ...owner.headers, "x-csrf-token": "bad" }, payload: input });
    expect(invalid.statusCode).toBe(403);
    const save = () => local.inject({ method: "PUT", url: endpoint, headers: owner.headers, payload: input });
    const saves = await Promise.all([save(), save()]);
    expect(saves.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(saves.find((response) => response.statusCode === 200)?.json()).toMatchObject({ version: 1, shopName: input.shopName, effectiveAt: expect.any(String) });
    const state = () => pool.query(`SELECT
      (SELECT count(*) FROM orders) AS orders,(SELECT count(*) FROM events) AS events,
      (SELECT count(*) FROM order_money_entries) AS money,(SELECT count(*) FROM inventory_movements) AS movements`);
    const before = (await state()).rows;
    const preview = await local.inject({ method: "POST", url: endpoint + "/preview", headers: owner.headers,
      payload: { settings: { ...input, currency: "RUB", fulfillment: "PICKUP" }, fulfillment: "PICKUP", quantity: 2, unitPriceMinor: 25000 } });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ shopName: input.shopName, currency: "RUB", fulfillment: "PICKUP", totalMinor: 50000 });
    expect((await state()).rows).toEqual(before);
  });

  it("separates BYN and RUB, blocks an unsettled transition and refunds the original BYN order", async () => {
    const { local, input, owner, buyer, pool, docs, product, variant, slug } = await setup(1, "40.00");
    const returns = new AdminReturnService(pool, true);
    const settings = (payload: object) => local.inject({ method: "PUT", url: endpoint, headers: owner.headers, payload });
    expect((await settings(input)).statusCode).toBe(200);
    const place = async (price: number) => {
      const cart = await local.inject({ method: "PUT", url: "/api/v1/cart/items/" + variant, headers: buyer.headers, payload: { quantity: 1 } });
      expect(cart.statusCode, cart.body).toBe(200);
      const checkout = await local.inject({ method: "POST", url: "/api/v1/checkout", headers: { ...buyer.headers, "idempotency-key": randomUUID() },
        payload: { items: [{ variantId: variant, quantity: 1, expectedUnitPriceMinor: price }],
          recipientName: "Покупатель", phone: "+375291234567", address: "Условный адрес для теста",
          salesTermsDocumentId: docs.SALES_TERMS.id, privacyDocumentId: docs.PRIVACY.id,
          salesTermsAccepted: true, privacyAcknowledged: true } });
      expect(checkout.statusCode, checkout.body).toBe(201);
      return checkout.json<{ id: string; currency: string }>();
    };
    const byn = await place(10000);
    expect(byn.currency).toBe("BYN");
    const next = { ...input, version: 1, currency: "RUB", timezone: "Europe/Kaliningrad" };
    const blocked = await settings(next);
    expect(blocked.statusCode, blocked.body).toBe(409);
    expect(blocked.json()).toMatchObject({ error: { code: "CURRENCY_BLOCKED", details: { orders: 1, suggestedEffectiveAt: expect.any(String) } } });
    const admin = new AdminOrderService(pool, 0);
    const money = new OrderMoneyService(pool);
    const record = (orderId: string, amountMinor: number, kind = "RECEIPT", obligationId?: string) =>
      money.record(orderId, owner.user, { kind, operationKey: randomUUID(), amountMinor, confirmed: true,
        reference: "TEST:" + randomUUID().slice(0, 18), reason: "Fixture", occurredAt: new Date(Date.now() - 1000).toISOString(),
        ...(obligationId ? { obligationId } : {}) }, "money");
    for (const target of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"] as const) await admin.transition(byn.id, owner.user, target);
    await record(byn.id, 10000);
    await new OrderCompletionWorker(pool).completeOrder(byn.id);
    const changed = await settings(next);
    expect(changed.statusCode, changed.body).toBe(200);
    expect(changed.json()).toMatchObject({ currency: "RUB", version: 2 });
    const status = () => local.inject({ method: "POST", url: "/api/v1/admin/shop/products/" + product + "/status",
      headers: owner.headers, payload: { status: "ACTIVE" } });
    expect((await status()).statusCode).toBe(400);
    const repriced = await local.inject({ method: "PATCH", url: "/api/v1/admin/variants/" + variant, headers: owner.headers, payload: { priceMinor: 25000 } });
    expect(repriced.statusCode, repriced.body).toBe(200);
    expect(repriced.json()).toMatchObject({ currency: "RUB", priceMinor: 25000, dropshipPriceMinor: null });
    const published = await status();
    expect(published.statusCode, published.body).toBe(200);
    const receipt = await local.inject({ method: "POST", url: "/api/v1/admin/shop/variants/" + variant + "/stock",
      headers: owner.headers, payload: { kind: "RECEIPT", expectedOnHand: 0, quantity: 1, reason: "RUB trial stock",
        operationKey: randomUUID(), occurredAt: new Date(Date.now() - 1000).toISOString() } });
    expect(receipt.statusCode, receipt.body).toBe(200);
    const storefront = await local.inject({ method: "GET", url: "/api/v1/catalog/products/" + slug, headers: buyer.headers });
    expect(storefront.json()).toMatchObject({ currency: "RUB", variants: [expect.objectContaining({ priceMinor: 25000 })] });
    const csv = [...INVENTORY_HEADERS];
    csv[4] = "Закупка всего, RUB";
    csv[5] = "Розничная цена за 1 шт., RUB";
    const imported = await new InitialInventoryImport(pool, undefined, true).preview([csv,
      ["BAGS-02", "Товар", "", "1", "200.00", "250.00", "", "Описание", ""]]);
    expect(imported).toMatchObject({ currency: "RUB", retail: true, errors: [] });
    const rub = await place(25000);
    expect(rub.currency).toBe("RUB");
    expect(await record(rub.id, 25000)).toMatchObject({ currency: "RUB", cashMinor: 25000 });
    const item = (await pool.query<{ id: string }>("SELECT id FROM order_items WHERE order_id=$1", [byn.id])).rows[0]!;
    const late = await returns.create(owner.user, { orderId: byn.id, reason: "Fixture late return", items: [{ orderItemId: item.id, quantity: 1 }] });
    await returns.complete(late.id, owner.user);
    const liability = (await money.detail(byn.id)).obligations[0]!;
    expect(liability.outstandingMinor).toBe(10000);
    expect(await record(byn.id, -10000, "REFUND", liability.id)).toMatchObject({ currency: "BYN", outstandingMinor: 0 });
    await returns.inspect(late.id, owner.user, { operationKey: randomUUID(), reason: "Saleable BYN return",
      items: [{ returnItemId: late.items[0]!.id, quantity: 1, saleableQuantity: 1 }] });
    expect((await pool.query(`SELECT m.saleable_cost_minor,i.native_free_value_minor
      FROM inventory_movements m JOIN inventory_items i ON i.variant_id=m.variant_id WHERE m.return_item_id=$1`,
    [late.items[0]!.id])).rows[0]).toMatchObject({ saleable_cost_minor: 4000, native_free_value_minor: null });
    const analytics = new OwnerAnalyticsService(pool, "BYN", 86400, "Europe/Minsk", true);
    const time = { from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString() };
    expect(await analytics.report({ ...time, currency: "BYN" })).toMatchObject({ currency: "BYN", cash: { receiptsMinor: 10000, refundsMinor: 10000 } });
    expect(await analytics.report(time)).toMatchObject({ currency: "RUB", currencies: ["BYN", "RUB"],
      timezone: "Europe/Kaliningrad", cash: { receiptsMinor: 25000, refundsMinor: 0 } });
  });
});
