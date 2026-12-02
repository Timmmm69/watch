import { expect, test } from "@playwright/test";
import { createApp } from "../../api/src/app";
import { SessionStore } from "../../api/src/auth/session";
import { ShopSettingsService } from "../../api/src/shop/settings";
import { dropshipFixture, disposableUrl } from "../../api/test/dropship-fixture";

test("owner previews and saves retail settings on mobile and detects an edit from another window", async ({ page, context }, testInfo) => {
  test.skip(!disposableUrl(), "Requires disposable PostgreSQL");
  const origin = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";
  const fixture = await dropshipFixture(0, "0", true);
  const ids = new Set(["3"]);
  const api = createApp({ logger: false, nativeCommerce: true, checkReadiness: async () => {},
    shopSettings: new ShopSettingsService(fixture.pool, "BYN", "Europe/Minsk"),
    auth: { store: new SessionStore(fixture.pool, ids), adminIds: () => ids, ownerTelegramId: "3",
      csrfSecret: Buffer.alloc(32, 8), appBaseUrl: origin },
  });
  try {
    await api.listen({ host: "127.0.0.1", port: 3001 });
    await context.addCookies([{ name: "watch_session", value: fixture.owners[2]!.token, url: origin }]);
    await page.setViewportSize({ width: 390, height: 844 });
    const second = await context.newPage();
    await Promise.all([page.goto("/admin/settings"), second.goto("/admin/settings")]);
    const name = page.getByLabel("Название магазина");
    await name.fill("Сумки Аллея");
    await page.getByLabel("Что продаёте?").fill("Сумки");
    await page.getByLabel("Как покупатель получит товар?").selectOption("PICKUP");
    await page.getByLabel("Работаю с партнёрами").uncheck();
    await page.getByLabel("Валюта магазина").selectOption("RUB");
    await page.getByLabel("Часовой пояс").fill("Europe/Kaliningrad");
    await page.getByLabel("Пробная цена, RUB").fill("1250");
    await page.getByLabel("Количество", { exact: true }).fill("2");
    await page.getByRole("button", { name: "Рассчитать пробный заказ" }).click();
    await expect(page.getByText("Подготовьте товар к выдаче.")).toBeVisible();
    const orders = await fixture.pool.query("SELECT count(*) AS count FROM orders");
    expect(orders.rows[0].count).toBe("0");
    await page.getByRole("button", { name: "Сохранить настройки" }).click();
    await expect(page.getByText(/Изменения действуют с/)).toBeVisible();
    await second.getByLabel("Название магазина").fill("Другая версия");
    await second.getByRole("button", { name: "Сохранить настройки" }).click();
    await expect(second.getByRole("main").getByRole("alert")).toContainText("изменены в другом окне");
    await expect(second.getByLabel("Название магазина")).toHaveValue("Другая версия");
    await second.getByRole("button", { name: "Загрузить актуальные настройки" }).click();
    await expect(second.getByLabel("Название магазина")).toHaveValue("Сумки Аллея");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await page.screenshot({ path: testInfo.outputPath("shop-settings-mobile.png"), fullPage: true });
  } finally {
    api.server.closeAllConnections();
    await api.close();
    await fixture.close();
  }
});
