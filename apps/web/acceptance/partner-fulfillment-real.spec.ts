import { createHmac } from "node:crypto";
import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

const required = [
  "STAGE4_DELIVERY_NUMBER", "STAGE4_PICKUP_NUMBER", "STAGE4_PARTNER_A_ORDER_ID", "STAGE4_PARTNER_A_VARIANT_ID"
] as const;
const botToken = process.env.STAGE4_BOT_TOKEN ?? process.env.TELEGRAM_BOT_TOKEN;
const configured = !!botToken && required.every((name) => !!process.env[name]);
const apiOrigin = process.env.STAGE4_API_ORIGIN ?? "http://127.0.0.1:3001";
const webOrigin = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";

function signedInitData(telegramId: string) {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    query_id: `stage4-${telegramId}-${Date.now()}`,
    user: JSON.stringify({ id: Number(telegramId), first_name: `Stage4 ${telegramId}` })
  });
  const check = [...fields.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join("\n");
  const secret = createHmac("sha256", "WebAppData").update(botToken!, "utf8").digest();
  fields.set("hash", createHmac("sha256", secret).update(check, "utf8").digest("hex"));
  return fields.toString();
}

async function authenticate(context: BrowserContext, telegramId: string): Promise<string> {
  const response = await fetch(`${apiOrigin}/api/v1/auth/telegram`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: signedInitData(telegramId) })
  });
  expect(response.status, await response.text()).toBe(200);
  const cookie = response.headers.get("set-cookie")?.match(/watch_session=([^;]+)/)?.[1];
  if (!cookie) throw new Error("Synthetic Telegram login did not issue a watch_session cookie");
  await context.addCookies([{ name: "watch_session", value: cookie, domain: new URL(webOrigin).hostname, path: "/" }]);
  return cookie;
}

