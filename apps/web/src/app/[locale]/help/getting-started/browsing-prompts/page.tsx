import type { Metadata } from "next";
import Link from "next/link";
import { HelpLayout, ArticleContent } from "@/components/help/HelpLayout";

export const metadata: Metadata = {
  title: "Browsing and Finding Prompts - Help Center",
  description: "Learn how to browse, search, and discover prompts on JeffreysPrompts.com.",
};

export default function BrowsingPromptsPage() {
  return (
    <HelpLayout
      title="Browsing and Finding Prompts"
      category="getting-started"
    >
      <ArticleContent>
        <p className="lead">
          All free prompts are on the <Link href="/prompts">home page</Link>. Search for one, or
          narrow the list down.
        </p>

        <h2>Search</h2>
        <p>
          Search looks at titles, descriptions, tags, and the text of the prompts, and it forgives
          small typing mistakes. Open it from any page:
        </p>
        <ul>
          <li>Click the magnifying glass at the top of the page, or <strong>Search</strong> at the bottom on a phone</li>
          <li>Press <kbd>Cmd+K</kbd> on a Mac or <kbd>Ctrl+K</kbd> on Windows and Linux, or just <kbd>/</kbd></li>
        </ul>
        <p>
          It also finds bundles and workflows.
        </p>

        <h2>Filters</h2>
        <p>
          Above the list you can choose a category (such as ideation, debugging, documentation,
          refactoring, or testing) and one or more tags. <strong>Clear filters</strong> brings back
          the complete list. The menu next to it changes the order, for example to show the newest
          prompts first.
        </p>

        <h2>Bundles and workflows</h2>
        <ul>
          <li><Link href="/bundles">Bundles</Link> are groups of prompts that belong together</li>
          <li><Link href="/workflows">Workflows</Link> are prompts to run one after another, with notes for each step</li>
        </ul>

        <h2>Keyboard shortcuts</h2>
        <p>
          Press <kbd>?</kbd> on any page to see all of them.
        </p>

        <h2>Next steps</h2>
        <ul>
          <li>
            <Link href="/help/getting-started/using-prompts">Learn how to use prompts effectively</Link>
          </li>
          <li>
            <Link href="/help/prompts/saving-to-basket">Learn about saving prompts to your basket</Link>
          </li>
        </ul>
      </ArticleContent>
    </HelpLayout>
  );
}
