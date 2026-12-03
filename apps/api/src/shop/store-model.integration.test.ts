import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import type { StoreModel, StoreScheme } from "@watch/contracts";
import { disposableUrl, dropshipFixture } from "../../test/dropship-fixture.js";
import { telegramLaunch } from "../../test/referral-fixture.js";
import { OwnerAnalyticsService } from "../analytics/owner.js";
import { OrderMoneyService } from "../finance/money.js";
import { processTelegramUpdate } from "../telegram/bot.js";
import { ShopSettingsService } from "./settings.js";

const settingsPath = "/api/v1/admin/shop-settings";
const partnerCheckout = "/api/v1/partner/orders/checkout";
type Fixture = Awaited<ReturnType<typeof dropshipFixture>>;
let fixture: Fixture | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

const profile = { version: 0, shopName: "TEST ONLY", catalogLabel: "Тестовый каталог", currency: "BYN" as const,
  timezone: "Europe/Minsk", fulfillment: "DELIVERY" as const, partnersEnabled: true };
const closedModel = (scheme: StoreScheme): StoreModel => ({ audience: "PARTNERS", partnerOrders: true,
  referralOrders: false, directOrders: false, closedReferral: false, scheme });
const cash = (kind: "RECEIPT" | "REFUND", amountMinor: number, holder: string | null, afterTransfer: boolean, obligationId?: string) => ({
  kind, amountMinor, cashHolderPartnerId: holder, obligationId, operationKey: randomUUID(), confirmed: true,
  reference: `TEST:MODEL:${kind}:${afterTransfer ? "AFTER" : "BEFORE"}`,
  occurredAt: new Date(Date.now() - 1000).toISOString(), reason: "TEST ONLY model",
});

async function product(f: Fixture, quantity = 1) {
  const headers = f.owners[2]!.headers;
  const category = (await f.pool.query<{ id: string }>("SELECT id FROM categories")).rows[0]!.id;
  const created = await f.app.inject({ method: "POST", url: "/api/v1/admin/shop/products", headers,
    payload: { operationKey: randomUUID(), title: "Тестовый товар мастера", description: "TEST ONLY", priceMinor: 10_000,
      initialQuantity: quantity, categoryIds: [category] } });
  expect(created.statusCode, created.body).toBe(200);
  const id = created.json().id as string;
  // Use the fixture's local media. The publication itself goes through the owner endpoint.
  await f.pool.query(`INSERT INTO product_assets(id,product_id,type,purpose,storage_key,mime_type,size_bytes)
    SELECT $1,$2,type,purpose,'model-' || storage_key,mime_type,size_bytes FROM product_assets WHERE product_id=$3 AND type='IMAGE'`,
  [randomUUID(), id, f.product]);
  const active = await f.app.inject({ method: "POST", url: `/api/v1/admin/shop/products/${id}/status`, headers,
    payload: { status: "ACTIVE" } });
  expect(active.statusCode, active.body).toBe(200);
  const variant = (await f.pool.query<{ id: string; slug: string }>(`SELECT v.id,p.slug FROM product_variants v
    JOIN products p ON p.id=v.product_id WHERE p.id=$1`, [id])).rows[0]!;
  return { id, variantId: variant.id, slug: variant.slug,
    rolesPath: `/api/v1/admin/products/${id}/fulfillment-roles`, productPath: `/api/v1/catalog/products/${variant.slug}` };
}

function buyerOrder(f: Fixture, variantId: string, offerToken?: string) {
  return { items: [{ variantId, quantity: 1, expectedUnitPriceMinor: 10_000 }], offerToken,
    recipientName: "Тестовый покупатель", phone: "375291234567", address: "TEST ONLY Минск",
    salesTermsDocumentId: f.docs.SALES_TERMS.id, privacyDocumentId: f.docs.PRIVACY.id,
    salesTermsAccepted: true, privacyAcknowledged: true };
}

