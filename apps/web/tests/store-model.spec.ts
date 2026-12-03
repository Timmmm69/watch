import { expect, test } from "@playwright/test";
import { disposableUrl, dropshipFixture } from "../../api/test/dropship-fixture";

for (const width of [1366, 390]) test(`owner configures a seller-paid closed store at ${width}px`, async ({ page, context }, testInfo) => {
  test.skip(!disposableUrl(), "Requires disposable PostgreSQL");
  const origin = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";
  const f = await dropshipFixture(1, "80", true, undefined, false, true);
  try {
    await f.app.listen({ host: "127.0.0.1", port: 3001 });
    await context.addCookies([{ name: "watch_session", value: f.owners[2]!.token, url: origin }]);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/admin/settings");
    await page.getByRole("button", { name: "Настроить модель магазина" }).click();
    await page.getByLabel("Аудитория").selectOption("PARTNERS");
    const save = page.getByRole("button", { name: "Сохранить настройки" });
    await expect(page.getByRole("main").getByRole("alert")).toContainText("включите покупку по ссылке");
    await expect(save).toBeDisabled();
    await page.getByLabel("Способы продажи").selectOption("PARTNER");
    await page.getByLabel("Товар и отправка").selectOption("SELLER");
    const preview = page.getByRole("region", { name: "Как будет работать магазин" });
    await expect(preview).toContainText("Продавец получает от покупателя 100 BYN и перечисляет 80 BYN поставщику");
    await expect(preview).toContainText("Заработок продавца — 20 BYN");
    await expect(preview).toContainText("Долг между сторонами — 0 BYN");
    await expect(preview).toContainText("Поставщик должен вернуть 80 BYN продавцу");
    await expect(page.getByLabel("Принимать прямые розничные заказы")).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`store-model-${width}.png`), fullPage: true });
    await save.click();
    await expect(page.getByText(/Изменения действуют с/)).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Товар и отправка")).toHaveValue("SELLER");
    await expect(page.getByLabel("Аудитория")).toHaveValue("PARTNERS");
    await page.getByLabel("Товар и отправка").selectOption("SHOP");
    await expect(preview).toContainText("Поставщик получает от покупателя 100 BYN и перечисляет 20 BYN продавцу");
    await expect(preview).toContainText("Продавец должен вернуть 20 BYN поставщику");
    await page.getByLabel("Товар и отправка").selectOption("PARTNER");
    await expect(save).toBeDisabled();
    const partner = page.getByLabel("Партнёр, который хранит и отправляет товар");
    await partner.selectOption(f.owners[0]!.partner!);
    await page.getByLabel("Кто принимает оплату").selectOption("PARTNER");
    await expect(page.getByText("Возврат товара принимает этот же партнёр.", { exact: false })).toBeVisible();
    await page.getByLabel("Способы продажи").selectOption("REFERRAL");
    await expect(save).toBeDisabled();
    await page.getByLabel("Разрешить покупку в закрытом каталоге по действительной партнёрской ссылке").check();
    await expect(save).toBeEnabled();
  } finally { await f.close(); }
});
