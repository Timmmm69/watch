import { expect, test } from "@playwright/test";

import { readable } from "./contrast";

for (const colorScheme of ["light", "dark"] as const) test(`retail feedback contrast: ${colorScheme}`, async ({ page }) => {
  await page.emulateMedia({ colorScheme });
  await page.route("https://telegram.org/js/telegram-web-app.js", route => route.fulfill({ body: "" }));
  await page.route("**/api/v1/auth/session", route => route.fulfill({ json: { user: { firstName: "Test" }, csrfToken: "fixture" } }));
  const item = { variantId: "test", productId: "test", slug: "test", title: "Тестовые часы", sku: "TEST", quantity: 1, priceMinor: 1000, lineTotalMinor: 1000, availability: "IN_STOCK", issues: [] as string[] };
  const cart = { id: "cart", currency: "BYN", items: [item], totalMinor: 1000, canCheckout: true };
  await page.route("**/api/v1/cart", route => route.fulfill({ json: cart }));
  await page.route("**/api/v1/legal/*/current", route => route.fulfill({ json: { id: "test", version: "v1", contentMarkdown: "Синтетический документ" } }));
  let submissions = 0;
  await page.route("**/api/v1/checkout", route => { submissions++; return route.fulfill({ status: 500, json: {} }); });
  await page.goto("/checkout");
  await page.getByLabel("Имя получателя", { exact: true }).fill("Тест");
  await page.getByLabel("Телефон", { exact: true }).fill("123");
  await page.getByLabel("Адрес и детали доставки", { exact: true }).fill("Минск");
  await page.getByLabel("Принимаю текущие условия продажи").check();
  await page.getByLabel("Ознакомлен(а) с текущей политикой конфиденциальности").check();
  await page.getByRole("button", { name: "Создать заказ", exact: true }).click();
  await expect(page.getByLabel("Телефон", { exact: true })).toBeFocused();
  await expect(page.getByLabel("Телефон", { exact: true })).toHaveValue("123");
  await expect(page.getByLabel("Имя получателя", { exact: true })).toHaveValue("Тест");
  await expect(page.getByLabel("Адрес и детали доставки", { exact: true })).toHaveValue("Минск");
  expect(submissions).toBe(0);
  await readable(page.locator("#phone-error"));
  cart.canCheckout = false; item.issues = ["OUT_OF_STOCK"];
  await page.goto("/cart");
  await readable(page.getByText("Артикул: TEST"));
  await readable(page.getByText("Недостаточно товара в наличии.", { exact: false }));
  await page.route("**/api/v1/cart", route => route.fulfill({ json: { ...cart, items: [] } }));
  await page.reload();
  await readable(page.getByRole("link", { name: "Выбрать товары", exact: true }));
});
