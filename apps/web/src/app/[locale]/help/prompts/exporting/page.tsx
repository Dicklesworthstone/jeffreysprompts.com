import type { Metadata } from "next";
import Link from "next/link";
import { HelpLayout, ArticleContent } from "@/components/help/HelpLayout";

export const metadata: Metadata = {
  title: "Exporting as Markdown or Skills - Help Center",
  description: "Learn how to export prompts as Markdown files or Claude Code Skills.",
};

export default function ExportingPage() {
  return (
    <HelpLayout
      title="Exporting as Markdown or Skills"
      category="prompts"
    >
      <ArticleContent>
        <p className="lead">
          Take prompts with you as Markdown files, or install them as skills for Claude Code.
        </p>

        <h2>A single prompt</h2>
        <p>
          Click <strong>View</strong> on a prompt card, add your own context if you like, and then
          choose:
        </p>
        <ul>
          <li><strong>Save .md File</strong>: downloads the finished prompt as a Markdown file</li>
          <li><strong>Terminal Install</strong>: copies a command that installs the prompt as a Claude Code skill</li>
        </ul>
        <p>
          On the prompt&apos;s own page, <strong>Download</strong> saves it as a SKILL.md file.
        </p>

        <h2>Several prompts at once</h2>
        <ol>
          <li>Add prompts to your <Link href="/help/prompts/saving-to-basket">basket</Link></li>
          <li>Open the basket</li>
          <li>
            Choose <strong>MD Files</strong>, <strong>Skills ZIP</strong>, or{" "}
            <strong>Copy Install Command</strong>
          </li>
        </ol>

        <h2>Claude Code skills</h2>
        <p>
          <a href="https://claude.com/claude-code" target="_blank" rel="noopener noreferrer">
            Claude Code
          </a> is Anthropic&apos;s coding agent for the terminal. It reads skills from SKILL.md files.
          The install command puts each prompt where Claude Code looks for it. To do it by hand:
        </p>
        <ol>
          <li>Create a folder for the skill, for example <code>~/.claude/skills/bug-hunter/</code></li>
          <li>Save the downloaded file in it under the name <code>SKILL.md</code></li>
          <li>Start a new Claude Code session</li>
        </ol>

        <h2>Other tools</h2>
        <ul>
          <li><strong>Cursor</strong>: use the text as a project rule</li>
          <li><strong>ChatGPT</strong>: paste it into Custom Instructions</li>
          <li><strong>Notion and Obsidian</strong>: import the Markdown files</li>
        </ul>

        <h2>From the terminal</h2>
        <p>
          The <Link href="/help/cli/basic-usage">jfp CLI</Link> exports Markdown and JSON:
        </p>
        <pre>{`# Save as a Markdown file in the current folder
jfp export bug-hunter --format md

# Save as JSON
jfp show bug-hunter --json > prompt.json`}</pre>
      </ArticleContent>
    </HelpLayout>
  );
}
