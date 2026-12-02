import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { disposableUrl } from "../../test/dropship-fixture.js";
import { referralFixture, telegramLaunch } from "../../test/referral-fixture.js";
import { OrderCompletionWorker } from "../orders/completion.js";
import type { PartnerRule } from "@watch/contracts";

const settings = "/api/v1/admin/partner-rules";
type Fixture = Awaited<ReturnType<typeof referralFixture>>;
type Headers = Fixture["owners"][number]["headers"];
let fixture: Fixture | undefined;
afterEach(async () => { await fixture?.close(); });

async function setup() {
  const f = fixture = await referralFixture(20, undefined, true);
  const owner = f.owners[2]!.headers;
  const partner = f.owners[0]!.headers;
  const api = (method: "GET" | "POST" | "PUT", url: string, headers = owner, payload?: object, key?: string) =>
    f.app.inject({ method, url, headers: { ...headers, ...(key ? { "idempotency-key": key } : {}) }, ...(payload ? { payload } : {}) });
  async function json<T>(response: ReturnType<typeof api>, status = 200) {
    const result = await response;
    expect(result.statusCode, result.body).toBe(status);
    return result.json<T>();
  }
  const launch = async (url: string, telegramId = 44): Promise<Headers> => {
    const response = await f.app.inject({ method: "POST", url: "/api/v1/auth/telegram",
      payload: { initData: telegramLaunch(url, telegramId) } });
    expect(response.statusCode, response.body).toBe(200);
    return { origin: owner.origin, cookie: String(response.headers["set-cookie"]).split(";")[0]!,
      "x-csrf-token": response.json().csrfToken };
  };
  const link = await json<{ id: string; url: string }>(api("POST", "/api/v1/partner/referral-links", partner, { productId: f.product }));
  async function referralBuyer(telegramId?: number) {
    const buyer = await launch(link.url, telegramId);
    const cart = await json<{ pendingReferral?: { touchId: string } }>(api("GET", "/api/v1/cart", buyer));
    if (cart.pendingReferral) await json(api("POST", "/api/v1/cart/context", buyer,
      { channel: "REFERRAL", touchId: cart.pendingReferral.touchId }));
    return buyer;
  }
  const item = (buyer: Headers, quantity: number) =>
    json<{ offer: { token: string; confirmationRequired: boolean } }>(api("PUT", `/api/v1/cart/items/${f.variant}`, buyer, { quantity }));
  function checkout(buyer: Headers, key: string, quantity = 1, price = 15000, offerToken?: string) {
    return api("POST", "/api/v1/checkout", buyer, { ...f.request(quantity),
      items: [{ ...f.request(quantity).items[0], expectedUnitPriceMinor: price }],
      ...(offerToken ? { offerToken } : {}) }, key);
  }
  const save = (version: number, rule: PartnerRule | null, holdDays = 0, minimumPayoutMinor = 1500) =>
    api("PUT", settings, owner, { version, rule, holdDays, minimumPayoutMinor });
  const finance = (orderId: string) => `/api/v1/admin/orders/${orderId}/finance`;
  async function deliver(orderId: string) {
    for (const toStatus of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"])
      await json(api("POST", `/api/v1/admin/orders/${orderId}/transition`, owner, { toStatus }));
  }
  function money(orderId: string, amountMinor: number, obligationId?: string) {
    return api("POST", finance(orderId) + "/money", owner, { amountMinor, operationKey: randomUUID(),
      kind: obligationId ? "REFUND" : "RECEIPT", ...(obligationId ? { obligationId } : {}), confirmed: true,
      reference: `TEST:${randomUUID()}`, reason: "Тестовый платёж", occurredAt: new Date().toISOString() });
  }
  return { ...f, api, json, owner, partner, link, referralBuyer, item, checkout, save, deliver, money, finance };
}

describe.skipIf(!disposableUrl())("versioned BYN partner rules on PostgreSQL", () => {
  it("settles scenario B, reconciles a partial and late return and keeps settled history after 10% → 12%", async () => {
    const f = await setup();
    const rule = { kind: "PERCENT", basisPoints: 1000 } as const;
    const { api, json, owner, partner } = f;
    await json(api("PUT", settings, partner, { version: 0, rule, holdDays: 0, minimumPayoutMinor: 1500 }), 403);
    expect(await json(api("POST", settings + "/preview", owner, { rule, unitPriceMinor: 15000, quantity: 2, deliveryMinor: 500 })))
      .toMatchObject({ baseMinor: 30000, unitRewardMinor: 1500, rewardMinor: 3000, deliveryMinor: 500, rounding: "HALF_UP_PER_UNIT" });
    const edits = await Promise.all([f.save(0, rule), f.save(0, rule)]);
    expect(edits.map(response => response.statusCode).sort()).toEqual([200, 409]);
    expect(edits.find(response => response.statusCode === 200)!.json()).toMatchObject({ version: 1, rule, effectiveAt: expect.any(String) });
    expect(await json(api("GET", `/api/v1/catalog/products/${f.slug}?view=partner`, partner)))
      .toMatchObject({ partnerView: { variants: [{ commissionUnitMinor: 1500 }] } });

    const buyer = await f.referralBuyer();
    const added = await f.item(buyer, 2);
    const placed = await json<{ id: string; publicNumber: string }>(f.checkout(buyer, "first", 2, 15000, added.offer.token), 201);
    expect(await json(f.checkout(buyer, "first", 2, 15000, added.offer.token))).toMatchObject({ id: placed.id });
    const admin = await json<{ items: { id: string }[] }>(api("GET", `/api/v1/admin/orders/${placed.id}`));
    expect(admin.items[0]).toMatchObject({ quantity: 2, partnerCommissionUnitMinor: 1500,
      partnerRuleSnapshot: { source: "SHOP", version: 1, rule, unitBaseMinor: 15000 } });
    const partnerOrder = () => json(api("GET", `/api/v1/partner/orders/${placed.publicNumber}`, partner));
    expect(await partnerOrder()).toMatchObject({ items: [{ quantity: 2, partnerCommissionUnitSnapshotMinor: 1500 }] });
    const earnings = () => json(api("GET", "/api/v1/partner/earnings", partner));
    expect(await earnings()).toMatchObject({ pendingAmountMinor: 3000, minimumPayoutMinor: 1500 });

    await f.deliver(placed.id);
    const times = (await f.pool.query("SELECT delivered_at,completion_eligible_at FROM orders WHERE id=$1", [placed.id])).rows[0];
    expect(times.completion_eligible_at).toEqual(times.delivered_at);
    await json(f.money(placed.id, 30000));
    const returnOne = async (key: string) => {
      const payload = { orderId: placed.id, reason: "Тестовый возврат", items: [{ orderItemId: admin.items[0]!.id, quantity: 1 }] };
      const created = await json<{ id: string }>(api("POST", "/api/v1/admin/returns", owner, payload, key));
      expect(await json(api("POST", "/api/v1/admin/returns", owner, payload, key))).toMatchObject({ id: created.id });
      const complete = () => json(api("POST", `/api/v1/admin/returns/${created.id}/complete`, owner, {}));
      await complete();
      await complete();
      const finance = await json<{ obligations: { id: string; outstandingMinor: number }[] }>(api("GET", f.finance(placed.id)));
      const refund = finance.obligations.find(obligation => obligation.outstandingMinor === 15000)!;
      await json(f.money(placed.id, -15000, refund.id));
    };
    await returnOne("partial");
    expect(await new OrderCompletionWorker(f.pool).completeOrder(placed.id)).toBe(true);
    expect(await earnings()).toMatchObject({ pendingAmountMinor: 0, availableAmountMinor: 1500 });

    const requested = await json<{ id: string }>(api("POST", "/api/v1/partner/payouts", partner, {}, "payout-1"), 201);
    const pay = () => json(api("POST", `/api/v1/admin/payouts/${requested.id}/transition`, owner,
      { target: "PAID", externalReference: "TEST:scenario-b-transfer" }));
    expect(await pay()).toMatchObject({ status: "PAID", amountMinor: 1500 });
    expect(await pay()).toMatchObject({ status: "PAID", amountMinor: 1500 });
    expect(await earnings()).toMatchObject({ availableAmountMinor: 0, items: [{ paidAmountMinor: 1500 }] });
    const report = () => json(api("GET", "/api/v1/admin/analytics/owner?" + new URLSearchParams({
      from: new Date(Date.now() - 86_400_000).toISOString(), to: new Date(Date.now() + 86_400_000).toISOString(), currency: "BYN",
    })));
    expect(await report()).toMatchObject({ cohort: { retainedRMinor: 15000, markupMinor: 1500 },
      obligations: { paidMinor: 1500 } });
    expect((await f.pool.query(`SELECT entry_type,amount_minor FROM ledger_entries WHERE entry_type IN
      ('COMMISSION_CREATE','COMMISSION_REVERSAL','PAYOUT_PAID') ORDER BY created_at`)).rows).toEqual([
      { entry_type: "COMMISSION_CREATE", amount_minor: 3000 }, { entry_type: "COMMISSION_REVERSAL", amount_minor: -1500 },
      { entry_type: "PAYOUT_PAID", amount_minor: -1500 },
    ]);

    const nextBuyer = await f.referralBuyer(45);
    const beforeChange = (await f.item(nextBuyer, 1)).offer.token;
    await json(f.save(1, { kind: "PERCENT", basisPoints: 1200 }, 1, 1700));
    expect(await json(f.checkout(nextBuyer, "next", 1, 15000, beforeChange), 409))
      .toMatchObject({ error: { code: "CART_CHANGED", details: { reason: "OFFER_CHANGED" } } });
    expect(await json(api("POST", "/api/v1/cart/confirm-offer", nextBuyer, { token: beforeChange }), 409))
      .toMatchObject({ error: { code: "OFFER_CHANGED" } });
    const updated = await json<{ offer: { token: string; confirmationRequired: boolean } }>(api("GET", "/api/v1/cart", nextBuyer));
    expect(updated.offer.confirmationRequired).toBe(true);
    expect(await json(f.checkout(nextBuyer, "next", 1, 15000, updated.offer.token), 409))
      .toMatchObject({ error: { details: { reason: "OFFER_CHANGED" } } });
    await json(api("POST", "/api/v1/cart/confirm-offer", nextBuyer, { token: updated.offer.token }));
    const next = await json<{ id: string }>(f.checkout(nextBuyer, "next", 1, 15000, updated.offer.token), 201);
    expect(await json(api("GET", `/api/v1/admin/orders/${next.id}`))).toMatchObject({
      items: [{ partnerCommissionUnitMinor: 1800, partnerRuleSnapshot: { source: "SHOP", version: 2 } }],
    });
    expect(await earnings()).toMatchObject({ minimumPayoutMinor: 1700 });
    await f.deliver(next.id);
    expect((await f.pool.query("SELECT extract(epoch FROM completion_eligible_at-delivered_at)::int AS hold FROM orders WHERE id=$1",
      [next.id])).rows[0].hold).toBe(86400);
    expect(await partnerOrder()).toMatchObject({ items: [{ partnerRuleSnapshot: { version: 1, rule } }] });
    expect(await json(api("POST", "/api/v1/partner/payouts", partner, {}, "payout-1")))
      .toMatchObject({ id: requested.id, amountMinor: 1500, status: "PAID" });

    await returnOne("late");
    expect(await earnings()).toMatchObject({ debtAmountMinor: 1500, items: expect.arrayContaining([
      expect.objectContaining({ orderPublicNumber: placed.publicNumber, paidAmountMinor: 1500 }),
    ]) });
    expect(await json(api("GET", `/api/v1/admin/payouts/${requested.id}`))).toMatchObject({ amountMinor: 1500, status: "PAID" });
    expect((await f.pool.query("SELECT gross_amount_minor,reversed_amount_minor,state FROM commissions WHERE order_id=$1",
      [placed.id])).rows[0]).toEqual({ gross_amount_minor: 3000, reversed_amount_minor: 3000, state: "VOID" });
    expect(await json(api("GET", f.finance(placed.id)))).toMatchObject({ cashMinor: 0, outstandingMinor: 0, retainedSalesMinor: 0 });
  });

  it("applies product priority, integer bounds and zero commission, keeps legacy and manual sales and handles a revoked link", async () => {
    const f = await setup();
    const { api, json, owner, partner } = f;
    const productRule = `/api/v1/admin/products/${f.product}/partner-rule`;
    async function placeAs(telegramId: number, commissionMinor: number, quantity = 1, price = 15000) {
      const buyer = await f.referralBuyer(telegramId);
      const { offer } = await f.item(buyer, quantity);
      const result = await json<{ id: string }>(f.checkout(buyer, String(telegramId), quantity, price, offer.token), 201);
      expect(await json(api("GET", `/api/v1/admin/orders/${result.id}`)))
        .toMatchObject({ items: [{ partnerCommissionUnitMinor: commissionMinor }] });
      return result.id;
    }
    await placeAs(20, 2000);
    await json(f.save(0, { kind: "PERCENT", basisPoints: 0 }));
    const zero = await placeAs(21, 0);
    expect((await f.pool.query("SELECT 1 FROM commissions WHERE order_id=$1", [zero])).rowCount).toBe(0);
    await json(api("PUT", productRule, owner, { version: 0, rule: { kind: "FIXED", amountMinor: 321 } }));
    const fixed = await placeAs(22, 321, 2);
    expect(await json(api("GET", `/api/v1/admin/orders/${fixed}`))).toMatchObject({
      items: [{ partnerRuleSnapshot: { source: "PRODUCT", version: 1, rule: { kind: "FIXED", amountMinor: 321 } } }],
    });
    await json(api("PUT", productRule, owner, { version: 0, rule: null }), 409);
    await json(api("PUT", productRule, owner, { version: 1, rule: null }));
    await json(f.save(1, { kind: "PERCENT", basisPoints: 1000 }));
    await f.pool.query("UPDATE product_variants SET supplier_settlement_unit_minor=12000 WHERE id=$1", [f.variant]);
    expect(await json(f.save(2, { kind: "FIXED", amountMinor: 3001 }), 409))
      .toMatchObject({ error: { code: "SETTLEMENT_EXCEEDS_PRICE", details: { variantId: f.variant } } });
    await f.pool.query("UPDATE product_variants SET supplier_settlement_unit_minor=14000,partner_commission_unit_minor=0 WHERE id=$1", [f.variant]);
    const incompatibleBuyer = await f.referralBuyer(28);
    const incompatible = (await f.item(incompatibleBuyer, 1)).offer.token;
    expect(await json(f.checkout(incompatibleBuyer, "settlement", 1, 15000, incompatible), 409))
      .toMatchObject({ error: { details: { reason: "SETTLEMENT_EXCEEDS_PRICE" } } });
    await f.pool.query("UPDATE product_variants SET supplier_settlement_unit_minor=NULL WHERE id=$1", [f.variant]);
    const updatePrice = (price: number) => f.pool.query("UPDATE product_variants SET price_minor=$1,partner_commission_unit_minor=0 WHERE id=$2", [price, f.variant]);
    await updatePrice(5);
    const roundUp = await placeAs(23, 1, 2, 5);
    expect((await f.pool.query("SELECT gross_amount_minor FROM commissions WHERE order_id=$1", [roundUp])).rows[0].gross_amount_minor).toBe(2);
    await updatePrice(4);
    await placeAs(24, 0, 1, 4);
    expect(await json(api("POST", settings + "/preview", owner, { rule: { kind: "PERCENT", basisPoints: 1000 },
      unitPriceMinor: 15005, discountUnitMinor: 5, deliveryMinor: 1999, quantity: 3 })))
      .toMatchObject({ baseMinor: 45000, rewardMinor: 4500 });
    await json(f.save(2, { kind: "PERCENT", basisPoints: 10000 }));
    await updatePrice(2_000_000_000);
    await placeAs(25, 2_000_000_000, 1, 2_000_000_000);
    await updatePrice(15000);
    await json(f.save(3, { kind: "PARTNER_PRICE" }));
    await placeAs(26, 0);
    const manual = await json<{ id: string }>(api("POST", "/api/v1/partner/orders/checkout", partner, {
      items: [{ variantId: f.variant, quantity: 1, expectedDropshipPriceMinor: 10000, customerUnitPriceMinor: 19000 }],
      recipientName: "Тестовый получатель", phone: "375291234567", address: "Тестовый адрес",
      partnerTermsDocumentId: f.docs.PARTNER_TERMS.id, privacyDocumentId: f.docs.PRIVACY.id, privacyAcknowledged: true,
    }, "manual"), 201);
    expect(await json(api("GET", `/api/v1/admin/orders/${manual.id}`))).toMatchObject({
      salesChannel: "PARTNER", items: [{ partnerCommissionUnitMinor: 9000,
        partnerRuleSnapshot: { source: "SHOP", version: 4, rule: { kind: "PARTNER_PRICE" }, unitBaseMinor: 10000 } }],
    });
    const buyer = await f.referralBuyer(27);
    const { offer } = await f.item(buyer, 1);
    await f.referral.disable(f.owners[2]!.user, f.link.id, "Тестовое отключение");
    expect(await json(f.checkout(buyer, "revoked", 1, 15000, offer.token), 409)).toMatchObject({
      error: { details: { reason: "REFERRAL_UNAVAILABLE" } },
    });
    expect(await json(api("GET", "/api/v1/cart", buyer))).toMatchObject({
      purchaseContext: { channel: "REFERRAL", available: false }, items: [{ quantity: 1 }],
    });
    await json(api("POST", "/api/v1/cart/context", buyer, { channel: "DIRECT" }), 409);
    await json(api("POST", "/api/v1/cart/context", buyer, { channel: "DIRECT", confirmReplace: true }));
    const direct = (await f.item(buyer, 1)).offer.token;
    const order = await json<{ id: string }>(f.checkout(buyer, "revoked", 1, 15000, direct), 201);
    expect(await json(api("GET", `/api/v1/admin/orders/${order.id}`))).toMatchObject({
      salesChannel: "DIRECT", items: [{ partnerCommissionUnitMinor: 0 }],
    });
    expect((await f.pool.query("SELECT 1 FROM commissions WHERE order_id=$1", [order.id])).rowCount).toBe(0);
    await f.deliver(order.id);
    expect((await f.pool.query("SELECT extract(epoch FROM completion_eligible_at-delivered_at)::int AS hold FROM orders WHERE id=$1",
      [order.id])).rows[0].hold).toBe(14 * 86400);
  });
});
