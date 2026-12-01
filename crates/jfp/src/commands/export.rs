//! Export command implementation
//!
//! From EXISTING_JFP_STRUCTURE.md section 11 (export):
//! - Export prompts to markdown or skill format
//! - Write to files or stdout
//! - Export single, multiple, or all prompts

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Write};
use std::path::{Component, Path};
use std::process::ExitCode;

use serde::Serialize;

use crate::commands::workflows::markdown;
use crate::storage::Database;
use crate::types::{CatalogBundle, Prompt, Workflow, MAX_WORKFLOW_FILE_BYTES};

#[derive(Serialize)]
struct ExportOutput {
    success: bool,
    stdout: bool,
    exported: Vec<ExportedPrompt>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    failed: Vec<ExportFailure>,
    count: usize,
    format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_dir: Option<String>,
}

#[derive(Serialize)]
struct ExportFailure {
    id: String,
    error: String,
}

#[derive(Serialize)]
struct ExportedPrompt {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content: Option<String>,
}

fn build_safe_export_filename(prompt_id: &str, ext: &str) -> Result<String, String> {
    let id = prompt_id.trim();

    if id.is_empty() {
        return Err("prompt id is empty".to_string());
    }

    let mut components = Path::new(id).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => {
            return Err(
                "prompt id must be a single path segment (no separators or relative segments)"
                    .to_string(),
            );
        }
    }

    let is_safe_char = |ch: char| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.';
    if !id.chars().all(is_safe_char) {
        return Err(
            "prompt id contains unsupported characters (allowed: a-z, A-Z, 0-9, -, _, .)"
                .to_string(),
        );
    }

    if id == "." || id == ".." {
        return Err("prompt id cannot be '.' or '..'".to_string());
    }

    Ok(format!("{}.{}", id, ext))
}

fn validate_export_target_path(path: &Path, canonical_dir: &Path) -> Result<(), String> {
    let parent = path.parent().unwrap_or(canonical_dir);
    let canonical_parent =
        fs::canonicalize(parent).map_err(|e| format!("failed to resolve export parent: {e}"))?;
    if !canonical_parent.starts_with(canonical_dir) {
        return Err("export path escapes output directory".to_string());
    }

    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("failed to inspect export target: {error}")),
    };
    if metadata.file_type().is_symlink() {
        return Err("refusing to overwrite symlink export target".to_string());
    }
    if !metadata.is_file() {
        return Err("export target is not a regular file".to_string());
    }

    let canonical_existing = fs::canonicalize(path)
        .map_err(|e| format!("failed to resolve existing export target: {e}"))?;
    if !canonical_existing.starts_with(canonical_dir) {
        return Err("existing export target resolves outside output directory".to_string());
    }

    Ok(())
}

/// Publish each complete document in one rename. Retrying never exposes a partial file.
fn write_export(id: &str, content: &str, extension: &str, dir: &Path, display_dir: &Path) -> Result<String, String> {
    let filename = build_safe_export_filename(id, extension)?;
    let path = dir.join(&filename);
    validate_export_target_path(&path, dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|e| e.to_string())?;
    temp.write_all(content.as_bytes())
        .map_err(|e| e.to_string())?;
    if let Ok(metadata) = fs::symlink_metadata(&path) {
        if metadata.is_file() {
            temp.as_file()
                .set_permissions(metadata.permissions())
                .map_err(|e| e.to_string())?;
        }
    }
    temp.as_file().sync_all().map_err(|e| e.to_string())?;
    temp.persist(&path).map_err(|e| e.to_string())?;
    Ok(display_dir.join(filename).display().to_string())
}

fn write_documents(
    out: &mut impl Write,
    documents: impl Iterator<Item = (String, String)>,
) -> io::Result<()> {
    for (index, (_, content)) in documents.enumerate() {
        if index > 0 {
            writeln!(out, "\n---\n")?;
        }
        out.write_all(content.as_bytes())?;
    }
    out.flush()
}

