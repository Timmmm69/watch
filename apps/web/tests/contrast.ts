import { expect, type Locator } from "@playwright/test";

export async function readable(locator: Locator) {
  await expect(locator).toBeVisible();
  const ratio = await locator.evaluate(element => {
    const rgb = (color: string) => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
    };
    const luminance = (color: string) => rgb(color).map(n => {
      const s = n / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }).reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
    let parent: Element | null = element;
    let background = "rgba(0, 0, 0, 0)";
    while (parent && background === "rgba(0, 0, 0, 0)") {
      background = getComputedStyle(parent).backgroundColor; parent = parent.parentElement;
    }
    const values = [luminance(getComputedStyle(element).color), luminance(background)].sort((a, b) => a - b);
    return (values[1] + 0.05) / (values[0] + 0.05);
  });
  expect(ratio).toBeGreaterThanOrEqual(4.5);
}
