/**
 * Browser-safe SKILL.md and shell installer generation.
 * Keep document generation separate from Node-only manifest hashing so web
 * exports and the CLI use exactly the same format, including while offline.
 */

import type { Prompt } from "../prompts/types";
import { getWorkflowSourceUrl, type Workflow, type WorkflowStep } from "../prompts/workflows";
import { getPrompt } from "../prompts/registry";
import { generateWorkflowStepReference } from "./workflow-reference";
import { escapeYamlValue, escapeYamlArrayItem } from "./yaml";

function getCodeFence(content: string): string {
  let fence = "```";
  while (content.includes(fence) && fence.length < 100) {
    fence += "`";
  }
  return fence;
}

/** Generate SKILL.md content for a single prompt. */
export function generateSkillMd(prompt: Prompt, options: { sourceUrl?: string } = {}): string {
  const sourceUrl = options.sourceUrl ?? `https://jeffreysprompts.com/prompts/${prompt.id}`;
  const frontmatter = [
    "---",
    `name: ${escapeYamlValue(prompt.id)}`,
    `description: ${escapeYamlValue(prompt.description)}`,
    `version: ${escapeYamlValue(prompt.version)}`,
    `author: ${escapeYamlValue(prompt.author)}`,
    `category: ${escapeYamlValue(prompt.category)}`,
    `tags: [${prompt.tags.map((t) => `"${escapeYamlArrayItem(t)}"`).join(", ")}]`,
    // Keep existing catalog files byte-stable; quote an explicit attribution URL.
    `source: ${options.sourceUrl === undefined ? sourceUrl : escapeYamlValue(sourceUrl)}`,
    "x_jfp_generated: true",
    "---",
    "",
  ].join("\n");

  const content = [`# ${prompt.title}`, "", prompt.content, ""];

  if (prompt.whenToUse && prompt.whenToUse.length > 0) {
    content.push("## When to Use", "");
    for (const item of prompt.whenToUse) content.push(`- ${item}`);
    content.push("");
  }

  if (prompt.tips && prompt.tips.length > 0) {
    content.push("## Tips", "");
    for (const item of prompt.tips) content.push(`- ${item}`);
    content.push("");
  }

  if (prompt.examples && prompt.examples.length > 0) {
    content.push("## Examples", "");
    for (const item of prompt.examples) content.push(`- ${item}`);
    content.push("");
  }

  content.push("---", "");
  content.push(`*From [JeffreysPrompts.com](${sourceUrl})*`, "");
  return frontmatter + content.join("\n");
}

/** Generate one installable SKILL.md containing every workflow step. */
export function generateWorkflowSkillMd(
  workflow: Workflow,
  resolvePrompt: (id: string, step: WorkflowStep, index: number) => Prompt | undefined = getPrompt
): string {
  const sourceUrl = getWorkflowSourceUrl(workflow);
  const frontmatter = [
    "---",
    `name: ${escapeYamlValue(workflow.id)}`,
    `description: ${escapeYamlValue(workflow.description)}`,
    "version: 1.0.0",
    "category: workflow",
    `source: ${sourceUrl}`,
    "x_jfp_generated: true",
    "x_jfp_kind: workflow",
    "---",
    "",
  ].join("\n");

  const content: string[] = [`# ${workflow.title}`, "", workflow.description, ""];
  if (workflow.whenToUse.length) {
    content.push("## When to Use", "");
    for (const item of workflow.whenToUse) content.push(`- ${item}`);
    content.push("");
  }

  content.push("## Steps", "");
  workflow.steps.forEach((step, index) => {
    const prompt = resolvePrompt(step.promptId, step, index);
    content.push(`### Step ${index + 1}: ${prompt?.title ?? step.promptId}`, "");
    content.push(...generateWorkflowStepReference(step, prompt), "");
    if (!prompt) {
      content.push("_Prompt not found in registry._", "");
      return;
    }
    const fence = getCodeFence(prompt.content);
    content.push(fence, prompt.content, fence, "");
  });

  content.push("---", "");
  content.push(`*From [JeffreysPrompts.com](${sourceUrl})*`, "");
  return frontmatter + content.join("\n");
}

