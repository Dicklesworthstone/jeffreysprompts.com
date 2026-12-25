import { test, expect } from "../lib/playwright-logger";
import { gotoSwapMeetPrompt } from "../lib/swapmeet-helpers";

/**
 * Swap Meet Interaction E2E Tests
 */

test.setTimeout(60000);

test.describe("Swap Meet - Interactions", () => {
  test.beforeEach(async ({ page, logger }) => {
    await logger.step("open prompt detail", async () => {
      await gotoSwapMeetPrompt(page, "comm-1");
      await expect(page.getByRole("heading", { level: 1, name: "Ultimate Code Review Assistant" })).toBeVisible();
    });
  });

  test("copy prompt button toggles state", async ({ page, logger }) => {
    const copyButton = page.getByRole("button").filter({ hasText: "Copy Prompt" }).first();

    await logger.step("click copy prompt", async () => {
      await copyButton.click();
    });

    await logger.step("verify copied state", async () => {
      await expect(page.getByRole("button").filter({ hasText: "Copied!" }).first()).toBeVisible();
    });
  });

  test("rating buttons toggle selection", async ({ page, logger }) => {
    const helpfulButton = page.getByRole("button", { name: "Yes, helpful" });
    const notHelpfulButton = page.getByRole("button", { name: "Not helpful" });

    await logger.step("mark as helpful", async () => {
      await helpfulButton.click();
      await expect(helpfulButton).toHaveClass(/bg-emerald-600/);
    });

    await logger.step("switch to not helpful", async () => {
      await notHelpfulButton.click();
      await expect(notHelpfulButton).toHaveAttribute("aria-pressed", "true");
      await page.reload();
      await expect(notHelpfulButton).toHaveAttribute("aria-pressed", "true");
    });
  });

  test("action buttons are present", async ({ page, logger }) => {
    await logger.step("verify action buttons", async () => {
      await expect(page.getByRole("button").filter({ hasText: "Save on this device" }).first()).toBeVisible();
      await expect(page.getByRole("link", { name: "Fork & Edit" })).toBeVisible();
      await expect(page.getByRole("button").filter({ hasText: "Share" }).first()).toBeVisible();
    });
  });

  test("fork opens a private draft containing the community source", async ({ page }) => {
    await page.getByRole("link", { name: "Fork & Edit" }).click();
    await expect(page).toHaveURL(/\/contribute\?fork=comm-1$/);
    await expect(page.getByLabel(/^Title$/)).toHaveValue("Ultimate Code Review Assistant");
    await expect(page.getByLabel(/^Prompt content/)).toHaveValue(/Review this code/);
  });

  test("saved prompts can be found and removed from the marketplace", async ({ page }) => {
    await page.getByRole("button", { name: "Save on this device", exact: true }).first().click();
    await page.reload();
    await expect(page.getByRole("button", { name: "Remove from saved prompts" })).toBeVisible();
    await page.goto("/swap-meet");
    await page.getByRole("button", { name: "Saved on this device", exact: true }).click();
    await expect(page.getByTestId("community-prompt-card")).toHaveCount(1);
    await expect(page.getByTestId("community-prompt-card")).toContainText("Ultimate Code Review Assistant");
    await page.getByRole("button", { name: "Remove from saved prompts" }).click();
    await expect(page.getByTestId("community-prompt-card")).toHaveCount(0);
  });

  test("report action is available", async ({ page, logger }) => {
    await logger.step("verify report button", async () => {
      await page.getByRole("button", { name: "Report this content" }).click();
      await expect(page.getByRole("dialog", { name: "Report this content" })).toBeVisible();
    });
  });
});
