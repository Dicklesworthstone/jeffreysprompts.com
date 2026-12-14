//! Premium metadata suggestions and duplicate discovery for the local catalog.
//! Analysis is deterministic and read-only; no prompt bodies leave this process.

mod engine;

use std::process::ExitCode;

use super::auth::{self, Failure, Result};
use super::library::Reader;
use crate::storage::Database;
use crate::types::Prompt;
use engine::TagMappings;

#[derive(Default)]
pub struct TagOptions {
    pub limit: Option<String>,
    pub similar: Option<String>,
    pub threshold: Option<String>,
}

fn positive(
    value: Option<&str>,
    default: usize,
    code: &'static str,
    message: &'static str,
) -> Result<usize> {
    match value {
        None => Ok(default),
        Some(value) => value
            .trim()
            .parse::<usize>()
            .ok()
            .filter(|value| *value > 0)
            .ok_or(Failure(code, message)),
    }
}

fn fraction(
    value: Option<&str>,
    default: f64,
    code: &'static str,
    message: &'static str,
) -> Result<f64> {
    match value {
        None => Ok(default),
        Some(value) => value
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite() && (0.0..=1.0).contains(value))
            .ok_or(Failure(code, message)),
    }
}

fn catalog() -> Result<Vec<Prompt>> {
    let mut prompts = Database::open_catalog()
        .and_then(|db| db.list_prompts())
        .map_err(|_| {
            Failure(
                "database_error",
                "Could not read the installed prompt catalog.",
            )
        })?;
    // As with recommendations, legacy unscoped private saves must not borrow
    // the current account's entitlement. Local scratchpad overrides stay local.
    prompts.retain(|prompt| prompt.saved_at.is_none());
    prompts.sort_by(|a, b| a.title.cmp(&b.title).then_with(|| a.id.cmp(&b.id)));
    Ok(prompts)
}

fn mappings() -> TagMappings {
    std::env::var("JFP_TAG_MAPPINGS")
        .ok()
        .map(|value| TagMappings::parse(&value))
        .unwrap_or_default()
}

fn suggest(id: Option<&str>, options: TagOptions, use_json: bool) -> Result<()> {
    let id = id.filter(|id| !id.trim().is_empty()).ok_or(Failure(
        "missing_prompt",
        "Provide a prompt ID. Usage: jfp tags suggest <prompt-id>.",
    ))?;
    let limit = positive(
        options.limit.as_deref(),
        6,
        "invalid_limit",
        "Invalid --limit value. Provide a positive integer.",
    )?;
    let similar = positive(
        options.similar.as_deref(),
        5,
        "invalid_similar",
        "Invalid --similar value. Provide a positive integer.",
    )?;
    let threshold = fraction(
        options.threshold.as_deref(),
        0.35,
        "invalid_threshold",
        "Invalid --threshold value. Provide a finite number between 0 and 1.",
    )?;

    let reader = Reader::new()?;
    reader.access().check_premium()?;
    let prompts = catalog()?;
    let seed = prompts
        .iter()
        .position(|prompt| prompt.id == id)
        .ok_or(Failure(
            "prompt_not_found",
            "No installed or local prompt has this ID.",
        ))?;
    let output = engine::suggest(&prompts, seed, limit, similar, threshold, &mappings());
    // A logout, replacement login or tier change must win over an in-flight scan.
    reader.access().check_premium()?;
    if use_json {
        println!("{}", serde_json::json!(output));
        return Ok(());
    }

    println!(
        "Metadata suggestions for {} ({})\n",
        output.prompt_title, output.prompt_id
    );
    if output.suggestions.tags.is_empty() {
        println!("No tag suggestions found.");
    } else {
        println!("Suggested tags:");
        for tag in output.suggestions.tags {
            println!("  #{} — {}", tag.tag, tag.reasons.join(" | "));
        }
    }
    if let Some(category) = output.suggestions.categories.first() {
        println!(
            "\nCategory: {} — {}",
            category.category,
            category.reasons.join(" | ")
        );
    }
    if !output.suggestions.descriptions.is_empty() {
        println!("\nDescription suggestions:");
        for description in output.suggestions.descriptions {
            println!("  {}\n    {}", description.description, description.reason);
        }
    }
    if !output.similar.is_empty() {
        println!("\nMost similar prompts:");
        for item in output.similar {
            println!("  {:.3} {} ({})", item.score, item.title, item.id);
            if !item.shared_tags.is_empty() {
                println!("    Shared tags: {}", item.shared_tags.join(", "));
            }
        }
    }
    Ok(())
}

pub fn tags(action: &str, id: Option<&str>, options: TagOptions, use_json: bool) -> ExitCode {
    match action {
        "list"
            if id.is_none()
                && options.limit.is_none()
                && options.similar.is_none()
                && options.threshold.is_none() =>
        {
            super::tags::run(use_json)
        }
        "list" => auth::finish(
            Err(Failure(
                "invalid_arguments",
                "Use the prompt ID, --limit, --similar and --threshold with tags suggest.",
            )),
            use_json,
        ),
        "suggest" => auth::finish(suggest(id, options, use_json), use_json),
        _ => auth::finish(
            Err(Failure(
                "unknown_action",
                "Available tag actions: list, suggest.",
            )),
            use_json,
        ),
    }
}

fn scan(min_score: Option<&str>, limit: Option<&str>, use_json: bool) -> Result<()> {
    let min_score = fraction(
        min_score,
        0.85,
        "invalid_min_score",
        "Invalid --min-score value. Provide a finite number between 0 and 1.",
    )?;
    let limit = positive(
        limit,
        50,
        "invalid_limit",
        "Invalid --limit value. Provide a positive integer.",
    )?;
    let reader = Reader::new()?;
    reader.access().check_premium()?;
    let prompts = catalog()?;
    let output = engine::duplicates(&prompts, min_score, limit, &mappings());
    reader.access().check_premium()?;
    if use_json {
        println!("{}", serde_json::json!(output));
        return Ok(());
    }
    println!("Duplicate scan results\n");
    if output.is_empty() {
        println!("No duplicates detected with the current threshold.");
    }
    for pair in output {
        println!(
            "  {:.3} {} ({}) ↔ {} ({})",
            pair.score,
            pair.prompt_a.title,
            pair.prompt_a.id,
            pair.prompt_b.title,
            pair.prompt_b.id
        );
        if !pair.reasons.is_empty() {
            println!("    {}", pair.reasons.join(" | "));
        }
    }
    Ok(())
}

pub fn dedupe(
    action: &str,
    min_score: Option<&str>,
    limit: Option<&str>,
    use_json: bool,
) -> ExitCode {
    if action != "scan" {
        return auth::finish(
            Err(Failure(
                "unknown_action",
                "Available duplicate actions: scan.",
            )),
            use_json,
        );
    }
    auth::finish(scan(min_score, limit, use_json), use_json)
}
