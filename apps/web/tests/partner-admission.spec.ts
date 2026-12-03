import { expect, test, type Page } from "@playwright/test";
import { disposableUrl, dropshipFixture } from "../../api/test/dropship-fixture";
import { telegramLaunch } from "../../api/test/referral-fixture";

for (const mode of ["OPEN", "APPLICATION", "INVITE"] as const) {
  test(`seller admission ${mode} using the owner form, Telegram session and mobile cabinet`, async ({ browser, page }, testInfo) => {
    test.skip(!disposableUrl(), "Requires disposable PostgreSQL");
    test.setTimeout(90_000);
    const origin = process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000";
    const fixture = await dropshipFixture(4, "320.00", true, undefined, false, true, true);
    const sellerWidth = mode === "OPEN" ? 320 : 390;
    const sellerContext = await browser.newContext({ baseURL: origin, viewport: { width: sellerWidth, height: 844 }, isMobile: true, hasTouch: true });
    const seller = await sellerContext.newPage();
    const useTelegram = async (target: Page, link: string) => {
      await target.route("https://telegram.org/js/telegram-web-app.js", route => route.fulfill({ contentType: "application/javascript", body: "" }));
      await target.addInitScript(initData => { window.Telegram = { WebApp: { initData, ready() {}, expand() {} } }; }, telegramLaunch(link, 77));
    };
    try {
      await fixture.app.listen({ host: "127.0.0.1", port: 3001 });
      await page.context().addCookies([{ name: "watch_session", value: fixture.owners[2]!.token, url: origin }]);
      await page.setViewportSize({ width: mode === "OPEN" ? 1366 : 390, height: 900 });
      await page.goto("/admin/settings");
      const settings = page.getByRole("region", { name: "Подключение продавцов" });
      await settings.getByLabel("Как продавцы вступают").selectOption(mode);
      await settings.getByLabel("Контакт для продавцов").fill("@test_seller");
      await settings.getByLabel("Пояснения к памятке").fill("Уточняйте наличие перед публикацией.");
      await settings.getByRole("button", { name: "Сохранить подключение" }).click();
      await expect(settings.getByRole("status")).toHaveText("Настройки подключения сохранены.");
      await settings.getByText("Памятка продавца", { exact: true }).click();
      await expect(settings.getByRole("paragraph").filter({ hasText: "Уточняйте наличие перед публикацией." })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(mode === "OPEN" ? 1366 : 390);

      let launch = "https://t.me/test_bot?startapp=shop";
      if (mode === "INVITE") {
        await settings.getByLabel("Telegram ID продавца").fill("77");
        await settings.getByRole("button", { name: "Создать приглашение", exact: true }).click();
        await expect(settings.getByLabel("Ссылка для продавца")).toHaveValue(/startapp=p_/);
        launch = await settings.getByLabel("Ссылка для продавца").inputValue();
      }
      await useTelegram(seller, launch);
      await seller.goto(mode === "INVITE" ? "/shop" : "/partner/onboarding");
      await expect(seller.getByRole("heading", { name: "Продавать с нами" })).toBeVisible();

      if (mode === "APPLICATION") {
        await seller.getByLabel("Комментарий к заявке").fill("Хочу продавать товары покупателям.");
        await seller.getByRole("button", { name: "Отправить заявку" }).click();
        await expect(seller.getByText(/Заявка отправлена/)).toBeVisible();
        const product = await seller.request.get(`/api/v1/catalog/products/${fixture.slug}?view=partner`);
        expect(product.status()).toBe(403);
        await page.reload();
        await settings.getByRole("button", { name: "Одобрить", exact: true }).click();
        await expect(settings.getByRole("status")).toHaveText("Заявка одобрена.");
        await seller.getByRole("button", { name: "Обновить статус" }).click();
      }

      await expect(seller.getByRole("region", { name: "Памятка продавца" })).toContainText("Уточняйте наличие перед публикацией.");
      await expect(seller.getByRole("link", { name: "Поддержка продавцов" })).toHaveAttribute("href", "https://t.me/test_seller");
      const confirm = seller.getByRole("button", { name: "Принять условия и начать" });
      await expect(confirm).toBeDisabled();
      const first = seller.getByRole("region", { name: "Первое действие продавца" });
      await expect(first).toHaveCount(0);
      await seller.getByRole("checkbox", { name: /принимаю памятку продавца/ }).focus();
      await seller.keyboard.press("Space");
      await expect(confirm).toBeEnabled();
      expect(await seller.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(sellerWidth);
      await seller.screenshot({ path: testInfo.outputPath("seller-guide.png"), fullPage: true });
      await confirm.click();
      await expect(seller.getByRole("heading", { name: "Партнёрский кабинет" })).toBeVisible();
      await expect(first.getByRole("link", { name: "Открыть каталог и материалы" })).toBeInViewport();
      await expect(seller.getByRole("link", { name: "Поддержка партнёров" })).toHaveAttribute("href", "https://t.me/test_seller");
      await seller.getByRole("link", { name: "Условия и история принятия" }).click();
      await expect(seller.getByRole("region", { name: "История принятых памяток" })).toBeVisible();
      await expect(seller.getByText("Текущие условия приняты.")).toBeVisible();
      const product = await seller.request.get(`/api/v1/catalog/products/${fixture.slug}?view=partner`);
      expect(product.status()).toBe(200);
      expect(await product.text()).toContain("TEST ONLY sales material");
      if (mode === "OPEN") await settings.screenshot({ path: testInfo.outputPath("owner-admission.png") });
    } finally {
      await sellerContext.close();
      await fixture.close();
    }
  });
}
