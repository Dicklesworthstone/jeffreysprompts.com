import Table from "cli-table3";
import boxen from "boxen";
import chalk from "chalk";
import { shouldOutputJson, writeJsonStdout } from "../lib/utils";
import { loadRegistry } from "../lib/registry-loader";

import type { Bundle } from "@jeffreysprompts/core/prompts/bundles";
import type { Prompt } from "@jeffreysprompts/core/prompts/types";
import { z } from "zod";

interface BundleOptions {
  json?: boolean;
}

const BundleMetadata = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  version: z.string(),
  updatedAt: z.string(),
  author: z.string(),
  promptIds: z.array(z.string().min(1)),
  workflow: z.string().optional(),
  whenToUse: z.array(z.string()).optional(),
  featured: z.boolean().optional(),
});

export class BundleResolutionError extends Error {
  constructor(
    readonly code: "invalid_bundle" | "incomplete_bundle",
    message: string,
    readonly missing?: string[],
  ) {
    super(message);
  }
}

/** Resolve every member against the same snapshot, in the published order. */
export function resolveBundleMembers(bundle: Bundle, byId: ReadonlyMap<string, Prompt>): Prompt[] {
  if (!BundleMetadata.safeParse(bundle).success) {
    throw new BundleResolutionError("invalid_bundle", `Bundle has invalid metadata: ${bundle.id}`);
  }
  if (!bundle.promptIds.length) {
    throw new BundleResolutionError("incomplete_bundle", `Bundle has no members: ${bundle.id}`);
  }
  const members: Prompt[] = [];
  const missing = new Set<string>();
  for (const id of bundle.promptIds) {
    const prompt = byId.get(id);
    if (prompt) members.push(prompt);
    else missing.add(id);
  }
  if (missing.size) {
    const ids = [...missing];
    throw new BundleResolutionError("incomplete_bundle", `Bundle contains unavailable prompts: ${ids.join(", ")}`, ids);
  }
  return members;
}

async function fail(error: BundleResolutionError, options: BundleOptions): Promise<never> {
  if (shouldOutputJson(options)) await writeJsonStdout({ error: error.code, message: error.message, missing: error.missing });
  else console.error(chalk.red(error.message));
  process.exit(1);
}

/**
 * List all available bundles
 */
export async function bundlesCommand(options: BundleOptions) {
  const registry = await loadRegistry();
  const parsed = z.array(BundleMetadata).safeParse(registry.bundles);
  if (!parsed.success) {
    return fail(new BundleResolutionError("invalid_bundle", "The registry contains invalid bundle metadata."), options);
  }
  const bundles = parsed.data;

  if (shouldOutputJson(options)) {
    const output = bundles.map((bundle) => ({
      id: bundle.id,
      title: bundle.title,
      description: bundle.description,
      version: bundle.version,
      promptCount: bundle.promptIds.length,
      featured: bundle.featured || false,
      author: bundle.author,
    }));
    await writeJsonStdout(output, true);
    return;
  }

  const table = new Table({
    head: ["ID", "Title", "Prompts", "Featured"],
    style: { head: ["cyan"] },
  });

  for (const bundle of bundles) {
    table.push([
      bundle.id,
      bundle.title,
      chalk.yellow(bundle.promptIds.length.toString()),
      bundle.featured ? chalk.green("★") : chalk.dim("—"),
    ]);
  }

  console.log(table.toString());
  console.log(chalk.dim("\nFound " + bundles.length + " bundles. Use \"jfp bundle <id>\" for details."));
}

/**
 * Show detailed information about a bundle
 */
export async function bundleShowCommand(id: string, options: BundleOptions) {
  const registry = await loadRegistry();
  const bundle = registry.bundles.find((b) => b?.id === id);

  if (!bundle) {
    if (shouldOutputJson(options)) {
      await writeJsonStdout({ error: "not_found", message: `Bundle not found: ${id}` });
    } else {
      console.error(chalk.red("Bundle not found: " + id));
      console.log(chalk.dim("\nAvailable bundles:"));
      for (const b of registry.bundles) {
        if (b?.id) console.log(chalk.dim("  - " + b.id));
      }
    }
    process.exit(1);
  }

  let prompts: Prompt[];
  try {
    prompts = resolveBundleMembers(bundle, new Map(registry.prompts.map((prompt) => [prompt.id, prompt])));
  } catch (error) {
    if (error instanceof BundleResolutionError) return fail(error, options);
    throw error;
  }

  if (shouldOutputJson(options)) {
    await writeJsonStdout({
      ...bundle,
      prompts: prompts.map((p) => ({
        id: p.id,
        title: p.title,
        description: p.description,
        category: p.category,
      })),
    }, true);
    return;
  }

  // Build formatted output
  let content = chalk.bold.cyan(bundle.title) + " " + chalk.dim("v" + bundle.version) + "\n";
  content += chalk.dim(bundle.description) + "\n\n";

  content += chalk.green("Author:") + " " + bundle.author + "\n";
  content += chalk.green("Updated:") + " " + bundle.updatedAt + "\n";
  if (bundle.featured) {
    content += chalk.green("Featured:") + " " + chalk.yellow("★ Yes") + "\n";
  }

  content += "\n" + chalk.dim("─".repeat(50)) + "\n\n";

  // Included prompts
  content += chalk.bold("Included Prompts") + " (" + prompts.length + ")\n\n";
  for (const prompt of prompts) {
    content += "  " + chalk.cyan("•") + " " + chalk.bold(prompt.title) + "\n";
    content += "    " + chalk.dim(prompt.description) + "\n";
    content += "    " + chalk.dim("Category: " + prompt.category + " | Tags: " + prompt.tags.slice(0, 3).join(", ")) + "\n\n";
  }

  // Workflow if present
  if (bundle.workflow) {
    content += chalk.dim("─".repeat(50)) + "\n\n";
    content += chalk.bold("Workflow") + "\n\n";
    content += bundle.workflow + "\n";
  }

  // When to use if present
  if (bundle.whenToUse && bundle.whenToUse.length > 0) {
    content += "\n" + chalk.bold("When to Use") + "\n\n";
    for (const use of bundle.whenToUse) {
      content += "  " + chalk.green("→") + " " + use + "\n";
    }
  }

  console.log(
    boxen(content, {
      padding: 1,
      borderStyle: "round",
      borderColor: "cyan",
    })
  );

  console.log(chalk.dim(`\nExport this collection: jfp export --bundle ${bundle.id}`));
}
