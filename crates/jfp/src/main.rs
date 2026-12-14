//! jfp - Agent-optimized CLI for JeffreysPrompts.com
//!
//! This is the Rust port of the jfp CLI, providing feature parity with the
//! original Bun/TypeScript implementation while adding robust SQLite storage
//! and improved performance.

use clap::{CommandFactory, Parser, Subcommand};
use std::io::IsTerminal;
use std::path::PathBuf;
use std::process::ExitCode;

use commands::prompt_detail::PromptSource;

mod commands;
mod config;
mod registry;
mod storage;
mod types;

/// jfp - Agent-optimized CLI for JeffreysPrompts.com
///
/// Browse, search, and use curated prompts for AI coding agents.
/// Supports JSON output for programmatic access.
#[derive(Parser, Debug)]
#[command(name = "jfp")]
#[command(version, about, long_about = None)]
#[command(propagate_version = true)]
struct Cli {
    /// Disable colored output
    #[arg(long, global = true)]
    no_color: bool,

    /// Output in JSON format (also enabled when stdout is not a TTY)
    #[arg(long, short, global = true)]
    json: bool,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// List all available prompts
    #[command(visible_alias = "ls")]
    List {
        /// Filter by category
        #[arg(long, short)]
        category: Option<String>,

        /// Filter by tag
        #[arg(long, short)]
        tag: Option<String>,

        /// Show only featured prompts
        #[arg(long)]
        featured: bool,

        /// Read prompts you own from your account library
        #[arg(long)]
        mine: bool,

        /// Read bookmarks from your account library (combine with --mine for both)
        #[arg(long)]
        saved: bool,

        /// Use your complete synced account snapshot without network access
        #[arg(long)]
        offline: bool,

        /// Maximum results after filtering
        #[arg(long, short, value_parser = clap::value_parser!(u32).range(1..))]
        limit: Option<u32>,
    },

    /// Search prompts by keyword
    Search {
        /// Search query
        query: String,

        /// Search prompts you own in your online account library
        #[arg(long)]
        mine: bool,

        /// Search bookmarks in your online account library
        #[arg(long)]
        saved: bool,

        /// Search the installed catalog and all account library memberships
        #[arg(long)]
        all: bool,

        /// Search only the installed public and local catalog, without using a session
        #[arg(long)]
        local: bool,

        /// Use installed prompts and complete synced account scopes without network access
        #[arg(long)]
        offline: bool,

        /// Filter by category
        #[arg(long, short)]
        category: Option<String>,

        /// Match any tag (repeatable or comma-separated)
        #[arg(long, short, value_delimiter = ',')]
        tag: Vec<String>,

        /// Maximum number of results
        #[arg(long, short, default_value = "10")]
        limit: usize,
    },

    /// Show details for a specific prompt
    Show {
        /// Prompt ID
        id: String,

        /// Select local, registry, cache (offline account snapshot), user, or premium. Defaults to local, then user/premium for UUIDs.
        #[arg(long, value_enum)]
        prompt_source: Option<PromptSource>,

        /// Show raw content only
        #[arg(long)]
        raw: bool,
    },

    /// Copy prompt content to clipboard
    Copy {
        /// Prompt ID
        id: String,

        /// Select local, registry, cache (offline account snapshot), user, or premium. Defaults to local, then user/premium for UUIDs.
        #[arg(long, value_enum)]
        prompt_source: Option<PromptSource>,

        /// Fill template variables interactively
        #[arg(long)]
        fill: bool,

        /// Set a template variable (repeatable; --NAME=value also works)
        #[arg(long = "var", value_name = "NAME=value", allow_hyphen_values = true)]
        variables: Vec<String>,
    },

    /// Render prompt with variable substitution
    Render {
        /// Prompt ID
        id: String,

        /// Select local, registry, cache (offline account snapshot), user, or premium. Defaults to local, then user/premium for UUIDs.
        #[arg(long, value_enum)]
        prompt_source: Option<PromptSource>,

        /// Fill variables interactively
        #[arg(long)]
        fill: bool,

        /// Append the contents of a context file
        #[arg(long)]
        context: Option<String>,

        /// Append context read from standard input
        #[arg(long)]
        stdin: bool,

        /// Maximum context size in bytes (0 to 10000000)
        #[arg(long, default_value_t = commands::render::DEFAULT_MAX_CONTEXT)]
        max_context: usize,

        /// Set a template variable (repeatable; --NAME=value also works)
        #[arg(long = "var", value_name = "NAME=value", allow_hyphen_values = true)]
        variables: Vec<String>,
    },