fn fail(use_json: bool, error: serde_json::Value) -> ExitCode {
    if use_json {
        println!("{error}");
    } else {
        eprintln!("{}", error["message"].as_str().unwrap_or("Export failed"));
    }
    ExitCode::FAILURE
}

pub fn run(
    ids: Vec<String>,
    all: bool,
    workflow_id: Option<String>,
    bundle_name: Option<String>,
    format: &str,
    output_dir: Option<String>,
    stdout: bool,
    use_json: bool,
) -> ExitCode {
    if format != "md" && format != "skill" && !(format == "json" && workflow_id.is_some()) {
        return fail(
            use_json,
            serde_json::json!({
                "error": "invalid_format", "format": format,
                "message": format!("Invalid format '{format}'. Use 'md' or 'skill', or 'json' with --workflow"),
            }),
        );
    }

    if let Some(name) = &bundle_name {
        if !valid_bundle_name(name) {
            return fail(use_json, serde_json::json!({
                "error": "invalid_bundle_name", "id": name,
                "message": "Use a bundle name with lowercase letters, numbers and hyphens, starting and ending with a letter or number",
            }));
        }
        if format != "md" {
            return fail(use_json, serde_json::json!({
                "error": "invalid_format", "format": format,
                "message": "Bundles are exported as Markdown. Use --format md",
            }));
        }
    }
    let all = all || (ids.len() == 1 && ids[0] == "all");
    if ids.is_empty() && !all && bundle_name.is_none() && workflow_id.is_none() {
        return fail(use_json, serde_json::json!({
            "error": "missing_ids", "message": "No prompts specified. Use <id>, --all, --bundle <id>, or --workflow <id>",
        }));
    }

    let db_error = |error: anyhow::Error| {
        fail(
            use_json,
            serde_json::json!({"error": "database_error", "message": error.to_string()}),
        )
    };
    let db = match Database::open_catalog() {
        Ok(db) => db,
        Err(error) => return db_error(error),
    };

    if let Some(id) = workflow_id {
        if format == "json" {
            let workflow = match db.workflow_definition(&id) {
                Ok(Some(workflow)) => workflow,
                Ok(None) => return fail(use_json, serde_json::json!({
                    "error": "not_found", "id": id, "message": format!("Workflow '{id}' not found")
                })),
                Err(error) => return db_error(error),
            };
            let content = match workflow_json(workflow) {
                Ok(content) => content,
                Err(error) => return fail(use_json, serde_json::json!({
                    "error": "invalid_workflow", "id": id, "message": error.to_string()
                })),
            };
            return publish(std::iter::once((id, content)), format, output_dir, stdout, use_json);
        }
        if format != "md" {
            return fail(
                use_json,
                serde_json::json!({
                    "error": "invalid_format", "message": "Workflow export supports --format md or --format json"
                }),
            );
        }
        let (workflow, prompts) = match db.workflow_details(&id) {
            Ok(Some(details)) => details,
            Ok(None) => {
                return fail(
                    use_json,
                    serde_json::json!({
                        "error": "not_found", "id": id, "message": format!("Workflow '{id}' not found")
                    }),
                );
            }
            Err(error) => return db_error(error),
        };
        let content = match markdown(&workflow, |id| prompts.get(id)) {
            Ok(content) => content,
            Err(error) => {
                return fail(
                    use_json,
                    serde_json::json!({
                        "error": "incomplete_workflow", "id": id, "message": error.to_string()
                    }),
                );
            }
        };
        return publish(
            std::iter::once((id, content)),
            format,
            output_dir,
            stdout,
            use_json,
        );
    }

    // Resolve the entire selection from a consistent snapshot before emitting
    // output or creating an output directory. Never silently truncate a bundle.
    let (available, bundles) = match db.catalog_snapshot() {
        Ok(snapshot) => snapshot,
        Err(error) => return db_error(error),
    };
    let by_id: HashMap<&str, &Prompt> = available.iter().map(|prompt| (prompt.id.as_str(), prompt)).collect();
    let curated = if ids.is_empty() && !all {
        let name = bundle_name.as_deref().expect("selection was validated");
        match bundles.iter().find(|bundle| bundle.id == name) {
            Some(bundle) => Some(bundle),
            None => return fail(use_json, serde_json::json!({
                "error": "not_found", "id": name, "message": format!("Bundle '{name}' not found"),
            })),
        }
    } else {
        None
    };
    let prompts = if let Some(bundle) = curated {
        let missing: Vec<&str> = bundle.prompt_ids.iter().map(String::as_str)
            .filter(|id| !by_id.contains_key(id)).collect();
        if bundle.prompt_ids.is_empty() || !missing.is_empty() {
            return fail(use_json, serde_json::json!({
                "error": "incomplete_bundle", "id": bundle.id, "missing": missing,
                "message": if bundle.prompt_ids.is_empty() {
                    format!("Bundle '{}' has no members", bundle.id)
                } else {
                    format!("Bundle '{}' contains unavailable prompts: {}", bundle.id, missing.join(", "))
                },
            }));
        }
        bundle.prompt_ids.iter().map(|id| by_id[id.as_str()]).collect::<Vec<_>>()
    } else if all {
        available.iter().collect()
    } else {
        let mut selected = Vec::with_capacity(ids.len());
        let mut seen = HashSet::new();
        for id in &ids {
            if bundle_name.is_some() && !seen.insert(id) {
                continue;
            }
            match by_id.get(id.as_str()) {
                Some(prompt) => selected.push(*prompt),
                None => return fail(use_json, serde_json::json!({
                    "error": "not_found", "id": id, "message": format!("Prompt '{id}' not found"),
                })),
            }
        }
        selected
    };
    if prompts.is_empty() {
        return fail(
            use_json,
            serde_json::json!({"error": "no_prompts", "message": "No prompts to export"}),
        );
    }

    if let Some(name) = bundle_name {
        let content = format_bundle(&name, curated, &prompts);
        return publish(
            std::iter::once((name, content)),
            format,
            output_dir,
            stdout,
            use_json,
        );
    }

    let documents = prompts.into_iter().map(|prompt| {
        let content = format_prompt(prompt, format);
        (prompt.id.clone(), content)
    });
    publish(documents, format, output_dir, stdout, use_json)
}

