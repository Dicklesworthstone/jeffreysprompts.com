//! List the installed catalog or an explicit online/offline account scope.

use std::process::ExitCode;

use serde::Serialize;

use super::auth::finish;
use crate::storage::Database;
use crate::types::PromptSummary;

#[derive(Serialize)]
pub(super) struct Entry {
    #[serde(flatten)]
    pub summary: PromptSummary,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sources: Vec<super::library::Source>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bookmark: Option<serde_json::Value>,
}

fn public_entries(
    category: Option<&str>,
    tag: Option<&str>,
    featured: bool,
) -> anyhow::Result<Vec<Entry>> {
    let db = Database::open_catalog()?;
    let prompts = db.list_prompts_filtered(category, tag, featured)?;
    Ok(prompts
        .iter()
        .map(|p| Entry {
            summary: p.into(),
            sources: vec![],
            bookmark: None,
        })
        .collect())
}

pub fn run(
    category: Option<String>,
    tag: Option<String>,
    featured: bool,
    mine: bool,
    saved: bool,
    offline: bool,
    limit: Option<u32>,
    use_json: bool,
) -> ExitCode {
    let tags: Vec<_> = tag
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    let mut warning = None;
    let account = if mine || saved {
        let result = if offline {
            super::sync::load().map(|records| (records, None))
        } else {
            super::library::discover(mine, saved, false, false)
        };
        match result {
            Ok((records, notice)) => {
                warning = notice;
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
    let mut prompts = if let Some(account) = &account {
        account
            .records
            .iter()
            .filter(|record| {
                (mine && record.sources.contains(&super::library::Source::Mine))
                    || (saved && record.sources.contains(&super::library::Source::Saved))
            })
            .map(|record| Entry {
                summary: PromptSummary::from(&record.prompt), sources: record.sources.clone(),
                bookmark: record.bookmark.clone(),
            })
            .collect()
    } else {
        // Keep the ordinary single-tag query on SQLite's membership index.
        let single_tag = match tags.as_slice() {
            [tag] => Some(*tag),
            _ => None,
        };
        match public_entries(category.as_deref(), single_tag, featured) {
            Ok(rows) => rows,
            Err(error) => {
                if use_json {
                    println!(
                        "{}",
                        serde_json::json!({"error":"database_error","message":error.to_string()})
                    );
                } else {
                    eprintln!("Error reading the prompt catalog: {error}");
                }
                return ExitCode::FAILURE;
            }
        }
    };
    prompts.retain(|entry| {
        let p = &entry.summary;
        category
            .as_ref()
            .is_none_or(|c| p.category.as_ref() == Some(c))
            && (!featured || p.featured)
            && (tags.is_empty() || p.tags.iter().any(|t| tags.contains(&t.as_str())))
    });
    if let Some(limit) = limit {
        prompts.truncate(limit as usize);
    }
    let count = prompts.len();
    if let Some(account) = &account {
        if let Err(error) = account.check() {
            return finish(Err(error), use_json);
        }
    }
    if use_json {
        let source = if using_cache {
            "cache"
        } else if mine || saved {
            "premium"
        } else {
            "local"
        };
        let mut output = serde_json::json!({"prompts":prompts, "count":count, "source":source});
        if offline || using_cache {
            output["offline"] = serde_json::json!(true);
        }
        if using_cache {
            output["lastSync"] = serde_json::json!(
                account
                    .as_ref()
                    .and_then(|records| records.last_sync.as_deref())
            );
            output["promptSource"] = serde_json::json!("cache");
        }
        if let Some(warning) = warning {
            output["warning"] = serde_json::json!(warning);
        }
        println!("{output:#}");
        return ExitCode::SUCCESS;
    }
    if let Some(warning) = warning {
        eprintln!("{warning}");
    }
    if let Some(synced_at) = account
        .as_ref()
        .and_then(|records| records.last_sync.as_deref())
    {
        eprintln!("Library last synced: {synced_at}");
    }
    if count == 0 {
        println!("No prompts found.");
        if category.is_some() || tag.is_some() || featured {
            println!("Try different filters or run without filters.");
        }
    } else {
        println!("Prompts ({count}):\n");
        for entry in prompts {
            let p = entry.summary;
            print!("  {} - {}", p.id, p.title);
            if p.featured {
                print!(" [featured]");
            }
            println!();
            if let Some(desc) = &p.description {
                let truncated = if desc.chars().nth(60).is_some() {
                    format!("{}...", desc.chars().take(57).collect::<String>())
                } else {
                    desc.clone()
                };
                println!("    {truncated}");
            }
            if let Some(cat) = &p.category {
                print!("    Category: {cat}");
            }
            if !p.tags.is_empty() {
                print!("  Tags: {}", p.tags.join(", "));
            }
            if let Some(bookmark) = entry.bookmark {
                if let Some(labels) = bookmark["tags"].as_array().filter(|labels| !labels.is_empty()) {
                    let labels: Vec<_> = labels.iter().filter_map(serde_json::Value::as_str).collect();
                    print!("  Bookmark labels: {}", labels.join(", "));
                }
                if let Some(rating) = bookmark["personalRating"].as_f64() {
                    print!("  Personal rating: {rating}/5");
                }
            }
            println!("\n");
        }
    }
    ExitCode::SUCCESS
}