    /// Interactive prompt picker (fzf-style)
    #[command(visible_alias = "i")]
    Interactive,

    /// Export prompts to files
    #[command(after_help = "Prepared export example:\n  jfp export idea-wizard --inputs inputs.json --stdout\n\ninputs.json:\n  {\"variables\":{\"TARGET\":\"my-app\"},\"steps\":{\"idea-wizard\":{\"context\":\"Earlier findings.\"}}}\n\nFor prompt selections and bundles, steps are keyed by prompt ID. With\n--workflow, use authored step IDs instead. Per-step values override shared\nvalues; file variables are paths relative to the current directory.\nWithout --inputs or --fill, exports preserve the original templates.")]
    Export {
        /// Prompt IDs to export (or 'all')
        ids: Vec<String>,

        /// Select local, registry, cache (offline account snapshot), user, or premium documents
        #[arg(long, value_enum)]
        prompt_source: Option<PromptSource>,

        /// Export every prompt
        #[arg(long, conflicts_with = "ids")]
        all: bool,

        /// Export a curated bundle, or combine selected prompts into one named Markdown file
        #[arg(long, value_name = "NAME")]
        bundle: Option<String>,

        /// Export an ordered workflow as Markdown or a browser workflow JSON file
        #[arg(long, conflicts_with_all = ["ids", "all", "bundle"])]
        workflow: Option<String>,

        /// Compile using shared values and prompt-ID (or workflow step-ID) overrides from JSON
        #[arg(long, value_name = "PATH")]
        inputs: Option<PathBuf>,

        /// Prompt for missing inputs in a terminal
        #[arg(long)]
        fill: bool,

        /// Output format (md, skill, or json with --workflow)
        #[arg(long, short, default_value = "md")]
        format: String,

        /// Output directory
        #[arg(long, short)]
        output_dir: Option<String>,

        /// Write to stdout instead of files
        #[arg(long)]
        stdout: bool,
    },

    /// Export the prompt database to a JSONL backup
    ExportJsonl {
        /// Backup file (default: the JFP config directory's library/library.jsonl)
        #[arg(value_name = "PATH")]
        path: Option<PathBuf>,
    },

    /// Restore the prompt database from a validated JSONL backup
    ImportJsonl {
        /// Backup file; replaces the current prompt snapshot, including local prompts
        #[arg(value_name = "PATH")]
        path: Option<PathBuf>,
    },

    /// Inspect the local prompt database
    Db {
        #[command(subcommand)]
        command: DatabaseCommand,
    },

    /// Suggest prompts for a task
    Suggest {
        /// Task description
        task: String,

        /// Filter by category before ranking suggestions
        #[arg(long, short)]
        category: Option<String>,

        /// Match any tag (repeatable or comma-separated)
        #[arg(long, short, value_delimiter = ',')]
        tag: Vec<String>,

        /// Maximum suggestions
        #[arg(long, short, default_value = "5")]
        limit: usize,

        /// Use semantic search
        #[arg(long)]
        semantic: bool,
    },

    /// Discover related prompts or recommendations from your synced saves (Premium)
    Recommend {
        /// Installed prompt ID to use as the related recommendation seed
        id: Option<String>,

        /// Maximum recommendations (capped at 50)
        #[arg(long, default_value = "5")]
        limit: usize,

        /// Boost these tags (repeatable or comma-separated)
        #[arg(long, value_delimiter = ',')]
        prefer_tags: Vec<String>,

        /// Boost these categories (repeatable or comma-separated)
        #[arg(long, value_delimiter = ',')]
        prefer_categories: Vec<String>,

        /// Hide these tags (repeatable or comma-separated)
        #[arg(long, value_delimiter = ',')]
        exclude_tags: Vec<String>,

        /// Hide these categories (repeatable or comma-separated)
        #[arg(long, value_delimiter = ',')]
        exclude_categories: Vec<String>,
    },

