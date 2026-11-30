//! Discover and render ordered workflows from the active catalog.

use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{collections::HashSet, fmt::Write, process::ExitCode};

use crate::registry::bundled_workflows;
use crate::storage::Database;
use crate::types::{Prompt, Workflow};

fn source_url(workflow: &Workflow) -> String {
    let base = "https://jeffreysprompts.com/workflows";
    let published = bundled_workflows().iter().any(|curated| {
        curated.id == workflow.id
            && curated.title == workflow.title
            && curated.description == workflow.description
            && curated.when_to_use == workflow.when_to_use
            && curated
                .steps
                .iter()
                .map(|s| (&s.prompt_id, &s.note))
                .eq(workflow.steps.iter().map(|s| (&s.prompt_id, &s.note)))
    });
    if published {
        format!("{base}/{}", workflow.id)
    } else {
        base.to_owned()
    }
}

/// Render every step in the publisher's order, including repeated prompts.
pub fn markdown<'a>(
    workflow: &Workflow,
    lookup: impl Fn(&str) -> Option<&'a Prompt>,
) -> Result<String> {
    let mut text = format!("# {}\n\n> {}\n", workflow.title, workflow.description);
    if !workflow.when_to_use.is_empty() {
        text.push_str("\n## When to Use\n\n");
        for reason in &workflow.when_to_use {
            writeln!(text, "- {reason}")?;
        }
    }
    text.push_str("\n## Steps\n\n");
    for (index, step) in workflow.steps.iter().enumerate() {
        let prompt = lookup(&step.prompt_id)
            .with_context(|| format!("Workflow contains unavailable prompt: {}", step.prompt_id))?;
        let longest = prompt
            .content
            .split(|c| c != '`')
            .map(str::len)
            .max()
            .unwrap_or(0);
        let fence = "`".repeat(3.max(longest + 1));
        writeln!(text, "### Step {}: {}\n", index + 1, prompt.title)?;
        writeln!(text, "**Prompt ID:** `{}`", step.prompt_id)?;
        writeln!(text, "**Handoff note:** {}\n", step.note)?;
        writeln!(text, "{fence}\n{}\n{fence}\n", prompt.content)?;
    }
    writeln!(
        text,
        "---\n\n*From [JeffreysPrompts.com]({})*",
        source_url(workflow)
    )?;
    Ok(text)
}

fn missing_prompts(workflow: &Workflow, available: impl Fn(&str) -> bool) -> Vec<&str> {
    let mut seen = HashSet::new();
    workflow
        .steps
        .iter()
        .map(|step| step.prompt_id.as_str())
        .filter(|id| !available(id) && seen.insert(*id))
        .collect()
}

fn fail(use_json: bool, code: &str, message: String, missing: &[&str]) -> ExitCode {
    if use_json {
        let mut error = json!({"error": true, "code": code, "message": message});
        if !missing.is_empty() {
            error["missing"] = json!(missing);
        }
        println!("{error}");
    } else {
        eprintln!("{message}");
    }
    ExitCode::FAILURE
}

pub fn list(use_json: bool) -> ExitCode {
    let (workflows, titles) = match Database::open_catalog().and_then(|db| db.workflow_summaries())
    {
        Ok(result) => result,
        Err(err) => return fail(use_json, "database_error", err.to_string(), &[]),
    };
    if use_json {
        let summaries: Vec<_> = workflows
            .iter()
            .map(|w| {
                json!({
                    "id": w.id, "title": w.title, "description": w.description,
                    "stepCount": w.steps.len(), "whenToUse": w.when_to_use,
                    "missing": missing_prompts(w, |id| titles.contains_key(id)),
                })
            })
            .collect();
        println!("{:#}", Value::Array(summaries));
    } else if workflows.is_empty() {
        println!("No workflows available.");
    } else {
        for workflow in workflows {
            println!(
                "{}  {} ({} steps)",
                workflow.id,
                workflow.title,
                workflow.steps.len()
            );
            println!("  {}", workflow.description);
            let missing = missing_prompts(&workflow, |id| titles.contains_key(id));
            if !missing.is_empty() {
                println!("  Unavailable prompts: {}", missing.join(", "));
            }
        }
        println!("\nUse 'jfp workflow <id>' to read a complete workflow.");
    }
    ExitCode::SUCCESS
}

pub fn show(id: &str, use_json: bool) -> ExitCode {
    let (workflow, prompts) = match Database::open_catalog().and_then(|db| db.workflow_details(id))
    {
        Ok(Some(detail)) => detail,
        Ok(None) => {
            return fail(
                use_json,
                "not_found",
                format!("Workflow not found: {id}"),
                &[],
            );
        }
        Err(err) => return fail(use_json, "database_error", err.to_string(), &[]),
    };
    let missing = missing_prompts(&workflow, |id| prompts.contains_key(id));
    if !missing.is_empty() {
        return fail(
            use_json,
            "incomplete_workflow",
            format!(
                "Workflow contains unavailable prompts: {}",
                missing.join(", ")
            ),
            &missing,
        );
    }
    if use_json {
        let mut detail = json!(workflow);
        let steps = workflow
            .steps
            .iter()
            .map(|step| {
                let mut expanded = json!(step);
                expanded["prompt"] = json!(prompts[&step.prompt_id]);
                expanded
            })
            .collect();
        detail["steps"] = Value::Array(steps);
        println!("{detail:#}");
    } else {
        match markdown(&workflow, |id| prompts.get(id)) {
            Ok(text) => print!("{text}"),
            Err(err) => return fail(use_json, "incomplete_workflow", err.to_string(), &[]),
        }
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markdown_preserves_fenced_prompt_bodies_and_registry_provenance() -> Result<()> {
        let mut workflow = bundled_workflows()[0].clone();
        let prompt = Prompt::new("example", "Example", "````rust\nbody\n````");
        let published = markdown(&workflow, |_| Some(&prompt))?;
        assert!(published.contains("\n`````\n````rust\nbody\n````\n`````\n"));
        assert!(published.ends_with("/workflows/new-feature)*\n"));
        workflow.steps[1].note = "A custom second pass".into();
        let mirror = markdown(&workflow, |_| Some(&prompt))?;
        assert!(mirror.contains("**Handoff note:** A custom second pass"));
        assert!(mirror.ends_with("/workflows)*\n"));
        assert!(markdown(&workflow, |_| None).is_err());
        Ok(())
    }
}
