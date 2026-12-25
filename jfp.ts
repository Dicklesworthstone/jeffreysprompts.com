#!/usr/bin/env bun
import { cli } from "./packages/cli/src/index";
import { checkForUpdatesInBackground } from "./packages/cli/src/lib/auto-update";
import { exitWithError } from "./packages/cli/src/lib/utils";

// Check for updates in background (non-blocking)
// IMPORTANT: Skip for update-check-internal to prevent fork bomb (infinite recursive spawning)
if (!process.argv.includes("update-check-internal")) {
  checkForUpdatesInBackground();
}

// CAC's parse() does not await async actions. Keep the command (including its
// stdout writes) alive until completion, and propagate failures as a nonzero exit.
try {
  cli.parse(process.argv, { run: false });
  await cli.runMatchedCommand();
} catch (error) {
  // A mistyped option or a missing argument, which is not worth a stack trace.
  if (!(error instanceof Error) || error.name !== "CACError") throw error;
  exitWithError({ json: process.argv.includes("--json") }, "invalid_usage", error.message);
}
