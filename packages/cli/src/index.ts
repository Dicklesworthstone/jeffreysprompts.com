import cac from "cac";
import { version } from "../package.json";

// Handle --no-color flag early (before chalk is imported)
// Check both the standard NO_COLOR env and JFP_NO_COLOR
if (
  process.argv.includes("--no-color") ||
  process.env.NO_COLOR ||
  process.env.JFP_NO_COLOR
) {
  process.env.NO_COLOR = "1";
}

import { listCommand } from "./commands/list";
import { searchCommand } from "./commands/search";
import { showCommand } from "./commands/show";
import { exportCommand } from "./commands/export";
import { renderCommand } from "./commands/render";
import { copyCommand } from "./commands/copy";
import { parseVariables } from "./lib/variables";
import { readStdinQuery, shouldOutputJson, StdinQueryError, writeJsonStdout } from "./lib/utils";
import { suggestCommand } from "./commands/suggest";
import { interactiveCommand } from "./commands/interactive";
import { bundlesCommand, bundleShowCommand } from "./commands/bundles";
import { workflowsCommand, workflowShowCommand } from "./commands/workflows";
import { statusCommand, refreshCommand } from "./commands/registry";
import { completionCommand } from "./commands/completion";
import {
  categoriesCommand,
  tagsCommand,
  openCommand,
  doctorCommand,
  aboutCommand,
} from "./commands/utilities";
import { tagsSuggestCommand, dedupeScanCommand } from "./commands/metadata-assistant";
import { randomCommand } from "./commands/random";
import { helpCommand } from "./commands/help";
import { serveCommand } from "./commands/serve";
import { updateCliCommand, internalUpdateCheckCommand } from "./commands/update-cli";
import { impactCommand } from "./commands/impact";
import { graphExportCommand } from "./commands/graph";
import { loginCommand } from "./commands/login";
import { logoutCommand, whoamiCommand } from "./commands/auth";
import { notesCommand } from "./commands/notes";
import { saveCommand, unsaveCommand } from "./commands/save";
import { syncCommand, vaultSyncCompatCommand } from "./commands/sync";
import { premiumPacksCommand } from "./commands/premium-packs";
import { recommendCommand } from "./commands/recommend";
import { costCommand } from "./commands/cost";
import {
  configListCommand,
  configGetCommand,
  configSetCommand,
  configResetCommand,
  configPathCommand,
} from "./commands/config";
import {
  collectionsCommand,
  collectionShowCommand,
  collectionCreateCommand,
  collectionAddCommand,
  exportCollectionCommand,
} from "./commands/collections";

export const cli = cac("jfp");
const deprecatedSkillCommands = new Set([
  "install",
  "uninstall",
  "installed",
  "update",
  "skills",
]);

const deprecatedCommand = (() => {
  const args = process.argv.slice(2);
  for (const arg of args) {
    if (!arg.startsWith("-")) {
      return deprecatedSkillCommands.has(arg) ? arg : null;
    }
  }
  return null;
})();

if (deprecatedCommand) {
  const message =
    deprecatedCommand === "install"
      ? "This command moved to jsm. Run: jsm install <skill>"
      : "Skill management moved to jsm. Run: jsm --help";
  const wantsJson = process.argv.includes("--json") || !process.stdout.isTTY;
  if (wantsJson) {
    console.log(JSON.stringify({ error: true, code: "deprecated_command", message }));
  } else {
    console.error(message);
  }
  process.exit(1);
}

// Global options (applied to all commands)
cli.option("--no-color", "Disable colored output");

cli
  .command("list", "List all prompts")
  .option("--category <category>", "Filter by category")
  .option("--tag <tag>", "Filter by tag")
  .option("--mine", "List only your personal prompts")
  .option("--saved", "List only your saved prompts")
  .option("--offline", "List the local catalog, or a synced account scope, without network access")
  .option("--json", "Output JSON")
  .action(listCommand);

cli
  .command("search <query>", "Fuzzy search prompts")
  .option("--limit <n>", "Max results (default: 10)")
  .option("--category <category>", "Filter by category")
  .option("--tag <tags>", "Match any comma-separated tags (combined with --category)")
  .option("--mine", "Search only your personal prompts")
  .option("--saved", "Search only your saved prompts")
  .option("--all", "Search everything (public + personal)")
  .option("--local", "Search downloaded device history and local prompts without network access")
  .option("--offline", "Search the local catalog, or the synced --mine, --saved, or --all scope, without network access")
  .option("--json", "Output JSON")
  .action(searchCommand);

