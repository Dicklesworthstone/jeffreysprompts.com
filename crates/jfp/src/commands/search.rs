//! Search command implementation
//!
//! From EXISTING_JFP_STRUCTURE.md section 10 (search):
//! - Uses BM25 index from core (buildIndex, searchPrompts)
//! - JSON output: { results, query, authenticated, offline?, warning? }

use std::collections::HashMap;
use std::process::ExitCode;

use serde::Serialize;
use serde_json::json;

use super::auth::finish;
use super::library::{self, Source};
use crate::storage::Database;
use crate::types::PromptSummary;

#[derive(Default)]
pub struct Scope {
    pub mine: bool,
    pub saved: bool,
    pub all: bool,
    pub local: bool,
    pub offline: bool,
}

struct Membership {
    source: &'static str,
    sources: Vec<Source>,
    prompt_source: Option<&'static str>,
}

/// Search result for JSON output
#[derive(Serialize)]
struct SearchResultOutput {
    #[serde(flatten)]
    prompt: PromptSummary,
    score: f64,
    source: &'static str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    sources: Vec<Source>,
    /// Pass this to show/render/copy --prompt-source when the origin is known.
    #[serde(rename = "promptSource", skip_serializing_if = "Option::is_none")]
    prompt_source: Option<&'static str>,
}

/// JSON output for search command
#[derive(Serialize)]
struct SearchOutput {
    results: Vec<SearchResultOutput>,
    query: String,
    count: usize,
    authenticated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    offline: Option<bool>,
    #[serde(rename = "lastSync", skip_serializing_if = "Option::is_none")]
    last_sync: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<&'static str>,
}

fn fail(code: &str, message: impl std::fmt::Display, use_json: bool) -> ExitCode {
    if use_json {
        println!("{}", json!({ "error": code, "message": message.to_string() }));
    } else {
        eprintln!("Error: {message}");
    }
    ExitCode::FAILURE
}

pub fn run(query: &str, limit: usize, category: Option<&str>, tags: &[String], scope: Scope, use_json: bool) -> ExitCode {
    // Validate limit
    if limit == 0 || limit > 100 {
        return fail("invalid_limit", "Limit must be between 1 and 100", use_json);
    }

    // Validate query
    if query.trim().is_empty() {
        return fail("empty_query", "Search query cannot be empty", use_json);
    }

    let personal = scope.mine || scope.saved || scope.all;
    if scope.local && (personal || scope.offline) {
        return fail("invalid_scope", "--local cannot be combined with --mine, --saved, --all, or --offline.", use_json);
    }
    // Account downloads are explicit. An ordinary search and --local keep
    // their existing offline behavior, without opening or refreshing a session.
    let mut warning = None;
    let mut account = if personal {
        let records = if scope.offline {
            super::sync::load().map(|records| (records, None))
        } else {
            library::discover(
                scope.mine || scope.all,
                scope.saved || scope.all,
                scope.all,
                true,
            )
        };
        match records {
            Ok((mut records, notice)) => {
                warning = notice;
                records.records.retain(|record| scope.all
                    || (scope.mine && record.sources.contains(&Source::Mine))
                    || (scope.saved && record.sources.contains(&Source::Saved)));
                Some(records)
            }
            Err(error) => return finish(Err(error), use_json),
        }
    } else {
        None
    };
    let using_cache = account
        .as_ref()
        .is_some_and(|records| records.last_sync.is_some());

    // Reuse exactly the public BM25/filter/typo implementation in a temporary
    // in-memory catalog. Private documents never enter the installed jfp.db.
    let mut db = match if personal { Database::in_memory() } else { Database::open_catalog() } {
        Ok(db) => db,
        Err(error) => return fail("database_error", format!("{error:#}"), use_json),
    };
    let mut memberships = HashMap::new();
    if let Some(account) = &mut account {
        let mut prompts = if scope.all {
            match Database::open_catalog().and_then(|local| local.list_prompts()) {
                Ok(prompts) => prompts,
                Err(error) => return fail("database_error", format!("{error:#}"), use_json),
            }
        } else {
            Vec::new()
        };
        for record in account.records.drain(..) {
            let source = if (scope.mine || scope.all) && record.sources.contains(&Source::Mine) {
                "mine"
            } else if (scope.saved || scope.all) && record.sources.contains(&Source::Saved) {
                "saved"
            } else {
                "pack"
            };
            let prompt_source = if using_cache {
                Some("cache")
            } else if record.public {
                Some("registry")
            } else if record.sources.contains(&Source::Mine) {
                Some("user")
            } else {
                // Bookmark/pack membership does not distinguish user and
                // premium documents. Leave resolution to the detail command.
                None
            };
            memberships.insert(record.prompt.id.clone(), Membership {
                source, sources: record.sources, prompt_source,
            });
            // Upserts put the current account document ahead of a stale local
            // copy with the same ID, preserving its membership and body.
            prompts.push(record.prompt);
        }
        if let Err(error) = db.bulk_upsert_prompts(&prompts) {
            return fail("search_error", format!("{error:#}"), use_json);
        }
    }

    // Use the same literal, any-term search as suggestions and MCP. User text
    // must not accidentally become an FTS operator or a required whole phrase.
    let results = match db.search_text_filtered(query, limit, category, tags) {
        Ok(results) => results,
        Err(error) => return fail("search_error", format!("{error:#}"), use_json),
    };

    // A user may sign out or switch accounts while a large snapshot is being
    // indexed. Check the pinned session immediately before publishing results.
    if let Some(account) = &account {
        if let Err(error) = account.check() {
            return finish(Err(error), use_json);
        }
    }

    let result_count = results.len();

    if use_json {
        let output = SearchOutput {
            results: results.into_iter()
                .map(|(prompt, score)| {
                    let membership = memberships.remove(&prompt.id);
                    SearchResultOutput {
                        prompt: PromptSummary::from(&prompt),
                        score,
                        source: membership.as_ref().map_or("local", |m| m.source),
                        prompt_source: membership.as_ref().and_then(|m| m.prompt_source),
                        sources: membership.map_or_else(Vec::new, |m| m.sources),
                    }
                })
                .collect(),
            query: query.to_string(),
            count: result_count,
            authenticated: personal && !using_cache,
            offline: (scope.offline || using_cache).then_some(true),
            last_sync: account.as_ref().and_then(|records| records.last_sync.clone()),
            warning,
        };
        match serde_json::to_string_pretty(&output) {
            Ok(json) => println!("{}", json),
            Err(error) => return fail("serialization_error", error, use_json),
        }
    } else {
        if let Some(warning) = warning {
            eprintln!("{warning}");
        }
        if let Some(synced_at) = account
            .as_ref()
            .and_then(|records| records.last_sync.as_deref())
        {
            eprintln!("Library last synced: {synced_at}");
        }
        if results.is_empty() {
            println!("No results found for \"{}\"", query);
        } else {
            println!("Search results for \"{}\" ({} found):\n", query, result_count);
            for (prompt, score) in &results {
                let origin = memberships.get(&prompt.id)
                    .map(|m| format!(" [{}]", m.source)).unwrap_or_default();
                println!("  {} - {}{} (score: {:.2})", prompt.id, prompt.title, origin, score);
                if let Some(desc) = &prompt.description {
                    let truncated = if desc.chars().nth(60).is_some() {
                        format!("{}...", desc.chars().take(57).collect::<String>())
                    } else {
                        desc.clone()
                    };
                    println!("    {}", truncated);
                }
                println!();
            }
        }
    }

    ExitCode::SUCCESS
}