describe.skipIf(!disposableUrl())("store model on isolated PostgreSQL", () => {
  it.each([
    ["SHOP", "PARTNER", 8_000],
    ["SHOP", "SHOP", 2_000],
    ["PARTNER", "SHOP", 2_000],
    ["PARTNER", "PARTNER", 8_000],
  ] as const)("runs %s stock with %s cash from preview through reserve, precedes and follows transfer", async (stockOwner, paymentRecipient, expected) => {
    const f = fixture = await dropshipFixture(1, "80", true, undefined, false, true);
    const owner = f.owners[2]!, seller = f.owners[0]!, partnerId = seller.partner!;
    const scheme = { paymentRecipient, shopShareUnitMinor: 8_000,
      ...(stockOwner === "SHOP" ? { stockOwner } : { stockOwner, partnerId }) } satisfies StoreScheme;
    const input = { ...profile, storeModel: closedModel(scheme) };
    const preview = await f.app.inject({ method: "POST", url: settingsPath + "/preview", headers: owner.headers,
      payload: { settings: input, unitPriceMinor: 10_000, quantity: 1, fulfillment: "DELIVERY" } });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().settlement).toMatchObject({ customerMinor: 10_000, shopMinor: 8_000,
      partnerProfitMinor: 2_000, transferMinor: expected, debtor: paymentRecipient, dueBeforeTransferMinor: 0,
      refundMinor: 10_000, reverseAfterTransferMinor: expected });
    expect((await f.app.inject({ url: settingsPath, headers: owner.headers })).json().version).toBe(0);
    const saved = await f.app.inject({ method: "PUT", url: settingsPath, headers: owner.headers, payload: input });
    expect(saved.statusCode, saved.body).toBe(200);
    const sku = await product(f);
    expect((await f.app.inject({ url: sku.rolesPath, headers: owner.headers })).json()).toMatchObject({ modelSource: "INHERITED" });
    expect((await f.app.inject({ url: sku.rolesPath, headers: seller.headers })).statusCode).toBe(403);
    const card = (await f.app.inject({ url: sku.productPath + "?view=partner", headers: seller.headers })).json();
    expect(card.variants[0].dropshipPriceMinor).toBe(8_000);
    expect(card.partnerOrderScheme).toMatchObject({ roleVersion: 1, paymentRecipient, fulfiller: stockOwner });
    const stock = async () => (await f.pool.query("SELECT native_on_hand,native_reserved_quantity FROM inventory_items WHERE variant_id=$1",
      [sku.variantId])).rows[0];
    const report = () => new OwnerAnalyticsService(f.pool, "BYN", 86400, "Europe/Minsk", true).report({
      from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString(), currency: "BYN",
    });
    const holder = paymentRecipient === "PARTNER" ? partnerId : null;
    const payableToShop = paymentRecipient === "PARTNER";
    const due = { debtorPartnerId: holder, creditorPartnerId: holder ? null : partnerId, amountMinor: expected };
    const receiver = stockOwner === "PARTNER" ? seller : owner;
    const stale = await f.app.inject({ method: "POST", url: partnerCheckout,
      headers: { ...seller.headers, "idempotency-key": randomUUID() },
      payload: { ...f.request(10_000), items: [{ variantId: sku.variantId, quantity: 1,
        expectedDropshipPriceMinor: 8_000, customerUnitPriceMinor: 10_000 }] } });
    expect(stale.json().error.details.reason).toBe("OFFER_CHANGED");
    expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 0 });
    for (const confirmed of [false, true]) {
      const request = { ...f.request(10_000), items: [{ variantId: sku.variantId, quantity: 1,
        expectedDropshipPriceMinor: 8_000, customerUnitPriceMinor: 10_000, roleVersion: card.partnerOrderScheme.roleVersion }] };
      const headers = { ...seller.headers, "idempotency-key": randomUUID() };
      const result = await f.app.inject({ method: "POST", url: partnerCheckout, headers, payload: request });
      expect(result.statusCode, result.body).toBe(201);
      const order = result.json();
      expect(order).toMatchObject({ totalMinor: 10_000, remunerationTotalMinor: 2_000 });
      expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 1 });
      expect((await f.orders.detail(order.id)).roles).toMatchObject({ introducedByPartnerId: partnerId,
        stockOwnerPartnerId: stockOwner === "PARTNER" ? partnerId : null, paymentRecipientPartnerId: holder,
        returnReceiverPartnerId: receiver.partner, fulfillerPartnerId: receiver.partner });
      const item = (await f.pool.query("SELECT id FROM order_items WHERE order_id=$1", [order.id])).rows[0];
      const settlementPath = `/api/v1/admin/orders/${order.id}/partner-settlement`;
      const moneyPath = `/api/v1/admin/orders/${order.id}/finance/money`;
      const settlement = async () => (await f.app.inject({ url: settlementPath, headers: owner.headers })).json();
      const record = (payload: ReturnType<typeof cash>) => f.app.inject({ method: "POST", url: moneyPath, headers: owner.headers, payload });
      for (const target of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"] as const)
        await f.orders.transition(order.id, receiver.user, target, undefined, stockOwner === "PARTNER");
      expect(await stock()).toEqual({ native_on_hand: 0, native_reserved_quantity: 0 });
      const receipt = await record(cash("RECEIPT", 10_000, holder, confirmed));
      expect(receipt.statusCode, receipt.body).toBe(200);
      expect((await settlement()).due).toEqual(due);
      expect((await f.views.getPartnerOrder(partnerId, order.publicNumber)).settlement).toEqual({
        earningsAtCheckoutMinor: 2_000, partnerReceivedPayment: payableToShop,
        due: { partnerOwesShop: payableToShop, amountMinor: expected },
      });
      expect((await report()).settlements).toMatchObject({ payableToPartnersMinor: payableToShop ? 0 : expected,
        receivableFromPartnersMinor: payableToShop ? expected : 0 });
      if (confirmed) {
        const transfer = { method: "POST" as const, url: settlementPath, headers: owner.headers,
          payload: { ...due, operationKey: randomUUID(), reference: "TEST:MODEL:TRANSFER",
            occurredAt: new Date(Date.now() - 1000).toISOString(), confirmed: true } };
        expect((await f.app.inject(transfer)).statusCode).toBe(200);
        expect((await f.app.inject(transfer)).json().due).toBeNull();
      }
      const returned = await f.returns.create(receiver.user, { orderId: order.id, reason: "TEST ONLY",
        items: [{ orderItemId: item.id, quantity: 1 }] }, undefined, undefined, stockOwner === "PARTNER");
      await f.returns.complete(returned.id, receiver.user, undefined, undefined, stockOwner === "PARTNER");
      const obligation = (await new OrderMoneyService(f.pool).detail(order.id)).obligations[0]!;
      expect(obligation.outstandingMinor).toBe(10_000);
      const refund = await record(cash("REFUND", -10_000, holder, confirmed, obligation.id));
      expect(refund.statusCode, refund.body).toBe(200);
      const detail = await f.returns.detail(returned.id);
      await f.returns.inspect(returned.id, receiver.user, { operationKey: randomUUID(), reason: "TEST ONLY",
        items: [{ returnItemId: detail.items[0]!.id, quantity: 1, saleableQuantity: 1 }] }, undefined, stockOwner === "PARTNER");
      expect(await stock()).toEqual({ native_on_hand: 1, native_reserved_quantity: 0 });
      expect((await settlement()).due).toEqual(confirmed
        ? { ...due, debtorPartnerId: due.creditorPartnerId, creditorPartnerId: due.debtorPartnerId } : null);
      expect((await settlement()).entries.filter((entry: { kind: string }) => entry.kind === "TRANSFER")).toHaveLength(confirmed ? 1 : 0);
      const totals = await report();
      expect(totals.cash).toMatchObject({ netMinor: 0, receiptsMinor: holder ? 0 : confirmed ? 20_000 : 10_000,
        refundsMinor: holder ? 0 : confirmed ? 20_000 : 10_000 });
      expect(totals.settlements).toEqual({
        payableToPartnersMinor: confirmed && payableToShop ? expected : 0,
        receivableFromPartnersMinor: confirmed && !payableToShop ? expected : 0,
        confirmedToPartnersMinor: confirmed && !payableToShop ? expected : 0,
        confirmedFromPartnersMinor: confirmed && payableToShop ? expected : 0,
      });
    }
    expect((await f.pool.query("SELECT count(*)::int AS count FROM commissions")).rows[0].count).toBe(0);
  });

  it("keeps closed referral purchase separate from seller admission and blocks disabled channels on the server", async () => {
    const f = fixture = await dropshipFixture(1, "80", true, undefined, false, true);
    const owner = f.owners[2]!, seller = f.owners[0]!;
    const scheme = { stockOwner: "SHOP", paymentRecipient: "PARTNER", shopShareUnitMinor: 8_000 } as const;
    const model = { ...closedModel(scheme), partnerOrders: false, referralOrders: true, closedReferral: true };
    const put = (storeModel: StoreModel, version = 0) =>
      f.app.inject({ method: "PUT", url: settingsPath, headers: owner.headers, payload: { ...profile, version, storeModel } });
    expect((await put({ ...model, closedReferral: false })).statusCode).toBe(409);
    expect((await put({ ...model, directOrders: true })).statusCode).toBe(409);
    expect((await put(model)).statusCode).toBe(200);
    const sku = await product(f, 2);
    const ref = await f.app.inject({ method: "POST", url: "/api/v1/partner/referral-links", headers: seller.headers, payload: { productId: sku.id } });
    expect(ref.statusCode, ref.body).toBe(200);
    const link = ref.json();
    const login = async (url: string) => {
      const result = await f.app.inject({ method: "POST", url: "/api/v1/auth/telegram", payload: { initData: telegramLaunch(url, 12345) } });
      expect(result.statusCode, result.body).toBe(200);
      return { auth: result.json(), headers: { cookie: result.cookies[0]!.name + "=" + result.cookies[0]!.value,
        "x-csrf-token": result.json().csrfToken, origin: owner.headers.origin } };
    };
    const newBuyer = await login("https://t.me/test_bot?startapp=ordinary");
    expect(newBuyer.auth).toMatchObject({ canBrowseCatalog: false, partner: null });
    expect((await f.app.inject({ url: sku.productPath + "?referral=offer", headers: newBuyer.headers })).statusCode).toBe(403);
    expect((await f.app.inject({ url: "/api/v1/catalog/categories", headers: newBuyer.headers })).statusCode).toBe(403);
    const referralBuyer = await login(link.url);
    expect(referralBuyer.auth).toMatchObject({ canBrowseCatalog: true, partner: null });
    expect((await f.app.inject({ url: sku.productPath + "?view=partner", headers: referralBuyer.headers })).statusCode).toBe(403);
    const publicCard = await f.app.inject({ url: sku.productPath, headers: referralBuyer.headers });
    expect(publicCard.statusCode, publicCard.body).toBe(200);
    expect(publicCard.json().variants[0]).not.toHaveProperty("dropshipPriceMinor");
    const onboard = await f.app.inject({ method: "POST", url: "/api/v1/partner/onboarding", headers: referralBuyer.headers,
      payload: { documentId: f.docs.PARTNER_TERMS.id, documentVersion: f.docs.PARTNER_TERMS.version, accept: true } });
    expect(onboard.json().error.code).toBe("PARTNER_ACCESS_CLOSED");
    const cart = async () => (await f.app.inject({ url: "/api/v1/cart", headers: referralBuyer.headers })).json();
    const choose = (payload: object) => f.app.inject({ method: "POST", url: "/api/v1/cart/context", headers: referralBuyer.headers, payload });
    const add = () => f.app.inject({ method: "PUT", url: "/api/v1/cart/items/" + sku.variantId, headers: referralBuyer.headers,
      payload: { quantity: 1 } });
    const buy = async (offerToken?: string) => f.app.inject({ method: "POST", url: "/api/v1/checkout",
      headers: { ...referralBuyer.headers, "idempotency-key": randomUUID() }, payload: buyerOrder(f, sku.variantId, offerToken) });
    expect((await choose({ channel: "DIRECT" })).json().error.code).toBe("DIRECT_UNAVAILABLE");
    expect((await buy()).json().error.details.reason).toBe("DIRECT_UNAVAILABLE");
    expect((await add()).statusCode).toBe(409);
    expect((await f.app.inject({ method: "POST", url: partnerCheckout, headers: { ...seller.headers, "idempotency-key": randomUUID() },
      payload: f.request() })).json().error.details.reason).toBe("PARTNER_UNAVAILABLE");
    expect((await choose({ channel: "REFERRAL", touchId: (await cart()).pendingReferral.touchId })).statusCode).toBe(200);
    expect((await add()).statusCode).toBe(200);
    const oldToken = (await cart()).offer.token as string;
    const override = await f.app.inject({ method: "PUT", url: sku.rolesPath, headers: owner.headers,
      payload: { version: 1, stockOwner: "SHOP", settlement: { paymentRecipient: "PARTNER", shopShareUnitMinor: 7_000 } } });
    expect(override.statusCode, override.body).toBe(200);
    expect(override.json().modelSource).toBe("OVERRIDE");
    expect((await buy(oldToken)).json().error.details.reason).toBe("OFFER_CHANGED");
    const token = (await cart()).offer.token as string;
    expect((await f.app.inject({ method: "POST", url: "/api/v1/cart/confirm-offer", headers: referralBuyer.headers,
      payload: { token } })).statusCode).toBe(200);
    const order = await buy(token);
    expect(order.statusCode, order.body).toBe(201);
    expect((await f.orders.detail(order.json().id)).roles?.paymentRecipientPartnerId).toBe(seller.partner);
    expect((await login(link.url)).auth.canBrowseCatalog).toBe(true);
    expect((await choose({ channel: "REFERRAL", touchId: (await cart()).pendingReferral.touchId })).statusCode).toBe(200);
    expect((await add()).statusCode).toBe(200);
    expect((await put(closedModel(scheme), 1)).statusCode).toBe(200);
    expect(await cart()).toMatchObject({ canCheckout: false, items: [{ variantId: sku.variantId, quantity: 1 }],
      purchaseContext: { channel: "REFERRAL", available: false } });
    expect((await buy()).json().error.details.reason).toBe("REFERRAL_UNAVAILABLE");
    expect((await f.app.inject({ method: "POST", url: "/api/v1/partner/referral-links", headers: seller.headers, payload: { productId: null } })).statusCode).toBe(403);
    expect((await login(link.url)).auth).toMatchObject({ canBrowseCatalog: false, launchTarget: "/shop?referral=unavailable" });
    expect((await f.orders.detail(order.json().id)).reservations[0].status).toBe("ACTIVE");
    const oldOrder = order.json();
    await new OrderMoneyService(f.pool).record(oldOrder.id, owner.user, cash("RECEIPT", 10_000, seller.partner), "money");
    expect((await f.views.getPartnerOrder(seller.partner!, oldOrder.publicNumber)).settlement?.due)
      .toEqual({ amountMinor: 7_000, partnerOwesShop: true });
    const bot = new ShopSettingsService(f.pool, "BYN", "Europe/Minsk");
    let message: Record<string, unknown> | undefined;
    await processTelegramUpdate(f.pool, { message: { chat: { id: 12345, type: "private" }, from: { id: 12345, first_name: "TEST ONLY" },
      text: "/catalog" } }, { token: "TEST ONLY", supportContact: "@test_support", appBaseUrl: owner.headers.origin,
      shop: await bot.presentation() }, async (_method, body) => { message = body; });
    expect(message?.text).toContain("Каталог закрыт");
    expect(JSON.stringify(message?.reply_markup)).not.toContain("/shop");
  });

  it("keeps retail open for a buyers-only model and retains the previous seller order", async () => {
    const f = fixture = await dropshipFixture(2, "80", true, undefined, false, true);
    const seller = f.owners[0]!, owner = f.owners[2]!;
    const previous = (await f.service.checkout(seller.user, randomUUID(), f.request())).order;
    const storeModel: StoreModel = { audience: "BUYERS", directOrders: true, partnerOrders: false,
      referralOrders: false, closedReferral: false, scheme: null };
    expect((await f.app.inject({ method: "PUT", url: settingsPath, headers: owner.headers,
      payload: { ...profile, partnersEnabled: false, storeModel } })).statusCode).toBe(200);
    const sku = await product(f);
    expect((await f.app.inject({ url: sku.rolesPath, headers: owner.headers })).json().modelSource).toBe("INHERITED");
    expect((await f.app.inject({ url: sku.productPath + "?view=partner", headers: seller.headers })).statusCode).toBe(403);
    const cart = await f.app.inject({ method: "PUT", url: "/api/v1/cart/items/" + sku.variantId, headers: owner.headers,
      payload: { quantity: 1 } });
    expect(cart.statusCode, cart.body).toBe(200);
    const order = await f.app.inject({ method: "POST", url: "/api/v1/checkout",
      headers: { ...owner.headers, "idempotency-key": randomUUID() }, payload: buyerOrder(f, sku.variantId, cart.json().offer.token) });
    expect(order.statusCode, order.body).toBe(201);
    expect((await f.views.getBuyerOrder(owner.user, order.json().publicNumber)).salesChannel).toBe("DIRECT");
    expect((await f.views.getPartnerOrder(seller.partner!, previous.publicNumber)).salesChannel).toBe("PARTNER");
    expect((await f.orders.detail(previous.id)).reservations[0].status).toBe("ACTIVE");
  });

  it("migrates a populated pre-model schema without changing the profile, orders, stock or financial history", async () => {
    const f = fixture = await dropshipFixture(2, "80", true, "20261202140000");
    const owner = f.owners[2]!, seller = f.owners[0]!;
    await f.pool.query(`INSERT INTO shop_settings(singleton_id,version,shop_name,catalog_label,currency,timezone,fulfillment,partners_enabled,effective_at,changed_by)
      VALUES(1,1,'TEST ONLY existing','Catalog','BYN','Europe/Minsk','DELIVERY',true,clock_timestamp(),$1)`, [owner.user]);
    const old = (await f.service.checkout(seller.user, randomUUID(), f.request())).order;
    await new OrderMoneyService(f.pool).record(old.id, owner.user, cash("RECEIPT", 14_500, null), "money");
    const tables = ["orders", "order_items", "order_role_snapshots", "inventory_items", "inventory_reservations",
      "inventory_movements", "order_money_entries", "customer_obligations", "commissions", "ledger_entries"];
    const facts = () => Promise.all(tables.map(table => f.pool.query(`SELECT to_jsonb(t) AS fact FROM ${table} t ORDER BY to_jsonb(t)::text`)
      .then(result => result.rows)));
    const before = await facts();
    const settings = new ShopSettingsService(f.pool, "BYN", "Europe/Minsk");
    const previous = await settings.get();
    const migration = new URL("../../../../packages/db/prisma/migrations/20261203100000_store_model/migration.sql", import.meta.url);
    await f.pool.query(await readFile(migration, "utf8"));
    expect(await facts()).toEqual(before);
    expect(await settings.get()).toEqual(previous);
    expect((await settings.presentation())?.storeModel).toBeUndefined();
    expect((await f.service.checkout(seller.user, randomUUID(), f.request())).created).toBe(true);
  });
});
