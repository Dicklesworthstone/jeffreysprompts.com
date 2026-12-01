//! Personal prompt and workflow files overlay the active catalog.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value, json};

use crate::config;
use crate::types::{Prompt, Workflow, MAX_WORKFLOW_FILE_BYTES};

#[derive(Default)]
pub struct LocalCatalog {
    pub prompts: Vec<Prompt>,
    pub workflows: Vec<Workflow>,
}

/// In filename order, the last valid definition of an ID wins. An invalid
/// record never hides a valid sibling in the same JSON array.
pub fn read_catalog(strict: bool) -> Result<LocalCatalog> {
    let settings = config::load()?.local_prompts;
    if !settings.enabled {
        return Ok(LocalCatalog::default());
    }
    let mut paths = Vec::new();
    let dir = match fs::read_dir(&settings.dir) {
        Ok(dir) => dir,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LocalCatalog::default()),
        Err(error) => {
            if strict {
                return Err(error).with_context(|| format!("Cannot read local prompt directory {}", settings.dir.display()));
            }
            eprintln!("Cannot read local prompt directory {}: {error}", settings.dir.display());
            return Ok(LocalCatalog::default());
        }
    };
    for entry in dir {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                if strict {
                    return Err(error).context("Cannot inspect local prompt directory entry");
                }
                eprintln!("Cannot inspect local prompt directory entry: {error}");
                continue;
            }
        };
        match entry.file_type() {
            Ok(kind) if kind.is_file() => {}
            Ok(_) => continue,
            Err(error) if strict => return Err(error).context("Cannot inspect local prompt file"),
            Err(error) => {
                eprintln!("Cannot inspect local prompt file: {error}");
                continue;
            }
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if name.ends_with(".md") || name.ends_with(".json") {
            paths.push(entry.path());
        }
    }
    paths.sort();
    let mut prompts = BTreeMap::new();
    let mut workflows = BTreeMap::new();
    for path in paths {
        let report = |error: anyhow::Error| -> Result<()> {
            let error = error.context(format!("Invalid local catalog file {}", path.display()));
            if strict {
                return Err(error);
            }
            eprintln!("{error:#}");
            Ok(())
        };
        let (record, bytes) = match read_file(&path) {
            Ok(parsed) => parsed,
            Err(error) => {
                report(error)?;
                continue;
            }
        };
        let workflow_file = path.file_name().is_some_and(|name| {
            name.to_string_lossy().to_ascii_lowercase().ends_with(".workflow.json")
        });
        // Existing prompt objects and arrays remain prompts even when a user
        // previously chose a filename ending in .workflow.json.
        if workflow_file && !record.is_array() && record.get("content").is_none() {
            match parse_workflow(record, bytes) {
                Ok(workflow) => {
                    workflows.insert(workflow.id.clone(), workflow);
                }
                Err(error) => report(error)?,
            }
            continue;
        }
        let mut add = |record| -> Result<()> {
            match parse_prompt(record) {
                Ok(prompt) => {
                    prompts.insert(prompt.id.clone(), prompt);
                    Ok(())
                }
                Err(error) => report(error),
            }
        };
        match record {
            Value::Array(records) => records.into_iter().try_for_each(add)?,
            record => add(record)?,
        }
    }
    Ok(LocalCatalog {
        prompts: prompts.into_values().collect(),
        workflows: workflows.into_values().collect(),
    })
}

pub fn merge_workflows(installed: Vec<Workflow>, local: &[Workflow]) -> Vec<Workflow> {
    let merged: BTreeMap<_, _> = installed.into_iter().chain(local.iter().cloned())
        .map(|workflow| (workflow.id.clone(), workflow))
        .collect();
    merged.into_values().collect()
}

fn parse_workflow(record: Value, bytes: usize) -> Result<Workflow> {
    ensure!(bytes <= MAX_WORKFLOW_FILE_BYTES, "Workflow JSON must be 256 KiB or smaller");
    let mut workflow: Workflow = serde_json::from_value(record)?;
    workflow.validate_file()?;
    Ok(workflow)
}

fn read_file(path: &Path) -> Result<(Value, usize)> {
    let source = fs::read_to_string(path)?;
    let bytes = source.len();
    if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json")) {
        return Ok((serde_json::from_str(&source)?, bytes));
    }
    let source = source.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    let (mut fields, body) = markdown_parts(&source)?;
    let stem = path.file_stem().and_then(|s| s.to_str()).context("Expected a UTF-8 filename")?;
    let slug = stem.split(|ch: char| !ch.is_ascii_alphanumeric()).filter(|s| !s.is_empty())
        .collect::<Vec<_>>().join("-").to_ascii_lowercase();
    let title = stem.split(['-', '_']).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    fields.entry("id").or_insert_with(|| json!(slug));
    let title = fields.entry("title").or_insert_with(|| json!(title)).clone();
    fields.entry("description").or_insert(title);
    fields.entry("author").or_insert_with(|| json!("Local"));
    fields.entry("category").or_insert_with(|| json!("workflow"));
    fields.entry("tags").or_insert_with(|| json!(["local"]));
    fields.entry("version").or_insert_with(|| json!("1.0.0"));
    fields.insert("content".into(), json!(body));
    Ok((Value::Object(fields), bytes))
}

