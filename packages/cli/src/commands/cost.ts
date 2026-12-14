import chalk from "chalk";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "fs";
import { join } from "path";
import {
  DEFAULT_MODEL,
  DEFAULT_PRICING_TABLE,
  estimateCost,
  estimatePromptTokens,
  estimateTokensFromText,
  listPricedModels,
  type CostEstimate,
  type PricingTable,
} from "@jeffreysprompts/core";
import type { Prompt } from "@jeffreysprompts/core/prompts";
import { extractVariables, getPromptVariables, renderPrompt, validatePromptVariables } from "@jeffreysprompts/core/template";
import { getConfigDir, loadConfig } from "../lib/config";
import { shouldOutputJson } from "../lib/utils";
import { getAccessToken, getCredentialsPath, isExpired, loadCredentials } from "../lib/credentials";
import { libraryAccountFingerprint } from "../lib/offline";
import { resolvePromptById, type ResolvedPrompt } from "../lib/prompt-resolution";
import { promptForVariable, resolveCliTemplate, truncateUtf8 } from "../lib/variables";

interface CostOptions {
  json?: boolean;
  promptSource?: string;
  fill?: boolean;
  context?: string;
  stdin?: boolean;
  maxContext?: string;
  model?: string;
  outputTokens?: string;
  inputTokens?: string;
  priceIn?: string;
  priceOut?: string;
  listModels?: boolean;
  alerts?: boolean;
  alertsLimit?: string;
}

type BudgetAlertType = "per_run" | "monthly";

interface BudgetAlert {
  type: BudgetAlertType;
  capUsd: number;
  totalCostUsd: number;
  currency: string;
  promptId: string;
  promptTitle: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  createdAt: string;
}

interface BudgetAlertLogResult {
  alerts: BudgetAlert[];
  totalCount: number;
  invalidCount: number;
  truncated: boolean;
  path: string;
}

function writeJson(payload: Record<string, unknown>): void {
  console.log(JSON.stringify(payload, null, 2));
}

function writeJsonError(code: string, message: string, extra: Record<string, unknown> = {}): void {
  writeJson({ error: true, code, message, ...extra });
}

function failCost(options: CostOptions, code: string, message: string, extra: Record<string, unknown> = {}, exitCode = 1): never {
  if (shouldOutputJson(options)) writeJsonError(code, message, extra);
  else console.error(chalk.red(message));
  process.exit(exitCode);
}

function outputModelList(options: CostOptions): void {
  const models = listPricedModels(DEFAULT_PRICING_TABLE);
  if (shouldOutputJson(options)) {
    writeJson({
      models,
      count: models.length,
      defaultModel: DEFAULT_MODEL,
    });
    return;
  }

  console.log(chalk.bold.cyan("\nSupported pricing models\n"));
  for (const model of models) {
    console.log(`  ${chalk.yellow(model)}`);
  }
  console.log();
  console.log(chalk.dim(`Default model: ${DEFAULT_MODEL}`));
  console.log(chalk.dim("Use --price-in/--price-out to override pricing for other models."));
}

