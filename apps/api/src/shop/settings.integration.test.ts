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
import { OrderViewService } from "../orders/views.js";
import { dispatchEvent } from "../notifications/dispatch.js";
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
    orders: new AdminOrderService(pool),
    orderViews: new OrderViewService(pool, "@test_support"),
    returns: new AdminReturnService(pool, true),
    money: new OrderMoneyService(pool),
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

  it.each([
    { cost: "80.00", contributionMinor: 6000, limitations: [] },
    { cost: "", contributionMinor: null, limitations: ["Неизвестна закупка"] },
  ])("reports pickup with procurement cost '$cost' and distinguishes uninspected returns", async ({ cost, contributionMinor, limitations }) => {
    const { local, settings, input, owner, buyer, pool, docs, variant, returns } = await setup(2, cost);
    const point = { id: randomUUID(), name: "Центр", address: "Минск, улица Тестовая, 10", hours: "10:00–20:00", enabled: true };
    await settings.update(owner.user, { ...input, fulfillment: "PICKUP", pickupPoints: [point] });
    const orders = new AdminOrderService(pool, 0);
    const money = new OrderMoneyService(pool);
    const recordReview = (id: string) => money.record(id, owner.user, {
      operationKey: randomUUID(), expenseEntryCount: 0, reviewedTotalMinor: 0, reason: "TEST ONLY", confirmed: true
    }, "review");
    const placePickup = async () => {
      const cart = await local.inject({ method: "PUT", url: `/api/v1/cart/items/${variant}`,
        headers: buyer.headers, payload: { quantity: 1 } });
      expect(cart.statusCode, cart.body).toBe(200);
      const placed = await local.inject({ method: "POST", url: "/api/v1/checkout",
        headers: { ...buyer.headers, "idempotency-key": randomUUID() },
        payload: { items: [{ variantId: variant, quantity: 1, expectedUnitPriceMinor: 10000 }],
          recipientName: "Покупатель", phone: "+375291234567", pickupPointId: point.id,
          salesTermsDocumentId: docs.SALES_TERMS.id, privacyDocumentId: docs.PRIVACY.id,
          salesTermsAccepted: true, privacyAcknowledged: true } });
      expect(placed.statusCode, placed.body).toBe(201);
      await recordReview(placed.json().id);
      for (const status of ["CONFIRMED", "FULFILLING", "READY_FOR_PICKUP"] as const)
        await orders.transition(placed.json().id, owner.user, status);
      return placed.json().id as string;
    };

    const pickup = await placePickup();
    await orders.transition(pickup, owner.user, "DELIVERED");
    await money.record(pickup, owner.user, { kind: "RECEIPT", amountMinor: 10000, operationKey: randomUUID(),
      confirmed: true, reference: "TEST:pickup", reason: "TEST ONLY", occurredAt: new Date().toISOString() }, "money");
    expect(await new OrderCompletionWorker(pool).completeOrder(pickup)).toBe(true);

    const cancelled = await placePickup();
    await orders.transition(cancelled, owner.user, "CANCELLED");
    const analytics = new OwnerAnalyticsService(pool, "BYN", undefined, "Europe/Minsk", true);
    const period = { from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString() };
    const report = await analytics.report(period);
    expect(report.orders.find(({ id }) => id === pickup)).toMatchObject({
      status: "COMPLETED", retainedDMinor: 10000, contributionMinor, limitations
    });
    expect(report.orders.find(({ id }) => id === cancelled)).toMatchObject({
      status: "CANCELLED", contributionMinor: 0, limitations: []
    });
    expect(report.cohort.contribution.fullMinor).toBe(contributionMinor);

    const item = (await pool.query("SELECT id FROM order_items WHERE order_id=$1", [pickup])).rows[0]!;
    const result = await returns.create(owner.user, { orderId: pickup, reason: "TEST ONLY", items: [{ orderItemId: item.id, quantity: 1 }] });
    await returns.complete(result.id, owner.user);
    const afterReturn = await analytics.report(period);
    expect(afterReturn.orders.find(({ id }) => id === pickup)).toMatchObject({
      contributionMinor: null, limitations: [...limitations, "Не определены потери/приёмка возврата"]
    });
    expect(afterReturn.cohort.contribution.fullMinor).toBeNull();
  });

  it("reserves the last unit once, prepares and hands it over, then accepts a return", async () => {
    const { local, input, owner, buyer, owners, pool, docs, variant } = await setup(1, "40.00");
    const competitor = owners[0]!;
    const point = { id: randomUUID(), name: "Центр", address: "Минск, улица Тестовая, 10", hours: "Пн–Сб 10:00–20:00" };
    const save = (version: number, enabled: boolean, address = point.address) => local.inject({
      method: "PUT", url: endpoint, headers: owner.headers,
      payload: { ...input, version, fulfillment: "PICKUP", pickupPoints: [{ ...point, address, enabled }] }
    });
    const cart = (customer = buyer) => local.inject({
      method: "PUT", url: "/api/v1/cart/items/" + variant, headers: customer.headers, payload: { quantity: 1 }
    });
    const details = { items: [{ variantId: variant, quantity: 1, expectedUnitPriceMinor: 10000 }],
      recipientName: "Покупатель", phone: "+375291234567", salesTermsDocumentId: docs.SALES_TERMS.id,
      privacyDocumentId: docs.PRIVACY.id, salesTermsAccepted: true, privacyAcknowledged: true };
    const checkout = (customer = buyer, fulfillment = { pickupPointId: point.id } as object, key = randomUUID()) =>
      local.inject({ method: "POST", url: "/api/v1/checkout", headers: { ...customer.headers, "idempotency-key": key },
        payload: { ...details, ...fulfillment } });
    const transition = (id: string, toStatus: string) => local.inject({
      method: "POST", url: `/api/v1/admin/orders/${id}/transition`, headers: owner.headers, payload: { toStatus }
    });
    const stock = async () => (await pool.query("SELECT native_on_hand, native_reserved_quantity FROM inventory_items WHERE variant_id=$1", [variant])).rows[0];
    const send = async (url: string, payload: object) => {
      const response = await local.inject({ method: "POST", url, headers: { ...owner.headers, "idempotency-key": randomUUID() }, payload });
      expect(response.statusCode, response.body).toBeLessThan(300);
      return response.json();
    };

    expect((await cart()).statusCode).toBe(200);
    const old = await checkout(buyer, { address: "Минск, адрес доставки" });
    expect(old.statusCode, old.body).toBe(201);
    expect((await save(0, true)).statusCode).toBe(200);
    for (const target of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"]) {
      const result = await transition(old.json().id, target);
      expect(result.statusCode, result.body).toBe(200);
    }
    await send("/api/v1/admin/shop/variants/" + variant + "/stock", {
      kind: "RECEIPT", expectedOnHand: 0, quantity: 1, reason: "Пополнение для самовывоза",
      operationKey: randomUUID(), occurredAt: new Date(Date.now() - 1000).toISOString()
    });
    for (const customer of [buyer, competitor]) expect((await cart(customer)).statusCode).toBe(200);
    expect((await checkout(buyer, { address: "Минск, домашний адрес" })).json().error.code).toBe("DELIVERY_UNAVAILABLE");
    expect((await checkout(buyer, { address: "Минск, домашний адрес", pickupPointId: point.id })).statusCode).toBe(400);
    expect((await save(1, false)).statusCode).toBe(200);
    const unavailable = await checkout();
    expect(unavailable.statusCode).toBe(409);
    expect(unavailable.json().error.code).toBe("PICKUP_POINT_UNAVAILABLE");
    expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 0 });
    expect((await save(2, true)).statusCode).toBe(200);
    const keys = [randomUUID(), randomUUID()];
    const results = await Promise.all([checkout(buyer, undefined, keys[0]), checkout(competitor, undefined, keys[1])]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409]);
    expect(results.find((result) => result.statusCode === 409)?.json().error.code).toBe("OUT_OF_STOCK");
    const winner = results[0]!.statusCode === 201 ? 0 : 1;
    const customer = winner === 0 ? buyer : competitor;
    const order = results[winner]!.json();
    expect(order).toMatchObject({ pickupPoint: point, currency: "BYN" });
    expect((await save(3, false, "Минск, новый адрес точки")).statusCode).toBe(200);
    const retry = await checkout(customer, undefined, keys[winner]);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().pickupPoint).toEqual(point);

    for (const target of ["CONFIRMED", "FULFILLING", "READY_FOR_PICKUP"]) {
      const result = await transition(order.id, target);
      expect(result.statusCode, result.body).toBe(200);
    }
    expect((await transition(order.id, "SHIPPED")).statusCode).toBe(409);
    expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 1 });
    const authority = (await pool.query("SELECT * FROM inventory_authority")).rows;
    await send("/api/v1/admin/shop/products", { operationKey: randomUUID(), title: "Следующий товар", initialQuantity: 0 });
    expect((await pool.query("SELECT * FROM inventory_authority")).rows).toEqual(authority);
    expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 1 });
    const detail = await local.inject({ url: `/api/v1/orders/${order.publicNumber}`, headers: customer.headers });
    expect(detail.json()).toMatchObject({ status: "READY_FOR_PICKUP", pickupPoint: point, fulfillment: { address: null } });
    const event = (await pool.query(`SELECT id,type,aggregate_type AS "aggregateType",aggregate_id AS "aggregateId",
      dedupe_key AS "dedupeKey",payload,0 AS attempts,now() AS "leaseExpiresAt"
      FROM events WHERE dedupe_key=$1`, [`order:${order.id}:status:READY_FOR_PICKUP`])).rows[0];
    await pool.query("UPDATE users SET bot_can_message=true WHERE id=$1", [customer.user]);
    const notices: { id: string; message: string }[] = [];
    await dispatchEvent(pool, event, { appBaseUrl, supportContact: "", botUsername: "test", adminTelegramIds: new Set() },
      async (id, message) => { notices.push({ id, message }); });
    expect(notices).toEqual([{ id: winner === 0 ? "2" : "1", message: expect.stringContaining(point.address) }]);
    expect(notices[0]!.message).toContain(point.hours);
    const handovers = await Promise.all([transition(order.id, "DELIVERED"), transition(order.id, "DELIVERED")]);
    expect(handovers.map((result) => result.statusCode)).toEqual([200, 200]);
    expect(await stock()).toEqual({ native_on_hand: 0, native_reserved_quantity: 0 });
    expect((await pool.query("SELECT count(*)::int AS count FROM inventory_movements WHERE operation_key=$1",
      [`order:${order.id}:delivered`])).rows[0]!.count).toBe(1);
    const finance = `/api/v1/admin/orders/${order.id}/finance/money`;
    const payment = (kind: string, amountMinor: number) => ({ kind, amountMinor, confirmed: true,
      operationKey: randomUUID(), reference: "TEST:" + randomUUID().slice(0, 18), reason: "Проверка расчётов",
      occurredAt: new Date(Date.now() - 1000).toISOString() });
    await send(finance, payment("RECEIPT", 10000));
    const orderItem = (await pool.query("SELECT id FROM order_items WHERE order_id=$1", [order.id])).rows[0]!;
    const returned = await send("/api/v1/admin/returns", {
      orderId: order.id, reason: "Возврат самовывоза", items: [{ orderItemId: orderItem.id, quantity: 1 }]
    });
    await send(`/api/v1/admin/returns/${returned.id}/complete`, {});
    await send(`/api/v1/admin/returns/${returned.id}/inspect`, { operationKey: randomUUID(), reason: "Годен к продаже",
      items: [{ returnItemId: returned.items[0].id, quantity: 1, saleableQuantity: 1 }] });
    expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 0 });
    const liability = (await local.inject({ url: finance.replace(/\/money$/, ""), headers: owner.headers })).json().obligations[0];
    expect(await send(finance, { ...payment("REFUND", -10000), obligationId: liability.id })).toMatchObject({ currency: "BYN", outstandingMinor: 0 });

    expect((await save(4, true)).statusCode).toBe(200);
    expect((await cart()).statusCode).toBe(200);
    const cancelled = await checkout();
    expect(cancelled.statusCode, cancelled.body).toBe(201);
    for (const target of ["CONFIRMED", "FULFILLING", "READY_FOR_PICKUP", "CANCELLED"]) {
      const result = await transition(cancelled.json().id, target);
      expect(result.statusCode, result.body).toBe(200);
    }
    expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 0 });
  });
});
