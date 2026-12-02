import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse, type Page } from "@playwright/test";
import { disposableUrl } from "../../api/test/dropship-fixture";
import { referralFixture, telegramLaunch } from "../../api/test/referral-fixture";
import { OrderCompletionWorker } from "../../api/src/orders/completion";

const origin = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";
const viewport = { width: 390, height: 844 };

async function read<T>(response: Promise<APIResponse>) {
  const result = await response;
  expect(result.ok(), await result.text()).toBe(true);
  return await result.json() as T;
}

async function submitCheckout(page: Page) {
  await page.getByRole("button", { name: "Оформить заказ", exact: true }).click();
  await page.getByLabel("Имя получателя", { exact: true }).fill("Тестовый покупатель");
  await page.getByLabel("Телефон", { exact: true }).fill("+375 29 123-45-67");
  await page.getByLabel("Адрес и детали доставки", { exact: true }).fill("Тестовый адрес в Минске");
  await page.getByLabel("Принимаю текущие условия продажи").check();
  await page.getByLabel("Ознакомлен(а) с текущей политикой конфиденциальности").check();
  const response = page.waitForResponse(r => r.url().endsWith("/api/v1/checkout") && r.request().method() === "POST");
  await page.getByRole("button", { name: "Создать заказ" }).click();
  const order = await read<{ id: string; publicNumber: string; totalMinor: number }>(response);
  await expect(page.getByRole("heading", { name: "Заказ создан" })).toBeVisible();
  return order;
}