function parseNumber(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function parseNonNegative(value: string | undefined, _field: string): number | null {
  const parsed = parseNumber(value);
  if (parsed === null) return null;
  if (!Number.isFinite(parsed) || parsed < 0) {
    return NaN;
  }
  return parsed;
}

async function requirePremium(options: CostOptions, env: NodeJS.ProcessEnv) {
  // An environment token cannot borrow the entitlement of a separate login.
  if (env.JFP_TOKEN) {
    failCost(options, "premium_required", "Cost estimation requires a stored Premium sign-in.", {
      hint: "Unset JFP_TOKEN and run 'jfp login' to use your Premium account.",
    });
  }
  const selectedEnv = { ...env };
  const credentialsPath = getCredentialsPath(selectedEnv);
  const initial = await loadCredentials(selectedEnv);
  if (!initial) failCost(options, "not_authenticated", "Cost estimation requires login.", { hint: "Run 'jfp login' to sign in" });
  const token = await getAccessToken(selectedEnv);
  const current = await loadCredentials(selectedEnv);
  const changed = (): never => failCost(options, "session_changed", "The signed-in session changed while preparing the estimate.", {
    hint: "Check 'jfp whoami' and retry for the current account.",
  });
  if (!current || current.user_id !== initial.user_id || (token && current.access_token !== token)) return changed();
  if (!token || isExpired(current)) {
    failCost(options, "not_authenticated", "Cost estimation requires login.", { hint: "Run 'jfp login' to sign in" });
  }
  const userId = current.user_id;
  const account = libraryAccountFingerprint(`user:${userId}`, selectedEnv);
  const requireTier = (tier: string) => {
    if (tier !== "premium") failCost(options, "premium_required", "Cost estimation requires a JeffreysPrompts Pro subscription.", {
      hint: "Visit https://pro.jeffreysprompts.com/pricing to upgrade",
    });
  };
  const check = async () => {
    const credentials = await loadCredentials(selectedEnv);
    if (env.JFP_TOKEN || getCredentialsPath(env) !== credentialsPath
      || libraryAccountFingerprint(`user:${userId}`, env) !== account
      || !credentials || credentials.user_id !== userId || credentials.access_token !== token) return changed();
    if (isExpired(credentials)) failCost(options, "session_expired", "The stored session expired while preparing the estimate.", {
      hint: "Run 'jfp login' and retry.",
    });
    requireTier(credentials.tier);
  };
  requireTier(current.tier);
  await check();
  return { env: selectedEnv, check };
}

interface Preparation {
  mode: "template" | "rendered";
  characters: number;
  variables: string[];
  context?: { source: "file" | "stdin"; characters: number; bytes: number; truncated: boolean; maxBytes: number };
}

/** Match render's bounded context and UTF-8 truncation, including its visible note. */
async function readContext(options: CostOptions): Promise<{ suffix: string; context?: Preparation["context"] }> {
  const maxBytes = Number(options.maxContext ?? 204800);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 10_000_000) {
    failCost(options, "invalid_max_context", "--max-context must be an integer between 0 and 10000000 bytes", {}, 2);
  }
  if (options.stdin && options.context) failCost(options, "invalid_context", "Use either --stdin or --context, not both.", {}, 2);
  if (!options.stdin && !options.context) return { suffix: "" };

  const readLimit = maxBytes + 1;
  let bytes: Uint8Array;
  if (options.stdin) {
    const chunks: Buffer[] = [];
    let length = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          for await (const chunk of process.stdin) {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const bounded = buffer.subarray(0, readLimit - length);
            chunks.push(bounded);
            length += bounded.length;
            if (length >= readLimit) break;
          }
        })(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error("stdin_timeout")), 30_000);
        }),
      ]);
    } catch (error) {
      if (error instanceof Error && error.message === "stdin_timeout") {
        failCost(options, "stdin_timeout", "Timed out waiting for stdin input (30s)");
      }
      failCost(options, "read_error", "Failed to read context from stdin.");
    } finally {
      if (timeout) clearTimeout(timeout);
    }
    bytes = Buffer.concat(chunks, length);
  } else {
    const path = options.context!;
    if (!existsSync(path)) failCost(options, "file_not_found", `Context file not found: ${path}`);
    let descriptor: number | undefined;
    try {
      descriptor = openSync(path, "r");
      if (!fstatSync(descriptor).isFile()) throw new Error("Context path is not a regular file");
      const buffer = Buffer.alloc(readLimit);
      let length = 0;
      while (length < readLimit) {
        const count = readSync(descriptor, buffer, length, readLimit - length, null);
        if (count === 0) break;
        length += count;
      }
      bytes = buffer.subarray(0, length);
    } catch (error) {
      failCost(options, "read_error", `Failed to read context file: ${(error as Error).message}`);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
  }
  const context = truncateUtf8(bytes, maxBytes);
  let suffix = "";
  if (context.text || context.truncated) {
    suffix = "\n\n---\n\n## Context\n\n" + context.text;
    if (context.truncated) suffix += options.stdin
      ? `\n\n[Context truncated to ${maxBytes} bytes]`
      : `\n\n[Context from ${options.context} truncated to ${maxBytes} bytes]`;
  }
  return {
    suffix,
    context: { source: options.stdin ? "stdin" : "file", characters: context.text.length,
      bytes: context.bytes, truncated: context.truncated, maxBytes },
  };
}

