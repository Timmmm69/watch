import { expect, test } from "@playwright/test";
import { disposableUrl, dropshipFixture } from "../../api/test/dropship-fixture";

const cases = [
  { mode: "BOTH", title: "Каталог и материалы", action: "Открыть каталог и материалы", width: 320, theme: "dark" },
  { mode: "PARTNER", title: "Заказ для клиента", action: "Оформить заказ клиенту", width: 390, theme: "light" },
  { mode: "REFERRAL", title: "Продажа по ссылке", action: "Получить ссылку", width: 390, theme: "light" },
] as const;

for (const { mode, title, action, width, theme } of cases) {
  test(`owner preview and seller first action for ${mode}`, async ({ page, browser }, testInfo) => {
    test.skip(!disposableUrl(), "Requires disposable PostgreSQL");
    test.setTimeout(60_000);
    const origin = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";
    const fixture = await dropshipFixture(4, "320.00", true, undefined, false, true, true);
    const sellerContext = await browser.newContext({ baseURL: origin, viewport: { width, height: 844 }, colorScheme: theme });
    const seller = await sellerContext.newPage();

    try {
      await fixture.app.listen({ host: "127.0.0.1", port: 3001 });
      await page.context().addCookies([{ name: "watch_session", value: fixture.owners[2]!.token, url: origin }]);
      await sellerContext.addCookies([{ name: "watch_session", value: fixture.owners[0]!.token, url: origin }]);
      for (const target of [page, seller]) {
        await target.route("https://telegram.org/js/telegram-web-app.js", route => route.fulfill({ body: "" }));
      }
      await page.setViewportSize({ width: mode === "BOTH" ? 1366 : 390, height: 900 });
      await page.goto("/admin/settings");
      await page.getByRole("button", { name: "Настроить модель магазина" }).click();
      await page.getByLabel("Способы продажи").selectOption(mode);
      const disclosure = page.getByText("Предпросмотр первого экрана продавца", { exact: true });
      await disclosure.click();
      const preview = page.getByRole("region", { name: "Первое действие в предпросмотре" });
      await expect(preview.getByRole("heading")).toHaveText(title);
      await expect(preview.locator(".app-button").first()).toHaveText(action);
      await expect(preview.getByRole("button").or(preview.getByRole("link"))).toHaveCount(0);
      await expect(preview.getByText("Получить ссылку", { exact: true })).toHaveCount(mode === "PARTNER" ? 0 : 1);
      await expect(preview.getByText("Оформить заказ клиенту", { exact: true })).toHaveCount(mode === "REFERRAL" ? 0 : 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(mode === "BOTH" ? 1366 : 390);
      await preview.screenshot({ path: testInfo.outputPath("owner-preview.png") });
      await page.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
      await expect(page.getByText(/Изменения действуют с/)).toBeVisible();

      await seller.goto("/partner");
      const start = seller.getByRole("region", { name: "Первое действие продавца" });
      await expect(start.getByRole("heading")).toHaveText(title);
      const first = start.getByRole("link").or(start.getByRole("button")).first();
      await expect(first).toHaveAccessibleName(action);
      await expect(first).toBeInViewport();
      await expect(start.getByRole("button", { name: "Получить ссылку" })).toHaveCount(mode === "PARTNER" ? 0 : 1);
      await expect(start.getByRole("link", { name: "Оформить заказ клиенту" })).toHaveCount(mode === "REFERRAL" ? 0 : 1);
      expect(await seller.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await seller.screenshot({ path: testInfo.outputPath("seller-home.png") });
      await first.focus();
      if (mode === "REFERRAL") {
        await seller.keyboard.press("Enter");
        await expect(seller.getByRole("region", { name: "Партнёрская ссылка" }).getByRole("status")).toHaveText(/^https:\/\/t\.me\/test_bot/);
        return;
      }

      await seller.keyboard.press("Enter");
      await expect(seller).toHaveURL(mode === "PARTNER" ? /\/shop\?mode=partner#partner-products$/ : /\/shop\?mode=partner$/);
      await seller.getByRole("region", { name: "Товары" }).getByRole("button", { name: /Тестовые часы T48/ }).click();
      await expect(seller.getByText("TEST ONLY sales material")).toBeVisible();
      if (mode === "BOTH") return;

      await seller.getByRole("link", { name: "Оформить заказ клиенту", exact: true }).click();
      await seller.getByLabel("Цена для покупателя за 1 шт., BYN").fill("145");
      await seller.getByLabel("Имя получателя", { exact: true }).fill("Тестовый получатель");
      await seller.getByLabel("Телефон", { exact: true }).fill("+375291234567");
      await seller.getByLabel("Адрес доставки", { exact: true }).fill("TEST ONLY Минск, адрес");
      await seller.getByLabel("Я ознакомился с обработкой").check();
      await seller.getByRole("button", { name: "Оформить заказ", exact: true }).click();
      await expect(seller.getByRole("heading", { name: /Заказ №.* создан/ })).toBeVisible();
      const { rows: [placed] } = await fixture.pool.query<{ public_number: string }>("SELECT public_number FROM orders");
      expect(placed).toBeDefined();
      const number = placed!.public_number;

      await page.getByLabel("Аудитория").selectOption("BUYERS");
      await expect(preview).toHaveCount(0);
      await expect(page.getByText("Новые партнёрские продажи отключены.", { exact: false })).toBeVisible();
      await page.getByRole("button", { name: "Сохранить настройки", exact: true }).click();
      await expect(page.getByText(/Изменения действуют с/)).toBeVisible();
      await seller.goto("/partner");
      await expect(start).toHaveCount(0);
      await expect(seller.getByRole("status").filter({ hasText: "Новые партнёрские продажи отключены" })).toBeVisible();
      await expect(seller.getByRole("link", { name: number, exact: true })).toBeVisible();
      await seller.getByRole("link", { name: "Все начисления" }).click();
      await expect(seller.getByRole("link", { name: `Заказ ${number}` })).toBeVisible();
    } finally {
      await sellerContext.close();
      await fixture.close();
    }
  });
}
