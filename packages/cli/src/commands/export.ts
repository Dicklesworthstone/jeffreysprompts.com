import { serializeWorkflowDefinition, type Prompt } from "@jeffreysprompts/core/prompts";
import { mkdirSync } from "fs";
import { generateBundleMarkdown, generatePromptMarkdown, generateWorkflowMarkdown } from "@jeffreysprompts/core/export/markdown";
import chalk from "chalk";
import {
  exitWithError,
  writeJsonStdout,
  writeStdout,
  atomicWriteFileSync,
  isSafeSkillId,
  resolveSafeChildPath,
  shouldOutputJson,
} from "../lib/utils";
import { loadRegistry } from "../lib/registry-loader";
import { createPromptResolver, isPromptSource } from "../lib/prompt-resolution";
import { resolveBundleMembers, BundleResolutionError } from "./bundles";
import { findWorkflowDefinition, resolveWorkflow, WorkflowResolutionError } from "./workflows";
import { compileCliWorkflow, WorkflowPreparationError } from "../lib/workflow-inputs";

interface ExportOptions {
  promptSource?: string;
  format?: string;
  outputDir?: string;
  all?: boolean;
  bundle?: string;
  workflow?: string;
  inputs?: string;
  fill?: boolean;
  stdout?: boolean;
  json?: boolean;
}