cli
  .command("show <id>", "Show a prompt")
  .option("--prompt-source <source>", "Select exactly: local, registry, cache, user, or premium")
  .option("--json", "Output JSON")
  .option("--raw", "Output only prompt content, including when piped (--json takes precedence)")
  .action(showCommand);

const workflowInputExample = [
  '  inputs.json: {"variables":{"TARGET":"my-app"},"steps":{"review":{"variables":{"FILE":"./context.txt"},"context":"Earlier findings."}}}',
  "  Keys under steps are stable step IDs from: jfp workflow <id> --json",
  "  Per-step variables override shared values; context is appended to that step.",
  "  CLI file variables are paths relative to the current directory.",
  "  MCP render_workflow accepts literal file contents.",
].join("\n");

cli
  .command("export [...ids]", "Export prompts to files")
  .option("--prompt-source <source>", "Select exactly: local, registry, cache, user, or premium (account sources require IDs)")
  .option("--format <format>", "Format: md (default), or json for editable --workflow definitions")
  .option("--output-dir <dir>", "Directory to write exported files (default: current directory)")
  .option("--all", "Export all prompts")
  .option("--bundle <name>", "Export a curated bundle by ID, or combine selected prompts into one named Markdown file")
  .option("--workflow <id>", "Export a complete ordered workflow with its handoff notes")
  .option("--inputs <path>", "Prepare prompts, bundles, or workflows using values from a JSON file")
  .option("--fill", "Prompt for missing inputs before exporting")
  .option("--stdout", "Print to stdout")
  .option("--json", "Output JSON")
  .example("  $ jfp export --workflow <id> --inputs inputs.json --stdout\n" + workflowInputExample
    + '\n  $ jfp export --bundle <id> --inputs inputs.json --stdout'
    + '\n  For prompts and bundles, keys under steps are prompt IDs.'
    + '\n  Example: {"variables":{"TARGET":"my-app"},"steps":{"custom-review":{"context":"Review findings."}}}')
  .action(exportCommand);

const renderCli = cli
  .command("render <id>", "Render prompt with variables")
  .option("--prompt-source <source>", "Select exactly: local, registry, cache, user, or premium")
  .option("--fill", "Prompt interactively for missing variables")
  .option("--context <path>", "Append file context")
  .option("--stdin", "Read context from stdin")
  .option("--max-context <bytes>", "Max context bytes (default: 200KB)")
  .option("--raw", "Output only the rendered prompt, including when piped (--json takes precedence)")
  .option("--json", "Output JSON")
  .action(renderCommand);

const copyCli = cli
  .command("copy <id>", "Copy prompt to clipboard")
  .option("--prompt-source <source>", "Select exactly: local, registry, cache, user, or premium")
  .option("--fill", "Prompt interactively for missing variables")
  .option("--json", "Output JSON")
  .action(copyCommand);

cli
  .command("suggest <task>", "Suggest prompts for a task")
  .option("--json", "Output JSON")
  .option("--limit <n>", "Max suggestions (default: 3)")
  .option("--category <category>", "Filter by category")
  .option("--tag <tags>", "Match any comma-separated tags (combined with --category)")
  .option("--semantic", "Enable semantic reranking (downloads MiniLM on first use)")
  .action(suggestCommand);

cli
  .command("recommend [id]", "Personalized recommendations (Premium)")
  .option("--limit <n>", "Max recommendations (default: 5)")
  .option("--prefer-tags <tags>", "Boost recommendations for tags (comma-separated)")
  .option("--prefer-categories <categories>", "Boost recommendations for categories (comma-separated)")
  .option("--exclude-tags <tags>", "Exclude tags from recommendations (comma-separated)")
  .option("--exclude-categories <categories>", "Exclude categories from recommendations (comma-separated)")
  .option("--json", "Output JSON")
  .action(recommendCommand);

const costCli = cli
  .command("cost [prompt-id]", "Estimate token usage and cost (Premium)")
  .option("--prompt-source <source>", "Select exactly: local, registry, cache, user, or premium")
  .option("--fill", "Prompt interactively for missing variables before estimating")
  .option("--context <path>", "Include appended file context in the estimate")
  .option("--stdin", "Read context from stdin before estimating")
  .option("--max-context <bytes>", "Max context bytes (default: 200KB)")
  .option("--model <model>", "Model identifier (default: gpt-4o-mini)")
  .option("--input-tokens <n>", "Override input token estimate")
  .option("--output-tokens <n>", "Estimate output tokens (default: 0)")
  .option("--price-in <usd>", "Override input price per 1k tokens")
  .option("--price-out <usd>", "Override output price per 1k tokens")
  .option("--list-models", "List supported models")
  .option("--alerts", "Show budget alert log")
  .option("--alerts-limit <n>", "Limit alert log entries (default: 20)")
  .option("--json", "Output JSON")
  .action(costCommand);

