//! Search command implementation
//!
//! From EXISTING_JFP_STRUCTURE.md section 10 (search):
//! - Uses BM25 index from core (buildIndex, searchPrompts)
//! - JSON output: { results, query, authenticated, offline?, warning? }

use std::process::ExitCode;

use serde::Serialize;
use serde_json::json;

use crate::storage::Database;
use crate::types::PromptSummary;

/// Search result for JSON output
#[derive(Serialize)]
struct SearchResultOutput {
    #[serde(flatten)]
    prompt: PromptSummary,
    score: f64,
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
}

fn fail(code: &str, message: impl std::fmt::Display, use_json: bool) -> ExitCode {
    if use_json {
        println!("{}", json!({ "error": code, "message": message.to_string() }));
    } else {
        eprintln!("Error: {message}");
    }
    ExitCode::FAILURE
}

pub fn run(query: &str, limit: usize, category: Option<&str>, tags: &[String], use_json: bool) -> ExitCode {
    // Validate limit
    if limit == 0 || limit > 100 {
        return fail("invalid_limit", "Limit must be between 1 and 100", use_json);
    }

    // Validate query
    if query.trim().is_empty() {
        return fail("empty_query", "Search query cannot be empty", use_json);
    }

    // Open database
    let db = match Database::open_catalog() {
        Ok(db) => db,
        Err(error) => return fail("database_error", format!("{error:#}"), use_json),
    };

    // Use the same literal, any-term search as suggestions and MCP. User text
    // must not accidentally become an FTS operator or a required whole phrase.
    let results = match db.search_text_filtered(query, limit, category, tags) {
        Ok(results) => results,
        Err(error) => return fail("search_error", format!("{error:#}"), use_json),
    };

    let result_count = results.len();

    if use_json {
        let output = SearchOutput {
            results: results
                .iter()
                .map(|(prompt, score)| SearchResultOutput {
                    prompt: PromptSummary::from(prompt),
                    score: *score,
                })
                .collect(),
            query: query.to_string(),
            count: result_count,
            authenticated: false,
            offline: None,
        };
        match serde_json::to_string_pretty(&output) {
            Ok(json) => println!("{}", json),
            Err(error) => return fail("serialization_error", error, use_json),
        }
    } else {
        if results.is_empty() {
            println!("No results found for \"{}\"", query);
        } else {
            println!("Search results for \"{}\" ({} found):\n", query, result_count);
            for (prompt, score) in &results {
                println!("  {} - {} (score: {:.2})", prompt.id, prompt.title, score);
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
