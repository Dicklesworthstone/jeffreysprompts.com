//! Task suggestions using SQLite BM25 and an optional offline hash reranker.

pub(super) mod semantic;

use std::process::ExitCode;

use serde::Serialize;
use serde_json::json;

use crate::storage::Database;

#[derive(Serialize)]
struct SuggestOutput {
    task: String,
    total: usize,
    suggestions: Vec<Suggestion>,
    #[serde(skip_serializing_if = "Option::is_none")]
    semantic: Option<bool>,
}

#[derive(Serialize)]
struct Suggestion {
    id: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
    relevance: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

fn fail(code: &str, message: impl std::fmt::Display, use_json: bool) -> ExitCode {
    if use_json {
        println!("{}", json!({ "error": code, "message": message.to_string() }));
    } else {
        eprintln!("{message}");
    }
    ExitCode::FAILURE
}

pub fn run(task: &str, limit: usize, semantic: bool, category: Option<&str>, tags: &[String], use_json: bool) -> ExitCode {
    if task.trim().is_empty() {
        return fail("empty_task", "Please provide a task description", use_json);
    }
    if limit == 0 {
        return fail("invalid_limit", "Provide a positive number for --limit", use_json);
    }
    // Match the TypeScript CLI's bounded candidate pool. Retrieve beyond the
    // display limit so the reranker can promote a lower-ranked keyword hit.
    let limit = limit.min(100);
    let candidate_limit = if semantic { (limit * 3).max(10) } else { limit };
    let db = match Database::open_catalog() {
        Ok(db) => db,
        Err(error) => return fail("database_error", error, use_json),
    };
    let mut results = match db.search_text_filtered(task, candidate_limit, category, tags) {
        Ok(results) => results,
        Err(error) => return fail("search_error", error, use_json),
    };
    if semantic && !results.is_empty() {
        let query = semantic::embedding(task);
        let max_score = results.iter().map(|(_, score)| *score).fold(0.0_f64, f64::max);
        for (prompt, score) in &mut results {
            let description = prompt.description.as_deref().unwrap_or_default();
            let text = format!("{} {description} {}", prompt.title, prompt.tags.join(" "));
            // SQLite BM25 values can be much smaller than one. Scale to the
            // best candidate so lexical relevance still receives its 40% weight.
            let lexical = if max_score > 0.0 { *score / max_score } else { 0.0 };
            *score = 0.4 * lexical + 0.6 * semantic::similarity(&query, &semantic::embedding(&text));
        }
        results.sort_by(|(left, a), (right, b)| b.total_cmp(a).then_with(|| left.id.cmp(&right.id)));
        results.truncate(limit);
    }

    let suggestions: Vec<Suggestion> = results
        .into_iter()
        .map(|(prompt, score)| {
            // Generate a simple reason based on matching
            let reason = generate_reason(&prompt.title, &prompt.description, &prompt.tags, task);

            Suggestion {
                id: prompt.id,
                title: prompt.title,
                description: prompt.description,
                relevance: if semantic { score.clamp(0.0, 1.0) } else { score },
                reason: Some(reason),
            }
        })
        .collect();

    if use_json {
        let output = SuggestOutput {
            task: task.to_string(),
            total: suggestions.len(),
            suggestions,
            semantic: semantic.then_some(true),
        };
        match serde_json::to_string_pretty(&output) {
            Ok(json) => println!("{}", json),
            Err(error) => return fail("serialization_error", error, use_json),
        }
    } else {
        if suggestions.is_empty() {
            println!("No suggestions found for: {}", task);
            println!("\nTry different keywords or use 'jfp list' to browse all prompts.");
        } else {
            println!("Suggestions for: {}\n", task);

            for (i, s) in suggestions.iter().enumerate() {
                println!("{}. {} ({})", i + 1, s.title, s.id);
                if let Some(desc) = &s.description {
                    println!("   {}", desc);
                }
                if let Some(reason) = &s.reason {
                    println!("   Why: {}", reason);
                }
                println!();
            }

            println!("Use 'jfp show <id>' to see full details");
            println!("Use 'jfp copy <id>' to copy to clipboard");
        }
    }

    ExitCode::SUCCESS
}

/// Generate a simple reason for why a prompt was suggested
fn generate_reason(
    title: &str,
    description: &Option<String>,
    tags: &[String],
    task: &str,
) -> String {
    let task_lower = task.to_lowercase();
    let task_words: Vec<&str> = task_lower.split_whitespace().collect();

    let mut matches = Vec::new();

    // Check title
    let title_lower = title.to_lowercase();
    for word in &task_words {
        if title_lower.contains(word) && word.len() > 2 {
            matches.push(format!("title contains '{}'", word));
            break;
        }
    }

    // Check description
    if let Some(desc) = description {
        let desc_lower = desc.to_lowercase();
        for word in &task_words {
            if desc_lower.contains(word) && word.len() > 2 {
                matches.push(format!("description mentions '{}'", word));
                break;
            }
        }
    }

    // Check tags
    for tag in tags {
        let tag_lower = tag.to_lowercase();
        for word in &task_words {
            if tag_lower.contains(word) || word.contains(&tag_lower) {
                matches.push(format!("tagged as '{}'", tag));
                break;
            }
        }
    }

    if matches.is_empty() {
        "Related to your task keywords".to_string()
    } else {
        matches.join("; ")
    }
}