    /// List available categories
    Categories,

    /// List tags or suggest metadata for an installed prompt (Premium)
    Tags {
        /// Action: list or suggest
        #[arg(default_value = "list")]
        action: String,

        /// Installed or local prompt ID for suggestions
        id: Option<String>,

        /// Maximum suggested tags (default: 6; suggest only)
        #[arg(long)]
        limit: Option<String>,

        /// Maximum similar prompts (default: 5; suggest only)
        #[arg(long)]
        similar: Option<String>,

        /// Minimum similarity from 0 to 1 (default: 0.35; suggest only)
        #[arg(long)]
        threshold: Option<String>,
    },

    /// Find likely duplicates in installed and local prompts (Premium)
    Dedupe {
        /// Action: scan
        #[arg(default_value = "scan")]
        action: String,

        /// Minimum similarity from 0 to 1 (default: 0.85)
        #[arg(long)]
        min_score: Option<String>,

        /// Maximum duplicate pairs (default: 50)
        #[arg(long)]
        limit: Option<String>,
    },

    /// List published prompt workflows
    Workflows,

    /// Read an ordered workflow with its handoff notes and complete prompts
    #[command(after_help = "Inputs example:\n  {\"variables\":{\"TARGET\":\"my-app\"},\"steps\":{\"review\":{\"variables\":{\"FILE\":\"./context.txt\"},\"context\":\"Earlier findings.\"}}}\n\nUse step IDs from jfp workflow <id> --json. Per-step values override shared\nvalues; CLI file variables are paths relative to the current directory.\nMCP render_workflow accepts literal file contents instead.")]
    Workflow {
        id: String,

        /// Compile using shared and per-step values from a JSON file
        #[arg(long, value_name = "PATH")]
        inputs: Option<PathBuf>,

        /// Prompt for missing inputs in a terminal
        #[arg(long)]
        fill: bool,
    },

    /// Export prompt dependencies from the installed catalog
    Graph {
        /// Graph action
        #[arg(default_value = "export")]
        action: String,
        /// Output format: json, dot, or mermaid
        #[arg(long, default_value = "json")]
        format: String,
        /// Include category and tag relationships
        #[arg(long)]
        include_meta: bool,
    },

    /// Show bundles and workflows that depend on a prompt
    Impact { id: String },

    /// List available bundles
    Bundles,

    /// Show bundle details
    Bundle {
        /// Bundle ID
        id: String,
    },

    /// Get a random prompt
    Random {
        /// Filter by category
        #[arg(long, short)]
        category: Option<String>,

        /// Filter by tag
        #[arg(long, short)]
        tag: Option<String>,

        /// Copy to clipboard
        #[arg(long)]
        copy: bool,
    },

    /// Show configuration
    Config {
        /// Action: get, set, list, reset, path
        #[arg(default_value = "list")]
        action: String,

        /// Config key
        key: Option<String>,

        /// Config value (for set)
        value: Option<String>,
    },

    /// Show registry cache status
    Status,

    /// Save a published or account prompt, or update its personal bookmark
    Save {
        /// Public prompt ID or account prompt UUID
        id: String,

        /// Replace personal bookmark labels with a comma-separated list
        #[arg(long)]
        labels: Option<String>,

        /// Clear all personal bookmark labels
        #[arg(long)]
        clear_labels: bool,

        /// Personal rating from 0 to 5 in half-star steps, or none to clear
        #[arg(long)]
        rating: Option<String>,
    },

    /// Remove an account bookmark without deleting an owned or pack prompt
    Unsave {
        /// Public prompt ID or account prompt UUID
        id: String,
    },

    /// Read, add, or remove private notes attached to a prompt
    Notes {
        /// Published or account prompt ID; a local copy is not required
        id: String,

        /// Add a personal note (up to 10,000 characters)
        #[arg(long)]
        add: Option<String>,

        /// Delete the note with this ID
        #[arg(long)]
        delete: Option<String>,
    },

