import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { disposableUrl } from "../../test/dropship-fixture.js";
import { referralFixture } from "../../test/referral-fixture.js";
import { createApp } from "../app.js";
import { SessionStore } from "../auth/session.js";
import { CartService } from "../cart/cart.js";
import { OrderMoneyService } from "../finance/money.js";
import { AdminOrderService } from "../orders/admin.js";
import { PartnerFulfillmentService } from "../orders/partner-fulfillment.js";
import { PartnerRulesService } from "../shop/partner-rules.js";
import { ShopSettingsService } from "../shop/settings.js";

describe.skipIf(!disposableUrl())("partner return rejection on disposable PostgreSQL", () => {
  it("requires the assigned receiver and a reason, audits once, and keeps other return holds intact", async () => {
    const f = await referralFixture(4, undefined, true);
    const { pool, buyer, returns, variant } = f;
    const receiver = f.owners[0]!;
    const referrer = f.owners[1]!;
    const adminIds = new Set(["3"]);
    const appBaseUrl = buyer.headers.origin;
    const orders = new AdminOrderService(pool, 0);
    const api = createApp({ logger: false, checkReadiness: async () => undefined, orders, returns,
      partnerFulfillment: new PartnerFulfillmentService(pool),
      auth: { store: new SessionStore(pool, adminIds), csrfSecret: Buffer.alloc(32, 8), appBaseUrl, adminIds: () => adminIds }
    });
    try {
      await new ShopSettingsService(pool, "BYN", "Europe/Minsk").update(buyer.user, {
        version: 0, shopName: "TEST ONLY", catalogLabel: "Каталог", currency: "BYN", timezone: "Europe/Minsk",
        fulfillment: "DELIVERY", partnersEnabled: true
      });
      await new PartnerRulesService(pool, "BYN", 14, 5000).updateShop(buyer.user, {
        version: 0, rule: { kind: "PERCENT", basisPoints: 1000 }, holdDays: 0, minimumPayoutMinor: 5000
      });
      await pool.query(`INSERT INTO product_fulfillment_roles
        (product_id,version,stock_owner_partner_id,fulfiller_is_partner,payment_recipient_is_partner,shop_share_unit_minor)
        VALUES ($1,1,$2,true,false,8000)`, [f.product, receiver.partner]);
      await f.click(1);
      const cart = new CartService(pool, "BYN", undefined, true);
      const pending = (await cart.read(buyer.user)).pendingReferral;
      if (pending) await cart.chooseContext(buyer.user, { channel: "REFERRAL", touchId: pending.touchId }, false);
      const quoted = await cart.put(buyer.user, variant, 4);
      const checkout = await f.app.inject({ method: "POST", url: "/api/v1/checkout",
        headers: { ...buyer.headers, "idempotency-key": randomUUID() },
        payload: { ...f.request(4), offerToken: quoted.offer!.token } });
      expect(checkout.statusCode, checkout.body).toBe(201);
      const orderId = checkout.json().id as string;
      for (const target of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"] as const)
        await orders.transition(orderId, receiver.user, target, undefined, true);
      await new OrderMoneyService(pool).record(orderId, buyer.user, { kind: "RECEIPT", amountMinor: 60000, confirmed: true,
        operationKey: randomUUID(), reference: "TEST:partner-rejection", reason: "TEST ONLY", occurredAt: new Date().toISOString() }, "money");
      const item = (await pool.query("SELECT id FROM order_items WHERE order_id=$1", [orderId])).rows[0]!;
      const createReturn = () => returns.create(receiver.user, {
        orderId, reason: "TEST ONLY", items: [{ orderItemId: item.id, quantity: 1 }]
      }, undefined, randomUUID(), true);
      const withdrawn = await createReturn();
      const stillRequested = await createReturn();
      const effects = async () => (await pool.query(`SELECT
        (SELECT count(*)::int FROM inventory_movements) AS movements,
        (SELECT native_on_hand FROM inventory_items WHERE variant_id=$1) AS stock,
        (SELECT count(*)::int FROM customer_obligations WHERE order_id=$2) AS obligations,
        (SELECT count(*)::int FROM order_money_entries WHERE order_id=$2) AS payments,
        (SELECT count(*)::int FROM partner_settlement_entries WHERE order_id=$2) AS settlements,
        (SELECT count(*)::int FROM ledger_entries) AS ledger`, [variant, orderId])).rows[0];
      const commission = async () => (await pool.query(`SELECT c.state,c.reversed_amount_minor,o.completion_eligible_at,
        c.partner_id FROM commissions c JOIN orders o ON o.id=c.order_id WHERE c.order_id=$1`, [orderId])).rows[0];
      const financialBefore = await effects();
      const commissionBefore = await commission();
      expect(commissionBefore).toMatchObject({ state: "HOLD", reversed_amount_minor: 0, partner_id: referrer.partner });

      const reason = "Покупатель отозвал заявку";
      const reject = (returnId: string, headers = receiver.headers, payload: object = { reason }) =>
        api.inject({ method: "POST", url: `/api/v1/partner/fulfillment/returns/${returnId}/reject`, headers, payload });
      expect((await reject(withdrawn.id, { cookie: "", origin: "", "x-csrf-token": "" })).statusCode).toBe(401);
      expect((await reject(withdrawn.id, { ...receiver.headers, "x-csrf-token": "wrong" })).statusCode).toBe(403);
      expect((await reject(withdrawn.id, referrer.headers)).statusCode).toBe(404);
      expect((await api.inject({ method: "POST", url: `/api/v1/admin/returns/${withdrawn.id}/reject`,
        headers: buyer.headers, payload: {} })).statusCode).toBe(409);
      for (const payload of [{}, { reason: "  " }, { reason: "x".repeat(1001) }])
        expect((await reject(withdrawn.id, receiver.headers, payload)).statusCode).toBe(400);
      expect((await returns.detail(withdrawn.id)).status).toBe("REQUESTED");

      const results = await Promise.all([reject(withdrawn.id, receiver.headers, { reason: `  ${reason}  ` }), reject(withdrawn.id)]);
      for (const response of results) {
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({ id: withdrawn.id, status: "REJECTED" });
        expect(response.headers["cache-control"]).toBe("no-store");
      }
      expect((await reject(withdrawn.id, receiver.headers, { reason: "Другая причина при повторе" })).statusCode).toBe(200);
      expect(await returns.detail(withdrawn.id)).toMatchObject({ status: "REJECTED", note: reason, reason: "TEST ONLY" });
      expect((await pool.query(`SELECT action,actor_user_id,metadata FROM audit_logs
        WHERE entity_id=$1 AND action LIKE '%.return.reject'`, [withdrawn.id])).rows)
        .toEqual([{ action: "partner.return.reject", actor_user_id: receiver.user, metadata: { orderId } }]);
      expect(await effects()).toEqual(financialBefore);
      expect((await returns.detail(stillRequested.id)).status).toBe("REQUESTED");
      expect(await commission()).toEqual(commissionBefore);

      expect((await reject(stillRequested.id)).statusCode).toBe(200);
      expect(await commission()).toEqual({ ...commissionBefore, state: "EARNED" });

      const completed = await createReturn();
      await returns.complete(completed.id, receiver.user, undefined, undefined, true);
      const afterCompletion = await effects();
      expect((await reject(completed.id)).statusCode).toBe(409);
      expect((await returns.detail(completed.id)).status).toBe("COMPLETED");
      expect(await effects()).toEqual(afterCompletion);
    } finally {
      await api.close();
      await f.close();
    }
  });
});
