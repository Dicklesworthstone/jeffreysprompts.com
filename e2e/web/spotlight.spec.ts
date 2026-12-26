import { test, expect } from "../lib/playwright-logger";

/**
 * SpotlightSearch E2E Tests
 *
 * Tests the Cmd+K spotlight search modal:
 * 1. Open with keyboard shortcut
 * 2. Type to search
 * 3. Navigate with arrow keys
 * 4. Select with Enter to copy
 * 5. Close with Escape
 */

test.describe("SpotlightSearch", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("navigate to homepage", async () => {
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "The Idea Wizard" })).toBeVisible({ timeout: 15000 });
    });
  });

  test("opens with Cmd+K keyboard shortcut", async ({ page, logger }) => {
    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    await logger.step("verify dialog and focus", async () => {
      const dialog = page.getByRole("dialog", { name: /search prompts/i });
      await expect(dialog).toBeVisible({ timeout: 2000 });
      const searchInput = dialog.getByRole("combobox");
      await expect(searchInput).toBeFocused();
    });
  });

  test("opens with Ctrl+K on Windows/Linux", async ({ page, logger }) => {
    await logger.step("open spotlight (ctrl+k)", async () => {
      const dialog = page.getByRole("dialog", { name: /search prompts/i });
      // On a Mac only Cmd+K is remembered while search is still loading.
      await expect(async () => {
        await page.keyboard.press("Control+k");
        await expect(dialog).toBeVisible({ timeout: 1000 });
      }).toPass({ timeout: 15000 });
    });
  });

  test("closes with Escape key", async ({ page, logger }) => {
    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("ensure dialog visible", async () => {
      await expect(dialog).toBeVisible();
      const searchInput = dialog.getByRole("combobox");
      await expect(searchInput).toBeFocused();
    });

    await logger.step("close with escape", async () => {
      await page.keyboard.press("Escape");
    });

    await logger.step("verify dialog closed", async () => {
      await expect(dialog).not.toBeVisible({ timeout: 2000 });
    });
  });

  test("closes when clicking backdrop", async ({ page, logger }) => {
    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("dialog visible", async () => {
      await expect(dialog).toBeVisible();
    });

    await logger.step("click backdrop", async () => {
      await page.locator("body").click({ position: { x: 10, y: 10 } });
    });

    await logger.step("dialog closed", async () => {
      await expect(dialog).not.toBeVisible();
    });
  });

  test("typing shows search results", async ({ page, logger }) => {
    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("type query", async () => {
      const searchInput = dialog.getByRole("combobox");
      await expect(searchInput).toBeFocused();
      await searchInput.fill("wizard");
    });

    await logger.step("wait for debounce", async () => {
      await page.waitForTimeout(300);
    });

    await logger.step("verify results", async () => {
      const resultsList = dialog.locator("#spotlight-results");
      await expect(resultsList).toBeVisible();
      await expect(dialog.getByText("The Idea Wizard")).toBeVisible({ timeout: 2000 });
    });
  });

  test("arrow keys navigate results", async ({ page, logger }) => {
    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("search for wizard", async () => {
      const searchInput = dialog.getByRole("combobox");
      await searchInput.fill("wizard");
      await page.waitForTimeout(300);
    });

    await logger.step("navigate with arrow keys", async () => {
      const selectedItem = dialog.locator('[role="option"][aria-selected="true"]');
      await expect(selectedItem).toBeVisible({ timeout: 2000 });
      await page.keyboard.press("ArrowDown");
      await expect(dialog.locator('[role="option"][aria-selected="true"]')).toBeVisible();
    });
  });

  test("Enter key copies selected prompt", async ({ page, context, logger }) => {
    await logger.step("grant clipboard permissions", async () => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    });

    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("search and select", async () => {
      const searchInput = dialog.getByRole("combobox");
      await searchInput.fill("idea wizard");
      await page.waitForTimeout(300);
      await page.keyboard.press("Enter");
    });

    await logger.step("verify copied feedback", async () => {
      await expect(page.getByText(/copied/i).first()).toBeVisible({ timeout: 2000 });
    });
  });

  test("shows 'No results' for empty search", async ({ page, logger }) => {
    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("type nonsense query", async () => {
      const searchInput = dialog.getByRole("combobox");
      await searchInput.fill("xyznonexistent123456789");
      await page.waitForTimeout(300);
    });

    await logger.step("verify no results", async () => {
      await expect(dialog.getByText(/no results/i)).toBeVisible();
    });
  });

  test("clicking result item selects it", async ({ page, context, logger }) => {
    await logger.step("grant clipboard permissions", async () => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    });

    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("search and click result", async () => {
      const searchInput = dialog.getByRole("combobox");
      await searchInput.fill("wizard");
      await page.waitForTimeout(300);
      await dialog.locator("[data-result-item]").first().click();
    });

    await logger.step("verify copied feedback", async () => {
      await expect(page.getByText(/copied/i).first()).toBeVisible({ timeout: 2000 });
    });
  });
});

