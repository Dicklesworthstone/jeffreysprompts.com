use std::process::ExitCode;

use serde_json::json;

use crate::storage::Database;

pub fn run(id: &str, use_json: bool) -> ExitCode {
    let fail = |code: &str, message: String| {
        if use_json {
            println!(
                "{}",
                json!({ "error": true, "code": code, "message": message })
            );
        } else {
            eprintln!("{message}");
        }
        ExitCode::FAILURE
    };
    let result = Database::open_catalog().and_then(|db| db.prompt_impact(id));
    let impact = match result {
        Ok(Some(impact)) => impact,
        Ok(None) => return fail("prompt_not_found", format!("No prompt with id '{id}'")),
        Err(e) => return fail("database_error", e.to_string()),
    };

    let total = impact.bundles.len() + impact.workflows.len();
    if use_json {
        println!(
            "{}",
            json!({
                "prompt": impact.prompt,
                "impact": { "bundles": impact.bundles, "workflows": impact.workflows },
                "totals": { "bundles": impact.bundles.len(), "workflows": impact.workflows.len(), "total": total }
            })
        );
    } else {
        println!("Impact for \"{}\" ({id})", impact.prompt.title);
        if total == 0 {
            println!("No downstream dependencies found.");
        }
        for (label, items) in [("Bundles", impact.bundles), ("Workflows", impact.workflows)] {
            if !items.is_empty() {
                println!("\n{label}");
                for item in items {
                    println!("- {} ({})", item.title, item.id);
                }
            }
        }
    }
    ExitCode::SUCCESS
}