    /// Browse, create, and export account prompt collections
    Collections {
        /// Collection name/ID, or create <name>, add <name> <prompt-id>, export <name>
        #[arg(num_args = 0..=3)]
        arguments: Vec<String>,

        /// Add a prompt to the named collection
        #[arg(long)]
        add: Option<String>,

        /// Export every collection member as Markdown
        #[arg(long)]
        export: bool,

        /// Export format (md; skill management is handled by jsm)
        #[arg(long, default_value = "md")]
        format: String,

        /// Print exported content instead of writing files
        #[arg(long)]
        stdout: bool,

        /// Description for a new collection
        #[arg(long)]
        description: Option<String>,
    },

    /// Browse, subscribe to, and update premium packs for offline use
    Packs {
        /// Pack ID, or list/show/install/subscribe/update/uninstall/changelog [pack-id]
        #[arg(num_args = 0..=2)]
        arguments: Vec<String>,

        /// List only installed packs
        #[arg(long)]
        installed: bool,

        /// Record the tool used to install or update the pack
        #[arg(long)]
        tool: Option<String>,
    },

    /// Download a complete account library for offline discovery and use
    Sync {
        /// Show local account sync status without network access
        #[arg(long)]
        status: bool,

        /// Refresh the complete snapshot even when its contents are unchanged
        #[arg(long)]
        force: bool,
    },

    /// Sign in to JeffreysPrompts using a browser verification code
    Login {
        /// Use device-code login (also the native default)
        #[arg(long)]
        remote: bool,

        /// Maximum time for the entire device login, in milliseconds
        #[arg(long, default_value_t = 120_000, value_parser = clap::value_parser!(u64).range(1..=2_147_483_647))]
        timeout: u64,
    },

    /// Show the identity of the current local session
    Whoami {
        /// Verify the active token and fetch its account from the premium service
        #[arg(long)]
        verify: bool,
    },

    /// Sign out locally and remove the stored session for both CLIs
    Logout {
        /// Also revoke the signed-out session's refresh token on the server
        #[arg(long)]
        revoke: bool,
    },

    /// Refresh local registry cache
    Refresh,

    /// Expose the installed prompt catalog as an MCP server over stdio
    #[command(long_about = "Expose prompts, resources and tools over MCP stdio.\n\nUses the same SQLite catalog as list/search/render, including local prompts.\nRun jfp refresh to install registry updates. Tool arguments are plain text;\nfile variables never read files on the server.\n\nClaude Desktop configuration:\n{\"mcpServers\":{\"jeffreysprompts\":{\"command\":\"jfp\",\"args\":[\"serve\"]}}}")]
    Serve {
        /// Print the MCP client configuration and exit
        #[arg(long = "config")]
        show_config: bool,
    },

    /// Check for CLI updates
    #[command(name = "update-cli")]
    UpdateCli {
        /// Only check, don't install
        #[arg(long)]
        check: bool,

        /// Force update even if current version
        #[arg(long)]
        force: bool,
    },

    /// Generate shell completions
    Completion {
        /// Shell type (bash, zsh, fish, powershell)
        #[arg(long, default_value = "bash")]
        shell: String,
    },

    /// Run environment diagnostics
    Doctor,

    /// Open prompt in browser
    Open {
        /// Prompt ID
        id: String,
    },

    /// About JeffreysPrompts
    About,
}

#[derive(Subcommand, Debug)]
enum DatabaseCommand {
    /// Verify SQLite integrity without changing prompt contents
    Check,
}

fn stylize(text: &str, ansi: &str, no_color: bool) -> String {
    if no_color {
        text.to_string()
    } else {
        format!("\x1b[{ansi}m{text}\x1b[0m")
    }
}

fn resolve_no_color(cli_no_color: bool) -> bool {
    resolve_no_color_from_sources(
        cli_no_color,
        std::env::var_os("JFP_NO_COLOR").is_some(),
        std::env::var_os("NO_COLOR").is_some(),
    )
}

fn resolve_no_color_from_sources(
    cli_no_color: bool,
    jfp_no_color_present: bool,
    no_color_present: bool,
) -> bool {
    cli_no_color || jfp_no_color_present || no_color_present
}

