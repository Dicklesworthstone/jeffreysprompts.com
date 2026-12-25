import chalk from "chalk";
import { shouldOutputJson, writeJsonStdout, writeStdout } from "../lib/utils";
import { version } from "../../package.json";

interface HelpOptions {
  json?: boolean;
}

/**
 * Comprehensive help command with organized documentation
 */
export async function helpCommand(options: HelpOptions) {
  if (shouldOutputJson(options)) {
    await writeJsonStdout(getHelpData(), true);
    return;
  }

  const helpText = generateHelpText();

  // Check if we should use a pager
  const usePager =
    process.stdout.isTTY &&
    helpText.split("\n").length > (process.stdout.rows || 24);

  if (usePager) {
    await outputWithPager(helpText);
  } else {
    await writeStdout(helpText + "\n");
  }
}

/**
 * Structured help data for JSON output
 */
function getHelpData() {
  return {
    name: "jfp",
    version,
    description: "JeffreysPrompts CLI - A curated collection of AI prompts",
    documentation: "https://jeffreysprompts.com/help/cli",
    premium_notice:
      "Pro unlocks personal prompts and private vault features (list/search --mine/--saved/--all, save, sync, notes, collections). The CLI is free to build and use with public prompts: https://pro.jeffreysprompts.com/pricing",
    commands: {
      listing_searching: [
        { name: "list", description: "List all prompts (Pro: --mine/--saved)", options: ["--category", "--tag", "--mine", "--saved", "--offline", "--json"] },
        { name: "search <query>", description: "Search prompts (Pro: --mine/--saved/--all)", options: ["--limit", "--category", "--tag", "--mine", "--saved", "--all", "--local", "--offline", "--json"] },
        { name: "suggest <task>", description: "Suggest prompts for a task", options: ["--limit", "--category", "--tag", "--semantic", "--json"] },
      ],
      analysis: [
        { name: "impact <prompt-id>", description: "Show downstream dependencies for a prompt", options: ["--json"] },
        {
          name: "graph export",
          description: "Export prompt dependency graph (json/dot/mermaid)",
          options: ["--format <json|dot|mermaid>", "--include-meta", "--include-collections", "--json"],
        },
      ],
      viewing: [
        { name: "show <id>", description: "Show prompt details", options: ["--prompt-source", "--json", "--raw"] },
        { name: "categories", description: "List all categories with counts", options: ["--json"] },
        { name: "tags", description: "List all tags with counts", options: ["--json"] },
      ],
      copying_exporting: [
        { name: "copy <id>", description: "Copy prompt to clipboard", options: ["--prompt-source", "--fill", "--json"] },
        { name: "render <id>", description: "Render prompt with variables; --raw prints prepared text for piping", options: ["--prompt-source", "--fill", "--context", "--stdin", "--max-context", "--raw", "--json"] },
        { name: "export [...ids]", description: "Export prompts, bundles, or workflows as markdown", options: ["--prompt-source", "--format", "--output-dir", "--all", "--bundle", "--workflow", "--inputs", "--fill", "--stdout", "--json"] },
      ],
      bundles: [
        { name: "bundles", description: "List available bundles", options: ["--json"] },
        { name: "bundle <id>", description: "Show bundle details", options: ["--json"] },
      ],
      workflows: [
        { name: "workflows", description: "List available prompt workflows", options: ["--json"] },
        { name: "workflow <id>", description: "Show ordered steps, prompt content, and handoff notes", options: ["--inputs", "--fill", "--json"] },
      ],
      registry: [
        { name: "status", description: "Show cache status", options: ["--json"] },
        { name: "refresh", description: "Force cache refresh", options: ["--json"] },
      ],
      premium: [
        { name: "login", description: "Sign in to JeffreysPrompts Premium", options: ["--json"] },
        { name: "logout", description: "Sign out from JeffreysPrompts Premium", options: ["--revoke", "--json"] },
        { name: "whoami", description: "Show current logged-in user", options: ["--verify", "--json"] },
        { name: "save <prompt-id>", description: "Save or update a bookmark", options: ["--labels", "--clear-labels", "--rating", "--json"] },
        { name: "unsave <prompt-id>", description: "Remove a bookmark", options: ["--json"] },
        { name: "sync", description: "Sync premium library for offline access", options: ["--force", "--status", "--json"] },
        { name: "notes <prompt-id>", description: "Manage personal notes on prompts", options: ["--add", "--delete", "--json"] },
        { name: "collections", description: "Manage prompt collections", options: ["--add", "--export", "--format", "--stdout", "--json"] },
        { name: "packs", description: "Manage premium packs (list/install/update/changelog)", options: ["--installed", "--tool", "--json"] },
        { name: "recommend [id]", description: "Personalized recommendations (Premium)", options: ["--limit", "--prefer-tags", "--prefer-categories", "--exclude-tags", "--exclude-categories", "--json"] },
        { name: "cost [prompt-id]", description: "Estimate prepared prompt tokens and cost (Premium)", options: ["--prompt-source", "--fill", "--context", "--stdin", "--max-context", "--VAR=value", "--model", "--input-tokens", "--output-tokens", "--price-in", "--price-out", "--list-models", "--alerts", "--alerts-limit", "--json"] },
        { name: "tags suggest <prompt-id>", description: "Suggest tags/categories (Pro)", options: ["--limit", "--similar", "--threshold", "--json"] },
        { name: "dedupe scan", description: "Scan for duplicate prompts (Pro)", options: ["--min-score", "--limit", "--json"] },
      ],
      utilities: [
        { name: "serve", description: "Serve prompt templates and ordered workflow resources over MCP", options: ["--config"] },
        { name: "open <id>", description: "Open prompt in browser", options: [] },
        { name: "doctor", description: "Check environment for issues", options: ["--json"] },
        { name: "about", description: "About this tool", options: ["--json"] },
        { name: "completion", description: "Generate shell completion script", options: ["--shell"] },
        { name: "update-cli", description: "Update CLI to latest version", options: ["--check", "--force", "--json"] },
        { name: "i / interactive", description: "Interactive fzf-style picker", options: [] },
      ],
    },
    examples: [
      { command: "jfp list --category ideation", description: "List all ideation prompts" },
      { command: "jfp search 'readme documentation'", description: "Search for documentation prompts" },
      { command: "jfp search 'improve' --category ideation --tag brainstorming,improvement", description: "Match a category and any listed tag before limiting results" },
      { command: "jfp show idea-wizard --raw > prompt.txt", description: "Write only prompt text; errors go to stderr" },
      { command: "jfp show idea-wizard --prompt-source registry", description: "Open the published prompt even when a local scratchpad shadows its ID" },
      { command: "jfp show <account-prompt-id> --prompt-source cache", description: "Open the current account's complete synced copy without network access" },
      { command: "printf 'readme documentation\\n' | jfp", description: "Search a piped UTF-8 query (16 KiB maximum; 30-second deadline)" },
      { command: "jfp render my-prompt --TARGET=app --raw > prepared.txt", description: "Pipe rendered text; explicit --json takes precedence over --raw" },
      { command: "jfp export idea-wizard --format md", description: "Export a prompt as markdown" },
      { command: "jfp workflows --json", description: "Discover ordered prompt workflows" },
      { command: "jfp workflow new-feature --json", description: "Read every step and prompt in a workflow" },
      { command: "jfp export --workflow new-feature --stdout", description: "Print a complete workflow as markdown" },
      { command: "jfp completion --shell zsh", description: "Generate zsh completion script" },
      { command: "jfp render my-prompt --VAR=value", description: "Render prompt with variable substitution" },
      { command: "jfp list --json | jq -r '.prompts[].id'", description: "Get all prompt IDs with jq" },
      { command: "jfp suggest 'write a readme' --json", description: "Get prompt suggestions in JSON" },
      { command: "jfp recommend --json", description: "Get personalized recommendations in JSON" },
      { command: "jfp recommend --prefer-tags automation,workflow --json", description: "Prefer specific tags" },
      { command: "jfp cost idea-wizard --model gpt-4o-mini --json", description: "Estimate cost for a prompt (Pro)" },
      { command: "jfp cost --list-models", description: "List supported pricing models" },
      { command: "jfp cost --alerts --alerts-limit 10", description: "Show recent budget alerts (local)" },
      { command: "jfp impact idea-wizard --json", description: "Show dependencies for a prompt" },
      { command: "jfp graph export --json", description: "Export dependency graph as JSON" },
      { command: "jfp graph export --format dot > graph.dot", description: "Export dependency graph as DOT" },
      { command: "jfp graph export --include-meta --json", description: "Include category/tag nodes in the graph" },
      { command: "jfp tags suggest idea-wizard --limit 6 --json", description: "Suggest tags/categories (Pro)" },
      { command: "jfp dedupe scan --min-score 0.9 --json", description: "Scan for duplicates (Pro)" },
    ],
  };
}