cli
  .command("impact <prompt-id>", "Show downstream dependencies for a prompt")
  .option("--json", "Output JSON")
  .action(impactCommand);

cli
  .command("graph [action]", "Dependency graph utilities")
  .option("--format <format>", "Format: json|dot|mermaid (default: json)")
  .option("--include-meta", "Include category/tag nodes in the graph")
  .option("--include-collections", "Include collection nodes (requires login)")
  .option("--json", "Output JSON")
  .action(
    (
      action: string | undefined,
      options: { format?: string; json?: boolean; includeMeta?: boolean; includeCollections?: boolean }
    ) => {
      const outputError = (code: string, message: string) => {
        if (options.json) {
          console.log(JSON.stringify({ error: true, code, message }));
        } else {
          console.error(message);
        }
        process.exit(1);
      };

      if (action === undefined || action === "export") {
        return graphExportCommand(options);
      }
      outputError("unknown_action", `Unknown graph action: ${action}. Available: export`);
    }
  );

cli
  .command("bundles", "List all prompt bundles")
  .option("--json", "Output JSON")
  .action(bundlesCommand);

cli
  .command("bundle <id>", "Show bundle details")
  .option("--json", "Output JSON")
  .action(bundleShowCommand);

cli
  .command("workflows", "List available prompt workflows")
  .option("--json", "Output JSON")
  .action(workflowsCommand);

cli
  .command("workflow <id>", "Show an ordered workflow with full prompt content and handoff notes")
  .option("--inputs <path>", "Compile using shared variables and per-step overrides from a JSON file")
  .option("--fill", "Prompt interactively for missing workflow inputs")
  .option("--json", "Output JSON")
  .example("  $ jfp workflow <id> --inputs inputs.json\n" + workflowInputExample)
  .action(workflowShowCommand);

cli
  .command("status", "Show registry cache status and settings")
  .option("--json", "Output JSON")
  .action(statusCommand);

cli
  .command("refresh", "Refresh registry cache from remote")
  .option("--json", "Output JSON")
  .action(refreshCommand);

cli
  .command("login", "Sign in to JeffreysPrompts Premium")
  .option("--remote", "Use device code flow (for headless/SSH)")
  .option("--timeout <ms>", "Timeout in milliseconds (default: 120000)")
  .option("--json", "Output JSON")
  .action(loginCommand);

cli
  .command("logout", "Sign out from JeffreysPrompts Premium")
  .option("--revoke", "Also request revocation of this session's refresh tokens")
  .option("--json", "Output JSON")
  .action(logoutCommand);

cli
  .command("whoami", "Show current logged-in user")
  .option("--verify", "Verify the active token and fetch the account from the premium service")
  .option("--json", "Output JSON")
  .action(whoamiCommand);

cli
  .command("save <prompt-id>", "Save a prompt or update its bookmark")
  .option("--labels <list>", "Replace bookmark labels with a comma-separated list")
  .option("--clear-labels", "Clear all bookmark labels")
  .option("--rating <value>", "Set a personal rating from 0 to 5 in half-star steps, or none to clear")
  .option("--json", "Output JSON")
  .action(saveCommand);

cli
  .command("unsave <prompt-id>", "Remove a bookmark from your premium account")
  .option("--json", "Output JSON")
  .action(unsaveCommand);

cli
  .command("sync", "Sync your premium library for offline access")
  .option("--force", "Force full re-sync (ignore cache)")
  .option("--status", "Show sync status")
  .option("--json", "Output JSON")
  .action(syncCommand);

cli
  .command("vault [action]", "Obsolete vault namespace; use sync")
  .option("--force", "Force full re-sync (ignore cache)")
  .option("--status", "Show sync status")
  .option("--json", "Output JSON")
  .action((action: string | undefined, options: { force?: boolean; status?: boolean; json?: boolean }) =>
    vaultSyncCompatCommand(action, options)
  );

