import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import type { AdminReturnInspection } from "@watch/contracts";
import { createApp } from "../../api/src/app";
import { SessionStore } from "../../api/src/auth/session";
import { AdminOrderService } from "../../api/src/orders/admin";
import { PartnerFulfillmentService } from "../../api/src/orders/partner-fulfillment";
import { ShopSettingsService } from "../../api/src/shop/settings";
import { disposableUrl, dropshipFixture } from "../../api/test/dropship-fixture";

const orderId = "00000000-0000-4000-8000-000000000401";
const returnId = "00000000-0000-4000-8000-000000000402";

function overview() {
  return {
    stock: [{ variantId: "variant-1", sku: "W-001", title: "Часы с длинным названием для узкого экрана", onHand: 3, reserved: 1, available: 2 }],
    orders: [{
      id: orderId, publicNumber: "W-STAGE4", status: "READY_FOR_PICKUP", totalMinor: 10000, currency: "BYN",
      pickupPoint: { name: "Точка на проспекте", address: "Минск, проспект Победителей, 1", hours: "10:00–20:00" },
      items: [{ id: "line-1", title: "Часы", quantity: 1, returnableQuantity: 1 }], allowedActions: ["DELIVERED", "CANCELLED"], overduePickup: true,
      contact: { recipientName: "Получатель", phone: "+375 29 000 00 00", address: "Минск", comment: "Позвонить" },
      canReceiveReturn: true,
      returns: [] as { id: string; status: string; items: { id: string; orderItemId: string; title: string; quantity: number; inspectedQuantity: number }[] }[]
    }]
  };
}

test("partner workbench shows scoped data and submits actions on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { csrfToken: "fixture" } }));
  let current = overview();
  await page.route("**/api/v1/partner/fulfillment", (route) => route.fulfill({ json: current }));
  await page.route(`**/api/v1/partner/fulfillment/orders/${orderId}/transition`, async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe("fixture");
    expect(route.request().postDataJSON()).toEqual({ target: "DELIVERED" });
    current = { ...current, orders: [{ ...current.orders[0], status: "DELIVERED", allowedActions: [] }] };
    await route.fulfill({ json: {} });
  });
  let returnPayload: unknown;
  await page.route(`**/api/v1/partner/fulfillment/orders/${orderId}/returns`, async (route) => {
    expect(route.request().headers()["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    returnPayload = route.request().postDataJSON();
    current = { ...current, orders: [{ ...current.orders[0], returns: [{ id: returnId, status: "REQUESTED", items: [{ id: "return-line-1", orderItemId: "line-1", title: "Часы", quantity: 1, inspectedQuantity: 0 }] }] }] };
    await route.fulfill({ json: { id: returnId } });
  });
  await page.route(`**/api/v1/partner/fulfillment/returns/${returnId}/inspect`, async (route) => {
    expect(route.request().postDataJSON()).toMatchObject({ reason: "Пригодно", items: [{ returnItemId: "return-line-1", quantity: 1, saleableQuantity: 1 }] });
    current = { ...current, orders: [{ ...current.orders[0], returns: [{ id: returnId, status: "COMPLETED", items: [{ id: "return-line-1", orderItemId: "line-1", title: "Часы", quantity: 1, inspectedQuantity: 1 }] }] }] };
    await route.fulfill({ json: { id: returnId, status: "COMPLETED" } });
  });
  await page.route(`**/api/v1/partner/fulfillment/returns/${returnId}/complete`, (route) => {
    current = { ...current, orders: [{ ...current.orders[0], returns: [{ id: returnId, status: "COMPLETED", items: [{ id: "return-line-1", orderItemId: "line-1", title: "Часы", quantity: 1, inspectedQuantity: 0 }] }] }] };
    return route.fulfill({ json: {} });
  });

  await page.goto("/partner/fulfillment");
  await expect(page.getByRole("heading", { name: "Исполнение заказов" })).toBeVisible();
  await expect(page.getByText("доступно 2")).toBeVisible();
  await expect(page.getByLabel("Данные получателя")).toContainText("+375 29 000 00 00");
  await expect(page.getByText("Срок выдачи пропущен")).toBeVisible();
  await page.getByRole("button", { name: "Выдан" }).click();
  await expect(page.getByRole("button", { name: "Выдан" })).toHaveCount(0);

  await page.getByRole("button", { name: "Принять возврат" }).click();
  const returnForm = page.getByRole("form", { name: "Возврат W-STAGE4" });
  await returnForm.getByRole("spinbutton").fill("1");
  await returnForm.getByRole("textbox", { name: "Причина" }).fill("Не подошло");
  await returnForm.getByRole("button", { name: "Зарегистрировать возврат" }).click();
  expect(returnPayload).toEqual({ reason: "Не подошло", items: [{ orderItemId: "line-1", quantity: 1 }] });

  await page.getByRole("button", { name: "Завершить возврат" }).click();
  await expect(page.getByText("Осмотрено 0 из 1 шт.")).toBeVisible();
  await page.getByRole("button", { name: "Осмотреть товар" }).click();
  const inspection = page.getByRole("form", { name: `Осмотр возврата ${returnId}` });
  await inspection.getByLabel("Принято").fill("1");
  await inspection.getByLabel("Пригодно к продаже").fill("1");
  await inspection.getByRole("textbox", { name: "Результат осмотра" }).fill("Пригодно");
  await inspection.getByRole("button", { name: "Сохранить осмотр" }).click();
  await expect(page.getByText("Осмотрено 1 из 1 шт.")).toBeVisible();
});

