import { expect, test } from "@playwright/test";

const orderId = "00000000-0000-4000-8000-000000000401";
const returnId = "00000000-0000-4000-8000-000000000402";

function overview() {
  return {
    stock: [{ variantId: "variant-1", sku: "W-001", title: "Часы с длинным названием для узкого экрана", onHand: 3, reserved: 1, available: 2 }],
    orders: [{
      id: orderId, publicNumber: "W-STAGE4", status: "READY_FOR_PICKUP", totalMinor: 10000, currency: "BYN",
      pickupPoint: { name: "Точка на проспекте", address: "Минск, проспект Победителей, 1", hours: "10:00–20:00" },
      items: [{ id: "line-1", title: "Часы", quantity: 1 }], allowedActions: ["DELIVERED", "CANCELLED"], overduePickup: true,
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
    await route.fulfill({ json: {} });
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

test("partner workbench hides contacts absent from server projection", async ({ page }) => {
  await page.route("**/api/v1/auth/session", (route) => route.fulfill({ json: { csrfToken: "fixture" } }));
  const scoped = overview(); scoped.orders[0].contact = undefined;
  await page.route("**/api/v1/partner/fulfillment", (route) => route.fulfill({ json: scoped }));
  await page.goto("/partner/fulfillment");
  await expect(page.getByLabel("Данные получателя")).toHaveCount(0);
  await expect(page.getByText("Получатель")).toHaveCount(0);
});