fn publish(
    documents: impl Iterator<Item = (String, String)>,
    format: &str,
    output_dir: Option<String>,
    stdout: bool,
    use_json: bool,
) -> ExitCode {
    let mut exported = Vec::new();
    let mut failed = Vec::new();

    if stdout {
        if !use_json {
            // Treat a closed downstream pipe as a normal end of the stream.
            return match write_documents(&mut io::stdout().lock(), documents) {
                Ok(()) => ExitCode::SUCCESS,
                Err(error) if error.kind() == io::ErrorKind::BrokenPipe => ExitCode::SUCCESS,
                Err(error) => fail(false, serde_json::json!({"message": error.to_string()})),
            };
        }
        for (id, content) in documents {
            exported.push(ExportedPrompt {
                content: Some(content),
                id,
                file: None,
            });
        }
    } else {
        let display_dir = Path::new(output_dir.as_deref().unwrap_or("."));
        let dir = match fs::create_dir_all(display_dir).and_then(|()| fs::canonicalize(display_dir))
        {
            Ok(dir) => dir,
            Err(error) => {
                return fail(
                    use_json,
                    serde_json::json!({
                        "error": "mkdir_error", "message": format!("Could not open export directory: {error}"),
                    }),
                );
            }
        };
        for (id, content) in documents {
            let extension = if format == "json" { "workflow.json" } else { "md" };
            match write_export(&id, &content, extension, &dir, display_dir) {
                Ok(file) => {
                    if !use_json {
                        println!("Exported: {file}");
                    }
                    exported.push(ExportedPrompt {
                        id,
                        file: Some(file),
                        content: None,
                    });
                }
                Err(error) => {
                    if !use_json {
                        eprintln!("Failed to export {id}: {error}");
                    }
                    failed.push(ExportFailure { id, error });
                }
            }
        }
    }

    let success = failed.is_empty();
    if use_json {
        let output = ExportOutput {
            success,
            stdout,
            count: exported.len(),
            exported,
            failed,
            format: format.to_string(),
            output_dir,
        };
        match serde_json::to_string_pretty(&output) {
            Ok(json) => println!("{json}"),
            Err(error) => {
                return fail(
                    use_json,
                    serde_json::json!({
                        "error": "serialization_error", "message": error.to_string(),
                    }),
                );
            }
        }
    } else {
        println!("Exported {} document(s)", exported.len());
    }
    if success {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

/// A workflow file describes steps and handoffs independently of locally available bodies.
fn workflow_json(mut workflow: Workflow) -> anyhow::Result<String> {
    workflow.validate_file()?;
    let pretty = serde_json::to_string_pretty(&workflow)?;
    if pretty.len() <= MAX_WORKFLOW_FILE_BYTES {
        return Ok(pretty);
    }
    // publish writes exactly these bytes to the file or raw stdout.
    let document = serde_json::to_string(&workflow)?;
    anyhow::ensure!(document.len() <= MAX_WORKFLOW_FILE_BYTES, "Workflow file exceeds 256 KiB");
    Ok(document)
}

fn valid_bundle_name(name: &str) -> bool {
    let alphanumeric = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    name.bytes().next().is_some_and(alphanumeric)
        && name.bytes().last().is_some_and(alphanumeric)
        && name.bytes().all(|byte| alphanumeric(byte) || byte == b'-')
}

/// Imported prompts may have IDs that are valid database keys but need escaping
/// in an HTML anchor or a Markdown link destination.
fn anchor_fragment(id: &str) -> String {
    let mut fragment = String::new();
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            fragment.push(char::from(byte));
        } else {
            fragment.push_str(&format!("%{byte:02X}"));
        }
    }
    fragment
}

