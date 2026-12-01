import { select, search, Separator } from "@inquirer/prompts";
import { type Prompt } from "@jeffreysprompts/core/prompts";
import { searchPrompts, buildScorerIndex } from "@jeffreysprompts/core/search";
import { generatePromptMarkdown } from "@jeffreysprompts/core/export";
import {
  extractVariables,
  formatVariableName,
  getDynamicDefaults,
  renderPrompt,
  validatePromptVariables,
} from "@jeffreysprompts/core/template";
import chalk from "chalk";
import boxen from "boxen";
import { atomicWriteFileSync } from "../lib/utils";
import { loadRegistry } from "../lib/registry-loader";
import { copyToClipboard } from "../lib/clipboard";
import { promptForVariable, resolveCliTemplate } from "../lib/variables";

interface InteractiveOptions {
  // No options yet, placeholder for future
}

function displayPrompt(prompt: Prompt): void {
  console.log(
    boxen(
      `${chalk.bold.cyan(prompt.title)}\n` +
        `${chalk.dim(prompt.description)}\n\n` +
        `${chalk.green("Category:")} ${prompt.category}\n` +
        `${chalk.green("Tags:")} ${prompt.tags.join(", ")}\n` +
        `${chalk.green("Author:")} ${prompt.author}\n` +
        `${chalk.dim("—".repeat(40))}\n\n` +
        prompt.content,
      {
        padding: 1,
        borderStyle: "round",
        borderColor: "cyan",
      }
    )
  );
}

async function exportToMd(prompt: Prompt): Promise<void> {
  const md = generatePromptMarkdown(prompt);
  const filename = `${prompt.id}.md`;
  atomicWriteFileSync(filename, md);
  console.log(chalk.green(`✓ Exported to ${chalk.bold(filename)}`));
}

function wasCancelled(error: unknown): boolean {
  return error instanceof Error && (
    error.name === "ExitPromptError" || error.message.includes("User force closed")
  );
}

async function preparePrompt(
  prompt: Prompt,
  inputs: Record<string, string>,
  editAll: boolean
): Promise<Prompt | null> {
  let toFill = prompt.variables ?? [];
  if (!editAll) {
    const template = resolveCliTemplate(prompt, inputs);
    const validation = validatePromptVariables(template.prompt, template.variables);
    const invalid = new Set(validation.invalid.map((issue) => issue.name));
    toFill = toFill.filter((variable) =>
      validation.missing.includes(variable.name)
      || invalid.has(variable.name)
      || (!Object.hasOwn(inputs, variable.name) && (
        template.variables[variable.name] === undefined || template.variables[variable.name] === ""
      ))
    );
  }

  const dynamicDefaults = getDynamicDefaults(process.cwd());
  for (const variable of toFill) {
    const dynamicDefault = Object.hasOwn(dynamicDefaults, variable.name)
      ? dynamicDefaults[variable.name] : undefined;
    const currentValue = inputs[variable.name] ?? variable.default ?? dynamicDefault;
    inputs[variable.name] = await promptForVariable(variable, currentValue, { readFileContents: false });
  }

  const template = resolveCliTemplate(prompt, inputs);
  const { missing, invalid } = validatePromptVariables(template.prompt, template.variables);
  if (missing.length || invalid.length) {
    const messages = [
      ...(missing.length ? ["Enter a value for " + missing.join(", ") + "."] : []),
      ...invalid.map((issue) => issue.message),
    ];
    console.error(chalk.red(messages.join("\n")));
    return null;
  }
  return { ...prompt, content: renderPrompt(template.prompt, template.variables) };
}

async function promptAction(source: Prompt): Promise<"back" | "exit"> {
  const defined = source.variables ?? [];
  const definedNames = new Set(defined.map((variable) => variable.name));
  const inferred = extractVariables(source.content)
    .filter((name) => !definedNames.has(name))
    .map((name) => ({ name, label: formatVariableName(name), type: "text" as const }));
  const prompt: Prompt = { ...source, variables: [...defined, ...inferred] };

  // Keep editable values for this selection. File variables remain paths until
  // each action compiles the prompt through the shared bounded file reader.
  const inputs: Record<string, string> = Object.create(null);

  while (true) {
    const action = await select({
      message: chalk.cyan(prompt.title) + " - Choose an action:",
      choices: [
        { name: "📋 Copy to clipboard", value: "copy" },
        { name: "👁️  View full prompt", value: "view" },
        { name: "📄 Export as markdown", value: "export-md" },
        ...(prompt.variables?.length
          ? [{ name: "⚙ Customize variables", value: "customize" }]
          : []),
        new Separator(),
        { name: "← Back to search", value: "back" },
        { name: "✕ Exit", value: "exit" },
      ],
    });

    if (action === "back" || action === "exit") return action;

    try {
      const prepared = await preparePrompt(prompt, inputs, action === "customize");
      if (!prepared) continue;

      switch (action) {
        case "copy": {
          const copied = await copyToClipboard(prepared.content);
          if (copied) {
            console.log(chalk.green("✓ Copied to clipboard"));
          } else {
            console.log(chalk.yellow("Could not copy to clipboard. Content:"));
            console.log(prepared.content);
          }
          break;
        }
        case "view":
        case "customize":
          displayPrompt(prepared);
          break;
        case "export-md":
          await exportToMd(prepared);
          break;
      }
    } catch (error) {
      if (wasCancelled(error)) throw error;
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    }
  }
}

export async function interactiveCommand(_options: InteractiveOptions): Promise<void> {
  // Load registry dynamically (SWR pattern)
  const registry = await loadRegistry();
  const dynamicPrompts = registry.prompts;
  
  // Build lookup map and search index
  const promptsMap = new Map(dynamicPrompts.map((p) => [p.id, p]));
  const searchIndex = buildScorerIndex(dynamicPrompts);

  console.log(chalk.bold.cyan("\n🎯 JeffreysPrompts Interactive Mode"));
  console.log(chalk.dim("Type to search, use arrow keys to select, Enter to choose\n"));

  while (true) {
    try {
      // Search/select a prompt
      const selectedId = await search<string>({
        message: "Search prompts:",
        source: async (input) => {
          if (!input || input.trim().length === 0) {
            // Show all prompts when no input
            return dynamicPrompts.slice(0, 20).map((p) => ({
              name: `${p.title} ${chalk.dim(`[${p.category}]`)}`,
              value: p.id,
              description: p.description,
            }));
          }

          const results = searchPrompts(input.trim(), {
            limit: 15,
            scorerIndex: searchIndex,
            promptsMap: promptsMap
          });
          
          return results.map(({ prompt: p, score }) => ({
            name: `${p.title} ${chalk.dim(`[${p.category}]`)} ${chalk.dim(`(${score.toFixed(1)})`)}`,
            value: p.id,
            description: p.description,
          }));
        },
      });

      const prompt = promptsMap.get(selectedId);
      if (!prompt) {
        console.log(chalk.red("Prompt not found"));
        continue;
      }

      const result = await promptAction(prompt);
      if (result === "exit") {
        console.log(chalk.dim("\nGoodbye! 👋\n"));
        break;
      }
      // "back" continues the loop to search again
    } catch (err) {
      // Handle Ctrl+C or other interrupts
      if (wasCancelled(err)) {
        console.log(chalk.dim("\n\nGoodbye! 👋\n"));
        break;
      }
      throw err;
    }
  }
}