async function preparePrompt(prompt: Prompt, options: CostOptions): Promise<{ content: string; preparation: Preparation }> {
  const source = { ...prompt, variables: getPromptVariables(prompt) };
  const names = extractVariables(source.content);
  let template: ReturnType<typeof resolveCliTemplate>;
  try {
    template = resolveCliTemplate(source);
  } catch (error) {
    failCost(options, "variable_error", (error as Error).message);
  }
  const { prompt: prepared, variables } = template;
  if (options.fill) {
    for (const variable of source.variables.filter(variable => names.includes(variable.name))) {
      if (variables[variable.name] !== undefined && variables[variable.name] !== "") continue;
      if (!process.stdin.isTTY) failCost(options, "interactive_required",
        "Interactive variable entry requires a terminal. Provide --VAR=value flags instead.", {}, 2);
      try {
        variables[variable.name] = await promptForVariable(variable, variables[variable.name], { output: process.stderr });
      } catch (error) {
        const cancelled = error instanceof Error && (error.name === "ExitPromptError" || error.message.includes("User force closed"));
        failCost(options, cancelled ? "cancelled" : "variable_error", cancelled ? "Cost input cancelled." : (error as Error).message, {}, cancelled ? 130 : 1);
      }
    }
  }
  const validation = validatePromptVariables(prepared, variables);
  // A raw renderer may retain optional placeholders. A prepared estimate must
  // not silently charge for the placeholder instead of its eventual value.
  const missing = [...new Set([...validation.missing, ...names.filter(name => variables[name] === undefined)])];
  if (missing.length) failCost(options, "missing_variables", `Missing prompt variables: ${missing.join(", ")}`, {
    missing, hint: "Use --fill or provide --VAR=value flags. Optional inputs can be explicitly empty.",
  });
  if (validation.invalid.length) failCost(options, "invalid_variables", validation.invalid.map(issue => issue.message).join("; "), {
    invalid: validation.invalid,
  }, 2);
  const { suffix, context } = await readContext(options);
  const content = renderPrompt(prepared, variables) + suffix;
  return { content, preparation: {
    mode: names.length || options.fill || options.context !== undefined || options.stdin ? "rendered" : "template",
    characters: content.length, variables: names, ...(context ? { context } : {}),
  } };
}

function formatCurrency(amount: number, currency: string): string {
  if (currency !== "USD") return `${amount.toFixed(6)} ${currency}`;
  return `$${amount.toFixed(6)}`;
}

function normalizeCap(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value <= 0) return null;
  return value;
}

function parseAlertLimit(value: string | undefined): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return NaN;
  }
  return Math.floor(parsed);
}

function isBudgetAlert(value: unknown): value is BudgetAlert {
  if (!value || typeof value !== "object") return false;
  const record = value as BudgetAlert;
  if (record.type !== "per_run" && record.type !== "monthly") return false;
  if (typeof record.capUsd !== "number") return false;
  if (typeof record.totalCostUsd !== "number") return false;
  if (typeof record.currency !== "string") return false;
  if (typeof record.promptId !== "string") return false;
  if (typeof record.promptTitle !== "string") return false;
  if (typeof record.model !== "string") return false;
  if (typeof record.inputTokens !== "number") return false;
  if (typeof record.outputTokens !== "number") return false;
  if (typeof record.createdAt !== "string") return false;
  return true;
}

