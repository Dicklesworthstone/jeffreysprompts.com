import type { Metadata } from "next";
import Link from "next/link";
import { HelpLayout, ArticleContent } from "@/components/help/HelpLayout";

export const metadata: Metadata = {
  title: "Copying Prompts - Help Center",
  description: "Learn how to copy prompts to your clipboard and use them with AI coding assistants.",
};

export default function CopyingPromptsPage() {
  return (
    <HelpLayout
      title="Copying Prompts"
      category="prompts"
    >
      <ArticleContent>
        <p className="lead">
          Copy any prompt with one click, or add your own details first. No account needed.
        </p>

        <h2>From the list</h2>
        <p>
          Every prompt card has a copy button (the two overlapping sheets). It puts the complete
          prompt on your clipboard, ready to paste into your AI assistant.
        </p>

        <h2>With your own context</h2>
        <p>
          Click <strong>View</strong> on a card to open the prompt. There you can:
        </p>
        <ul>
          <li>Add context, such as a description of your project; it is added to the end of the prompt</li>
          <li>Read the finished text before you use it</li>
          <li>Click <strong>Copy Final Prompt</strong> to copy the prompt together with your context</li>
        </ul>
        <p>
          Press <kbd>Esc</kbd> to close the prompt again.
        </p>

        <h2>From a prompt&apos;s own page</h2>
        <p>
          Each prompt also has its own address, which you can bookmark or send to someone. The page
          has buttons to copy, install, download, and share the prompt.
        </p>

        <h2>If copying fails</h2>
        <p>
          Your browser may be blocking access to the clipboard:
        </p>
        <ol>
          <li>Click the icon to the left of the address in your browser&apos;s address bar</li>
          <li>Find &quot;Clipboard&quot; in the list of permissions</li>
          <li>Change it to &quot;Allow&quot; and reload the page</li>
        </ol>
        <p>
          You can always select the text on the prompt&apos;s own page and copy it by hand.
        </p>

        <h2>Next steps</h2>
        <ul>
          <li>
            <Link href="/help/prompts/saving-to-basket">Save prompts to your basket for later</Link>
          </li>
          <li>
            <Link href="/help/prompts/exporting">Export prompts as Markdown or Skills</Link>
          </li>
        </ul>
      </ArticleContent>
    </HelpLayout>
  );
}