fn render_quick_start_help(no_color: bool) -> String {
    let title = stylize("jfp - Jeffrey's Prompts CLI", "1;36", no_color);
    let quick_start = stylize("QUICK START:", "1", no_color);
    let json_tip = stylize(
        "ADD --json TO ANY COMMAND FOR MACHINE-READABLE OUTPUT",
        "1",
        no_color,
    );
    let explore = stylize("EXPLORE:", "1", no_color);
    let more = stylize("MORE:", "1", no_color);

    format!(
        "{title}\n\n\
         {quick_start}\n\
           jfp list                    List all prompts\n\
           jfp search \"idea\"           Fuzzy search\n\
           jfp show idea-wizard        View full prompt\n\
           jfp export idea-wizard      Export as markdown\n\n\
         {json_tip}\n\n\
         {explore}\n\
           jfp i                       Interactive browser (fzf-style)\n\n\
         {more} jfp help | Docs: https://jeffreysprompts.com\n"
    )
}

/// Clap handles the fixed command options; normalize the documented dynamic
/// --NAME=value syntax only inside commands which compile prompt templates.
fn normalize_template_args(args: impl IntoIterator<Item = std::ffi::OsString>) -> Vec<std::ffi::OsString> {
    let mut result = Vec::new();
    let mut command = None;
    let mut option_value = false;
    let mut literal = false;
    for (index, argument) in args.into_iter().enumerate() {
        let text = argument.to_str().unwrap_or("");
        if index == 0 || literal || option_value {
            option_value = false;
            result.push(argument);
            continue;
        }
        if text == "--" {
            literal = true;
        } else if command.is_none() && !text.starts_with('-') {
            command = Some(text == "render" || text == "copy");
        } else if command == Some(true) {
            if matches!(text, "--context" | "--max-context" | "--var" | "--prompt-source") {
                option_value = true;
            } else if let Some((name, _)) = text.strip_prefix("--").and_then(|value| value.split_once('=')) {
                if commands::render::valid_variable_name(name)
                    && !matches!(name, "context" | "stdin" | "fill" | "json" | "help" | "version" | "var")
                {
                    result.push("--var".into());
                    result.push(std::ffi::OsString::from(&text[2..]));
                    continue;
                }
            }
        }
        result.push(argument);
    }
    result
}