test("scenario B in the closed BYN shop at 390 px", async ({ page, browser }, testInfo) => {
  test.skip(!disposableUrl(), "Requires disposable PostgreSQL");
  test.setTimeout(120_000);
  const f = await referralFixture(10, undefined, true);
  const owner = f.owners[2]!;
  const partner = f.owners[0]!;
  const buyer = await browser.newContext({ viewport });
  const partnerContext = await browser.newContext({ viewport });
  try {
    await f.app.listen({ host: "127.0.0.1", port: 3001 });
    await page.setViewportSize(viewport);
    await page.context().addCookies([{ name: "watch_session", value: owner.token, url: origin }]);
    await partnerContext.addCookies([{ name: "watch_session", value: partner.token, url: origin }]);
    for (const context of [buyer, partnerContext, page.context()]) {
      await context.route("https://telegram.org/js/telegram-web-app.js", route =>
        route.fulfill({ contentType: "application/javascript", body: "" }));
    }
    const settings = await page.context().newPage();
    await settings.setViewportSize(viewport);
    await settings.goto("/admin/settings");
    const rules = settings.getByRole("region", { name: "Правила партнёрских продаж" });
    await rules.getByLabel("Общее правило магазина").selectOption("PERCENT");
    await rules.getByLabel("Вознаграждение, %").fill("10");
    await rules.getByLabel("Срок удержания, дней после доставки").fill("0");
    await rules.getByLabel("Минимум новой выплаты, BYN").fill("15");
    await expect(rules.getByText("Доставка в расчёт не входит.", { exact: false })).toBeVisible();
    await expect(rules.getByText(/База 300,00.*2 × 15,00.*30,00/)).toBeVisible();
    expect(await settings.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await rules.screenshot({ path: testInfo.outputPath("partner-rules-390.png") });
    await rules.getByRole("button", { name: "Сохранить условия партнёров" }).click();
    await expect(rules.getByText(/Версия 1\. Для заказов с/)).toBeVisible();

    await page.goto(`/admin/products/${f.product}`);
    const productRule = page.getByRole("region", { name: "Партнёрское правило товара" });
    await expect(productRule.getByText(/Исключение на товаре действует первым/)).toBeVisible();
    await productRule.getByLabel("Правило товара").selectOption("FIXED");
    await productRule.getByLabel("Вознаграждение за штуку, BYN").fill("3,21");
    await expect(productRule.getByText(/2 × 3,21.*6,42/)).toBeVisible();
    await productRule.getByRole("button", { name: "Сохранить правило товара" }).click();
    await expect(productRule.getByText(/Версия 1\. Для заказов с/)).toBeVisible();
    await productRule.getByLabel("Правило товара").selectOption("PARTNER_PRICE");
    await expect(productRule.getByText(/2 × 15,00.*30,00/)).toBeVisible();
    await productRule.getByLabel("Правило товара").selectOption("INHERIT");
    await productRule.getByRole("button", { name: "Сохранить правило товара" }).click();
    await expect(productRule.getByText(/Версия 2\. Для заказов с/)).toBeVisible();

    const link = await read<{ url: string; id: string }>(partnerContext.request.post("/api/v1/partner/referral-links",
      { headers: partner.headers, data: { productId: f.product } }));
    const shopper = await buyer.newPage();
    const addFromLink = async (id: number) => {
      await read(buyer.request.post("/api/v1/auth/telegram", { data: { initData: telegramLaunch(link.url, id) } }));
      await shopper.goto("/cart");
      const pending = shopper.getByRole("button", { name: "Продолжить по ссылке партнёра" });
      await expect(pending.or(shopper.getByRole("region", { name: "Покупка по ссылке партнёра" }))).toBeVisible();
      if (await pending.isVisible()) await pending.click();
      await expect(shopper.getByRole("region", { name: "Покупка по ссылке партнёра" })).toBeVisible();
      await shopper.goto(`/shop?product=${f.slug}`);
      await shopper.getByRole("button", { name: "Добавить в корзину", exact: true }).click();
      await expect(shopper.getByText("Добавлено в корзину.")).toBeVisible();
      await shopper.goto("/cart");
    };
    await addFromLink(41);
    await shopper.getByRole("button", { name: "Увеличить TEST-T48" }).click();
    await expect(shopper.getByText(/Итого: 300,00/)).toBeVisible();
    const first = await submitCheckout(shopper);
    expect(first.totalMinor).toBe(30000);

    const partnerPage = await partnerContext.newPage();
    await partnerPage.goto(`/partner/orders/${first.publicNumber}`);
    await expect(partnerPage.getByText(/Комиссия при оформлении за заказ: 30[,.]00/)).toBeVisible();
    await expect(partnerPage.getByText(/10% от стоимости товара · версия 1/)).toBeVisible();
    await page.goto(`/admin/orders/${first.id}`);
    await expect(page.getByText(/10% от стоимости товара.*версия 1/)).toBeVisible();

    const adminApi = page.request;
    for (const toStatus of ["CONFIRMED", "FULFILLING", "SHIPPED", "DELIVERED"])
      await read(adminApi.post(`/api/v1/admin/orders/${first.id}/transition`, { headers: owner.headers, data: { toStatus } }));
    const payment = (amountMinor: number, obligationId?: string) => read(adminApi.post(`/api/v1/admin/orders/${first.id}/finance/money`, {
      headers: owner.headers, data: { amountMinor, kind: obligationId ? "REFUND" : "RECEIPT", operationKey: randomUUID(),
        confirmed: true, reference: `TEST:${randomUUID()}`, reason: "Тестовый платёж", occurredAt: new Date().toISOString(),
        ...(obligationId ? { obligationId } : {}) },
    }));
    await payment(30000);
    await page.goto(`/admin/returns?order=${first.id}`);
    await page.getByLabel("Количество к возврату").fill("1");
    await page.getByLabel("Причина возврата").fill("Тестовый возврат одной единицы");
    await page.getByRole("button", { name: "Зарегистрировать возврат" }).click();
    await page.getByRole("button", { name: "Завершить возврат", exact: true }).click();
    await page.getByRole("region", { name: "Подтверждение завершения возврата" })
      .getByRole("button", { name: "Завершить возврат", exact: true }).click();
    await expect(page.getByRole("button", { name: "Завершить возврат", exact: true })).toHaveCount(0);
    const finance = await read<{ obligations: { id: string; outstandingMinor: number }[] }>(
      adminApi.get(`/api/v1/admin/orders/${first.id}/finance`));
    expect(finance.obligations[0]!.outstandingMinor).toBe(15000);
    await payment(-15000, finance.obligations[0]!.id);
    expect(await new OrderCompletionWorker(f.pool).completeOrder(first.id)).toBe(true);

    await partnerPage.goto("/partner/payouts");
    await expect(partnerPage.getByRole("heading", { name: "Доступно для выплаты" }).locator("..")).toContainText(/15[,.]00/);
    await partnerPage.getByRole("button", { name: "Запросить выплату", exact: true }).click();
    const payoutResponse = partnerPage.waitForResponse(r => r.url().endsWith("/api/v1/partner/payouts") && r.request().method() === "POST");
    await partnerPage.getByRole("button", { name: "Да, запросить выплату", exact: true }).click();
    const payout = await read<{ id: string; amountMinor: number }>(payoutResponse);
    expect(payout.amountMinor).toBe(1500);
    await page.goto(`/admin/payouts/${payout.id}`);
    await page.getByRole("button", { name: "Подтвердить выплату" }).click();
    await page.getByLabel("Внешний идентификатор перевода").fill("TEST:stage3-browser");
    const confirmation = page.waitForResponse(r => r.url().endsWith(`/payouts/${payout.id}/transition`) && r.request().method() === "POST");
    await page.getByRole("button", { name: "Да, отметить выплаченной" }).click();
    expect(await read(confirmation)).toMatchObject({ status: "PAID", amountMinor: 1500 });
    await expect(page.getByRole("button", { name: "Подтвердить выплату" })).toHaveCount(0);
    await page.goto("/admin/analytics");
    await expect(page.getByRole("region", { name: "Результаты когорты" })
      .getByText("Комиссии удержанных продаж").locator("..")).toContainText(/15[,.]00/);
    await expect(page.getByRole("region", { name: "Обязательства партнёрам" })).toContainText(/Выплачено 15[,.]00/);

    await addFromLink(42);
    await rules.getByLabel("Вознаграждение, %").fill("12");
    await rules.getByRole("button", { name: "Сохранить условия партнёров" }).click();
    await expect(rules.getByText(/Версия 2\. Для заказов с/)).toBeVisible();
    await shopper.reload();
    await expect(shopper.getByRole("button", { name: "Принять новые условия" })).toBeVisible();
    await expect(shopper.getByRole("button", { name: "Оформить заказ", exact: true })).toBeDisabled();
    await shopper.getByRole("button", { name: "Принять новые условия" }).click();
    const next = await submitCheckout(shopper);
    expect(next.totalMinor).toBe(15000);
    await partnerPage.goto("/partner/earnings");
    const past = partnerPage.getByRole("link", { name: `Заказ ${first.publicNumber}` }).locator("../..");
    await expect(past).toContainText(/30[,.]00/);
    await expect(past).toContainText(/Выплачено: 15[,.]00/);
    await expect(partnerPage.getByRole("link", { name: `Заказ ${next.publicNumber}` }).locator("../..")).toContainText(/18[,.]00/);

    await addFromLink(43);
    await f.referral.disable(owner.user, link.id, "Тестовое отключение");
    await shopper.reload();
    await expect(shopper.getByText(/Ссылка партнёра больше недоступна/)).toBeVisible();
    await expect(shopper.getByRole("button", { name: "Оформить заказ", exact: true })).toBeDisabled();
    await expect(shopper.getByRole("button", { name: "Покупать без ссылки партнёра" })).toBeEnabled();
  } finally {
    await buyer.close();
    await partnerContext.close();
    await f.close();
  }
});
