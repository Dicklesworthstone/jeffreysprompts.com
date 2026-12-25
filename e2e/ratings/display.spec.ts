import { test, expect } from "../lib/playwright-logger";
import { gotoSwapMeetPrompt } from "../lib/ratings-helpers";
import { gotoSwapMeet, getCommunityPromptCards } from "../lib/swapmeet-helpers";

/**
 * Ratings E2E Tests - Display
 *
 * Tests how visitors' votes are displayed on prompt cards and detail pages.
 * Covers: votes on cards, featured badge, sorting by rating.
 */

test.setTimeout(60000);

test.describe("Ratings - Display on Cards", () => {
  test("cards show visitors' votes and no number that nobody counted", async ({ page }) => {
    await gotoSwapMeet(page);
    const cards = getCommunityPromptCards(page);
    await expect(cards.first()).toContainText(/No votes yet|\d+%/);
    for (const card of await cards.all()) {
      // A star rating such as 4.8, a view or copy count such as 3.4K, or "1250 rep".
      await expect(card).not.toContainText(/\b\d\.\d\b|\d+K\b|\brep\b/);
    }
  });
});

test.describe("Ratings - Display on Detail Page", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("navigate to prompt detail page", async () => {
      await gotoSwapMeetPrompt(page, "comm-1");
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    });
  });

  test("featured prompts show featured badge", async ({ page, logger }) => {
    await logger.step("check for featured badge", async () => {
      // comm-1 is a featured prompt
      const featuredBadge = page.locator("text=Featured").first();
      await expect(featuredBadge).toBeVisible();
    });

    await logger.step("verify star icon in featured badge", async () => {
      const badge = page.locator("text=Featured").locator("..");
      const starInBadge = badge.locator("svg");
      await expect(starInBadge.first()).toBeVisible();
    });
  });
});

test.describe("Ratings - Sort by Rating", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("navigate to Swap Meet", async () => {
      await gotoSwapMeet(page);
    });
  });

  test("sort dropdown includes top-rated option", async ({ page, logger }) => {
    await logger.step("open sort dropdown", async () => {
      const sortTrigger = page.getByRole("combobox").first();
      await sortTrigger.click();
    });

    await logger.step("verify top-rated sort option exists", async () => {
      const topRatedOption = page.getByText(/top.*rated/i);
      await expect(topRatedOption).toBeVisible();
    });
  });

  test("sorting by top-rated keeps every template on the page", async ({ page }) => {
    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: "Top Rated" }).click();
    await expect(page.getByRole("combobox").first()).toContainText("Top Rated");
    await expect(page.getByText(/^Showing\s+6\s+prompts/i)).toBeVisible();
  });
});