pub(super) fn format_bundle(name: &str, bundle: Option<&CatalogBundle>, prompts: &[&Prompt]) -> String {
    let title = bundle.map_or(name, |bundle| bundle.title.as_str());
    let mut output = format!(
        "# {title}\n\nA collection of {} prompts from JeffreysPrompts.com\n\n",
        prompts.len(),
    );
    if let Some(description) = bundle.and_then(|bundle| bundle.description.as_deref()) {
        output.push_str(description);
        output.push_str("\n\n");
    }
    if let Some(bundle) = bundle {
        if let Some(workflow) = &bundle.workflow {
            output.push_str("## Workflow\n\n");
            output.push_str(workflow);
            output.push_str("\n\n");
        }
        if !bundle.when_to_use.is_empty() {
            output.push_str("## When to Use This Bundle\n\n");
            for use_case in &bundle.when_to_use {
                output.push_str("- ");
                output.push_str(use_case);
                output.push('\n');
            }
            output.push('\n');
        }
    }
    output.push_str("## Table of Contents\n\n");
    for prompt in prompts {
        let title = prompt.title.replace('\\', "\\\\").replace('[', "\\[")
            .replace(']', "\\]").replace(['\n', '\r'], " ");
        output.push_str(&format!("- [{title}](#{})\n", anchor_fragment(&prompt.id)));
    }
    for prompt in prompts {
        let anchor = prompt.id.replace('&', "&amp;").replace('"', "&quot;")
            .replace('<', "&lt;").replace('>', "&gt;");
        output.push_str(&format!("\n---\n\n<a id=\"{anchor}\"></a>\n\n"));
        output.push_str(&format_prompt(prompt, "md"));
    }
    output
}