/** Generate a HEREDOC delimiter that cannot terminate the supplied content. */
export function getUniqueDelimiter(content: string, base = "JFP_SKILL"): string {
  const maxAttempts = 100;
  let delimiter = base;
  let counter = 0;
  while (content.includes(delimiter) && counter < maxAttempts) {
    counter += 1;
    delimiter = `${base}_${counter}`;
  }
  if (content.includes(delimiter)) {
    // Web Crypto is available in both supported browsers and the CLI runtime.
    // Even a collision with the random fallback cannot close the HEREDOC:
    // extending the delimiter eventually exceeds every substring in content.
    delimiter = `${base}_${globalThis.crypto.randomUUID().replace(/-/g, "")}`;
    while (content.includes(delimiter)) delimiter += "_";
  }
  return delimiter;
}

const SAFE_SKILL_PATH_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function getSafeSkillPathId(promptId: string): string {
  const trimmed = promptId.trim();
  if (SAFE_SKILL_PATH_ID.test(trimmed)) return trimmed;
  const sanitized = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 200);
  return sanitized || "skill";
}

/**
 * Runs inside a subshell with dir set and the complete skill on stdin. The
 * checksum records the bytes we installed, so a later update can distinguish
 * an untouched copy from a local edit. Never adopt a differing legacy file.
 */
const installSkillBody = `set -e
if [ -L "$dir" ]; then echo "Refusing linked skill directory: $dir" >&2; exit 1; fi
cd "$dir"
lock=.jfp-installing
if ! mkdir "$lock"; then echo "Cannot acquire installation lock in $dir" >&2; exit 1; fi
trap 'rm -f "$lock/content" "$lock/checksum"; rmdir "$lock"' EXIT
trap 'exit 1' HUP INT TERM
cat > "$lock/content"
target="SKILL.md"
state=.jfp-installed.sha256
for entry in "$target" "$state"; do
  if [ -L "$entry" ] || { [ -e "$entry" ] && [ ! -f "$entry" ]; }; then
    echo "Refusing non-regular skill file: $dir/$entry" >&2
    exit 1
  fi
done
digest() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi
}
incoming=$(digest "$lock/content")
printf '%s\\n' "\${incoming%% *}" > "$lock/checksum"
if ! cmp -s "$target" "$lock/content"; then
  if [ -f "$target" ]; then
    current=$(digest "$target")
    if [ ! -f "$state" ] || [ "\${current%% *}" != "$(cat "$state")" ]; then
      echo "Preserved existing skill at $dir/$target. Move it aside to install this version." >&2
      exit 1
    fi
  fi
  mv "$lock/content" "$target"
fi
mv "$lock/checksum" "$state"`;

/** Generate a self-contained shell installer for a collection of prompts. */
export function generateInstallScript(prompts: Prompt[], targetDir?: string): string {
  const skillsDir = targetDir ?? "$HOME/.config/claude/skills";
  const lines = [
    "#!/usr/bin/env bash",
    "# JeffreysPrompts.com skill installer",
    "set -e",
    `SKILLS_DIR="${skillsDir}"`,
    'echo "Installing JeffreysPrompts skills to $SKILLS_DIR..."',
    `jfp_install() (
  dir="$1"
${installSkillBody}
)`,
    "",
  ];

  for (const prompt of prompts) {
    const dir = `$SKILLS_DIR/${getSafeSkillPathId(prompt.id)}`;
    const content = generateSkillMd(prompt);
    const delimiter = getUniqueDelimiter(content);
    lines.push(`mkdir -p "${dir}"`);
    // Calling in an if/OR list disables errexit inside a bash function. Run
    // each install normally; a conflict stops the script with a nonzero status.
    lines.push(`jfp_install "${dir}" << '${delimiter}'`, content, delimiter);
  }

  lines.push(`echo "✓ Installed ${prompts.length} skill(s) to $SKILLS_DIR"`, "");
  return lines.join("\n");
}

/** Generate a self-contained, quoted shell command to install one skill. */
export function generateInstallOneLiner(prompt: Prompt, options: { project?: boolean } = {}): string {
  const content = generateSkillMd(prompt);
  const baseDir = options.project ? ".claude/skills" : "$HOME/.config/claude/skills";
  const dir = `${baseDir}/${getSafeSkillPathId(prompt.id)}`;
  const delimiter = getUniqueDelimiter(content);
  return `(
set -e
dir="${dir}"
mkdir -p "$dir"
${installSkillBody}
) << '${delimiter}'
${content}
${delimiter}`;
}

/** Generate skill folders as entries ready for ZIP creation. */
export function generateSkillEntries(prompts: Prompt[]): Array<{ path: string; content: string }> {
  return prompts.map((prompt) => ({
    path: `${getSafeSkillPathId(prompt.id)}/SKILL.md`,
    content: generateSkillMd(prompt),
  }));
}