test("retries an unacknowledged return, then registers a new identical partial return", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { csrfToken: "fixture" } }));
  const current = overview();
  const order = current.orders[0]!;
  order.status = "DELIVERED";
  order.allowedActions = [];
  order.items[0]!.quantity = 2;
  order.items[0]!.returnableQuantity = 2;
  const keys: string[] = [];
  const returnsByKey = new Map<string, string>();
  await page.route("**/api/v1/partner/fulfillment", (route) => route.fulfill({ json: current }));
  await page.route(`**/api/v1/partner/fulfillment/orders/${orderId}/returns`, async (route) => {
    const key = route.request().headers()["idempotency-key"]!;
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    keys.push(key);
    let id = returnsByKey.get(key);
    if (!id) {
      id = randomUUID();
      returnsByKey.set(key, id);
      order.items[0]!.returnableQuantity -= 1;
      order.returns.push({ id, status: "REQUESTED", items: [{ id: randomUUID(), orderItemId: "line-1", title: "Часы", quantity: 1, inspectedQuantity: 0 }] });
    }
    if (keys.length === 1) await route.abort();
    else await route.fulfill({ json: { id, status: "REQUESTED" } });
  });

  await page.goto("/partner/fulfillment");
  const form = page.getByRole("form", { name: "Возврат W-STAGE4" });
  const submit = form.getByRole("button", { name: "Зарегистрировать возврат" });
  const fill = async () => {
    await page.getByRole("button", { name: "Принять возврат" }).click();
    await form.getByRole("spinbutton").fill("1");
    await form.getByRole("textbox", { name: "Причина" }).fill("Не подошло");
  };
  await fill();
  await submit.click();
  await expect(page.getByRole("main").getByRole("alert")).toContainText("Не удалось");
  await submit.click();
  await expect(page.getByText("Возврат · Ожидает приёмки")).toHaveCount(1);
  await fill();
  await expect(form.getByRole("spinbutton")).toHaveAttribute("max", "1");
  await submit.click();
  await expect(page.getByText("Возврат · Ожидает приёмки")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Принять возврат" })).toHaveCount(0);
  expect(keys).toHaveLength(3);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

test("partner can reject only a requested return after entering a reason", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { csrfToken: "fixture" } }));
  const current = overview();
  current.orders[0].status = "DELIVERED";
  current.orders[0].items[0]!.quantity = 2;
  current.orders[0].items[0]!.returnableQuantity = 0;
  const requested = { id: returnId, status: "REQUESTED",
    items: [{ id: "return-line-1", orderItemId: "line-1", title: "Часы", quantity: 1, inspectedQuantity: 0 }] };
  const completed = { ...requested, id: "00000000-0000-4000-8000-000000000403", status: "COMPLETED" };
  current.orders[0].returns = [requested, completed];
  await page.route("**/api/v1/partner/fulfillment", (route) => route.fulfill({ json: current }));
  await page.route(`**/api/v1/partner/fulfillment/returns/${returnId}/reject`, async (route) => {
    expect(route.request().headers()["x-csrf-token"]).toBe("fixture");
    expect(route.request().postDataJSON()).toEqual({ reason: "Покупатель отозвал заявку" });
    requested.status = "REJECTED";
    current.orders[0].items[0]!.returnableQuantity = 1;
    await route.fulfill({ json: { id: returnId, status: requested.status } });
  });

  await page.goto("/partner/fulfillment");
  const pendingReturn = page.getByRole("region", { name: `Возврат ${returnId}` });
  await expect(page.getByRole("button", { name: "Принять возврат" })).toHaveCount(0);
  await page.getByRole("button", { name: "Отклонить возврат" }).click();
  const form = pendingReturn.getByRole("form", { name: `Отклонение возврата ${returnId}` });
  const confirm = form.getByRole("button", { name: "Подтвердить отклонение" });
  await expect(confirm).toBeDisabled();
  await form.getByRole("textbox", { name: "Причина отклонения" }).fill("  Покупатель отозвал заявку  ");
  await confirm.click();
  await expect(pendingReturn).toContainText("Возврат · Отклонён");
  await expect(page.getByRole("button", { name: "Отклонить возврат" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: `Возврат ${completed.id}` })).toContainText("Возврат · Завершён");
  await page.getByRole("button", { name: "Принять возврат" }).click();
  await expect(page.getByRole("spinbutton")).toHaveAttribute("max", "1");
});

