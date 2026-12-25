import { test, expect } from "../lib/playwright-logger";

/**
 * The site is written in English only. Addresses for other languages existed and showed the
 * same English page, so they lead to that page, and nobody is sent to them.
 */

for (const locale of ["es", "fr", "de", "ja", "zh"]) {
  test(`/${locale} addresses lead to the English page`, async ({ page }) => {
    await page.goto(`/${locale}/pricing?from=old-link`);
    await expect(page).toHaveURL(/\/pricing\?from=old-link$/);
    expect(new URL(page.url()).pathname).toBe("/pricing");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  });
}

test.describe("a visitor whose browser asks for Chinese", () => {
  test.use({ locale: "zh-CN" });

  test("stays on the address they opened, even with an old language cookie", async ({ page, context, baseURL }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: "zh", url: baseURL ?? "http://localhost:3000" }]);
    const response = await page.goto("/");
    expect(new URL(page.url()).pathname).toBe("/");
    expect(response?.headers().link ?? "").not.toContain("hreflang");
    await expect(page.getByRole("button", { name: /language/i })).toHaveCount(0);
  });
});
