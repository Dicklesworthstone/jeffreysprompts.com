<div align="center">

<img src="illustration.webp" alt="JeffreysPrompts.com - A friendly robot shopping for prompts in a cozy prompt shop, with shelves of labeled prompt scrolls and a terminal showing 'jfp export idea-wizard'">

# JeffreysPrompts.com

**A curated collection of battle-tested prompts for agentic coding**

[![Next.js](https://img.shields.io/badge/Next.js-16-black?style=flat-square&logo=next.js)](https://nextjs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react)](https://react.dev/)
[![Bun](https://img.shields.io/badge/Bun-1.x-FBF0DF?style=flat-square&logo=bun)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?style=flat-square&logo=typescript)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT%2BOpenAI%2FAnthropic%20Rider-blue.svg?style=flat-square)](./LICENSE)

---

*"Where'd you get that prompt?! It's lovely!"*<br>
*"Oh, this old thing? I got it at JeffreysPrompts.com."*

---

**Browse. Copy. Export markdown. Ship faster.**

</div>

## What is JeffreysPrompts.com?

JeffreysPrompts.com is a platform for discovering, copying, exporting, and operationalizing curated prompts for AI coding agents like Claude Code, Codex CLI, and Gemini CLI.

At the repo level, it's four closely related layers:

| Component | Purpose |
|-----------|---------|
| **Web App** | Browse, search, rate, share, and export prompts, bundles, and workflows |
| **CLI Tool (`jfp`)** | Agent-optimized command-line interface with JSON output, premium sync, and MCP server mode |
| **Shared Core Package** | Typed prompt registry, bundles, workflows, search, templates, and export helpers used by both app and CLI |
| **Rust Workspace** | In-progress Rust port of `jfp` with SQLite-backed local storage and feature-parity tracking |

Claude Code skills are managed separately in **Jeffrey's Skills.md** (`jsm`). JFP focuses on prompts and markdown export.

The current codebase also includes roadmap, ratings, review, sharing, referral, history, status, admin, moderation, appeals, DMCA, and support-ticket surfaces around the core prompt experience.

```
┌─────────────────────────────────────────────────────────────────────────┐
│                                                                         │
│   YOU                    jeffreysprompts.com                   AGENT    │
│    │                            │                                  │    │
│    ├─── Browse prompts ────────►│                                  │    │
│    │                            │                                  │    │
│    ├─── Copy/export ───────────►│────── jfp export ───────────────►│    │
│    │                            │            prompt.md             │    │
│    │◄───── Agent uses prompt ───│◄─────────────────────────────────│    │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## The Prompts

These prompts come from Jeffrey Emanuel's "My Favorite Prompts" series on Twitter. They're battle-tested patterns refined through extensive real-world usage with AI coding agents.

### The Idea Wizard

> *Generate 30 improvement ideas, rigorously evaluate each, distill to the very best 5*

The key insight: by forcing the agent to generate many ideas and then critically evaluate them, you get much better results than asking for "5 good ideas" directly.

### The README Reviser

> *Update documentation for recent changes, framing them as "how it always was"*

Addresses documentation drift. The framing trick produces cleaner, more professional docs.

### The Robot-Mode Maker

> *Create an agent-optimized CLI for any project*

Builds what the agent would want to use, because it WILL be using it. JSON output, token efficiency, quick-start mode.

**...and more.** Each prompt includes when to use it, tips, and examples.

---

## Table of Contents

- [Quick Start](#quick-start)
  - [Web App](#web-app)
  - [CLI Tool](#cli-tool)
- [Features](#features)
  - [Web App Features](#web-app-features)
  - [CLI Features](#cli-features)
- [The jfp CLI](#the-jfp-cli)
  - [Installation](#cli-installation)
  - [Commands](#cli-commands)
  - [Robot Mode](#robot-mode)
- [Architecture](#architecture)
  - [TypeScript-Native Prompts](#typescript-native-prompts)
  - [Monorepo Layers](#monorepo-layers)
  - [Project Structure](#project-structure)
  - [API Surface](#api-surface)
- [Development](#development)
  - [Prerequisites](#prerequisites)
  - [Setup](#setup)
  - [Quality Gates](#quality-gates)
- [The Making-Of Page](#the-making-of-page)
- [Design Philosophy](#design-philosophy)
- [Contributing](#contributing)
- [License](#license)

---

## Quick Start

### Web App

Visit **[jeffreysprompts.com](https://jeffreysprompts.com)** to:

1. Browse all prompts with search and filtering
2. Copy a prompt, or fill its required variables in the preparation editor
3. Add prompts to your basket for bulk export
4. Download Markdown files or Claude skills
5. Use **Share Collection** in the basket to name and share an ordered selection of up to 50 prompts

Collection links support optional passwords and expiration dates. Recipients can copy the
complete selection, add it to their own basket, or download its Markdown and skills.
Manage and revoke your links at `/settings/shared`. A shared collection keeps its original
membership and order while using the current catalog's prompt text; later basket changes
do not alter an existing link.

Quick copy uses saved template values and authored defaults. Missing or invalid inputs
open the preparation editor, and drafts are rendered locally in the browser.

### CLI Tool

```bash
curl -fsSL "https://jeffreysprompts.com/install-cli.sh?$(date +%s)" | bash
```

Usage:

```bash
# List all prompts
jfp list

# Fuzzy search
jfp search "brainstorm"

# View a prompt
jfp show idea-wizard

# Copy to clipboard
jfp copy idea-wizard

# Interactive mode (fzf-style)
jfp i
```

### Skills (JSM)

Claude Code skills are managed in **Jeffrey's Skills.md** (`jsm`). Use JFP for prompts and markdown export; use JSM for skills management.

---

## Features

### Web App Features

| Feature | Description |
|---------|-------------|
| **SpotlightSearch** | `Cmd+K` command palette with fuzzy search |
| **One-Click Copy** | Copy any prompt with animated feedback |
| **Basket System** | Collect multiple prompts for bulk export |
| **My Prompts** | Save and reopen personal templates on this device, import editable JSON, and prepare Markdown or SKILL.md |
| **Bundles & Workflows** | Explore grouped prompt packs and multi-step prompt workflows |
| **Ratings & Reviews** | Community scoring, summaries, and leaderboard views |
| **Sharing & History** | Share prompts/bundles/workflows and track recently viewed content |
| **Discovery Surfaces** | Featured, trending, and personalized "For You" views |
| **Roadmap, Status** | Public product roadmap and status pages (need Redis storage) |
| **Category Filters** | Filter by ideation, documentation, automation, etc. |
| **Tag Filters** | Multi-select tags for precise filtering |
| **Dark Mode** | Automatic theme detection with manual toggle |
| **Mobile Optimized** | Touch-friendly UI with bottom sheets |
| **Markdown + SKILL Export** | Download prompts as `.md` or Claude Code `SKILL.md` bundles |

### CLI Features

| Feature | Description |
|---------|-------------|
| **JSON Output** | `--json` flag on every command for agent parsing |
| **Fuzzy Search** | fzf-style interactive search |
| **Quick Start** | No args shows intuitive help in ~100 tokens |
| **TTY Detection** | Auto-switches to JSON when piped |
| **MCP Server Mode** | `jfp serve` exposes the catalog in MCP prompt pickers, as readable resources, and through search and render tools |
| **Registry Cache + Refresh** | Local cache status/refresh flow for public registry data |
| **Collections, Notes, Sync (Pro)** | Premium account features for saving and organizing prompts |
| **Graph + Impact Tools** | Inspect prompt relationships and export dependency graphs |
| **Single Binary** | Bun-compiled, no runtime dependencies |
| **Cross-Platform** | Linux, macOS, Windows builds |
| **Cost Estimator (Pro)** | Estimate tokens and USD cost per prompt |

### CLI: Free vs Premium (Paid)

The `jfp` CLI is **open source** and **builds without any Pro account**. Pro is only required to authenticate and access private/premium cloud data.

Premium features require an active Pro subscription (**$10/month**) at:
https://pro.jeffreysprompts.com/pricing

If you are not subscribed, Pro commands still exist but will return a clear upgrade hint. The CLI remains fully usable for the public registry without login.

**Free (no subscription required):**
- `jfp list`, `jfp search`, `jfp show`, `jfp copy`, `jfp export`, `jfp render`, `jfp suggest`
- `jfp bundles`, `jfp bundle`, `jfp categories`, `jfp tags`, `jfp random`
- `jfp impact`, `jfp graph export`, `jfp serve`, `jfp config`
- `jfp status`, `jfp refresh`, `jfp open`, `jfp doctor`, `jfp about`, `jfp completion`, `jfp update-cli`
- `jfp i` (interactive browser)

**Premium (paid Pro required):**
- `jfp login`, `jfp logout`, `jfp whoami`
- `jfp save`, `jfp notes`, `jfp collections`, `jfp sync`
- `jfp recommend`
- `jfp packs`
- `jfp cost`
- `jfp tags suggest`, `jfp dedupe scan`
- `jfp list --mine`, `jfp search --mine`, `jfp list --saved`, `jfp search --saved`, `jfp search --all`

**Build (free):**
- `bun install`
- `bun run jfp.ts list`
- `bun build --compile ./jfp.ts --outfile jfp`

---

## The jfp CLI

### CLI Installation

**Quick install:**

```bash
curl -fsSL "https://jeffreysprompts.com/install-cli.sh?$(date +%s)" | bash
```

**Manual install:**

Download for your platform from GitHub Releases:

Linux x64:

```bash
curl -L https://github.com/Dicklesworthstone/jeffreysprompts.com/releases/latest/download/jfp-linux-x64 -o ~/.local/bin/jfp
chmod +x ~/.local/bin/jfp
```

macOS ARM:

```bash
curl -L https://github.com/Dicklesworthstone/jeffreysprompts.com/releases/latest/download/jfp-darwin-arm64 -o ~/.local/bin/jfp
chmod +x ~/.local/bin/jfp
```

### CLI Commands

```
jfp                           # Quick-start help
jfp help                      # Full documentation
jfp list                      # List all prompts
jfp list --category ideation  # Filter by category
jfp list --tag ultrathink     # Filter by tag
jfp list --json               # JSON output for agents

jfp search <query>            # Fuzzy search
jfp search "robot" --json     # JSON output
jfp search "improve" --category ideation --tag brainstorming,improvement  # Bun CLI: filtered search

jfp show <id>                 # Show full prompt
jfp show idea-wizard --json   # JSON output
jfp show idea-wizard --raw    # Just the prompt text

jfp random                    # Pick a random prompt
jfp random --category testing # Filtered random prompt

jfp copy <id>                 # Copy to clipboard
jfp export <id>               # Export as markdown
jfp export <id> --format md   # Export as markdown (explicit)
jfp export --bundle getting-started --stdout  # Bun CLI: print the curated bundle in order
jfp export idea-wizard readme-reviser --bundle kickoff  # Bun CLI: write kickoff.md
jfp render <id>               # Fill prompt variables/context
jfp suggest "<task>"          # Task-based recommendations
jfp suggest "release notes" --category documentation --tag release  # Bun CLI: filtered suggestions

jfp status                    # Registry cache status
jfp refresh                   # Refresh cached registry
jfp config list               # Show CLI configuration
jfp config get registry.url   # Read a config key

jfp recommend                 # Personalized recommendations (Pro)
jfp recommend idea-wizard     # Related prompts (Pro)
jfp cost idea-wizard          # Estimate tokens + cost (Pro)
jfp cost --alerts             # Show recent budget alerts (Pro)

jfp login                     # Authenticate with JeffreysPrompts Pro
jfp logout                    # Clear local credentials
jfp whoami                    # Show current account
jfp save <id>                 # Save a prompt to your library (Pro)
jfp notes <id> --add "..."    # Add personal notes (Pro)
jfp sync                      # Sync premium library locally (Pro)
jfp collections               # Manage collections (Pro)

jfp impact <id>               # Show downstream dependencies
jfp graph export              # Export prompt dependency graph

jfp packs --installed         # List installed premium packs (Pro)
jfp packs install <id>        # Install/subscribe to premium packs (Pro)
jfp packs update <id>         # Update a premium pack (Pro)
jfp packs changelog <id>      # View a pack changelog (Pro)

jfp i                         # Interactive browser (fzf-style)
jfp serve                     # Start MCP server on stdio
jfp serve --config            # Print Claude Desktop MCP config snippet

jfp categories                # List categories
jfp tags                      # List tags with counts
jfp tags suggest <id>         # Suggest tags/categories (Pro)
jfp dedupe scan               # Scan for duplicate prompts (Pro)

jfp completion --shell zsh    # Generate shell completion script

jfp --version
jfp --help
```

### Estimate a prepared prompt's cost (Bun CLI)

`jfp cost` accepts the same `--VAR=value`, `--fill`, `--context`, `--stdin`, and
`--max-context` inputs as `jfp render`. It resolves authored and dynamic defaults,
reads explicit file variables, validates required inputs and select choices, and
counts the completed prompt with its context headers and truncation notes.
Every placeholder needs a value; optional inputs can be explicitly empty.

```bash
jfp cost custom-review --TARGET=Atlas --FILE=./changes.txt --output-tokens 1200
jfp cost idea-wizard --context ./notes.txt --model gpt-4o-mini --json
cat ./notes.txt | jfp cost idea-wizard --stdin --max-context 204800
jfp cost <account-prompt-id> --prompt-source user --TARGET=Atlas --json
```

`--prompt-source registry`, `local`, `user`, `premium`, or `cache` selects the
same document used by show/render/export, including when IDs collide. JSON adds
source and preparation metadata without including input values, file contents,
or the rendered prompt. Account content and Pro entitlement are checked again
after input preparation, before results or budget alerts are written.

Prepared text uses the existing approximate token heuristic (one token per four
UTF-16 code units after trimming). Unchanged plain prompts retain their authored
token estimate; `--input-tokens` overrides the count after input validation.
`--price-in` and `--price-out` override prices per 1,000 tokens. Estimates and
budget alerts are local calculations, with no model request or billable run.
Configured caps compare against this single estimate; the monthly cap does not
represent a cumulative spending ledger. Cost estimation requires a stored Pro
sign-in; `--list-models` and `--alerts` remain available without one.

### Premium library and offline scopes

The Bun CLI reads the canonical Pro `/api/cli/prompts` and `/api/cli/saved`
endpoints. `jfp sync` downloads every page, includes saved public-catalog prompts,
and preserves template variables alongside each prompt's `mine`, `saved`, and
`pack` memberships. Invalid or incomplete downloads leave the previous snapshot
intact.

`jfp list --mine`, `jfp list --saved`, and the corresponding search flags use
those memberships online and offline. `jfp search --all` includes installed
packs; a prompt can belong to more than one scope. Offline scope fallback requires
a complete snapshot for the current account and API endpoint, so switching
accounts cannot present another account's cache as the current library.
The cache stores a one-way account fingerprint, never the access token.

Older content-only caches remain available through `jfp search --local`, which
makes no network requests. Run `jfp sync` online once to enable verified personal
scopes. `jfp save <id>` uses the Pro bookmark API and updates saved membership
without discarding ownership, and saves serialize with syncs to avoid publishing
an older library over a newly saved prompt.

### Native account search and export

The Rust CLI can search owned prompts and bookmarks online, including words in
the full prompt body. Filters apply before the result limit. Combine `--mine`
and `--saved` for both scopes, or use `--all` to include installed packs and the
public/local catalog in the same ranked results:

```bash
jfp search "release review" --mine --json
jfp search "release review" --mine --saved --tag review --limit 5
jfp search "release review" --all
jfp search "release review" --local
```

Account results include their memberships and, when the service identifies the
origin, a `promptSource` value for `show`, `render`, `copy`, or `export`.
Public bookmarks use `promptSource: "registry"` to keep the published version
selected even when a local scratchpad prompt has the same ID. Pass that source
to the consuming command, for example `jfp show idea-wizard --prompt-source registry`.
Registry lookups use the installed public catalog and work offline; the default
lookup and `--prompt-source local` continue to include local overrides.
Ordinary searches and `--local` use the installed catalog without signing in or
contacting the account service. Use `jfp sync` to make your account library
available to explicit offline commands as described below.

Native exports accept account prompt IDs alongside public/local IDs. The default
lookup tries the installed catalog first, then a user document for UUIDs, and
finally a premium document when the user lookup returns not found. An explicit
source keeps the selection unambiguous:

```bash
jfp export <account-prompt-id> --prompt-source user --stdout
jfp export <account-prompt-id> --prompt-source premium --inputs inputs.json --output-dir ./prepared
jfp export idea-wizard <account-prompt-id> --bundle release-review --stdout
```

All selected documents and prepared inputs must resolve before export starts.
Private documents stay out of the installed SQLite catalog, retain their account
attribution, and are checked against the active session before publication.
`--all`, curated bundles, and workflows continue to use the installed catalog;
account exports require explicit prompt IDs.

### Native account sync and offline use

The Rust CLI downloads a complete owned, saved, and pack library with `jfp sync`.
It keeps full template definitions, including authored input constraints and
guidance, in a separate private SQLite snapshot. Every page must validate before
the new snapshot replaces the previous one. A failed download or a session
change leaves the last complete snapshot usable; a successful empty download
removes stale entries.

```bash
jfp sync
jfp sync --status --json
jfp list --saved --offline
jfp search "release review" --mine --saved --offline --json
jfp search "release review" --all --offline
```

Offline search results return `promptSource: "cache"`. Pass that source to
`show`, `render`, `copy`, or `export` to use the exact cached template without a
network request or a local scratchpad override. For an ID stored in `PROMPT_ID`:

```bash
jfp show "$PROMPT_ID" --prompt-source cache --json
jfp render "$PROMPT_ID" --prompt-source cache --PROJECT=Atlas
jfp export "$PROMPT_ID" --prompt-source cache --inputs inputs.json --stdout
```

Each native snapshot is bound to its API endpoint and account. Stored login
sessions keep their snapshot across token rotation; an environment `JFP_TOKEN`
gets its own one-way fingerprint. Offline reads can use an expired local session
without trying to refresh it. They require a matching complete snapshot and
check that the selected session has not changed before returning private data.
Run `jfp sync` online when the requested account has no complete snapshot.
Use `jfp sync --force` to repair an incomplete or invalid snapshot row; the
replacement still requires a complete successful download.

Native snapshots live under the configured `library/native/` directory. They do
not enter the public `jfp.db`, its JSONL backups, or the Bun CLI's JSON snapshot.
Account discovery (`list --mine/--saved` and `search --mine/--saved/--all`)
also uses a complete matching snapshot when a library request loses its
connection or receives a server error. Results explicitly report `offline`,
`lastSync`, a cache warning, and `promptSource: "cache"`; human output includes
the snapshot date. Partial online pages are discarded together before cached
results are selected, and discovery never overwrites the saved snapshot.
Authorization failures, rate limits, redirects, malformed responses, and
account changes remain errors. A successful empty online response remains
empty. Rendering, exporting, mutations, and synchronization retain their
explicit source and online/offline selection.

Account template constraints are validated for both online and cached use.
Server-authored file defaults are discarded: provide a file path explicitly
when preparing a file input, so downloading a template cannot choose a file on
your machine.

### Native bookmarks

The Rust CLI can save and remove public or account prompts, with personal labels
and a rating. Labels belong to the bookmark; the prompt's authored tags stay
separate. Ratings accept half-point increments from 0 to 5, or `none` to clear.

```bash
jfp save idea-wizard --labels planning,reuse --rating 4.5
jfp save "$PROMPT_ID" --clear-labels --rating none
jfp unsave "$PROMPT_ID"
jfp list --saved --offline --json
```

A confirmed save updates an existing complete native snapshot, including the
full template and bookmark metadata. Removing a bookmark retains any owned or
pack membership for the same prompt. These changes serialize with sync and
preserve the timestamp of the last complete download. If the remote mutation
succeeds but the local snapshot cannot be updated, the command reports success
with a cache warning; run `jfp sync` to reconcile offline use. Saving one prompt
does not create a complete account snapshot. Public IDs select the installed
catalog even when a scratchpad prompt shadows that ID.

### Native premium packs

The Rust CLI can browse premium packs, inspect their prompts and changelogs,
subscribe, download new versions, and unsubscribe. Installed-pack listings
compare the server version with the actual downloaded contents, so a missing or
stale offline cache appears as an available update.

```bash
jfp packs
jfp packs --installed --json
jfp packs show "$PACK_ID"
jfp packs install "$PACK_ID" --tool claude-code
jfp packs update "$PACK_ID"
jfp packs changelog "$PACK_ID"
jfp packs uninstall "$PACK_ID"
jfp search "review" --all --offline
jfp render "$PACK_PROMPT_ID" --prompt-source cache --var PROJECT=Atlas
```

`subscribe` aliases installation; `remove` and `unsubscribe` alias removal.
Install and update fetch the pack's current templates and refresh the complete
account snapshot. Uninstall also reconciles the complete library, retaining
prompts that still belong to another pack, your own library, or your bookmarks.
The new contents and downloaded-version record become visible together. Pack
templates preserve their authored variables and guidance; server-authored file
defaults never read files on your machine.

If the server confirms installation or removal but the offline refresh fails,
the previous complete snapshot stays available and JSON reports `cache.ok: false`.
An explicit `packs update` exits unsuccessfully until its new contents are cached.
Use `--prompt-source cache` to render, copy, or export a downloaded pack prompt,
including IDs that are not UUIDs. Managing subscriptions requires an online
Premium session; consuming an existing account snapshot does not.

### Native personal notes

The Rust CLI can read, add, and remove private notes on public or account prompts.
The service checks prompt access, so notes work for personal prompts that have
never been downloaded to this machine.

```bash
jfp notes idea-wizard
jfp notes idea-wizard --add "Use this before reviewing the release plan."
jfp notes idea-wizard --delete "$NOTE_ID"
jfp notes "$PROMPT_ID" --json
```

Notes use the active account session and require an online connection. Additions
are trimmed and limited to 10,000 characters. A changed login or an invalid server
receipt prevents the command from reporting a successful mutation.

### Native collections

Use the Rust CLI to list, inspect, create, and populate account collections.
Collection names can contain spaces or other Unicode characters.

```bash
jfp collections
jfp collections create "Release review" --description "Prompts for the next release"
jfp collections add "Release review" idea-wizard
jfp collections "Release review" --add "$PROMPT_ID"
jfp collections "Release review" --json
jfp collections export "Release review" --stdout
jfp collections "Release review" --export
```

Exports contain reusable Markdown templates in collection order, with public
or account attribution, variable guidance, and usage notes. The command
resolves every member and checks all destination paths before publishing files;
unavailable members and incomplete responses fail visibly. `--stdout` streams
the combined document, while `--json` returns structured results. Collection
management and export currently require an online account session. Skill
exports are handled by `jsm`.

### Native recommendations

The Rust CLI can recommend related prompts or discover prompts based on your
synced bookmarks and explicit tag/category preferences. Each result explains
the tags, category, author, or featured status that contributed to its ranking.

```bash
jfp sync
jfp recommend --json
jfp recommend idea-wizard --limit 10
jfp recommend --prefer-tags review,testing --exclude-categories communication
jfp recommend --prefer-categories documentation --exclude-tags beginner
```

Recommendations use the installed catalog and the active account's complete
native snapshot. Only saved prompts contribute personal interests; owned or
pack prompts alone do not. Saved prompts are excluded from discovery results,
and recent saves have more influence. Without saved interests or preferences,
the command shows featured prompts and explains when a sync is needed.
Preference exclusions apply to the personalized feed; supplying a seed selects
related mode and reports that preference filters are ignored. Results are capped
at 50 and use prompt IDs to break equal scores consistently.

An active stored Premium sign-in is required. Ranking and cached-library reads
run locally; an expiring sign-in can refresh through the account service. An
opaque `JFP_TOKEN` does not establish a Premium tier for this local feature.

### Local Markdown prompts

With the Bun CLI, save a Markdown file in `~/.config/jfp/local/` to use it with
`jfp search`, `jfp show`, `jfp render`, and `jfp serve`. The directory follows
`XDG_CONFIG_HOME` and can also be set with `localPrompts.dir`. The filename
supplies the default ID and title. For example, `release-review.md` can contain:

```markdown
---
title: Release review
tags: [release, review]
variables:
  - name: PROJECT
    label: Project
    type: text
    required: true
---
Review the release checklist for {{PROJECT}} and identify any missing steps.
```

Run `jfp render release-review --PROJECT=Atlas` to fill the template.
Frontmatter is optional. The body must contain at least 20 characters. A local
prompt with the same ID as a catalog prompt takes precedence on your machine.

### Use a workflow from the web builder

Choose **Create workflow** in the basket or **Customize as workflow** on a
bundle to save the selected prompts and open them in the builder. The handoff
preserves their order, repeated bundle steps, and bundle guidance. Your existing
draft asks for confirmation before replacement; cancelling keeps the incoming
definition in **My workflows** for later. The definition is saved before
navigation, so it remains recoverable if opening the builder fails.

Basket preparation also survives **Back to basket** and closing the sidebar
within the current page. Changing the selection starts a fresh preparation.
Filled inputs and extra context remain in memory for that session.

Use **Save to My workflows** to keep a reusable workflow on the current browser/device,
or **Save as copy** to retain a separate version. The **My workflows** tab lets
you reopen, duplicate, remove, or download saved definitions. Saving preserves
ordered and repeated steps, handoff notes, and guidance; filled variables, file
contents, extra context, and private shared prompt snapshots are not stored in
the saved definition. Save failures and stale-edit conflicts remain visible so
you can download editable JSON or save a separate copy without losing edits.

In the workflow builder, choose **Download editable JSON** and place the
`*.workflow.json` file in the Bun CLI's local prompt directory. Run
`jfp workflows` to find its ID, `jfp workflow <id>` to read the steps, or
`jfp export --workflow <id> --stdout` to render the chain as Markdown.
Steps reference prompt IDs and can use local Markdown or JSON prompts.
A local workflow with a matching ID takes precedence until you remove its file.
To edit a CLI workflow in the browser, run `jfp export --workflow <id> --format json`
and choose **Import workflow JSON** in the workflow builder. The file contains the step
references and notes, so private prompt bodies stay on their existing device.

Choose **Share Workflow** to create a link for a reusable workflow of up to 200 steps,
with optional password protection and expiration. The saved definition preserves its title,
ordered and repeated steps, handoff notes, and usage guidance. Later edits do not change
the link; prompt text follows the current catalog. Filled variables, uploaded file contents,
and additional context are excluded from the shared definition.

Recipients can prepare each step, copy or download the complete Markdown or SKILL.md,
and choose **Customize workflow** to edit a separate draft. Editable JSON retains the
reusable definition for import into the builder or CLI. Manage and revoke links at
`/settings/shared`.

The Bun CLI's `search` and `suggest` commands combine `--category` with any requested
`--tag` values before applying result limits. Tags can be comma-separated or repeated.
Search keeps these filters for local prompts, current-account library scopes, and offline
fallback; semantic suggestions rerank only matching candidates.

### Use saved workflows offline

After an online visit has cached the catalog, the standalone offline reader can
open **My workflows** from the same browser. Select a saved workflow, curated
workflow, bundle, or basket and choose its preparation action to fill inputs for
the complete chain. Repeated prompts have independent step inputs; handoff notes
and usage guidance remain in the exported document.

Prepared chains support copy, Markdown, and SKILL.md downloads. Required inputs,
select choices, and text-file limits are checked before producing the complete
result. Missing catalog prompts are shown explicitly and prevent a partial chain
from being presented as complete. Original-template actions remain available.

**Download editable JSON** recovers a saved definition even when its prompt
catalog is unavailable. These files contain reusable step references and guidance.
Filled variables, uploaded text, and extra context stay in memory and reset when
the selection or saved definition changes, including changes from another tab.

### Prepare Prompts, Collections, and Bundles

Choose **Prepare Prompts** in the basket to fill required inputs, select options,
load text files, and add context before copying or downloading a complete collection.
Bundle pages and shared prompt, bundle, and collection pages expose the same preparation
controls. Repeated uses in a bundle can have different inputs. Preparation runs locally
and works with the catalog already loaded in the browser; filled values are kept in
the current preparation session.

Prepared downloads include complete Markdown documents, individual Markdown or skill
ZIPs for collections, and a combined SKILL.md for bundles. Bundle exports retain their
author, version, instructions, and prompt order. Original template downloads remain
available separately and preserve reusable placeholders.

The Bun CLI also accepts `--inputs <file>` and `--fill` for individual prompts,
multiple IDs, `--all`, and curated or named bundles:

```bash
jfp export idea-wizard readme-reviser --inputs inputs.json --output-dir ./prepared
jfp export --bundle getting-started --inputs inputs.json --stdout
jfp export idea-wizard --fill --stdout
```

For prompt selections and bundles, keys under `steps` are prompt IDs. Shared variables
apply to every selected prompt; per-prompt variables override them, and context is
appended literally:

```json
{
  "variables": { "PROJECT_NAME": "My project" },
  "steps": {
    "idea-wizard": {
      "context": "Focus on the first release and the deployment constraints."
    },
    "readme-reviser": {
      "variables": { "PROJECT_NAME": "Public documentation" }
    }
  }
}
```

File-type variable values in CLI input JSON are local file paths; path-type values remain
literal strings. Workflow exports continue to use their authored step IDs. The complete
selection is validated before output files are written. Omit both preparation flags to
export the original reusable templates.

### Robot Mode

The CLI is designed **agent-first**. When an AI coding agent uses `jfp`:

**TTY Detection:**
```bash
# Human in terminal — gets pretty output
jfp search "brainstorm"

# Agent piping output — automatically gets JSON
results=$(jfp search "brainstorm")
echo $results | jq '.results[0].id'
```

**Structured Errors:**
```json
{
  "error": "prompt_not_found",
  "message": "No prompt with id 'foo-bar'",
  "suggestions": ["foo-baz", "idea-wizard"],
  "exitCode": 1
}
```

**Exit Codes:**

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | Not found (prompt) |
| 2 | Invalid arguments |
| 3 | Export failed |
| 4 | Network error |
| 5 | Permission denied |

**Quick Start Output (~100 tokens):**
```
jfp — Jeffrey's Prompts CLI

QUICK START:
  jfp list                    List all prompts
  jfp search "idea"           Fuzzy search
  jfp show idea-wizard        View full prompt
  jfp export idea-wizard      Export as markdown

ADD --json TO ANY COMMAND FOR MACHINE-READABLE OUTPUT

EXPLORE:
  jfp i                       Interactive browser (fzf-style)

MORE: jfp help | Docs: jeffreysprompts.com
```

---

## Architecture

### TypeScript-Native Prompts

Prompts are defined as TypeScript objects, not markdown files:

```typescript
// packages/core/src/prompts/registry.ts

export const prompts: Prompt[] = [
  {
    id: "idea-wizard",
    title: "The Idea Wizard",
    description: "Generate 30 ideas, rigorously evaluate, distill to best 5",
    category: "ideation",
    tags: ["brainstorming", "improvement", "ultrathink"],
    author: "Jeffrey Emanuel",
    twitter: "@doodlestein",
    version: "1.0.0",
    featured: true,
    difficulty: "intermediate",
    estimatedTokens: 500,
    created: "2025-01-09",
    content: `Come up with your very best ideas for improving this project...`,
    whenToUse: [
      "When starting a new feature or project",
      "When reviewing a codebase for improvements",
    ],
    tips: [
      "Run this at the start of a session for fresh perspective",
      "Combine with ultrathink for deeper analysis",
    ],
  },
];
```

**Why TypeScript-native?**

| Benefit | Explanation |
|---------|-------------|
| **Type Safety** | TypeScript catches missing fields, typos at compile time |
| **IDE Support** | Full autocomplete for categories, tags, fields |
| **No Parsing** | No gray-matter, no markdown AST, no regex |
| **Single Source** | The data IS the code |

### Monorepo Layers

The repo is organized around a shared data/model layer with multiple consumers:

| Layer | Location | Responsibility |
|-------|----------|----------------|
| **Core** | `packages/core` | Prompt registry, bundles, workflows, search, templates, export, cost helpers |
| **TypeScript CLI** | `packages/cli` + `jfp.ts` | Human/agent CLI commands, auth flows, premium sync, MCP server mode |
| **Next.js App** | `apps/web` | Public web UI, API routes, install script, public pages, internal ops surfaces |
| **Rust CLI Port** | `crates/jfp` | Parallel implementation of `jfp` with SQLite storage and parity tracking |

The web app prebuild step validates prompt data and generates `registry.json` / `registry.manifest.json` from `packages/core`, keeping the published registry aligned with the typed source data.

In the Bun CLI, `jfp config set registry.verifyIntegrity true` enables SHA-256 verification of full registry downloads. Run `jfp refresh` to fetch a verified snapshot. For a mirror, configure `registry.remote` and `registry.manifestUrl` together. A failed check preserves the previous verified cache, with the bundled catalog available on a first run. Verification defaults to off for compatibility with feeds that publish no manifest.

The Rust CLI ships an offline catalog. Its `jfp refresh` command installs public prompts and ordered bundle memberships together in SQLite, preserving saved prompts and local overrides. Run `jfp bundles` or `jfp bundle <id>` to see the installed groups.

Native CLI settings live in `config.toml`, separate from the Bun CLI's `config.json`.
Use `jfp config path` to locate the file. The native CLI honors `XDG_CONFIG_HOME`,
then `JFP_HOME/.config`, then the user's `.config` directory. Configuration reads
include defaults; writes validate types and update the file atomically under a
lock so concurrent commands retain each other's changes.

```bash
jfp config set registry.url https://example.com/api/prompts
jfp config set registry.timeoutMs 5000
jfp config set registry.cacheTtl 3600
jfp refresh
jfp status
```

`registry.url` and `registry.remote` select the same endpoint. The refresh timeout
covers the complete response, and `status` uses the configured cache lifetime in
seconds. `JFP_REGISTRY_URL` and `JFP_CACHE_TTL` override these settings for the
current process without being saved by unrelated configuration edits. Native
`output.json` and `output.color` settings control ordinary command output;
explicit document streams and MCP retain their own output contracts. A malformed
configuration returns an error instead of silently selecting another registry;
`jfp config path` and `jfp config reset` remain available for recovery.

The native Rust binary also supports `jfp serve` over MCP stdio. It exposes the
installed SQLite catalog through native prompt pickers, `prompt://<id>` resources,
and the `search_prompts` and `render_prompt` tools. Run `jfp serve --config` for a
client configuration snippet. `jfp refresh` and `jfp import-jsonl` updates become
visible to an existing server on its next catalog request. MCP variables and
context are supplied as text; file variables never read paths on the server.

### Project Structure

```
jeffreysprompts.com/
├── README.md
├── AGENTS.md                      # Rules for AI agents
├── PLAN_TO_MAKE_...md             # Detailed implementation blueprint
├── Cargo.toml                     # Rust workspace for jfp port
├── package.json
├── bun.lock
│
├── jfp.ts                         # CLI entrypoint
├── jfp.test.ts                    # CLI tests
├── crates/
│   └── jfp/                       # Rust CLI port
├── packages/
│   ├── core/                      # Shared prompt data, search, export, templates
│   └── cli/                       # TypeScript CLI commands and helpers
│
├── .claude/
│   └── skills/                    # Internal authoring helpers (not shipped)
│       ├── prompt-formatter/
│       │   └── SKILL.md
│       └── skill-maker/
│           └── SKILL.md
├── apps/
│   └── web/                       # Next.js 16 App
│       ├── src/
│       │   ├── app/               # App Router pages
│       │   ├── components/        # React components
│       │   ├── hooks/             # Client hooks for filters, ratings, history, etc.
│       │   └── lib/               # Web-only stores and service modules
│       └── package.json
│
└── scripts/
    ├── build-cli.sh               # Build jfp binaries
    ├── build-data.ts              # Generate registry JSON assets
    ├── validate-prompts.ts        # Validate prompts/bundles/workflows
    └── extract-transcript.ts      # Extract Claude Code session
```

### API Surface

The Next.js app exposes more than just prompt listing endpoints. Current route groups include:

- `/api/prompts`, `/api/export`, `/api/featured`, `/api/skills/[id]`
- `/api/ratings`, `/api/reviews`, `/api/share`, `/api/history`
- `/api/roadmap`, `/api/referral/*`, `/api/status/*`, `/api/health/*`
- `/api/admin/*`, `/api/appeals`, `/api/dmca`, `/api/support/tickets`

Those APIs back public browsing features plus internal/admin workflows that live in the same monorepo.

Ratings, written reviews, share links, and request quotas use shared Redis storage when both
`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` are configured. Ratings keep
one vote per visitor and content item, and update votes and totals atomically
across server instances. Summary and leaderboard reads batch their requests;
prompt, bundle, and workflow summaries use the corresponding catalog.

A production build without those two settings leaves these features, support tickets,
the roadmap and the status page off the site (`siteHasStorage()` and the redirects in
`next.config.ts`). Add the settings and deploy again to bring them back.

Written reviews retain their text, helpful votes, author responses, and report
state across server instances. Edits apply only submitted fields; atomic ownership
and existence checks preserve concurrent changes and prevent deleted reviews
from being recreated by a stale edit. Review listing and summaries use shared
indexes, and deleted or reported reviews stop appearing in public results.

Operators can resolve reported written reviews at `/admin/moderation`. Configure
`JFP_ADMIN_TOKEN` and enter that token on the page; it is kept in the current
browser session. `JFP_ADMIN_ROLE` controls permissions: support can view the
queue, moderators can restore reviews, and admins can restore or remove them.
Restoration reinstates the review and its helpful votes in public results.
Decisions are checked against the displayed review version, so an intervening
edit or moderation action requires the operator to refresh before acting.

Support tickets require both Redis settings in production. Accepted requests,
customer conversations, and internal notes persist across server instances and
deployments. If persistence is missing or unavailable, the API returns a private
`503` response instead of claiming receipt. Process-local tickets remain available
for unconfigured development environments.

The support inbox at `/admin/tickets` uses the same administrator token and browser
session. Support, admin, and super-admin roles can open complete conversations,
reply to customers, add private notes, and change status. Each edit checks the
displayed ticket version and applies its reply, note, and final status together;
a concurrent change requires reloading while keeping the operator's draft.
The queue supports filtering, search, and indexed pagination; broad searches ask
for narrower filters instead of returning incomplete results. Customer replies
and support replies appear in the ticket conversation.

The contact form shows a ticket number and access token after acceptance; keep
both to recover the conversation at `/settings/tickets` from another browser.
A verified lookup restores the full thread and enables replies. Browser storage
failures leave the receipt visible. Refreshes and cross-tab updates preserve newer
conversations and newly saved ticket credentials. If a reply's delivery cannot be
confirmed, the page keeps its draft and requires a fresh conversation read before
another attempt.

With neither Redis setting present, ratings, reviews, and shares use process-local storage
for development. Once either setting is present, incomplete configuration or a
backend outage returns a temporary-unavailable response instead of accepting a
vote into a separate local store. Persistent deployments should configure both
settings and retain the Redis database across app deployments.

---

## Development

### Prerequisites

- **Bun** 1.x — JavaScript runtime and package manager
- **Node.js** 20+ — For Next.js compatibility
- **Git** — Version control

### Setup

```bash
# Clone the repository
git clone https://github.com/Dicklesworthstone/jeffreysprompts.com.git
cd jeffreysprompts.com

# Install dependencies
bun install

# Start development server
cd apps/web
bun run dev

# Run CLI in development
bun run jfp.ts list

# Build CLI binary
bun build --compile ./jfp.ts --outfile jfp
```

### Production anonymous identity

Set `JFP_USER_ID_SECRET` to a stable, high-entropy private value in the server
environment before deploying. `JFP_ANON_ID_SECRET` is also accepted as an alias;
the primary variable takes precedence when both are set. Keep the same value
across instances and deployments so anonymous ownership cookies and referral
links remain valid. Never expose this value through a `NEXT_PUBLIC_` variable or
commit it to the repository.

Production operations that require these signatures return `503` when no private
secret is configured. Public deployment metadata such as Vercel hostnames and
project IDs cannot serve as signing keys. Cookies and referral tokens issued by
older versions using those public fallbacks are intentionally rejected once a
private secret is configured; those visitors will receive a new anonymous
identity. Development uses an ephemeral random key if neither variable is set.

### Quality Gates

```bash
# Web app
cd apps/web
bun run test          # Unit tests (vitest + happy-dom)
bun run build         # Production build
bun run lint          # ESLint
bun run lint:all      # ESLint + Oxlint

# CLI
bun run test:cli
```

**Important:** Always use `bun run test`, never `bun test`. The latter bypasses vitest's DOM environment configuration.

---

## The Making-Of Page

Visit **[jeffreysprompts.com/how_it_was_made](https://jeffreysprompts.com/how_it_was_made)** for a unique meta-feature:

**The complete, unedited Claude Code session transcript** that designed, planned, and implemented this entire site — in a single day.

This page includes:

- **Session Statistics** — Duration, messages, tool calls, files edited, lines written
- **Visual Timeline** — Every message with expandable tool calls
- **Syntax Highlighting** — Code shown with proper highlighting
- **Annotations** — Commentary on key decisions and patterns
- **Extended Thinking** — Claude's reasoning process exposed

**Why this exists:**

1. **Transparency** — AI-assisted development shouldn't be a black box
2. **Education** — Learn prompt engineering from hundreds of real examples
3. **Meta-demonstration** — The prompts on this site helped build this site

---

## Design Philosophy

### 1. Agent-First, Human-Compatible

Every feature considers the AI agent user first:

- `--json` flag on every CLI command
- Quick-start mode is token-dense (~100 tokens)
- Predictable response shapes
- Meaningful exit codes

### 2. Copy Is King

The primary action is copying prompts:

- Copy button prominent on every card
- One-click with visual feedback
- Bulk export for collections

### 3. Prompts First, Skills Elsewhere

JFP is for prompt discovery, copying, and markdown export:

- Clean, shareable markdown export
- Clear boundary: prompts in JFP, skills in JSM
- Agent-friendly CLI output

### 4. TypeScript-Native Data

No markdown files, no parsing:

- Type safety catches errors at compile time
- IDE autocomplete for all fields
- Single source of truth

### 5. Mobile Excellence

Following brennerbot.org patterns:

- Touch targets are 44px minimum
- Bottom sheet for mobile interactions
- No horizontal scroll
- iOS Safari visual viewport fixes

---

## Contributing

This project welcomes contributions, but please note:

**The prompts themselves are curated by Jeffrey Emanuel.** If you have a prompt suggestion, open an issue to discuss it first.

Use `/contribute` to author a prompt with typed placeholders. Each `{{VARIABLE}}` can have
a label, description, required flag, default, and text, multiline, select, file, or path input.
The form validates definitions and preserves them in downloaded JSON and GitHub submissions.
Use **My prompts** on that page (also linked from Settings) to keep multiple reusable
templates, reopen one for editing, or save an independent copy. **Import prompt JSON**
opens an editable definition from the CLI or a previous download, preserving its version,
metadata, and variable defaults. These templates are stored on this device; download JSON
to back them up or move them to another browser. Saving a personal template does not
publish it to the catalog.

**Cmd+K** also finds personal templates by their title, body, tags, author, usage notes,
examples, and input labels. Results are marked **Personal prompt** and open the exact
saved copy, even when multiple copies share a prompt ID. These links can be bookmarked
in the same browser; opening one asks before replacing an existing draft. Searches
selected from personal results stay in local recent searches and are not sent to the
account history service.

Once the offline reader has been cached, **My prompts** remains available during an
outage, including through `/contribute`. Search and prepare saved templates, copy the
result, or download Markdown, SKILL.md, and editable JSON without the public registry.
Prepared values stay in memory and are discarded if the selected saved copy changes
or is removed. Editing reusable definitions remains available in the connected editor.

Its preparation preview runs the same local compiler used by exports and can copy or
download prepared Markdown and SKILL.md. Preview values and context remain separate
from reusable templates and are never included in saved definitions or submissions.

**Bug fixes, performance improvements, and documentation enhancements** are always welcome via pull request.

Before contributing:

1. Read `AGENTS.md` for project conventions
2. Read `PLAN_TO_MAKE_JEFFREYSPROMPTS_WEBAPP_AND_CLI_TOOL.md` for architecture context
3. Run quality gates before submitting

---

## License

MIT License (with OpenAI/Anthropic Rider). See [LICENSE](LICENSE) for details.

---

<div align="center">

**[jeffreysprompts.com](https://jeffreysprompts.com)** — Curated prompts for agentic coding

Made with Claude Code by [@doodlestein](https://twitter.com/doodlestein)

</div>