/// Format a prompt for export
fn format_prompt(prompt: &Prompt, format: &str) -> String {
    let mut output = String::new();

    match format {
        "skill" => {
            // Skill format (SKILL.md style)
            output.push_str(&format!("# {}\n\n", prompt.title));

            if let Some(desc) = &prompt.description {
                output.push_str(&format!("> {}\n\n", desc));
            }

            output.push_str("## Metadata\n\n");
            output.push_str(&format!("- **ID**: {}\n", prompt.id));
            if let Some(cat) = &prompt.category {
                output.push_str(&format!("- **Category**: {}\n", cat));
            }
            if !prompt.tags.is_empty() {
                output.push_str(&format!("- **Tags**: {}\n", prompt.tags.join(", ")));
            }
            output.push('\n');

            if !prompt.variables.is_empty() {
                output.push_str("## Variables\n\n");
                for var in &prompt.variables {
                    output.push_str(&format!("- `{{{{{}}}}}`", var.name));
                    if let Some(desc) = &var.description {
                        output.push_str(&format!(": {}", desc));
                    }
                    if let Some(def) = &var.default {
                        output.push_str(&format!(" (default: {})", def));
                    }
                    output.push('\n');
                }
                output.push('\n');
            }

            output.push_str("## Prompt\n\n");
            output.push_str("```\n");
            output.push_str(&prompt.content);
            output.push_str("\n```\n");
        }
        _ => {
            // Standard markdown
            output.push_str(&format!("# {}\n\n", prompt.title));

            if let Some(desc) = &prompt.description {
                output.push_str(&format!("{}\n\n", desc));
            }

            if let Some(cat) = &prompt.category {
                output.push_str(&format!("**Category**: {}\n\n", cat));
            }

            if !prompt.tags.is_empty() {
                output.push_str(&format!("**Tags**: {}\n\n", prompt.tags.join(", ")));
            }

            output.push_str("---\n\n");
            output.push_str(&prompt.content);
            output.push('\n');
        }
    }

    output
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use tempfile::tempdir;

    use super::{build_safe_export_filename, validate_export_target_path};

    #[test]
    fn build_safe_export_filename_accepts_slug_like_ids() {
        let name = build_safe_export_filename("idea-wizard_2.0", "md").expect("valid id");
        assert_eq!(name, "idea-wizard_2.0.md");
    }

    #[test]
    fn build_safe_export_filename_rejects_path_segments() {
        let err = build_safe_export_filename("../../etc/passwd", "md").expect_err("must reject");
        assert!(err.contains("single path segment"));
    }

    #[test]
    fn build_safe_export_filename_rejects_unsupported_chars() {
        let err = build_safe_export_filename("bad$id", "md").expect_err("must reject");
        assert!(err.contains("unsupported characters"));
    }

    #[test]
    fn validate_export_target_path_allows_regular_file_in_output_dir() {
        let dir = tempdir().expect("tempdir");
        let output_dir = dir.path().join("out");
        fs::create_dir_all(&output_dir).expect("create out");
        let canonical_dir = fs::canonicalize(&output_dir).expect("canonical out");
        let target = output_dir.join("prompt.md");
        fs::write(&target, "ok").expect("write file");

        let result = validate_export_target_path(&target, canonical_dir.as_path());
        assert!(result.is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn validate_export_target_path_rejects_symlink_target() {
        use std::os::unix::fs::symlink;

        let dir = tempdir().expect("tempdir");
        let output_dir = dir.path().join("out");
        fs::create_dir_all(&output_dir).expect("create out");
        let canonical_dir = fs::canonicalize(&output_dir).expect("canonical out");

        let outside = dir.path().join("outside.md");
        fs::write(&outside, "outside").expect("write outside");

        let link_path = output_dir.join("prompt.md");
        symlink(&outside, &link_path).expect("symlink");

        let err = validate_export_target_path(Path::new(&link_path), canonical_dir.as_path())
            .expect_err("symlink target must be rejected");
        assert!(err.contains("symlink"));
    }
}