async function openWorkspace(page: Page, telegramId: string) {
  await authenticate(page.context(), telegramId);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${webOrigin}/partner/fulfillment`);
  await expect(page.getByRole("heading", { name: "Исполнение заказов" })).toBeVisible();
}

async function completeFulfillment(order: Locator, pickup: boolean) {
  const actions: Record<string, string> = {
    PLACED: "Подтвердить", CONFIRMED: "Начать сборку", FULFILLING: pickup ? "Готов к выдаче" : "Отправить",
    READY_FOR_PICKUP: "Выдан", SHIPPED: "Выдан"
  };
  for (let step = 0; step < 4; step++) {
    const status = (await order.locator("p").first().innerText()).split(" · ")[0] ?? "";
    if (status === "DELIVERED") return;
    const action = actions[status];
    if (!action) throw new Error(`Unexpected fulfillment status ${status}`);
    await order.getByRole("button", { name: action, exact: true }).click();
    await expect.poll(async () => (await order.locator("p").first().innerText()).split(" · ")[0]).not.toBe(status);
  }
  throw new Error("Fulfillment did not reach DELIVERED within four transitions");
}

test.describe("Stage 4 real partner fulfillment on closed PostgreSQL store", () => {
  test.skip(!configured, "Requires STAGE4_* fixture IDs, bot token and API origin for the disposable closed store");
  test.describe.configure({ mode: "serial" });

  test("partner A completes delivery and pickup from the 390 px workspace", async ({ page }) => {
    await openWorkspace(page, process.env.STAGE4_PARTNER_A_TELEGRAM_ID ?? "90170101");
    await expect(page.getByText(process.env.STAGE4_DELIVERY_NUMBER!, { exact: true })).toBeVisible();
    await expect(page.getByText(process.env.STAGE4_PICKUP_NUMBER!, { exact: true })).toBeVisible();

    const delivery = page.locator("li").filter({ hasText: process.env.STAGE4_DELIVERY_NUMBER! });
    const contact = delivery.getByLabel("Данные получателя");
    if (await contact.count()) await expect(contact).toBeVisible();
    else await expect(delivery.getByText(/^DELIVERED ·/)).toBeVisible();
    await completeFulfillment(delivery, false);
    await expect(delivery.getByText(/^DELIVERED ·/)).toBeVisible();

    const pickup = page.locator("li").filter({ hasText: process.env.STAGE4_PICKUP_NUMBER! });
    await completeFulfillment(pickup, true);
    await expect(pickup.getByText(/^DELIVERED ·/)).toBeVisible();

    if (process.env.STAGE4_OVERDUE_NUMBER) {
      const overdue = page.locator("li").filter({ hasText: process.env.STAGE4_OVERDUE_NUMBER });
      await expect(overdue.getByText("Срок выдачи пропущен")).toBeVisible();
      const cancel = overdue.getByRole("button", { name: "Отменить", exact: true });
      if (await cancel.count()) await cancel.click();
      await expect(overdue.getByText(/^CANCELLED ·/)).toBeVisible();
    }
  });

  test("partner A records saleable and damaged returns after the settled orders", async ({ page }) => {
    await openWorkspace(page, process.env.STAGE4_PARTNER_A_TELEGRAM_ID ?? "90170101");
    async function returnAndInspect(publicNumber: string, saleable: number) {
      const order = page.locator("li").filter({ hasText: publicNumber });
      const inspected = order.getByText(/^Осмотрено /);
      if (!(await inspected.count())) {
        await order.getByRole("button", { name: "Принять возврат", exact: true }).click();
        const form = order.getByRole("form", { name: `Возврат ${publicNumber}` });
        await form.getByRole("spinbutton").fill("1");
        await form.getByRole("textbox", { name: "Причина" }).fill(saleable ? "TEST ONLY полный возврат, товар пригоден" : "TEST ONLY полный возврат, товар повреждён");
        await form.getByRole("button", { name: "Зарегистрировать возврат", exact: true }).click();
      }
      const complete = order.getByRole("button", { name: "Завершить возврат", exact: true });
      if (await complete.count()) await complete.click();
      await expect(order.getByText(/^Осмотрено 0 из 1 шт\./)).toBeVisible();
      await order.getByRole("button", { name: "Осмотреть товар", exact: true }).click();
      const inspection = order.getByRole("form", { name: /Осмотр возврата/ });
      await inspection.getByLabel("Принято").fill("1");
      await inspection.getByLabel("Пригодно к продаже").fill(String(saleable));
      await inspection.getByRole("textbox", { name: "Результат осмотра" }).fill(saleable ? "TEST ONLY товар пригоден" : "TEST ONLY получен повреждённым");
      await inspection.getByRole("button", { name: "Сохранить осмотр", exact: true }).click();
      await expect(order.getByText(/^Осмотрено 1 из 1 шт\./)).toBeVisible();
    }
    await returnAndInspect(process.env.STAGE4_DELIVERY_NUMBER!, 1);
    await page.screenshot({ path: "test-results/stage4-partner-saleable-return-390.png", fullPage: true });
    await returnAndInspect(process.env.STAGE4_PICKUP_NUMBER!, 0);
    await page.screenshot({ path: "test-results/stage4-partner-damaged-return-390.png", fullPage: true });
  });

  test("partner B cannot see partner A work, recipient data or scoped direct resources", async ({ page }) => {
    const partnerBCookie = await authenticate(page.context(), process.env.STAGE4_PARTNER_B_TELEGRAM_ID ?? "90170102");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${webOrigin}/partner/fulfillment`);
    await expect(page.getByRole("heading", { name: "Исполнение заказов" })).toBeVisible();
    await expect(page.getByText(process.env.STAGE4_DELIVERY_NUMBER!, { exact: true })).toHaveCount(0);
    await expect(page.getByText(process.env.STAGE4_PICKUP_NUMBER!, { exact: true })).toHaveCount(0);
    if (process.env.STAGE4_PARTNER_A_CONTACT) await expect(page.getByText(process.env.STAGE4_PARTNER_A_CONTACT!, { exact: true })).toHaveCount(0);

    const headers = { cookie: `watch_session=${partnerBCookie}` };
    const [order, stock] = await Promise.all([
      fetch(`${apiOrigin}/api/v1/partner/fulfillment/orders/${process.env.STAGE4_PARTNER_A_ORDER_ID}`, { headers }),
      fetch(`${apiOrigin}/api/v1/partner/fulfillment/stock/${process.env.STAGE4_PARTNER_A_VARIANT_ID}`, { headers })
    ]);
    expect(order.status).toBe(404);
    expect(stock.status).toBe(404);
  });
});
