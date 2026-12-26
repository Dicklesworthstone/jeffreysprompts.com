import { test, expect } from "../lib/playwright-logger";

/**
 * Basket Export E2E Tests
 *
 * Tests for basket export functionality:
 * 1. Download as Markdown (single file and ZIP)
 * 2. Download as Skills ZIP
 * 3. Copy Install Command
 * 4. Clear Basket
 * 5. Toast notifications
 *
 * Note: Uses aria-label selectors for basket buttons:
 * - "Add to basket" - when not in basket
 * - "Added to basket" - when in basket (button is disabled)
 */

test.describe("Basket Export - Markdown Download", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("clear localStorage and navigate", async () => {
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.waitForLoadState("networkidle");
    });
  });

  test("downloads single prompt as markdown file", async ({ page, logger }) => {
    await logger.step("add a prompt to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });
      const basketButton = page.getByRole("button", { name: /add to basket/i }).first();
      await basketButton.click();
      await expect(page.getByRole("button", { name: /added to basket/i }).first()).toBeVisible();
    });

    await logger.step("open basket sidebar", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toBeVisible();
    });

    await logger.step("click download as markdown", async () => {
      const downloadButton = page.getByRole("button", { name: "MD Files" });
      await expect(downloadButton).toBeVisible();

      const [download] = await Promise.all([
        page.waitForEvent("download"),
        downloadButton.click(),
      ]);

      // Single prompt downloads as .md file
      expect(download.suggestedFilename()).toMatch(/\.md$/);
    });

    await logger.step("verify success toast", async () => {
      await expect(page.getByText(/downloaded/i).first()).toBeVisible({ timeout: 3000 });
    });
  });

  test("downloads multiple prompts as ZIP file", async ({ page, logger }) => {
    await logger.step("add multiple prompts to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });

      // Add first prompt
      const basketButtons = page.getByRole("button", { name: /add to basket/i });
      await basketButtons.nth(0).click();
      await page.waitForTimeout(100);

      // Add second prompt (next available after first is added)
      await basketButtons.nth(0).click();
    });

    await logger.step("open basket sidebar", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toBeVisible();
    });

    await logger.step("click download as markdown", async () => {
      const downloadButton = page.getByRole("button", { name: "MD Files" });
      await expect(downloadButton).toBeVisible();

      const [download] = await Promise.all([
        page.waitForEvent("download"),
        downloadButton.click(),
      ]);

      // Multiple prompts download as ZIP
      expect(download.suggestedFilename()).toMatch(/\.zip$/);
    });

    await logger.step("verify success toast shows plural", async () => {
      await expect(page.getByText(/prompts.*exported/i).first()).toBeVisible({ timeout: 3000 });
    });
  });
});

test.describe("Basket Export - Skills ZIP Download", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("clear localStorage and navigate", async () => {
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.waitForLoadState("networkidle");
    });
  });

  test("downloads prompts as skills ZIP", async ({ page, logger }) => {
    await logger.step("add a prompt to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });
      const basketButton = page.getByRole("button", { name: /add to basket/i }).first();
      await basketButton.click();
      await expect(page.getByRole("button", { name: /added to basket/i }).first()).toBeVisible();
    });

    await logger.step("open basket sidebar", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toBeVisible();
    });

    await logger.step("click download as skills", async () => {
      const downloadButton = page.getByRole("button", { name: "Skills ZIP" });
      await expect(downloadButton).toBeVisible();

      const [download] = await Promise.all([
        page.waitForEvent("download"),
        downloadButton.click(),
      ]);

      // Skills always download as ZIP
      expect(download.suggestedFilename()).toMatch(/skills\.zip$/);
    });

    await logger.step("verify success toast", async () => {
      await expect(page.getByText(/skill.*ready/i).first()).toBeVisible({ timeout: 3000 });
    });
  });
});

test.describe("Basket Export - Copy Install Command", () => {
  test.beforeEach(async ({ page, context, logger }) => {
    await logger.step("grant clipboard permissions", async () => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    });

    await logger.step("clear localStorage and navigate", async () => {
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.waitForLoadState("networkidle");
    });
  });

  test("copies install command to clipboard", async ({ page, logger }) => {
    await logger.step("add a prompt to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });
      const basketButton = page.getByRole("button", { name: /add to basket/i }).first();
      await basketButton.click();
      await expect(page.getByRole("button", { name: /added to basket/i }).first()).toBeVisible();
    });

    await logger.step("open basket sidebar", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toBeVisible();
    });

    await logger.step("click copy install command", async () => {
      const copyButton = page.getByRole("button", { name: /copy install command/i });
      await expect(copyButton).toBeVisible();
      await copyButton.click();
    });

    await logger.step("verify success toast", async () => {
      await expect(page.getByText(/copied/i).first()).toBeVisible({ timeout: 3000 });
    });

    await logger.step("verify clipboard contains the installer", async () => {
      const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
      expect(clipboardText).toMatch(/^#!\/usr\/bin\/env bash\n/);
      expect(clipboardText.match(/^mkdir -p "\$SKILLS_DIR\//gm)).toHaveLength(1);
      expect(clipboardText).toContain("Installed 1 skill(s)");
    });
  });

  test("copies multiple prompt IDs in install command", async ({ page, logger }) => {
    await logger.step("add multiple prompts to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });

      const basketButtons = page.getByRole("button", { name: /add to basket/i });
      await basketButtons.nth(0).click();
      await page.waitForTimeout(100);
      await basketButtons.nth(0).click();
    });

    await logger.step("open basket and copy command", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();

      const copyButton = page.getByRole("button", { name: /copy install command/i });
      await copyButton.click();
    });

    await logger.step("verify clipboard contains multiple IDs", async () => {
      const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
      const folders = clipboardText.match(/^mkdir -p "\$SKILLS_DIR\/[^"]+"/gm) ?? [];
      expect(new Set(folders).size).toBe(2);
    });
  });
});

