//! Show command implementation
//!
//! From EXISTING_JFP_STRUCTURE.md section 10 (show):
//! - Options: --json, --raw
//! - Not found: JSON payload is exactly { "error": "not_found" }

use std::process::ExitCode;

use serde_json::json;

use super::prompt_detail::{resolve, PromptSource};

pub fn run(id: &str, source: Option<PromptSource>, raw: bool, use_json: bool) -> ExitCode {
    // Validate ID
    if id.trim().is_empty() {
        if use_json {
            println!(r#"{{"error": "invalid_id"}}"#);
        } else {
            eprintln!("Error: Prompt ID cannot be empty");
        }
        return ExitCode::FAILURE;
    }

    let resolved = match resolve(id, source) {
        Ok(result) => result,
        Err(error) if error.is_missing() && use_json => {
            println!(r#"{{"error":"not_found"}}"#);
            return ExitCode::FAILURE;
        }
        Err(error) => return error.report(use_json),
    };
    let prompt = resolved.prompt;

    // Output
    if raw {
        // Raw mode: just print content
        print!("{}", prompt.content);
    } else if use_json {
        let output = if let Some(source) = resolved.cloud_source {
            let mut data = json!(prompt);
            data["source"] = json!(source.name());
            serde_json::to_string_pretty(&data)
        } else {
            serde_json::to_string_pretty(&prompt)
        };
        match output {
            Ok(json) => println!("{}", json),
            Err(e) => {
                println!("{}", json!({"error": "serialization_error", "message": e.to_string()}));
                return ExitCode::FAILURE;
            }
        }
    } else {
        // Human-readable output
        println!("# {} - {}", prompt.id, prompt.title);
        println!();

        if let Some(desc) = &prompt.description {
            println!("{}", desc);
            println!();
        }

        if let Some(cat) = &prompt.category {
            print!("Category: {}  ", cat);
        }
        if !prompt.tags.is_empty() {
            print!("Tags: {}", prompt.tags.join(", "));
        }
        if prompt.featured {
            print!("  [Featured]");
        }
        println!("\n");

        println!("---");
        println!("{}", prompt.content);
        println!("---");

        if let Some(author) = &prompt.author {
            println!("\nAuthor: {}", author);
        }
        if let Some(version) = &prompt.version {
            println!("Version: {}", version);
        }

        if let Some(handle) = &prompt.metadata.twitter {
            println!("Twitter: {handle}");
        }
        if let Some(difficulty) = &prompt.metadata.difficulty {
            println!("Difficulty: {}", format!("{difficulty:?}").to_lowercase());
        }
        if let Some(tokens) = &prompt.metadata.estimated_tokens {
            println!("Estimated tokens: {tokens}");
        }
        if let Some(created) = &prompt.metadata.created {
            println!("Created: {created}");
        }
        if let Some(updated) = &prompt.metadata.updated_at {
            println!("Updated: {updated}");
        }
        if let Some(source) = resolved.cloud_source {
            println!("Source: {}", source.name());
        }
        if prompt.is_local {
            println!("Source: local");
        }
        if let Some(saved_at) = &prompt.saved_at {
            println!("Saved: {saved_at}");
        }
        if !prompt.variables.is_empty() {
            println!("\n## Variables");
            for variable in &prompt.variables {
                let required = if variable.required { "required" } else { "optional" };
                println!("- {{{{{}}}}}: {} ({}, {required})", variable.name,
                    variable.label.as_deref().unwrap_or(&variable.name),
                    format!("{:?}", variable.var_type).to_lowercase());
                if let Some(description) = &variable.description {
                    println!("  {description}");
                }
                if let Some(default) = &variable.default {
                    println!("  Default: {default}");
                }
                if !variable.options.is_empty() {
                    println!("  Choices: {}", variable.options.join(", "));
                }
            }
        }
        for (heading, items) in [
            ("When to Use", &prompt.metadata.when_to_use),
            ("Tips", &prompt.metadata.tips),
            ("Examples", &prompt.metadata.examples),
        ] {
            if !items.is_empty() {
                println!("\n## {heading}");
                for item in items {
                    println!("- {item}");
                }
            }
        }
        if !prompt.metadata.changelog.is_empty() {
            println!("\n## Changelog");
            for change in &prompt.metadata.changelog {
                println!("- {} ({}): {}", change.version, change.date, change.summary);
            }
        }
    }

    ExitCode::SUCCESS
}