function readBudgetAlerts(limit: number | null, env: NodeJS.ProcessEnv): BudgetAlertLogResult {
  const alertPath = join(getConfigDir(env), "budget-alerts.jsonl");
  if (!existsSync(alertPath)) {
    return { alerts: [], totalCount: 0, invalidCount: 0, truncated: false, path: alertPath };
  }

  try {
    const raw = readFileSync(alertPath, "utf-8").trim();
    if (!raw) {
      return { alerts: [], totalCount: 0, invalidCount: 0, truncated: false, path: alertPath };
    }
    const lines = raw.split("\n").filter(Boolean);
    const totalCount = lines.length;
    const normalizedLimit = limit && limit > 0 && totalCount > limit ? limit : null;
    const startIndex = normalizedLimit ? Math.max(0, totalCount - normalizedLimit) : 0;
    const slice = lines.slice(startIndex);
    const alerts: BudgetAlert[] = [];
    let invalidCount = 0;
    for (const line of slice) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (isBudgetAlert(parsed)) {
          alerts.push(parsed);
        } else {
          invalidCount += 1;
        }
      } catch {
        invalidCount += 1;
      }
    }
    return {
      alerts,
      totalCount,
      invalidCount,
      truncated: normalizedLimit !== null,
      path: alertPath,
    };
  } catch {
    return { alerts: [], totalCount: 0, invalidCount: 0, truncated: false, path: alertPath };
  }
}

function outputBudgetAlerts(result: BudgetAlertLogResult, options: CostOptions): void {
  if (shouldOutputJson(options)) {
    writeJson({
      alerts: result.alerts,
      count: result.alerts.length,
      totalCount: result.totalCount,
      truncated: result.truncated,
      invalidCount: result.invalidCount,
      path: result.path,
    });
    return;
  }

  console.log(chalk.bold.cyan("\nBudget alert log"));
  console.log(chalk.dim(`Source: ${result.path}`));

  if (result.totalCount === 0 || result.alerts.length === 0) {
    console.log(chalk.dim("No budget alerts logged yet."));
    console.log();
    return;
  }

  if (result.truncated) {
    console.log(chalk.dim(`Showing ${result.alerts.length} of ${result.totalCount} alerts`));
  } else {
    console.log(chalk.dim(`Total alerts: ${result.totalCount}`));
  }

  for (const alert of result.alerts) {
    const label = alert.type === "per_run" ? "Per-run cap" : "Monthly cap";
    const totalCost = formatCurrency(alert.totalCostUsd, alert.currency);
    const capCost = formatCurrency(alert.capUsd, alert.currency);
    const tokens = `tokens ${alert.inputTokens} in / ${alert.outputTokens} out`;
    console.log(
      `  ${chalk.dim(alert.createdAt)}  ${chalk.yellow(label)}  ${chalk.white(alert.promptTitle)} ` +
        `(${chalk.dim(alert.promptId)})  ${chalk.green(totalCost)} > ${chalk.yellow(capCost)}  ` +
        `${chalk.dim(alert.model)} · ${chalk.dim(tokens)}`
    );
  }
  if (result.invalidCount > 0) {
    console.log(chalk.dim(`Skipped ${result.invalidCount} invalid alert entries.`));
  }
  console.log();
}

function recordBudgetAlert(alert: BudgetAlert, env: NodeJS.ProcessEnv): void {
  try {
    const configDir = getConfigDir(env);
    mkdirSync(configDir, { recursive: true });
    const alertPath = join(configDir, "budget-alerts.jsonl");
    appendFileSync(alertPath, JSON.stringify(alert) + "\n");
  } catch {
    // Silent failure: alert logging should not crash the command
  }
}