test.describe("Basket Export - Clear Basket", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("clear localStorage and navigate", async () => {
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.waitForLoadState("networkidle");
    });
  });

  test("clears all items from basket", async ({ page, logger }) => {
    await logger.step("add prompts to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });

      const basketButtons = page.getByRole("button", { name: /add to basket/i });
      await basketButtons.nth(0).click();
      await page.waitForTimeout(100);
      await basketButtons.nth(0).click();
    });

    await logger.step("open basket sidebar", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toBeVisible();
    });

    await logger.step("verify basket has items", async () => {
      // Count should show in basket header
      await expect(page.getByRole("dialog", { name: "Shopping basket" }).getByText("2 Items")).toBeVisible();
    });

    await logger.step("click clear basket", async () => {
      const clearButton = page.getByRole("button", { name: "Clear All", exact: true });
      await expect(clearButton).toBeVisible();
      await clearButton.click();
    });

    await logger.step("verify basket is empty", async () => {
      await expect(page.getByRole("heading", { name: "Empty Basket" })).toBeVisible({ timeout: 3000 });
    });

    await logger.step("verify clear toast shown", async () => {
      await expect(page.getByText(/basket cleared/i).first()).toBeVisible({ timeout: 3000 });
    });
  });

  test("export buttons disappear when basket is empty", async ({ page, logger }) => {
    await logger.step("add a prompt to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });
      const basketButton = page.getByRole("button", { name: /add to basket/i }).first();
      await basketButton.click();
    });

    await logger.step("open basket sidebar", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();
    });

    await logger.step("verify export buttons are visible", async () => {
      await expect(page.getByRole("button", { name: "MD Files" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Skills ZIP" })).toBeVisible();
      await expect(page.getByRole("button", { name: /copy install command/i })).toBeVisible();
    });

    await logger.step("clear basket", async () => {
      const clearButton = page.getByRole("button", { name: "Clear All", exact: true });
      await clearButton.click();
    });

    await logger.step("verify export buttons are hidden", async () => {
      await expect(page.getByRole("button", { name: "MD Files" })).not.toBeVisible();
      await expect(page.getByRole("button", { name: "Skills ZIP" })).not.toBeVisible();
      await expect(page.getByRole("button", { name: /copy install command/i })).not.toBeVisible();
    });
  });
});

test.describe("Basket Export - Remove Individual Items", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("clear localStorage and navigate", async () => {
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.waitForLoadState("networkidle");
    });
  });

  test("can remove individual item from basket", async ({ page, logger }) => {
    await logger.step("add prompt to basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });
      const basketButton = page.getByRole("button", { name: /add to basket/i }).first();
      await basketButton.click();
    });

    await logger.step("open basket sidebar", async () => {
      const basketButton = page.getByRole("button", { name: /open basket/i });
      await basketButton.click();
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toBeVisible();
    });

    await logger.step("verify item in basket", async () => {
      await expect(page.getByRole("dialog", { name: "Shopping basket" }).getByText("The Idea Wizard")).toBeVisible();
    });

    await logger.step("remove item via X button", async () => {
      // Find the remove button in the basket item row (has aria-label with "Remove")
      const basketSidebar = page.getByRole("dialog", { name: "Shopping basket" });
      const removeButton = basketSidebar.getByRole("button", { name: /remove/i }).first();
      await removeButton.click();
    });

    await logger.step("verify basket is now empty", async () => {
      await expect(page.getByRole("heading", { name: "Empty Basket" })).toBeVisible({ timeout: 3000 });
    });
  });
});

test.describe("Basket Export - Sidebar Interaction", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("clear localStorage and navigate", async () => {
      await page.goto("/");
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.waitForLoadState("networkidle");
    });
  });

  test("basket sidebar can be closed with X button", async ({ page, logger }) => {
    await logger.step("add prompt and open basket", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });
      const basketButton = page.getByRole("button", { name: /add to basket/i }).first();
      await basketButton.click();

      const openBasketButton = page.getByRole("button", { name: /open basket/i });
      await openBasketButton.click();
    });

    await logger.step("verify basket is open", async () => {
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toBeVisible();
    });

    await logger.step("close basket with close button", async () => {
      // The close button has aria-label "Close basket"
      const closeButton = page.getByRole("button", { name: /close basket/i });
      await closeButton.click();
    });

    await logger.step("verify basket is closed", async () => {
      await expect(page.getByRole("dialog", { name: "Shopping basket" })).toHaveCount(0);
    });
  });

  test("basket shows item count in header", async ({ page, logger }) => {
    await logger.step("wait for page to load", async () => {
      await expect(page.getByRole("heading", { name: "The Idea Wizard" }).first()).toBeVisible({ timeout: 10000 });
    });

    await logger.step("add first prompt to basket", async () => {
      const basketButton = page.getByRole("button", { name: /add to basket/i }).first();
      await basketButton.click();
    });

    await logger.step("open basket and verify count shows 1", async () => {
      const openBasketButton = page.getByRole("button", { name: /open basket/i });
      await openBasketButton.click();
      await expect(page.getByRole("dialog", { name: "Shopping basket" }).getByText("1 Item")).toBeVisible({ timeout: 2000 });
    });
  });
});
