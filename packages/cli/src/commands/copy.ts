import {
  renderPrompt,
  validatePromptVariables,
  extractVariables,
  getPromptVariables,
} from "@jeffreysprompts/core/template";
import chalk from "chalk";
import { shouldOutputJson, writeJsonStdout, writeStdout } from "../lib/utils";
import {
  promptForVariable,
  resolveCliTemplate,
} from "../lib/variables";
import { copyToClipboard } from "../lib/clipboard";
import { resolvePromptById } from "../lib/prompt-resolution";

interface CopyOptions {
  promptSource?: string;
  fill?: boolean;
  json?: boolean;
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): Promise<void> {
  return writeJsonStdout({ error: true, code, message, ...extra });
}

export async function copyCommand(id: string, options: CopyOptions) {
  const resolved = await resolvePromptById(id, { promptSource: options.promptSource });
  if (!resolved.prompt) {
    if (shouldOutputJson(options)) {
      await writeJsonError(resolved.error ?? "not_found", resolved.message ?? `Prompt not found: ${id}`);
    } else {
      console.error(chalk.red(resolved.message ?? `Prompt not found: ${id}`));
    }
    process.exit(1);
    return;
  }

  const source = { ...resolved.prompt, variables: getPromptVariables(resolved.prompt) };
  let template: ReturnType<typeof resolveCliTemplate>;
  try {
    template = resolveCliTemplate(source);
  } catch (err) {
    if (shouldOutputJson(options)) {
      await writeJsonError("variable_error", (err as Error).message);
    } else {
      console.error(chalk.red((err as Error).message));
    }
    process.exit(1);
  }
  const { prompt, variables } = template;

  // Interactive fill mode: prompt for missing variables
  if (options.fill && prompt.variables?.length) {
    const contentVars = extractVariables(prompt.content);
    const promptVars = source.variables.filter((v) => contentVars.includes(v.name));

    for (const varDef of promptVars) {
      if (variables[varDef.name] === undefined || variables[varDef.name] === "") {
        if (!process.stdin.isTTY) {
          const message = "Interactive variable entry requires a terminal. Provide --VAR=value flags instead.";
          if (shouldOutputJson(options)) {
            await writeJsonError("interactive_required", message);
          } else {
            console.error(chalk.red(message));
          }
          process.exit(2);
        }
        try {
          const value = await promptForVariable(varDef, variables[varDef.name]);
          variables[varDef.name] = value;
        } catch {
          if (shouldOutputJson(options)) {
            await writeJsonError("cancelled", "User cancelled input");
          } else {
            console.error(chalk.yellow("\nCancelled."));
          }
          process.exit(130);
        }
      }
    }
  }

  // Check for missing required variables
  const { missing, invalid } = validatePromptVariables(prompt, variables);
  if (missing.length > 0) {
    if (shouldOutputJson(options)) {
      await writeJsonError("missing_variables", `Missing required variables: ${missing.join(", ")}`, {
        missing,
        hint: options.fill
          ? "Required variables cannot be empty"
          : "Use --fill to prompt interactively or provide --VAR=value flags",
      });
    } else {
      console.error(chalk.red(`Missing required variables: ${missing.join(", ")}`));
      if (!options.fill) {
        console.log(chalk.dim("Use --fill to prompt interactively or provide --VAR=value flags"));
      }
    }
    process.exit(1);
  }
  if (invalid.length > 0) {
    const message = invalid.map((issue) => issue.message).join("; ");
    if (shouldOutputJson(options)) {
      await writeJsonError("invalid_variables", message, { invalid });
    } else {
      console.error(chalk.red(message));
    }
    process.exit(2);
  }

  // Render the prompt
  const rendered = renderPrompt(prompt, variables);

  const accessFailure = await resolved.checkAccess?.();
  if (accessFailure) {
    if (shouldOutputJson(options)) await writeJsonError(accessFailure.error, accessFailure.message);
    else console.error(chalk.red(accessFailure.message));
    process.exit(1);
  }

  // Copy to clipboard
  const success = await copyToClipboard(rendered);

  if (shouldOutputJson(options)) {
    if (success) {
      await writeJsonStdout({
        success: true,
        id: prompt.id,
        title: prompt.title,
        characters: rendered.length,
        message: `Copied "${prompt.title}" to clipboard`,
      });
    } else {
      await writeJsonStdout({
        success: false,
        error: "clipboard_failed",
        message: "Failed to copy to clipboard - no clipboard tool available",
        fallback: rendered,
      });
      process.exit(1);
    }
  } else {
    if (success) {
      console.log(chalk.green(`✓ Copied "${prompt.title}" to clipboard`));
      console.log(chalk.dim(`  ${rendered.length} characters`));
    } else {
      console.error(chalk.yellow("Clipboard tool not found. Outputting to stdout:"));
      await writeStdout("\n" + rendered + "\n");
    }
  }
}