function evaluateBudgetAlerts(input: {
  estimate: CostEstimate;
  prompt: { id: string; title: string };
  model: string;
  budgets: { monthlyCapUsd: number | null; perRunCapUsd: number | null };
  alertsEnabled: boolean;
  env: NodeJS.ProcessEnv;
}): BudgetAlert[] {
  if (!input.alertsEnabled) return [];

  const perRunCap = normalizeCap(input.budgets.perRunCapUsd);
  const monthlyCap = normalizeCap(input.budgets.monthlyCapUsd);
  const totalCostUsd = input.estimate.totalCost;

  const alerts: BudgetAlert[] = [];
  if (perRunCap !== null && totalCostUsd > perRunCap) {
    alerts.push({
      type: "per_run",
      capUsd: perRunCap,
      totalCostUsd,
      currency: input.estimate.currency,
      promptId: input.prompt.id,
      promptTitle: input.prompt.title,
      model: input.model,
      inputTokens: input.estimate.inputTokens,
      outputTokens: input.estimate.outputTokens,
      createdAt: new Date().toISOString(),
    });
  }
  if (monthlyCap !== null && totalCostUsd > monthlyCap) {
    alerts.push({
      type: "monthly",
      capUsd: monthlyCap,
      totalCostUsd,
      currency: input.estimate.currency,
      promptId: input.prompt.id,
      promptTitle: input.prompt.title,
      model: input.model,
      inputTokens: input.estimate.inputTokens,
      outputTokens: input.estimate.outputTokens,
      createdAt: new Date().toISOString(),
    });
  }

  for (const alert of alerts) {
    recordBudgetAlert(alert, input.env);
  }

  return alerts;
}

function outputEstimate(input: {
  estimate: CostEstimate;
  prompt: { id: string; title: string };
  tokenSource: string;
  provenance: Pick<ResolvedPrompt, "source" | "promptSource">;
  preparation: Preparation;
  model: string;
  pricingTable: PricingTable;
  options: CostOptions;
  alerts: BudgetAlert[];
  budgets: { monthlyCapUsd: number | null; perRunCapUsd: number | null };
}): void {
  const { estimate, prompt, tokenSource, provenance, preparation, model, pricingTable, options, alerts, budgets } = input;

  if (shouldOutputJson(options)) {
    writeJson({
      prompt: { id: prompt.id, title: prompt.title, ...provenance },
      preparation,
      model: estimate.model,
      tokens: {
        input: estimate.inputTokens,
        output: estimate.outputTokens,
        total: estimate.totalTokens,
        source: tokenSource,
      },
      pricing: {
        inputPer1k: pricingTable[model].inputPer1k,
        outputPer1k: pricingTable[model].outputPer1k,
        currency: pricingTable[model].currency,
        unit: estimate.unit,
      },
      cost: {
        input: estimate.inputCost,
        output: estimate.outputCost,
        total: estimate.totalCost,
        currency: estimate.currency,
      },
      budgets: {
        monthlyCapUsd: budgets.monthlyCapUsd,
        perRunCapUsd: budgets.perRunCapUsd,
      },
      alerts: alerts.map((alert) => ({
        type: alert.type,
        capUsd: alert.capUsd,
        totalCostUsd: alert.totalCostUsd,
        currency: alert.currency,
        createdAt: alert.createdAt,
      })),
    });
    return;
  }

  console.log(chalk.bold.cyan(`\nCost estimate for "${prompt.title}" (${prompt.id})`));
  console.log(chalk.dim(`Source: ${provenance.promptSource ?? provenance.source ?? "unknown"}; ${preparation.mode} (${preparation.characters} characters)`));
  if (preparation.context) {
    console.log(chalk.dim(`Context: ${preparation.context.source}, ${preparation.context.bytes} bytes${preparation.context.truncated ? " (truncated)" : ""}`));
  }
  console.log(chalk.dim(`Model: ${estimate.model}`));
  console.log(
    chalk.dim(
      `Tokens: input ${estimate.inputTokens} (${tokenSource}), output ${estimate.outputTokens}, total ${estimate.totalTokens}`
    )
  );
  console.log(
    chalk.dim(
      `Pricing: ${formatCurrency(pricingTable[model].inputPer1k, estimate.currency)}/1k input, ` +
        `${formatCurrency(pricingTable[model].outputPer1k, estimate.currency)}/1k output`
    )
  );
  console.log(chalk.green(`Estimated cost: ${formatCurrency(estimate.totalCost, estimate.currency)}`));

  if (alerts.length > 0) {
    for (const alert of alerts) {
      const label = alert.type === "per_run" ? "per-run budget" : "monthly budget";
      console.log(
        chalk.yellow(
          `⚠ Estimated cost exceeds ${label} ($${alert.capUsd.toFixed(2)}).`
        )
      );
    }
  }
  console.log();
}