fn main() -> ExitCode {
    let cli = Cli::parse_from(normalize_template_args(std::env::args_os()));

    let default_json = cli.json || !std::io::stdout().is_terminal();
    // Config path/reset must remain usable with a malformed file. Protocol
    // serving and completion output have their own fixed output contracts.
    let settings = match &cli.command {
        Some(Commands::Config { .. } | Commands::Serve { .. } | Commands::Completion { .. }) => None,
        // Account commands use the premium endpoint and stored session, so a
        // malformed public registry setting must not prevent signing out.
        Some(Commands::Login { .. } | Commands::Whoami { .. } | Commands::Logout { .. }) => {
            config::load().ok()
        }
        _ => match config::load() {
            Ok(settings) => Some(settings),
            Err(error) => {
                if default_json {
                    println!("{}", serde_json::json!({"error": "config_error", "message": error.to_string()}));
                } else {
                    eprintln!("Configuration error: {error}");
                }
                return ExitCode::FAILURE;
            }
        },
    };
    let no_color = resolve_no_color(cli.no_color)
        || settings.as_ref().is_some_and(|settings| !settings.output.color);
    let use_json = default_json || settings.as_ref().is_some_and(|settings| settings.output.json);

    // If no command, show help
    let Some(command) = cli.command else {
        print!("{}", render_quick_start_help(no_color));
        return ExitCode::SUCCESS;
    };

    // Dispatch to command handlers
    match command {
        Commands::List {
            category,
            tag,
            featured,
            mine,
            saved,
            offline,
            limit,
        } => commands::list::run(
            category, tag, featured, mine, saved, offline, limit, use_json,
        ),
        Commands::Search {
            query,
            limit,
            category,
            tag,
            mine,
            saved,
            all,
            local,
            offline,
        } => commands::search::run(
            &query,
            limit,
            category.as_deref(),
            &tag,
            commands::search::Scope {
                mine,
                saved,
                all,
                local,
                offline,
            },
            use_json,
        ),
        Commands::Show {
            id,
            raw,
            prompt_source,
        } => commands::show::run(&id, prompt_source, raw, use_json),
        Commands::Categories => commands::categories::run(use_json),
        Commands::Tags {
            action,
            id,
            limit,
            similar,
            threshold,
        } => commands::metadata::tags(
            &action,
            id.as_deref(),
            commands::metadata::TagOptions {
                limit,
                similar,
                threshold,
            },
            use_json,
        ),
        Commands::Dedupe {
            action,
            min_score,
            limit,
        } => commands::metadata::dedupe(&action, min_score.as_deref(), limit.as_deref(), use_json),
        Commands::About => commands::about::run(use_json),
        Commands::Random {
            category,
            tag,
            copy,
        } => commands::random::run(category, tag, copy, use_json),
        Commands::Open { id } => commands::open::run(&id, use_json),
        Commands::Doctor => commands::doctor::run(use_json),
        Commands::Completion { shell } => commands::completion::run(&shell, Cli::command()),
        Commands::Config { action, key, value } => {
            commands::config::run(&action, key, value, use_json)
        }
        Commands::Status => {
            commands::status::run(use_json)
        }
        Commands::Save { id, labels, clear_labels, rating } => commands::bookmarks::save(
            &id, commands::bookmarks::Options { labels, clear_labels, rating }, use_json),
        Commands::Unsave { id } => commands::bookmarks::unsave(&id, use_json),
        Commands::Notes { id, add, delete } => commands::notes::run(
            &id, commands::notes::Options { add, delete }, use_json),
        Commands::Collections { arguments, add, export, format, stdout, description } => {
            // Explicit document streams remain Markdown when redirected.
            let json_output = cli.json || (use_json && !stdout);
            commands::collections::run(
                &arguments, commands::collections::Options { add, export, format, stdout, description }, json_output)
        }
        Commands::Packs { arguments, installed, tool } => commands::packs::run(
            &arguments, commands::packs::Options { installed, tool }, use_json),
        Commands::Sync { status, force } => commands::sync::run(status, force, use_json),
        Commands::Login { timeout, .. } => commands::auth::login(timeout, use_json),
        Commands::Whoami { verify } => commands::auth::whoami(verify, use_json),
        Commands::Logout { revoke } => commands::auth::logout(revoke, use_json),
        Commands::Copy { id, fill, variables, prompt_source } => {
            commands::copy::run(&id, prompt_source, fill, variables, use_json)
        }
        Commands::Export { ids, prompt_source, all, workflow, inputs, fill, bundle, format, output_dir, stdout } => {
            // A redirected --stdout is a document stream unless JSON was explicitly requested.
            let json_output = cli.json || (use_json && !stdout);
            commands::export::run(ids, prompt_source, all, workflow, inputs.as_deref(), fill, bundle, &format, output_dir, stdout, json_output)
        }
        Commands::ExportJsonl { path } => {
            commands::recovery::run(
                commands::recovery::RecoveryAction::Export(
                    path.unwrap_or_else(commands::recovery::default_backup_path),
                ),
                use_json,
            )
        }
        Commands::ImportJsonl { path } => {
            commands::recovery::run(
                commands::recovery::RecoveryAction::Import(
                    path.unwrap_or_else(commands::recovery::default_backup_path),
                ),
                use_json,
            )
        }
        Commands::Db { command: DatabaseCommand::Check } => {
            commands::recovery::run(commands::recovery::RecoveryAction::Check, use_json)
        }
        Commands::Refresh => {
            commands::refresh::run(use_json)
        }
        Commands::Serve { show_config } => {
            commands::serve::run(show_config)
        }
        Commands::Render { id, fill, context, stdin, max_context, variables, prompt_source } => {
            commands::render::run(&id, prompt_source, fill, context, stdin, max_context, variables, use_json)
        }
        Commands::Suggest { task, limit, semantic, category, tag } => {
            commands::suggest::run(&task, limit, semantic, category.as_deref(), &tag, use_json)
        }
        Commands::Recommend { id, limit, prefer_tags, prefer_categories, exclude_tags, exclude_categories } => {
            commands::recommend::run(id.as_deref(), commands::recommend::Options {
                limit, prefer_tags, prefer_categories, exclude_tags, exclude_categories,
            }, use_json)
        }
        Commands::Workflows => commands::workflows::list(use_json),
        Commands::Workflow { id, inputs, fill } => commands::workflows::show(&id, inputs.as_deref(), fill, use_json),
        Commands::Graph { action, format, include_meta } => {
            commands::graph::run(&action, &format, include_meta, cli.json, use_json)
        }
        Commands::Impact { id } => commands::impact::run(&id, use_json),
        Commands::Bundles => {
            commands::bundles::list_bundles(use_json)
        }
        Commands::Bundle { id } => {
            commands::bundles::show_bundle(&id, use_json)
        }
        Commands::Interactive => {
            commands::interactive::run(use_json)
        }
        Commands::UpdateCli { check, force } => {
            commands::update_cli::run(check, force, use_json)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Cli, Commands, DatabaseCommand, normalize_template_args, render_quick_start_help, resolve_no_color_from_sources};
    use clap::Parser;

    #[test]
    fn template_flags_do_not_consume_fixed_options_or_their_values() {
        let args = ["jfp", "--json", "render", "template", "--NAME=a=b", "--context", "notes.md", "--var", "STYLE=brief", "--max-context=50"];
        let cli = Cli::try_parse_from(normalize_template_args(args.map(Into::into))).unwrap();
        assert!(cli.json);
        match cli.command {
            Some(Commands::Render { variables, context, max_context, .. }) => {
                assert_eq!(variables, vec!["NAME=a=b", "STYLE=brief"]);
                assert_eq!(context.as_deref(), Some("notes.md"));
                assert_eq!(max_context, 50);
            }
            _ => panic!("expected render"),
        }
        let args = ["jfp", "search", "--NAME=value"];
        assert!(Cli::try_parse_from(normalize_template_args(args.map(Into::into))).is_err());
        let args = ["jfp", "render", "template", "--json=false"];
        assert!(Cli::try_parse_from(normalize_template_args(args.map(Into::into))).is_err());
    }

    #[test]
    fn parses_recovery_commands_and_optional_backup_paths() {
        let cli = Cli::try_parse_from(["jfp", "export-jsonl", "backup.jsonl", "--json"])
            .expect("export command");
        assert!(cli.json);
        match cli.command {
            Some(Commands::ExportJsonl { path: Some(path) }) => {
                assert_eq!(path, std::path::PathBuf::from("backup.jsonl"));
            }
            _ => panic!("expected export-jsonl"),
        }

        let cli = Cli::try_parse_from(["jfp", "import-jsonl"]).expect("import command");
        assert!(matches!(cli.command, Some(Commands::ImportJsonl { path: None })));

        let cli = Cli::try_parse_from(["jfp", "db", "check"]).expect("check command");
        assert!(matches!(
            cli.command,
            Some(Commands::Db { command: DatabaseCommand::Check })
        ));
        assert!(Cli::try_parse_from(["jfp", "db", "unknown"]).is_err());
    }

    #[test]
    fn quick_start_help_includes_core_sections() {
        let output = render_quick_start_help(true);

        assert!(output.contains("jfp - Jeffrey's Prompts CLI"));
        assert!(output.contains("QUICK START:"));
        assert!(output.contains("jfp list"));
        assert!(output.contains("jfp search \"idea\""));
        assert!(output.contains("ADD --json TO ANY COMMAND FOR MACHINE-READABLE OUTPUT"));
        assert!(output.contains("MORE: jfp help | Docs: https://jeffreysprompts.com"));
    }

    #[test]
    fn quick_start_help_omits_ansi_when_no_color_enabled() {
        let output = render_quick_start_help(true);
        assert!(!output.contains("\x1b["));
    }

    #[test]
    fn quick_start_help_includes_ansi_when_color_enabled() {
        let output = render_quick_start_help(false);
        assert!(output.contains("\x1b[1;36m"));
    }

    #[test]
    fn resolve_no_color_from_sources_uses_any_true_source() {
        assert!(!resolve_no_color_from_sources(false, false, false));
        assert!(resolve_no_color_from_sources(true, false, false));
        assert!(resolve_no_color_from_sources(false, true, false));
        assert!(resolve_no_color_from_sources(false, false, true));
    }
}