fn markdown_parts(source: &str) -> Result<(Map<String, Value>, &str)> {
    let Some((first, rest)) = source.split_once('\n') else {
        return Ok((Map::new(), source));
    };
    if first.trim_end_matches([' ', '\t']) != "---" {
        return Ok((Map::new(), source));
    }
    let mut offset = 0;
    for line in rest.split_inclusive('\n') {
        if line.trim_end_matches([' ', '\t', '\n']) == "---" {
            let fields = serde_yaml_ng::from_str::<Option<Map<String, Value>>>(&rest[..offset])?
                .unwrap_or_default();
            return Ok((fields, &rest[offset + line.len()..]));
        }
        offset += line.len();
    }
    anyhow::bail!("Unclosed YAML frontmatter")
}

fn parse_prompt(record: Value) -> Result<Prompt> {
    let mut prompt: Prompt = serde_json::from_value(record)?;
    let bytes = prompt.id.as_bytes();
    ensure!(bytes.first().is_some_and(u8::is_ascii_lowercase)
        && !prompt.id.ends_with('-') && !prompt.id.contains("--")
        && bytes.iter().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || *ch == b'-'),
        "Expected a lowercase kebab-case prompt ID");
    ensure!((1..=100).contains(&prompt.title.encode_utf16().count()), "Expected a title of 1 to 100 characters");
    ensure!(prompt.content.encode_utf16().count() >= 20, "Content must contain at least 20 characters");
    ensure!(prompt.description.as_deref().is_some_and(|s| (1..=200).contains(&s.encode_utf16().count())),
        "Expected a description of 1 to 200 characters");
    ensure!(matches!(prompt.category.as_deref(), Some("ideation" | "documentation" | "automation" | "refactoring"
        | "testing" | "debugging" | "workflow" | "communication")), "Unknown prompt category");
    ensure!(!prompt.tags.is_empty() && prompt.tags.iter().all(|tag| !tag.is_empty()
        && tag.bytes().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')),
        "Expected at least one lowercase tag");
    ensure!(prompt.author.as_deref().is_some_and(|s| !s.is_empty()), "Missing author");
    ensure!(prompt.version.as_deref().is_some_and(valid_version), "Expected a version in x.y.z format");
    ensure!(prompt.variables.iter().all(|v| !v.name.is_empty()
        && v.name.bytes().all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == b'_')),
        "Variable names must be UPPER_SNAKE_CASE");
    ensure!(prompt.variables.iter().all(|variable| variable.label.as_deref().is_none_or(|label| !label.is_empty())),
        "Variable labels must not be empty");
    let metadata = &prompt.metadata;
    ensure!(metadata.twitter.as_deref().is_none_or(|name| name.strip_prefix('@').is_some_and(|handle| {
        !handle.is_empty() && handle.bytes().all(|ch| ch.is_ascii_alphanumeric() || ch == b'_')
    })), "Expected a Twitter handle beginning with @");
    ensure!(metadata.estimated_tokens.as_ref().is_none_or(|tokens| tokens.as_f64().is_some_and(|count| count > 0.0)),
        "Estimated tokens must be positive");
    ensure!(metadata.created.as_deref().is_none_or(valid_date)
        && metadata.updated_at.as_deref().is_none_or(valid_date), "Expected dates in YYYY-MM-DD format");
    ensure!(metadata.changelog.iter().all(|change| valid_version(&change.version)
        && valid_date(&change.date) && !change.summary.is_empty()), "Invalid prompt changelog entry");
    // SQLite normalizes tags into a unique (prompt, tag) relation.
    let mut seen = HashSet::new();
    prompt.tags.retain(|tag| seen.insert(tag.clone()));
    prompt.is_local = true;
    prompt.saved_at = None;
    Ok(prompt)
}

fn valid_version(value: &str) -> bool {
    value.split('.').count() == 3
        && value.split('.').all(|part| !part.is_empty() && part.bytes().all(|ch| ch.is_ascii_digit()))
}

fn valid_date(value: &str) -> bool {
    value.len() == 10 && value.bytes().enumerate().all(|(index, ch)| {
        if index == 4 || index == 7 { ch == b'-' } else { ch.is_ascii_digit() }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authored_metadata_is_validated_without_requiring_new_fields_on_old_prompts() {
        let minimal = json!({
            "id": "local-example", "title": "Local example", "description": "Local test",
            "content": "Review the entire project carefully.", "category": "workflow",
            "tags": ["local"], "author": "Local", "version": "1.0.0"
        });
        assert!(parse_prompt(minimal.clone()).is_ok());
        for (field, value) in [
            ("difficulty", json!("impossible")),
            ("estimatedTokens", json!(0)),
            ("created", json!("2026/01/01")),
            ("updatedAt", json!("not a date")),
            ("twitter", json!("@")),
            ("tips", json!("one tip")),
            ("changelog", json!([{"version":"one", "date":"2026-01-01", "type":"fix", "summary":"Fix"}])),
            ("variables", json!([{"name":"NAME", "label":""}])),
        ] {
            let mut invalid = minimal.clone();
            invalid[field] = value;
            assert!(parse_prompt(invalid).is_err(), "accepted invalid {field}");
        }
        let mut authored = minimal;
        authored["estimatedTokens"] = json!(42.5);
        authored["created"] = json!("2026-01-01");
        authored["whenToUse"] = json!(["During review"]);
        authored["variables"] = json!([{"name":"NAME", "label":"Your name"}]);
        let parsed = parse_prompt(authored.clone()).unwrap();
        let serialized = serde_json::to_value(parsed).unwrap();
        assert_eq!(serialized["whenToUse"], authored["whenToUse"]);
        assert_eq!(serialized["estimatedTokens"], authored["estimatedTokens"]);
        assert_eq!(serialized["variables"][0]["label"], "Your name");
    }
}