test("partner workbench hides contacts absent from server projection", async ({ page }) => {
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { csrfToken: "fixture" } }));
  const scoped = overview(); scoped.orders[0].contact = undefined;
  await page.route("**/api/v1/partner/fulfillment", (route) => route.fulfill({ json: scoped }));
  await page.goto("/partner/fulfillment");
  await expect(page.getByLabel("Данные получателя")).toHaveCount(0);
  await expect(page.getByText("Получатель")).toHaveCount(0);
});

test("replays a committed inspection after the response is lost, then records a new identical inspection", async ({ page }) => {
  test.skip(!disposableUrl(), "Requires disposable WATCH_T48_DATABASE_URL=/watch_t48");
  const f = await dropshipFixture(4, "160.00", true, undefined, false, true);
  const partner = f.owners[0]!;
  const buyer = f.owners[1]!;
  const owner = f.owners[2]!;
  const adminIds = new Set(["3"]);
  const appBaseUrl = process.env.WATCH_TEST_APP_BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";
  const orders = new AdminOrderService(f.pool, 0);
  const api = createApp({
    logger: false, checkReadiness: async () => undefined, orders, returns: f.returns,
    partnerFulfillment: new PartnerFulfillmentService(f.pool),
    auth: { store: new SessionStore(f.pool, adminIds), csrfSecret: Buffer.alloc(32, 8), appBaseUrl, adminIds: () => adminIds }
  });
  try {
    await new ShopSettingsService(f.pool, "BYN", "Europe/Minsk").update(owner.user, {
      version: 0, shopName: "TEST ONLY", catalogLabel: "Каталог", currency: "BYN", timezone: "Europe/Minsk",
      fulfillment: "DELIVERY", partnersEnabled: true
    });
    // The fixture's four units belong to this partner before the first order.
    await f.pool.query(`INSERT INTO product_fulfillment_roles
      (product_id,version,stock_owner_partner_id,fulfiller_is_partner,payment_recipient_is_partner,shop_share_unit_minor)
      VALUES ($1,1,$2,true,false,8000)`, [f.product, partner.partner]);
    const cart = await f.app.inject({ method: "PUT", url: `/api/v1/cart/items/${f.variant}`, headers: buyer.headers, payload: { quantity: 4 } });
    expect(cart.statusCode, cart.body).toBe(200);
    const checkout = await f.app.inject({ method: "POST", url: "/api/v1/checkout",
      headers: { ...buyer.headers, "idempotency-key": randomUUID() },
      payload: { items: [{ variantId: f.variant, quantity: 4, expectedUnitPriceMinor: 10000 }], offerToken: cart.json().offer.token,
        recipientName: "Покупатель", phone: "+375291234567", address: "Минск, тестовый адрес",
        salesTermsDocumentId: f.docs.SALES_TERMS.id, privacyDocumentId: f.docs.PRIVACY.id,
        salesTermsAccepted: true, privacyAcknowledged: true } });
    expect(checkout.statusCode, checkout.body).toBe(201);
    const id = checkout.json().id as string;
    for (const status of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"] as const)
      await orders.transition(id, partner.user, status, undefined, true);
    const item = (await f.pool.query("SELECT id FROM order_items WHERE order_id=$1", [id])).rows[0]!;
    const returned = await f.returns.create(partner.user, { orderId: id, reason: "TEST ONLY",
      items: [{ orderItemId: item.id, quantity: 4 }] }, undefined, randomUUID(), true);
    await f.returns.complete(returned.id, partner.user, undefined, undefined, true);
    const saved = async () => (await f.pool.query(`SELECT native_on_hand AS stock,
      (SELECT count(*)::int FROM inventory_movements WHERE return_item_id=$2 AND kind='RETURN_INSPECTION') AS movements,
      (SELECT count(*)::int FROM audit_logs WHERE entity_id=$3 AND action='admin.return.inspect') AS audits
      FROM inventory_items WHERE variant_id=$1`, [f.variant, returned.items[0]!.id, returned.id])).rows[0];

    await api.listen({ host: "127.0.0.1", port: 3001 });
    await page.context().addCookies([{ name: "watch_session", value: partner.token, domain: "127.0.0.1", path: "/" }]);
    await page.setViewportSize({ width: 390, height: 844 });
    const submissions: AdminReturnInspection[] = [];
    await page.route(`**/api/v1/partner/fulfillment/returns/${returned.id}/inspect`, async (route) => {
      submissions.push(route.request().postDataJSON());
      const response = await route.fetch();
      expect(response.status(), await response.text()).toBe(200);
      if (submissions.length === 1) await route.abort();
      else await route.fulfill({ response });
    });
    const submitOne = async () => {
      await page.getByRole("button", { name: "Осмотреть товар" }).click();
      const form = page.getByRole("form", { name: `Осмотр возврата ${returned.id}` });
      await form.getByLabel("Принято").fill("1");
      await form.getByLabel("Пригодно к продаже").fill("1");
      await form.getByLabel("Результат осмотра").fill("Пригодно");
      await form.getByRole("button", { name: "Сохранить осмотр" }).click();
    };

    await page.goto("/partner/fulfillment");
    await expect(page.getByText("Осмотрено 0 из 4 шт.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Принять возврат" })).toHaveCount(0);
    expect(await saved()).toEqual({ stock: 0, movements: 0, audits: 0 });
    await submitOne();
    await expect(page.getByRole("main").getByRole("alert")).toContainText("Не удалось подтвердить сохранение осмотра");
    expect(await saved()).toEqual({ stock: 1, movements: 1, audits: 1 });
    await page.reload();
    await expect(page.getByText("Осмотрено 1 из 4 шт.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Осмотреть товар" })).toHaveCount(0);
    await page.getByRole("button", { name: "Повторить отправку осмотра" }).click();
    await expect(page.getByRole("button", { name: "Осмотреть товар" })).toBeEnabled();
    expect(submissions[1]).toEqual(submissions[0]);
    expect(await saved()).toEqual({ stock: 1, movements: 1, audits: 1 });

    await submitOne();
    await expect(page.getByText("Осмотрено 2 из 4 шт.")).toBeVisible();
    expect(submissions[2]).toEqual({ ...submissions[0], operationKey: expect.any(String) });
    expect(submissions[2]!.operationKey).not.toBe(submissions[0]!.operationKey);
    expect(await saved()).toEqual({ stock: 2, movements: 2, audits: 2 });
  } finally {
    await page.close();
    await api.close();
    await f.close();
  }
});