export async function costCommand(
  promptId: string | undefined,
  options: CostOptions = {},
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  if (options.listModels) {
    outputModelList(options);
    return;
  }

  if (options.alertsLimit && !options.alerts) {
    if (shouldOutputJson(options)) {
      writeJsonError("alerts_limit_requires_alerts", "Use --alerts with --alerts-limit.");
    } else {
      console.error(chalk.red("Use --alerts with --alerts-limit."));
    }
    process.exit(1);
  }

  if (options.alerts) {
    const limit = parseAlertLimit(options.alertsLimit);
    if (limit !== null && !Number.isFinite(limit)) {
      if (shouldOutputJson(options)) {
        writeJsonError("invalid_alerts_limit", "Invalid --alerts-limit value. Provide a positive number.");
      } else {
        console.error(chalk.red("Invalid --alerts-limit value. Provide a positive number."));
      }
      process.exit(1);
    }

    const resolvedLimit = limit ?? 20;
    const result = readBudgetAlerts(resolvedLimit, env);
    outputBudgetAlerts(result, options);
    return;
  }

  const resolvedPromptId = promptId?.trim();
  if (!resolvedPromptId) {
    if (shouldOutputJson(options)) {
      writeJsonError("missing_prompt_id", "Usage: jfp cost <prompt-id>");
    } else {
      console.error(chalk.red("Missing prompt id. Usage: jfp cost <prompt-id>"));
    }
    process.exit(1);
  }

  const session = await requirePremium(options, env);
  const resolved = await resolvePromptById(resolvedPromptId, { env: session.env, promptSource: options.promptSource });
  const prompt = resolved.prompt;

  if (!prompt) {
    failCost(options, resolved.error === "not_found" ? "prompt_not_found" : resolved.error ?? "prompt_not_found",
      resolved.message ?? `No prompt with id '${resolvedPromptId}'`);
  }

  const model = options.model ?? DEFAULT_MODEL;
  const inputOverride = parseNonNegative(options.inputTokens, "inputTokens");
  if (inputOverride !== null && !Number.isFinite(inputOverride)) {
    if (shouldOutputJson(options)) {
      writeJsonError("invalid_input_tokens", "Invalid --input-tokens value. Provide a non-negative number.");
    } else {
      console.error(chalk.red("Invalid --input-tokens value. Provide a non-negative number."));
    }
    process.exit(1);
  }

  const outputTokens = parseNonNegative(options.outputTokens, "outputTokens");
  if (outputTokens !== null && !Number.isFinite(outputTokens)) {
    if (shouldOutputJson(options)) {
      writeJsonError("invalid_output_tokens", "Invalid --output-tokens value. Provide a non-negative number.");
    } else {
      console.error(chalk.red("Invalid --output-tokens value. Provide a non-negative number."));
    }
    process.exit(1);
  }

  const priceIn = parseNonNegative(options.priceIn, "priceIn");
  const priceOut = parseNonNegative(options.priceOut, "priceOut");
  if ((priceIn === null) !== (priceOut === null)) {
    if (shouldOutputJson(options)) {
      writeJsonError("missing_pricing", "Provide both --price-in and --price-out or neither.");
    } else {
      console.error(chalk.red("Provide both --price-in and --price-out or neither."));
    }
    process.exit(1);
  }
  if ((priceIn !== null && !Number.isFinite(priceIn)) || (priceOut !== null && !Number.isFinite(priceOut))) {
    if (shouldOutputJson(options)) {
      writeJsonError("invalid_pricing", "Invalid pricing values. Provide non-negative numbers.");
    } else {
      console.error(chalk.red("Invalid pricing values. Provide non-negative numbers."));
    }
    process.exit(1);
  }

  const { content, preparation } = await preparePrompt(prompt, options);
  const promptEstimate = preparation.mode === "rendered"
    ? { tokens: estimateTokensFromText(content), source: "heuristic" }
    : estimatePromptTokens(prompt);
  const tokenEstimate = inputOverride ?? promptEstimate?.tokens ?? null;
  const tokenSource = inputOverride !== null ? "override" : promptEstimate?.source ?? "unknown";
  if (tokenEstimate === null) {
    if (shouldOutputJson(options)) {
      writeJsonError("missing_token_estimate", "Prompt has no estimated tokens and could not be estimated.");
    } else {
      console.error(chalk.red("Prompt has no estimated tokens and could not be estimated."));
    }
    process.exit(1);
  }

  const pricingTable =
    priceIn !== null && priceOut !== null
      ? { [model]: { inputPer1k: priceIn, outputPer1k: priceOut, currency: "USD" as const } }
      : DEFAULT_PRICING_TABLE;

  const estimate = Object.hasOwn(pricingTable, model) ? estimateCost({
    model,
    inputTokens: tokenEstimate,
    outputTokens: outputTokens ?? 0,
    pricingTable,
  }) : null;

  if (!estimate) {
    const available = listPricedModels(DEFAULT_PRICING_TABLE);
    if (shouldOutputJson(options)) {
      writeJsonError("unknown_model", `No pricing configured for model '${model}'.`, {
        availableModels: available,
        hint: "Use --price-in/--price-out to provide pricing overrides.",
      });
    } else {
      console.error(chalk.red(`No pricing configured for model '${model}'.`));
      if (available.length > 0) {
        console.error(chalk.dim(`Available models: ${available.join(", ")}`));
      }
      console.error(chalk.dim("Use --price-in/--price-out to provide pricing overrides."));
    }
    process.exit(1);
    return;
  }

  if (![estimate.inputTokens, estimate.outputTokens, estimate.totalTokens,
    estimate.inputCost, estimate.outputCost, estimate.totalCost].every(Number.isFinite)) {
    failCost(options, "invalid_estimate", "The token counts or prices are too large to calculate a finite estimate.");
  }

  // Input may involve a terminal or slow stream. Recheck both the entitlement
  // and the resolver's selected account before output or persistent alert writes.
  const accessFailure = await resolved.checkAccess?.();
  if (accessFailure) failCost(options, accessFailure.error, accessFailure.message);
  await session.check();
  const config = loadConfig(session.env);
  const budgets = {
    monthlyCapUsd: normalizeCap(config.budgets.monthlyCapUsd),
    perRunCapUsd: normalizeCap(config.budgets.perRunCapUsd),
  };
  const alerts = evaluateBudgetAlerts({
    estimate,
    prompt,
    model,
    budgets,
    alertsEnabled: config.budgets.alertsEnabled !== false,
    env: session.env,
  });

  outputEstimate({
    estimate,
    prompt,
    tokenSource,
    provenance: { source: resolved.source, promptSource: resolved.promptSource },
    preparation,
    model,
    pricingTable,
    options,
    alerts,
    budgets,
  });
}
