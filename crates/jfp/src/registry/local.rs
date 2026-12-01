//! Personal prompt files are an overlay. Nothing in this loader writes to the scratchpad.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value, json};

use crate::config;
use crate::types::Prompt;

/// In filename order, the last valid definition of an ID wins. An invalid
/// record never hides a valid sibling in the same JSON array.
pub fn read_prompts(strict: bool) -> Result<Vec<Prompt>> {
    let settings = config::load()?.local_prompts;
    if !settings.enabled {
        return Ok(Vec::new());
    }
    let mut paths = Vec::new();
    let dir = match fs::read_dir(&settings.dir) {
        Ok(dir) => dir,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            if strict { return Err(error).with_context(|| format!("Cannot read local prompt directory {}", settings.dir.display())); }
            eprintln!("Cannot read local prompt directory {}: {error}", settings.dir.display());
            return Ok(Vec::new());
        }
    };
    for entry in dir {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                if strict { return Err(error).context("Cannot inspect local prompt directory entry"); }
                eprintln!("Cannot inspect local prompt directory entry: {error}");
                continue;
            }
        };
        match entry.file_type() {
            Ok(kind) if kind.is_file() => {}
            Ok(_) => continue,
            Err(error) if strict => return Err(error).context("Cannot inspect local prompt file"),
            Err(error) => { eprintln!("Cannot inspect local prompt file: {error}"); continue; }
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        if (name.ends_with(".md") || name.ends_with(".json")) && !name.ends_with(".workflow.json") {
            paths.push(entry.path());
        }
    }
    paths.sort();
    let mut prompts = BTreeMap::new();
    for path in paths {
        let report = |error: anyhow::Error| -> Result<()> {
            let error = error.context(format!("Invalid local prompt in {}", path.display()));
            if strict { return Err(error); }
            eprintln!("{error:#}");
            Ok(())
        };
        let mut add = |record| -> Result<()> {
            match parse_prompt(record) {
                Ok(prompt) => { prompts.insert(prompt.id.clone(), prompt); Ok(()) }
                Err(error) => report(error),
            }
        };
        match read_file(&path) {
            Ok(Value::Array(records)) => records.into_iter().try_for_each(add)?,
            Ok(record) => add(record)?,
            Err(error) => report(error)?,
        }
    }
    Ok(prompts.into_values().collect())
}

fn read_file(path: &Path) -> Result<Value> {
    let source = fs::read_to_string(path)?;
    if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json")) {
        return Ok(serde_json::from_str(&source)?);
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
    Ok(Value::Object(fields))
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
    ensure!(prompt.version.as_deref().is_some_and(|version| version.split('.').count() == 3
        && version.split('.').all(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_digit()))),
        "Expected a version in x.y.z format");
    ensure!(prompt.variables.iter().all(|v| !v.name.is_empty()
        && v.name.bytes().all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || ch == b'_')),
        "Variable names must be UPPER_SNAKE_CASE");
    // SQLite normalizes tags into a unique (prompt, tag) relation.
    let mut seen = HashSet::new();
    prompt.tags.retain(|tag| seen.insert(tag.clone()));
    prompt.is_local = true;
    prompt.saved_at = None;
    Ok(prompt)
}