test.describe("SpotlightSearch Accessibility", () => {
  test("has proper ARIA attributes", async ({ page, logger }) => {
    await logger.step("navigate to homepage", async () => {
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "The Idea Wizard" })).toBeVisible({ timeout: 15000 });
    });

    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    await logger.step("verify dialog attributes", async () => {
      const dialog = page.getByRole("dialog", { name: /search prompts/i });
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute("aria-modal", "true");

      const searchInput = dialog.getByRole("combobox");
      await expect(searchInput).toBeVisible();
      await expect(searchInput).toHaveAttribute("aria-autocomplete", "list");
    });
  });

  test("listbox has proper structure", async ({ page, logger }) => {
    await logger.step("navigate to homepage", async () => {
      await page.goto("/");
      await expect(page.getByRole("heading", { name: "The Idea Wizard" })).toBeVisible({ timeout: 15000 });
    });

    await logger.step("open spotlight", async () => {
      await page.keyboard.press("Meta+k");
    });

    const dialog = page.getByRole("dialog", { name: /search prompts/i });
    await logger.step("search for wizard", async () => {
      const searchInput = dialog.getByRole("combobox");
      await searchInput.fill("wizard");
      await page.waitForTimeout(300);
    });

    await logger.step("verify listbox options", async () => {
      const listbox = dialog.getByRole("listbox");
      await expect(listbox).toBeVisible();
      const options = dialog.locator('[role="option"]');
      const count = await options.count();
      expect(count).toBeGreaterThan(0);
    });
  });
});

test("a click on search counts even when search is still loading", async ({ page }) => {
  await page.route("**/*SpotlightSearch*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    await route.continue();
  });
  await page.goto("/bundles", { waitUntil: "domcontentloaded" });
  const button = page.getByRole("button", { name: "Search prompts (Cmd+K)" }).first();
  // The button works once React has attached its handlers; search itself comes later.
  await page.waitForFunction(
    (element) => Object.keys(element!).some((key) => key.startsWith("__reactProps")),
    await button.elementHandle()
  );
  await button.click();
  await expect(page.getByRole("combobox")).toBeVisible();
});

test("opens a bundle, workflow, and community prompt from Spotlight results", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("jfp-onboarding", JSON.stringify({ firstVisit: false, hints: {} }));
  });
  await page.goto("/bundles", { waitUntil: "networkidle" });
  for (const [query, path] of [
    ["Getting Started", "/bundles/getting-started"],
    ["New Feature Development", "/workflows/new-feature"],
    ["Ultimate Code Review Assistant", "/swap-meet/comm-1"],
  ]) {
    await page.getByRole("button", { name: "Search prompts (Cmd+K)" }).first().click();
    const search = page.getByRole("combobox");
    await search.fill(query);
    const result = page.getByRole("option", { name: new RegExp(query) }).first();
    await expect(result).toHaveAttribute("href", path);
    await expect(result).toHaveAttribute("aria-selected", "true");
    await search.press("Enter");
    await expect(page).toHaveURL(url => url.pathname === path);
    await expect(page.getByRole("heading", { name: query, exact: true }).first()).toBeVisible();
  }
});
