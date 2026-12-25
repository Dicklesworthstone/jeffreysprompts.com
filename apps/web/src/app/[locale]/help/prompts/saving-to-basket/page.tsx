import type { Metadata } from "next";
import Link from "next/link";
import { HelpLayout, ArticleContent } from "@/components/help/HelpLayout";

export const metadata: Metadata = {
  title: "Saving to Your Basket - Help Center",
  description: "Learn how to save prompts to your basket for later use and bulk export.",
};

export default function SavingToBasketPage() {
  return (
    <HelpLayout
      title="Saving to Your Basket"
      category="prompts"
    >
      <ArticleContent>
        <p className="lead">
          The basket collects prompts while you browse, so you can use or export them together.
        </p>

        <h2>Adding prompts</h2>
        <p>
          Click the basket button on a prompt card. The number on the basket icon at the top of the
          page shows how many prompts you have collected. On a phone, open <strong>More</strong> at
          the bottom of the screen and choose <strong>Basket</strong>.
        </p>

        <h2>What you can do with them</h2>
        <p>
          Open the basket to:
        </p>
        <ul>
          <li><strong>Prepare Prompts</strong>: add your own context, then copy or download everything at once</li>
          <li><strong>Create workflow</strong>: turn the prompts into steps that you can reorder and add notes to</li>
          <li><strong>Copy Install Command</strong>: install them as Claude Code skills from your terminal</li>
          <li><strong>MD Files</strong> or <strong>Skills ZIP</strong>: download one file per prompt</li>
          <li>Remove single prompts, or use <strong>Clear All</strong> to start over</li>
        </ul>

        <h2>Where the basket is kept</h2>
        <p>
          The basket is saved in your browser and is still there when you come back. It is not sent
          to us, so it does not follow you to another browser or device, and clearing your browsing
          data empties it.
        </p>
        <p>
          To keep a library that is available everywhere, with your own prompts and named
          collections, see <a href="https://pro.jeffreysprompts.com">JeffreysPrompts Pro</a>.
        </p>

        <h2>Next steps</h2>
        <ul>
          <li>
            <Link href="/help/prompts/exporting">Export your basket as Markdown or Skills</Link>
          </li>
          <li>
            <Link href="/help/getting-started/using-prompts">Learn how to use prompts effectively</Link>
          </li>
        </ul>
      </ArticleContent>
    </HelpLayout>
  );
}