cli
  .command("notes <prompt-id>", "Manage personal notes on prompts")
  .option("--add <text>", "Add a note")
  .option("--delete <note-id>", "Delete a note by ID")
  .option("--json", "Output JSON")
  .action(notesCommand);

cli
  .command("collections [action] [name] [promptId]", "Manage user collections (premium)")
  .option("--add <prompt-id>", "Add prompt to collection (legacy)")
  .option("--export", "Export collection prompts to files")
  .option("--format <format>", "Format: md (default: md)")
  .option("--stdout", "Print exported content to stdout")
  .option("--description <text>", "Description for new collection")
  .option("--json", "Output JSON")
  .action((
    action: string | undefined,
    name: string | undefined,
    promptId: string | undefined,
    options: { add?: string; export?: boolean; format?: "skill" | "md"; stdout?: boolean; description?: string; json?: boolean }
  ) => {
    const outputError = (code: string, message: string) => {
      if (options.json) {
        console.log(JSON.stringify({ error: true, code, message }));
      } else {
        console.error(message);
      }
      process.exit(1);
    };

    if (!action) {
      return collectionsCommand(options);
    }

    if (action === "create") {
      if (!name) {
        outputError("missing_argument", "Usage: jfp collections create <name>");
        return;
      }
      return collectionCreateCommand(name, options);
    }

    if (action === "add") {
      if (!name || !promptId) {
        outputError("missing_argument", "Usage: jfp collections add <collection> <prompt-id>");
        return;
      }
      return collectionAddCommand(name, promptId, options);
    }

    if (action === "export") {
      if (!name) {
        outputError("missing_argument", "Usage: jfp collections export <collection>");
        return;
      }
      return exportCollectionCommand(name, options);
    }

    if (options.add) {
      return collectionAddCommand(action, options.add, options);
    }
    if (options.export) {
      return exportCollectionCommand(action, options);
    }
    return collectionShowCommand(action, options);
  });

cli
  .command("packs [action] [id]", "Manage premium packs (Pro)")
  .option("--installed", "List installed packs only")
  .option("--tool <tool>", "Associate install with a tool (optional)")
  .option("--json", "Output JSON")
  .action((
    action: string | undefined,
    id: string | undefined,
    options: { installed?: boolean; tool?: string; json?: boolean }
  ) => premiumPacksCommand(action, id, options));

cli
  .command("i", "Interactive mode - fzf-style prompt picker")
  .alias("interactive")
  .action(interactiveCommand);

cli
  .command("random", "Get a random prompt for discovery")
  .option("--category <category>", "Filter by category")
  .option("--tag <tag>", "Filter by tag")
  .option("--copy", "Copy to clipboard")
  .option("--json", "Output JSON")
  .action(randomCommand);

cli
  .command("categories", "List all categories with counts")
  .option("--json", "Output JSON")
  .action(categoriesCommand);

cli
  .command("tags [action] [id]", "List tags or suggest tags (Pro)")
  .option("--limit <n>", "Max tag suggestions (default: 6)")
  .option("--similar <n>", "Max similar prompts (default: 5)")
  .option("--threshold <n>", "Similarity threshold (default: 0.35)")
  .option("--json", "Output JSON")
  .action((action: string | undefined, id: string | undefined, options: { limit?: string; similar?: string; threshold?: string; json?: boolean }) => {
    const outputError = (code: string, message: string) => {
      if (options.json) {
        console.log(JSON.stringify({ error: true, code, message }));
      } else {
        console.error(message);
      }
      process.exit(1);
    };

    if (!action || action === "list") {
      return tagsCommand(options);
    }

    if (action === "suggest") {
      if (!id) {
        outputError("missing_argument", "Usage: jfp tags suggest <prompt-id>");
        return;
      }
      return tagsSuggestCommand(id, options);
    }

    outputError("unknown_action", `Unknown tags action: ${action}. Available: list, suggest`);
  });

cli
  .command("dedupe [action]", "Duplicate detection utilities (Pro)")
  .option("--min-score <n>", "Minimum similarity (default: 0.85)")
  .option("--limit <n>", "Max pairs (default: 50)")
  .option("--json", "Output JSON")
  .action((action: string | undefined, options: { minScore?: string; limit?: string; json?: boolean }) => {
    const outputError = (code: string, message: string) => {
      if (options.json) {
        console.log(JSON.stringify({ error: true, code, message }));
      } else {
        console.error(message);
      }
      process.exit(1);
    };

    if (!action || action === "scan") {
      return dedupeScanCommand(options);
    }

    outputError("unknown_action", `Unknown dedupe action: ${action}. Available: scan`);
  });