export async function exportCommand(
  ids: string[],
  options: ExportOptions,
  env = process.env
) {
  const format = (options.format || "md").toLowerCase();
  const outputDir = options.outputDir || process.cwd();
  const jsonOutput = shouldOutputJson({ json: options.json, raw: options.stdout });

  const writeJsonError = (code: string, message: string, extra: Record<string, unknown> = {}) => {
    return writeJsonStdout({ error: true, code, message, ...extra }, true);
  };

  if (format === "skill") {
    exitWithError(
      options,
      "deprecated_command",
      "Skill export moved to jsm. Run: jsm --help"
    );
  }
  const supported = options.workflow !== undefined ? ["md", "json"] : ["md"];
  if (!supported.includes(format)) {
    if (jsonOutput) {
      await writeJsonError("invalid_format", `Unsupported format: ${format}`, { supported });
    } else {
      console.error(chalk.red(`Unsupported format: ${format}. Supported: ${supported.join(", ")}`));
    }
    process.exit(1);
  }
  
  const fail = async (code: string, message: string, extra: Record<string, unknown> = {}, exitCode = 1): Promise<never> => {
    if (jsonOutput) await writeJsonError(code, message, extra);
    else console.error(chalk.red(message));
    process.exit(exitCode);
  };

  const bundleName = options.bundle;
  const workflowId = options.workflow;
  if (options.promptSource !== undefined && !isPromptSource(options.promptSource)) {
    return fail("invalid_source", "Choose --prompt-source local, registry, cache, user, or premium.");
  }
  const accountOnly = options.promptSource !== undefined && ["cache", "user", "premium"].includes(options.promptSource);
  if (accountOnly && (options.all || !ids.length || workflowId !== undefined)) {
    return fail("invalid_selection", "Account exports require explicit prompt IDs; --all, curated bundles, and workflows use the installed catalog.");
  }
  const compile = options.inputs !== undefined || options.fill === true;
  if (compile && format === "json") {
    return fail("invalid_options", "Workflow definition JSON cannot be combined with --inputs or --fill. Use --format md for compiled output.");
  }
  if (workflowId !== undefined && (ids.length > 0 || options.all || bundleName !== undefined)) {
    return fail("invalid_selection", "--workflow cannot be combined with prompt IDs, --all, or --bundle.");
  }
  if (workflowId !== undefined && !isSafeSkillId(workflowId)) {
    return fail("invalid_workflow_id", "Use a safe workflow ID containing letters, numbers or hyphens.");
  }
  if (bundleName !== undefined && !isSafeSkillId(bundleName)) {
    return fail("invalid_bundle_name", "Use a safe bundle name containing letters, numbers or hyphens.");
  }

  // Load registry dynamically (SWR pattern)
  // Explicit account lookups neither fetch the public feed nor hydrate private
  // content into it. Public/local selectors use only their requested layer.
  const registry = accountOnly ? undefined : await loadRegistry(env, options.promptSource ? {
    offline: true, includeAccountCache: false, includeLocalPrompts: options.promptSource !== "registry",
  } : {});
  const resolver = createPromptResolver({ env, registry, promptSource: options.promptSource });
  
  const failed: { id: string; error: string }[] = [];
  let promptsToExport = [...(registry?.prompts ?? [])];
  let workflowDocument: { id: string; render: () => string } | undefined;
  if (workflowId !== undefined) {
    try {
      if (format === "json") {
        const definition = findWorkflowDefinition(registry!, workflowId);
        const json = serializeWorkflowDefinition(definition);
        workflowDocument = { id: workflowId, render: () => json };
      } else {
        const { workflow, promptsMap } = resolveWorkflow(registry!, workflowId);
        const compiled = compile ? await compileCliWorkflow(workflow, promptsMap, options) : undefined;
        const steps = compiled ? new Map(compiled.steps.map((step) => [step.id, step.prompt])) : undefined;
        workflowDocument = {
          id: workflow.id,
          render: () => generateWorkflowMarkdown(workflow, (id, step) =>
            steps ? steps.get(step.id) : promptsMap.get(id)
          ),
        };
      }
    } catch (error) {
      if (error instanceof WorkflowPreparationError) {
        return fail(error.code, error.message, { issues: error.issues }, error.exitCode);
      }
      if (error instanceof WorkflowResolutionError) {
        return fail(error.code, error.message, { missing: error.missing });
      }
      if (format === "json" && error instanceof Error) return fail("invalid_workflow", error.message);
      throw error;
    }
  }
  
  const selectCurated = bundleName !== undefined && !options.all && ids.length === 0;
  const bundle = selectCurated ? registry!.bundles.find((item) => item?.id === bundleName) : undefined;
  if (selectCurated) {
    if (!bundle) return fail("not_found", `Bundle not found: ${bundleName}`);
    try {
      const byId = new Map(registry!.prompts.map((prompt) => [prompt.id, prompt]));
      promptsToExport = resolveBundleMembers(bundle, byId);
    } catch (error) {
      if (error instanceof BundleResolutionError) return fail(error.code, error.message, { missing: error.missing });
      throw error;
    }
  } else if (!options.all && !workflowDocument) {
    if (ids.length === 0) {
      if (jsonOutput) {
        await writeJsonError("missing_ids", "No prompts specified. Use <id> or --all");
      } else {
        console.error(chalk.red("Error: No prompts specified. Use <id> or --all"));
      }
      process.exit(1);
    }
    
    // Filter prompts by ID list
    const foundPrompts: Prompt[] = [];
    for (const id of bundleName ? new Set(ids) : ids) {
      if (!options.stdout && !bundleName && !isSafeSkillId(id)) {
        if (accountOnly) return fail("invalid_id", "Account prompt IDs must be safe identifiers.");
        failed.push({ id, error: "Unsafe prompt id for filename" });
        continue;
      }
      const resolved = await resolver.resolve(id);
      if (!resolved.prompt) {
        if (jsonOutput) {
          await writeJsonError(
            resolved.error ?? "not_found",
            resolved.message ?? `Prompt not found: ${id}`,
            { id }
          );
        } else {
          console.error(chalk.red(resolved.message ?? `Prompt not found: ${id}`));
        }
        process.exit(1);
      }
      const previous = foundPrompts.find(prompt => prompt.id === resolved.prompt!.id);
      if (previous && JSON.stringify(previous) !== JSON.stringify(resolved.prompt)) {
        return fail("invalid_selection", "The selected document changed during export. Retry with an explicit --prompt-source.");
      }
      foundPrompts.push(resolved.prompt);
    }
    promptsToExport = foundPrompts;
  }

  if (compile && !workflowDocument) {
    // A prompt ID is the input key for selections and bundles. Prepare each
    // prompt once, then restore the original order, including repeated members.
    const selected = new Map(promptsToExport.map((prompt) => [prompt.id, prompt]));
    if (!options.stdout && !bundleName) {
      for (const id of selected.keys()) {
        if (!isSafeSkillId(id)) failed.push({ id, error: "Unsafe prompt id for filename" });
      }
    }
    if (failed.length) {
      return fail("invalid_selection", "Cannot prepare an export containing unsafe output names.", { failed });
    }
    if (!selected.size) return fail("empty_selection", "No prompts selected for export.");

    try {
      const prepared = await compileCliWorkflow({
        id: bundleName ?? "prompt-export",
        title: bundle?.title ?? "Prompt export",
        description: bundle?.description ?? "",
        whenToUse: bundle?.whenToUse ?? [],
        steps: [...selected.keys()].map((id) => ({ id, promptId: id, note: "" })),
      }, selected, options);
      const byId = new Map(prepared.steps.map((step) => [step.promptId, step.prompt]));
      promptsToExport = promptsToExport.map((prompt) => byId.get(prompt.id)!);
    } catch (error) {
      if (error instanceof WorkflowPreparationError) {
        return fail(error.code, error.message, { issues: error.issues }, error.exitCode);
      }
      throw error;
    }
  }

  const accessFailure = await resolver.checkAccess();
  if (accessFailure) return fail(accessFailure.error, accessFailure.message);

  // Ensure output directory exists if we are writing files
  if (!options.stdout) {
    try {
      mkdirSync(outputDir, { recursive: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (jsonOutput) {
        await writeJsonError("fs_error", message);
      } else {
        console.error(chalk.red(`Failed to create output directory: ${message}`));
      }
      process.exit(1);
    }
  }

  const results: Array<{ id: string; file?: string; content?: string }> = [];

  const documents = workflowDocument
    ? [workflowDocument]
    : bundleName
    ? [{ id: bundleName, render: () => generateBundleMarkdown(promptsToExport, bundle ?? bundleName) }]
    : promptsToExport.map((prompt) => ({ id: prompt.id, render: () => generatePromptMarkdown(prompt) }));
  for (const [index, document] of documents.entries()) {
    const content = document.render();

    if (options.stdout) {
      if (jsonOutput) {
        results.push({ id: document.id, content });
      } else {
        await writeStdout(format === "json" ? content : content + "\n");
        if (index < documents.length - 1) {
          await writeStdout("\n---\n\n");
        }
      }
    } else {
      if (!isSafeSkillId(document.id)) {
        failed.push({ id: document.id, error: "Unsafe prompt id for filename" });
        if (!jsonOutput) {
          console.error(chalk.red(`Failed to export ${document.id}: unsafe prompt id for filename`));
        }
        continue;
      }

      const filename = resolveSafeChildPath(outputDir, `${document.id}.${format === "json" ? "workflow.json" : "md"}`);
      try {
        atomicWriteFileSync(filename, content);
        results.push({ id: document.id, file: filename });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failed.push({ id: document.id, error: message });
        if (!jsonOutput) {
          console.error(chalk.red(`Failed to write ${filename}: ${message}`));
        }
      }
    }
  }

  if (jsonOutput) {
    await writeJsonStdout({
      success: failed.length === 0,
      format,
      stdout: options.stdout ?? false,
      exported: results,
      failed: failed.length > 0 ? failed : undefined,
    }, true);
    if (!options.stdout && failed.length > 0) {
      process.exit(1);
    }
    return;
  }

  if (options.stdout) {
    return;
  }

  if (results.length > 0) {
    console.log(chalk.green(`Exported ${results.length} file(s):`));
    for (const res of results) {
      console.log(`  ✓ ${res.file}`);
    }
  }
  if (failed.length > 0) {
    console.log(chalk.red(`Failed to export ${failed.length} file(s).`));
    process.exit(1);
  }
}