/**
 * Generate formatted help text for terminal output
 */
function generateHelpText(): string {
  const sections: string[] = [];

  // Header
  sections.push(chalk.bold.cyan(`
JeffreysPrompts CLI v${version}
`) + chalk.dim("A curated collection of prompts for AI assistants\n"));

  // Usage
  sections.push(chalk.bold.white("USAGE"));
  sections.push(`  ${chalk.cyan("jfp")} <command> [options]\n`);

  // Commands section
  sections.push(chalk.bold.white("COMMANDS\n"));

  // Listing & Searching
  sections.push(chalk.yellow("  Listing & Searching"));
  sections.push(formatCommand("list", "List all prompts"));
  sections.push(formatCommand("search <query>", "Search prompts by query"));
  sections.push(formatCommand("suggest <task>", "Suggest prompts for a task"));
  sections.push(chalk.dim("    Filters: --category <category> --tag <tag,tag> (category AND any listed tag)"));
  sections.push(chalk.dim("    --offline reads the local catalog. Add a personal scope to use that account’s complete sync."));
  sections.push(chalk.dim("    Pro-only flags: list --mine/--saved, search --mine/--saved/--all"));
  sections.push(chalk.dim("    Discovery returns promptSource for show/render/copy/export --prompt-source <source>."));
  sections.push(chalk.dim("    Sources: local (catalog + scratchpad), registry (published), cache (account sync), user, premium."));
  sections.push("");

  // Analysis
  sections.push(chalk.yellow("  Analysis"));
  sections.push(formatCommand("impact <prompt-id>", "Show downstream dependencies"));
  sections.push(formatCommand("graph export", "Export dependency graph (json/dot/mermaid)"));
  sections.push(chalk.dim("    Graph flags: --include-meta, --include-collections"));
  sections.push("");

  // Viewing
  sections.push(chalk.yellow("  Viewing"));
  sections.push(formatCommand("show <id>", "Show prompt details"));
  sections.push(formatCommand("categories", "List all categories with counts"));
  sections.push(formatCommand("tags", "List all tags with counts"));
  sections.push("");

  // Copying & Exporting
  sections.push(chalk.yellow("  Copying & Exporting"));
  sections.push(formatCommand("copy <id>", "Copy prompt to clipboard"));
  sections.push(formatCommand("render <id>", "Render prompt with variables"));
  sections.push(formatCommand("export [...ids]", "Export as markdown"));
  sections.push(chalk.dim("    Export a collection: --bundle <id> or --workflow <id>"));
  sections.push(chalk.dim("    Prepare inputs: --inputs <json> or --fill. Prompt/bundle steps use prompt IDs."));
  sections.push("");

  // Bundles
  sections.push(chalk.yellow("  Bundles"));
  sections.push(formatCommand("bundles", "List available bundles"));
  sections.push(formatCommand("bundle <id>", "Show bundle details"));
  sections.push("");

  sections.push(chalk.yellow("  Workflows"));
  sections.push(formatCommand("workflows", "List ordered prompt workflows"));
  sections.push(formatCommand("workflow <id>", "Show full steps and handoff notes"));
  sections.push("");

  // Registry
  sections.push(chalk.yellow("  Registry"));
  sections.push(formatCommand("status", "Show cache status"));
  sections.push(formatCommand("refresh", "Force cache refresh"));
  sections.push("");

  // Premium
  sections.push(chalk.yellow("  Premium"));
  sections.push(
    chalk.dim(
      "    Pro unlocks private vault features (list/search personal prompts, save, sync, notes, collections)."
    )
  );
  sections.push(chalk.dim("    Upgrade at https://pro.jeffreysprompts.com/pricing"));
  sections.push(formatCommand("login", "Sign in to JeffreysPrompts Premium"));
  sections.push(formatCommand("logout", "Sign out from JeffreysPrompts Premium"));
  sections.push(formatCommand("whoami", "Show current logged-in user"));
  sections.push(formatCommand("save <id>", "Save or update a bookmark [--labels <list>|--clear-labels] [--rating <0–5|none>]"));
  sections.push(formatCommand("unsave <id>", "Remove a bookmark"));
  sections.push(formatCommand("sync", "Sync premium library for offline access"));
  sections.push(formatCommand("notes <id>", "Manage personal notes on prompts"));
  sections.push(formatCommand("collections", "Manage prompt collections"));
  sections.push(formatCommand("packs", "Manage premium packs"));
  sections.push(formatCommand("recommend [id]", "Personalized recommendations"));
  sections.push(formatCommand("cost [id]", "Estimate tokens and cost"));
  sections.push(formatCommand("tags suggest <id>", "Suggest tags/categories/descriptions"));
  sections.push(formatCommand("dedupe scan", "Scan for duplicate prompts"));
  sections.push("");

  // Utilities
  sections.push(chalk.yellow("  Utilities"));
  sections.push(formatCommand("open <id>", "Open prompt in browser"));
  sections.push(formatCommand("serve [--config]", "Start the MCP server or print client configuration"));
  sections.push(formatCommand("doctor", "Check environment for issues"));
  sections.push(formatCommand("about", "About this tool"));
  sections.push(formatCommand("completion", "Generate shell completion script"));
  sections.push(formatCommand("update-cli", "Update CLI to latest version"));
  sections.push(formatCommand("i, interactive", "Interactive fzf-style picker"));
  sections.push("");

  // Examples
  sections.push(chalk.bold.white("EXAMPLES\n"));
  sections.push(formatExample("jfp list --category ideation --json", "List ideation prompts as JSON"));
  sections.push(formatExample("jfp search 'readme' --limit 5", "Search with limit"));
  sections.push(formatExample("jfp export idea-wizard --format md", "Export a prompt as markdown"));
  sections.push(formatExample("jfp export --workflow new-feature --stdout", "Export an ordered workflow with handoff notes"));
  sections.push(formatExample("jfp completion --shell zsh", "Generate zsh completion script"));
  sections.push(formatExample("jfp render my-prompt --VAR=value --raw > prepared.txt", "Write rendered prompt text"));
  sections.push(formatExample("printf 'readme documentation\\n' | jfp", "Search a piped query"));
  sections.push(formatExample("jfp tags suggest idea-wizard --limit 6 --json", "Suggest tags/categories (Pro)"));
  sections.push(formatExample("jfp dedupe scan --min-score 0.9 --json", "Scan for duplicates (Pro)"));
  sections.push(formatExample("jfp copy idea-wizard --fill", "Copy with interactive variable fill"));
  sections.push(formatExample("jfp list --json | jq -r '.prompts[].id'", "Pipe JSON to jq"));
  sections.push(formatExample("jfp recommend --json", "Get personalized recommendations"));
  sections.push(formatExample("jfp recommend --prefer-tags automation,workflow --json", "Prefer specific tags"));
  sections.push(formatExample("jfp cost idea-wizard --model gpt-4o-mini --json", "Estimate cost for a prompt (Pro)"));
  sections.push(formatExample("jfp cost --list-models", "List supported pricing models"));
  sections.push(formatExample("jfp cost --alerts --alerts-limit 10", "Show recent budget alerts (local)"));
  sections.push(formatExample("jfp impact idea-wizard --json", "Inspect downstream dependencies"));
  sections.push(formatExample("jfp graph export --json", "Export dependency graph"));
  sections.push(formatExample("jfp graph export --format dot > graph.dot", "Export dependency graph as DOT"));
  sections.push(formatExample("jfp packs --installed", "List installed premium packs"));
  sections.push(formatExample("jfp packs update starter-kit", "Update a premium pack"));
  sections.push(formatExample("jfp packs changelog starter-kit", "View a pack changelog"));
  sections.push("");

  // Global options
  sections.push(chalk.bold.white("GLOBAL OPTIONS\n"));
  sections.push(`  ${chalk.cyan("--json")}      Output as JSON (auto-enabled when not a TTY)`);
  sections.push(`  ${chalk.cyan("--help")}      Show command help`);
  sections.push(`  ${chalk.cyan("--version")}   Show version`);
  sections.push("");

  // Documentation
  sections.push(chalk.bold.white("DOCUMENTATION\n"));
  sections.push(`  ${chalk.underline("https://jeffreysprompts.com/help/cli")}`);
  sections.push(`  ${chalk.underline("https://github.com/Dicklesworthstone/jeffreysprompts.com")}`);
  sections.push("");

  // Agent tips
  sections.push(chalk.bold.white("AGENT INTEGRATION\n"));
  sections.push(chalk.dim("  jfp is designed for AI agent use. Key features:"));
  sections.push(chalk.dim("  • Read bundle://getting-started in an MCP client for the complete curated prompt collection"));
  sections.push(chalk.dim("  • Read workflow://new-feature in an MCP client for the ordered prompts and handoff notes"));
  sections.push(chalk.dim("  • Auto-JSON when stdout is not a TTY (piping)"));
  sections.push(chalk.dim("  • show/render --raw writes only prompt text; errors go to stderr. Explicit --json takes precedence."));
  sections.push(chalk.dim("  • Bare jfp searches piped UTF-8 input (16 KiB, 30-second deadline); empty stdin shows help."));
  sections.push(chalk.dim("  • Consistent error payloads: { error: \"type\" }"));
  sections.push(chalk.dim("  • Use 'jfp suggest <task>' to find relevant prompts"));
  sections.push("");

  return sections.join("\n");
}

/**
 * Format a command for display
 */
function formatCommand(name: string, description: string): string {
  const paddedName = name.padEnd(24);
  return `    ${chalk.cyan(paddedName)} ${chalk.dim(description)}`;
}

/**
 * Format an example for display
 */
function formatExample(command: string, description: string): string {
  return `  ${chalk.green("$")} ${chalk.white(command)}\n    ${chalk.dim(description)}\n`;
}

/**
 * Output text using a pager (less) if available
 */
async function outputWithPager(text: string): Promise<void> {
  try {
    // Try to spawn less with ANSI color support
    const proc = Bun.spawn(["less", "-R"], {
      stdin: "pipe",
      stdout: "inherit",
      stderr: "inherit",
    });

    if (proc.stdin && typeof proc.stdin !== "number") {
      const encoder = new TextEncoder();
      const data = encoder.encode(text);
      await proc.stdin.write(data);
      await proc.stdin.end();
    }

    // Wait for pager to complete (user quits with 'q')
    await proc.exited;
  } catch {
    // Fallback to direct output if less is not available
    console.log(text);
  }
}