cli
  .command("open <id>", "Open prompt in browser")
  .action(openCommand);

cli
  .command("doctor", "Check environment for issues")
  .option("--json", "Output JSON")
  .action(doctorCommand);

cli
  .command("about", "About JeffreysPrompts CLI")
  .option("--json", "Output JSON")
  .action(aboutCommand);

cli
  .command("completion", "Generate shell completion script")
  .option("--shell <shell>", "Shell: bash, zsh, or fish")
  .action((options) => completionCommand(options));

cli
  .command("serve", "Start MCP server for agent-native access")
  .option("--config", "Show Claude Desktop config snippet")
  .action(serveCommand);

cli
  .command("update-cli", "Update jfp CLI to latest version")
  .option("--check", "Check for updates without installing")
  .option("--force", "Force reinstall even if up to date")
  .option("--json", "Output JSON")
  .action(updateCliCommand);

// Hidden command for detached background update checks
cli
  .command("update-check-internal", "", { allowUnknownOptions: true })
  .action(internalUpdateCheckCommand);

cli
  .command("config [action] [key] [value]", "Manage CLI configuration")
  .option("--json", "Output JSON")
  .action((action: string | undefined, key: string | undefined, value: string | undefined, options: { json?: boolean }) => {
    const outputError = (code: string, message: string) => {
      if (options.json) {
        console.log(JSON.stringify({ error: true, code, message }));
      } else {
        console.error(message);
      }
      process.exit(1);
    };

    if (action === undefined || action === "list") {
      return configListCommand(options);
    }
    if (action === "get") {
      if (!key) {
        outputError("missing_argument", "Usage: jfp config get <key>");
        return;
      }
      return configGetCommand(key, options);
    }
    if (action === "set") {
      if (!key || value === undefined) {
        outputError("missing_argument", "Usage: jfp config set <key> <value>");
        return;
      }
      return configSetCommand(key, value, options);
    }
    if (action === "reset") {
      return configResetCommand(options);
    }
    if (action === "path") {
      return configPathCommand(options);
    }
    outputError("unknown_action", `Unknown config action: ${action}. Available: list, get, set, reset, path`);
  });

cli
  .command("help", "Show comprehensive documentation")
  .option("--json", "Output JSON")
  .action(helpCommand);

cli.on("command:*", (commands) => {
  const command = commands[0];
  if (!command) {
    return;
  }

  if (deprecatedSkillCommands.has(command)) {
    const message =
      command === "install"
        ? "This command moved to jsm. Run: jsm install <skill>"
        : "Skill management moved to jsm. Run: jsm --help";
    const wantsJson = process.argv.includes("--json") || !process.stdout.isTTY;
    if (wantsJson) {
      console.log(JSON.stringify({ error: true, code: "deprecated_command", message }));
    } else {
      console.error(message);
    }
    process.exit(1);
  }

  console.error(`Unknown command: ${command}`);
  cli.outputHelp();
  process.exit(1);
});

cli.help();
cli.version(version);

// CAC must know about --VAR=value before it validates the command. Keep other
// unknown options as errors, and let the render/copy/cost handlers read the original
// strings so numeric-looking values and embedded newlines survive parsing.
for (const command of [renderCli, copyCli, costCli]) {
  for (const name of Object.keys(parseVariables(process.argv.slice(2)))) {
    if (!command.hasOption(name) && !cli.globalCommand.hasOption(name)) {
      // CAC treats an explicit empty assignment as a missing value. The value
      // is optional to CAC because our raw parser preserves the explicit '='.
      command.option(`--${name} [value]`, "Prompt variable value");
    }
  }
}

// Only a bare invocation treats stdin as a query. Explicit commands, flags,
// --help, render --stdin and MCP keep their existing parsing/input ownership.
cli.command("").action(async () => {
  if (process.argv.length > 2) {
    cli.outputHelp();
    return;
  }

  let query: string | null;
  try {
    query = await readStdinQuery();
  } catch (error) {
    if (!(error instanceof StdinQueryError)) throw error;
    if (shouldOutputJson({})) {
      await writeJsonStdout({ error: true, code: error.code, message: error.message });
    } else {
      console.error(error.message);
    }
    process.exitCode = 2;
    return;
  }
  if (query === null) {
    cli.outputHelp();
    return;
  }
  await searchCommand(query, {});
});
