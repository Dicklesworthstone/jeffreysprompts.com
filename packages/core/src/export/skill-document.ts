/**
 * Browser-safe SKILL.md and shell installer generation.
 * Keep document generation separate from Node-only manifest hashing so web
 * exports and the CLI use exactly the same format, including while offline.
 */

import type { Prompt } from "../prompts/types";
import { getWorkflowSourceUrl, type Workflow } from "../prompts/workflows";
import { getPrompt } from "../prompts/registry";
import { escapeYamlValue, escapeYamlArrayItem } from "./yaml";

function getCodeFence(content: string): string {
  let fence = "```";
  while (content.includes(fence) && fence.length < 100) {
    fence += "`";
  }
  return fence;
}

/** Generate SKILL.md content for a single prompt. */
export function generateSkillMd(prompt: Prompt): string {
  const frontmatter = [
    "---",
    `name: ${escapeYamlValue(prompt.id)}`,
    `description: ${escapeYamlValue(prompt.description)}`,
    `version: ${escapeYamlValue(prompt.version)}`,
    `author: ${escapeYamlValue(prompt.author)}`,
    `category: ${escapeYamlValue(prompt.category)}`,
    `tags: [${prompt.tags.map((t) => `"${escapeYamlArrayItem(t)}"`).join(", ")}]`,
    `source: https://jeffreysprompts.com/prompts/${prompt.id}`,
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
  content.push(`*From [JeffreysPrompts.com](https://jeffreysprompts.com/prompts/${prompt.id})*`, "");
  return frontmatter + content.join("\n");
}

/** Generate one installable SKILL.md containing every workflow step. */
export function generateWorkflowSkillMd(workflow: Workflow): string {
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
    const prompt = getPrompt(step.promptId);
    content.push(`### Step ${index + 1}: ${prompt?.title ?? step.promptId}`, "");
    content.push(`**Prompt ID:** \`${step.promptId}\``);
    content.push(`**Handoff note:** ${step.note}`, "");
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
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 200);
  return sanitized || "skill";
}

/** Generate a self-contained shell installer for a collection of prompts. */
export function generateInstallScript(prompts: Prompt[], targetDir?: string): string {
  const skillsDir = targetDir ?? "$HOME/.config/claude/skills";
  const lines = [
    "#!/usr/bin/env bash",
    "# JeffreysPrompts.com skill installer",
    "# Generated automatically - installs prompts as Claude Code skills",
    "",
    "set -e",
    "",
    `SKILLS_DIR="${skillsDir}"`,
    "",
    "echo \"Installing JeffreysPrompts skills to \$SKILLS_DIR...\"",
    "",
  ];

  for (const prompt of prompts) {
    const safePromptId = getSafeSkillPathId(prompt.id);
    const skillDir = `\$SKILLS_DIR/${safePromptId}`;
    const skillContent = generateSkillMd(prompt);
    const delimiter = getUniqueDelimiter(skillContent);
    const safeTitle = prompt.title.replace(/[\r\n]+/g, " ").replace(/[^\x20-\x7E]/g, "");
    lines.push(`# Install ${safeTitle}`);
    lines.push(`mkdir -p "${skillDir}"`);
    lines.push(`cat > "${skillDir}/SKILL.md" << '${delimiter}'`);
    lines.push(skillContent, delimiter);
    lines.push(`echo "  ✓ Installed ${safePromptId}"`, "");
  }

  lines.push("echo \"\"");
  lines.push(`echo "✓ Installed ${prompts.length} skill(s) to \$SKILLS_DIR"`);
  lines.push("echo \"  Skills will be available in your next Claude Code session.\"", "");
  return lines.join("\n");
}

/** Generate a self-contained, quoted shell command to install one skill. */
export function generateInstallOneLiner(prompt: Prompt, options: { project?: boolean } = {}): string {
  const skillContent = generateSkillMd(prompt);
  const baseDir = options.project ? ".claude/skills" : "$HOME/.config/claude/skills";
  const skillDir = `${baseDir}/${getSafeSkillPathId(prompt.id)}`;
  const delimiter = getUniqueDelimiter(skillContent);
  return `mkdir -p "${skillDir}" && cat > "${skillDir}/SKILL.md" << '${delimiter}'\n${skillContent}\n${delimiter}`;
}

/** Generate skill folders as entries ready for ZIP creation. */
export function generateSkillEntries(prompts: Prompt[]): Array<{ path: string; content: string }> {
  return prompts.map((prompt) => ({
    path: `${getSafeSkillPathId(prompt.id)}/SKILL.md`,
    content: generateSkillMd(prompt),
  }));
}
