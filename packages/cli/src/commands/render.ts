import { existsSync, openSync, readSync, closeSync, statSync } from "fs";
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
  truncateUtf8,
} from "../lib/variables";
import { resolvePromptById } from "../lib/prompt-resolution";

interface RenderOptions {
  promptSource?: string;
  raw?: boolean;
  context?: string;
  stdin?: boolean;
  maxContext?: string;
  fill?: boolean;
  json?: boolean;
}

// Default max context size (200KB)
const DEFAULT_MAX_CONTEXT = 204800;

export async function renderCommand(id: string, options: RenderOptions) {
  const resolved = await resolvePromptById(id, { promptSource: options.promptSource });
  const prompt = resolved.prompt
    ? { ...resolved.prompt, variables: getPromptVariables(resolved.prompt) }
    : undefined;

  if (!prompt) {
    if (shouldOutputJson(options)) {
      await writeJsonStdout({
        error: resolved.error ?? "not_found",
        message: resolved.message ?? `Prompt not found: ${id}`,
      });
    } else {
      console.error(chalk.red(resolved.message ?? `Prompt not found: ${id}`));
    }
    process.exit(1);
    return;
  }

  let template: ReturnType<typeof resolveCliTemplate>;
  try {
    template = resolveCliTemplate(prompt);
  } catch (err) {
    if (shouldOutputJson(options)) {
      await writeJsonStdout({ error: "variable_error", message: (err as Error).message });
    } else {
      console.error(chalk.red((err as Error).message));
    }
    process.exit(1);
  }
  const { prompt: promptData, variables } = template;

  // Interactive fill mode: prompt for missing variables
  if (options.fill && promptData.variables?.length) {
    const contentVars = extractVariables(promptData.content);
    const promptVars = prompt.variables!.filter((v) => contentVars.includes(v.name));

    for (const varDef of promptVars) {
      if (variables[varDef.name] === undefined || variables[varDef.name] === "") {
        if (!process.stdin.isTTY) {
          const message = "Interactive variable entry requires a terminal. Provide --VAR=value flags instead.";
          if (shouldOutputJson(options)) {
            await writeJsonStdout({ error: "interactive_required", message });
          } else {
            console.error(chalk.red(message));
          }
          process.exit(2);
        }
        try {
          const value = await promptForVariable(varDef, variables[varDef.name],
            options.raw === true && options.json !== true ? { output: process.stderr } : undefined);
          variables[varDef.name] = value;
        } catch (err) {
          // User cancelled (Ctrl+C)
          if (shouldOutputJson(options)) {
            await writeJsonStdout({ error: "cancelled", message: "User cancelled input" });
          } else {
            console.error(chalk.yellow("\nCancelled."));
          }
          process.exit(130);
        }
      }
    }
  }

  // Check for missing required variables
  const { missing, invalid } = validatePromptVariables(promptData, variables);
  if (missing.length > 0) {
    if (shouldOutputJson(options)) {
      await writeJsonStdout({
        error: "missing_variables",
        message: `Missing required variables: ${missing.join(", ")}`,
        missing,
        hint: options.fill
          ? "Required variables cannot be empty"
          : "Use --fill to prompt interactively or provide --VAR=value flags",
      });
    } else {
      console.error(chalk.red(`Missing required variables: ${missing.join(", ")}`));
      if (!options.fill) {
        console.error(chalk.dim("Use --fill to prompt interactively or provide --VAR=value flags"));
      }
    }
    process.exit(1);
  }
  if (invalid.length > 0) {
    const message = invalid.map((issue) => issue.message).join("; ");
    if (shouldOutputJson(options)) {
      await writeJsonStdout({ error: "invalid_variables", message, invalid });
    } else {
      console.error(chalk.red(message));
    }
    process.exit(2);
  }

  // Handle context
  let contextBytes: Uint8Array = new Uint8Array();
  const parsedMax = Number(options.maxContext ?? DEFAULT_MAX_CONTEXT);
  const MAX_CONTEXT_CAP = 10_000_000;
  if (!Number.isSafeInteger(parsedMax) || parsedMax < 0 || parsedMax > MAX_CONTEXT_CAP) {
    const message = `--max-context must be an integer between 0 and ${MAX_CONTEXT_CAP} bytes`;
    if (shouldOutputJson(options)) {
      await writeJsonStdout({ error: "invalid_max_context", message });
    } else {
      console.error(chalk.red(message));
    }
    process.exit(2);
  }
  if (options.stdin && options.context) {
    const message = "Use either --stdin or --context, not both.";
    if (shouldOutputJson(options)) {
      await writeJsonStdout({ error: "invalid_context", message });
    } else {
      console.error(chalk.red(message));
    }
    process.exit(2);
  }
  const maxContext = parsedMax;
  let contextSource = "";

  if (options.stdin) {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const STDIN_TIMEOUT_MS = 30000; // 30 second timeout for stdin
    // Allow slightly more than maxContext to detect truncation, but cap memory usage
    const readLimit = maxContext + 1;

    // Create a timeout promise that rejects if stdin takes too long
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error("stdin_timeout")), STDIN_TIMEOUT_MS);
    });

    // Read stdin with timeout protection and size limit
    const readStdin = async () => {
      for await (const chunk of process.stdin) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const bounded = bytes.subarray(0, readLimit - totalBytes);
        chunks.push(bounded);
        totalBytes += bounded.length;
        // Early termination once we have enough data (prevents memory exhaustion)
        if (totalBytes >= readLimit) {
          break;
        }
      }
    };

    try {
      await Promise.race([readStdin(), timeoutPromise]);
    } catch (err) {
      if (err instanceof Error && err.message === "stdin_timeout") {
        if (shouldOutputJson(options)) {
          await writeJsonStdout({ error: "stdin_timeout", message: "Timed out waiting for stdin input (30s)" });
        } else {
          console.error(chalk.red("Timed out waiting for stdin input (30s). Did you mean to pipe content?"));
        }
        process.exit(1);
      }
      throw err;
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
    contextBytes = Buffer.concat(chunks, totalBytes);
    contextSource = "stdin";
  } else if (options.context) {
    if (!existsSync(options.context)) {
      if (shouldOutputJson(options)) {
        await writeJsonStdout({ error: "file_not_found", message: `Context file not found: ${options.context}` });
      } else {
        console.error(chalk.red(`Context file not found: ${options.context}`));
      }
      process.exit(1);
    }
    
    // Read file carefully to avoid memory exhaustion
    try {
      if (!statSync(options.context).isFile()) {
        throw new Error("Context path is not a regular file");
      }
      const fd = openSync(options.context, "r");
      try {
        // Read up to maxContext + 1 to detect truncation without relying on statSync size (which can be 0 for special files)
        const buffer = Buffer.alloc(maxContext + 1);
        const bytesRead = readSync(fd, buffer, 0, maxContext + 1, null);
        contextBytes = buffer.subarray(0, bytesRead);
        contextSource = options.context;
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if (shouldOutputJson(options)) {
        await writeJsonStdout({ error: "read_error", message: `Failed to read context file: ${(err as Error).message}` });
      } else {
        console.error(chalk.red(`Failed to read context file: ${(err as Error).message}`));
      }
      process.exit(1);
    }
  }

  const { text: context, bytes, truncated } = truncateUtf8(contextBytes, maxContext);

  // Render the prompt with variables
  let rendered = renderPrompt(promptData, variables);

  // Append context if provided
  if (context || truncated) {
    rendered += "\n\n---\n\n## Context\n\n" + context;
    if (truncated) {
      const note = contextSource === "stdin"
        ? `[Context truncated to ${maxContext} bytes]`
        : `[Context from ${contextSource} truncated to ${maxContext} bytes]`;
      rendered += `\n\n${note}`;
    }
  }

  const accessFailure = await resolved.checkAccess?.();
  if (accessFailure) {
    if (shouldOutputJson(options)) await writeJsonStdout(accessFailure);
    else console.error(chalk.red(accessFailure.message));
    process.exit(1);
  }

  // Output
  if (shouldOutputJson(options)) {
    await writeJsonStdout({
      id: promptData.id,
      title: promptData.title,
      rendered,
      variables: Object.keys(variables).length > 0 ? variables : undefined,
      context: context || truncated ? { source: contextSource, truncated, characters: context.length, bytes } : undefined,
    }, true);
  } else {
    await writeStdout(rendered + "\n");
  }
}
