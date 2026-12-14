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

use super::prompt_detail::{PromptSource, Resolver};
use crate::commands::workflows::{compile_cli, markdown, missing_prompts};
use crate::storage::Database;
use crate::types::{CatalogBundle, Prompt, Workflow, WorkflowStep, MAX_WORKFLOW_FILE_BYTES};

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
    #[serde(skip_serializing_if = "Option::is_none")]
    collection: Option<String>,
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

/// Export an already prepared prompt using the same publication and path checks
/// as the non-interactive command. The caller retains its editable input values.
pub(super) fn write_prompt_markdown(prompt: &Prompt, directory: &Path) -> Result<String, String> {
    let canonical_dir = fs::canonicalize(directory).map_err(|error| error.to_string())?;
    write_export(&prompt.id, &format_markdown(prompt), "md", &canonical_dir, directory)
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
    prompt_source: Option<PromptSource>,
    all: bool,
    workflow_id: Option<String>,
    inputs: Option<&Path>,
    fill: bool,
    bundle_name: Option<String>,
    format: &str,
    output_dir: Option<String>,
    stdout: bool,
    use_json: bool,
) -> ExitCode {
    let prepare = inputs.is_some() || fill;
    if prepare && format == "json" {
        return fail(use_json, serde_json::json!({
            "error": true, "code": "invalid_options",
            "message": "Workflow definition JSON cannot be combined with --inputs or --fill. Use --format md for compiled output.",
        }));
    }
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
    let account_only = matches!(prompt_source, Some(PromptSource::User | PromptSource::Premium | PromptSource::Cache));
    if account_only && (all || ids.is_empty() || workflow_id.is_some()) {
        return fail(use_json, serde_json::json!({
            "error": "invalid_selection",
            "message": "Account exports require explicit prompt IDs. Use list or search to choose IDs; --all, curated bundles, and workflows use the installed catalog.",
        }));
    }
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
    let db = if account_only {
        None
    } else {
        let catalog = if prompt_source == Some(PromptSource::Registry) {
            Database::open_installed_catalog()
        } else {
            Database::open_catalog()
        };
        match catalog {
            Ok(db) => Some(db),
            Err(error) => return db_error(error),
        }
    };

    if let Some(id) = workflow_id {
        let db = db.as_ref().expect("workflow source was validated");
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
        let (workflow, mut prompts) = match db.workflow_details(&id) {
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
        if prompt_source == Some(PromptSource::Registry) {
            prompts.retain(|_, prompt| !prompt.is_local && prompt.saved_at.is_none());
        }
        let missing = missing_prompts(&workflow, |prompt_id| prompts.contains_key(prompt_id));
        if !missing.is_empty() {
            return fail(use_json, serde_json::json!({
                "error": "incomplete_workflow", "id": id, "missing": missing,
                "message": format!("Workflow contains unavailable prompts: {}", missing.join(", ")),
            }));
        }
        let document = if prepare {
            match compile_cli(&workflow, |id| prompts.get(id), inputs, fill) {
                Ok(compiled) => compiled.markdown(&workflow),
                Err(error) => return error.report(use_json),
            }
        } else {
            markdown(&workflow, |step| prompts.get(&step.prompt_id))
        };
        let content = match document {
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
    let (mut available, bundles) = match db.as_ref().map(Database::catalog_snapshot).transpose() {
        Ok(Some(snapshot)) => snapshot,
        Ok(None) => (Vec::new(), Vec::new()),
        Err(error) => return db_error(error),
    };
    if prompt_source == Some(PromptSource::Registry) {
        available.retain(|prompt| !prompt.is_local && prompt.saved_at.is_none());
    }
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
    let mut resolved = HashMap::new();
    let mut resolver = Resolver::default();
    if !all && curated.is_none() {
        for id in &ids {
            if resolved.contains_key(id) {
                continue;
            }
            let document = match resolver.resolve_with_local(id, prompt_source, || {
                Ok(by_id.get(id.as_str()).map(|prompt| (*prompt).clone()))
            }) {
                Ok(document) => document,
                Err(error) => {
                    let mut data = serde_json::json!(error);
                    data["id"] = serde_json::json!(id);
                    return fail(use_json, data);
                }
            };
            resolved.insert(id, document);
        }
    }
    let mut canonical = HashMap::new();
    for document in resolved.values() {
        if let Some(previous) = canonical.insert(document.prompt.id.as_str(), document) {
            if previous.cloud_source != document.cloud_source || previous.prompt != document.prompt {
                return fail(use_json, serde_json::json!({
                    "error": "ambiguous_selection", "id": document.prompt.id,
                    "message": "Different selected prompts share the same ID. Export them separately with an explicit --prompt-source.",
                }));
            }
        }
    }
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
            let prompt = &resolved[id].prompt;
            if bundle_name.is_some() && !seen.insert(&prompt.id) {
                continue;
            }
            selected.push(prompt);
        }
        selected
    };
    if prompts.is_empty() {
        return fail(
            use_json,
            serde_json::json!({"error": "no_prompts", "message": "No prompts to export"}),
        );
    }

    let prepared = if prepare {
        // Prompt IDs are the input keys for standalone selections and bundles.
        // Prepare each distinct prompt once, retaining repeated bundle members
        // and the selected order when assembling the exported documents below.
        let mut selected = HashSet::new();
        let steps = prompts.iter().filter(|prompt| selected.insert(prompt.id.as_str()))
            .map(|prompt| WorkflowStep {
                id: prompt.id.clone(), prompt_id: prompt.id.clone(), note: String::new(),
            }).collect();
        if !stdout && bundle_name.is_none() {
            let failed: Vec<_> = prompts.iter()
                .filter_map(|prompt| build_safe_export_filename(&prompt.id, "md").err()
                    .map(|error| ExportFailure { id: prompt.id.clone(), error }))
                .collect();
            if !failed.is_empty() {
                return fail(use_json, serde_json::json!({
                    "error": true, "code": "invalid_selection", "failed": failed,
                    "message": "Cannot prepare an export containing unsafe output names.",
                }));
            }
        }
        let selection = Workflow {
            id: bundle_name.as_deref().unwrap_or("prompt-export").to_owned(),
            title: curated.map_or("Prompt export", |bundle| bundle.title.as_str()).to_owned(),
            description: curated.and_then(|bundle| bundle.description.clone()).unwrap_or_default(),
            when_to_use: curated.map(|bundle| bundle.when_to_use.clone()).unwrap_or_default(),
            steps,
        };
        let selected_by_id: HashMap<_, _> = prompts.iter()
            .map(|prompt| (prompt.id.as_str(), *prompt)).collect();
        match compile_cli(&selection, |id| selected_by_id.get(id).copied(), inputs, fill) {
            Ok(compiled) => Some(compiled),
            Err(error) => return error.report(use_json),
        }
    } else {
        None
    };
    let prepared_by_id: HashMap<_, _> = prepared.iter().flat_map(|compiled| &compiled.steps)
        .map(|step| (step.step.prompt_id.as_str(), &step.prompt)).collect();
    let prompts: Vec<_> = prompts.into_iter().map(|prompt| {
        if prepared.is_some() { prepared_by_id[prompt.id.as_str()] } else { prompt }
    }).collect();

    // Finish rendering every selected document before creating output files.
    let cloud_ids: HashSet<_> = resolved.values().filter(|item| item.cloud_source.is_some())
        .map(|item| item.prompt.id.as_str()).collect();
    let documents: anyhow::Result<Vec<_>> = if let Some(name) = bundle_name {
        let content = format_bundle_with_sources(&name, curated, &prompts, &cloud_ids);
        Ok(vec![(name, content)])
    } else {
        prompts.into_iter().map(|prompt| {
            let source = cloud_ids.contains(prompt.id.as_str()).then_some(ACCOUNT_SOURCE_URL);
            let content = if format == "skill" {
                if source.is_some() { format_skill_with_source(prompt, source)? } else { format_skill(prompt)? }
            } else {
                format_markdown_with_source(prompt, source)
            };
            Ok((prompt.id.clone(), content))
        }).collect()
    };
    // A terminal prompt or context-file read may have waited while another
    // command signed out or switched accounts. Do not publish those documents.
    for document in resolved.values() {
        if let Err(error) = document.check_session() {
            return error.report(use_json);
        }
    }
    match documents {
        Ok(documents) => publish(documents.into_iter(), format, output_dir, stdout, use_json),
        Err(error) => fail(use_json, serde_json::json!({
            "error": "serialization_error", "message": error.to_string(),
        })),
    }
}

fn publish(
    documents: impl Iterator<Item = (String, String)>,
    format: &str,
    output_dir: Option<String>,
    stdout: bool,
    use_json: bool,
) -> ExitCode {
    publish_with_collection(documents, format, output_dir, stdout, use_json, None)
}

/// Collection bodies are resolved and rendered before reaching this function.
/// Preflight every target, then check the pinned session immediately before
/// the shared publisher can expose any private content.
pub(super) fn publish_collection(
    name: &str,
    documents: Vec<(String, String)>,
    stdout: bool,
    use_json: bool,
    check_session: impl FnOnce() -> super::auth::Result<()>,
) -> ExitCode {
    if !stdout {
        let dir = match fs::canonicalize(".") {
            Ok(dir) => dir,
            Err(error) => return fail(use_json, serde_json::json!({
                "error": true, "code": "export_error", "message": error.to_string(),
            })),
        };
        let failed: Vec<_> = documents.iter().filter_map(|(id, _)| {
            build_safe_export_filename(id, "md")
                .and_then(|filename| validate_export_target_path(&dir.join(filename), &dir))
                .err().map(|error| ExportFailure { id: id.clone(), error })
        }).collect();
        if !failed.is_empty() {
            return fail(use_json, serde_json::json!({
                "error": true, "code": "invalid_selection", "failed": failed,
                "message": "Could not prepare every collection export target. No files were written.",
            }));
        }
    }
    if let Err(error) = check_session() {
        return super::auth::finish(Err(error), use_json);
    }
    publish_with_collection(documents.into_iter(), "md", None, stdout, use_json, Some(name))
}

fn publish_with_collection(
    documents: impl Iterator<Item = (String, String)>,
    format: &str,
    output_dir: Option<String>,
    stdout: bool,
    use_json: bool,
    collection: Option<&str>,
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
            collection: collection.map(str::to_owned),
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
    format_bundle_with_sources(name, bundle, prompts, &HashSet::new())
}

// Account documents need no invented public permalink containing a private ID.
const ACCOUNT_SOURCE_URL: &str = "https://pro.jeffreysprompts.com";

fn format_bundle_with_sources(
    name: &str,
    bundle: Option<&CatalogBundle>,
    prompts: &[&Prompt],
    cloud_ids: &HashSet<&str>,
) -> String {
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
        output.push_str(&format_markdown_with_source(
            prompt, cloud_ids.contains(prompt.id.as_str()).then_some(ACCOUNT_SOURCE_URL),
        ));
    }
    output
}

/// Keep authored instructions available in standalone exports and MCP bundles.
fn append_prompt_guidance(output: &mut String, prompt: &Prompt) {
    if !prompt.variables.is_empty() {
        output.push_str("\n## Variables\n\n");
        for variable in &prompt.variables {
            let required = if variable.required { "required" } else { "optional" };
            output.push_str(&format!("- `{{{{{}}}}}`: {} ({}, {required})\n",
                variable.name, variable.label.as_deref().unwrap_or(&variable.name),
                format!("{:?}", variable.var_type).to_lowercase()));
            if let Some(description) = &variable.description {
                output.push_str(&format!("  {description}\n"));
            }
            if let Some(default) = &variable.default {
                output.push_str(&format!("  Default: {default}\n"));
            }
            if !variable.options.is_empty() {
                output.push_str(&format!("  Choices: {}\n", variable.options.join(", ")));
            }
        }
    }
    for (heading, items) in [
        ("When to Use", &prompt.metadata.when_to_use),
        ("Tips", &prompt.metadata.tips),
        ("Examples", &prompt.metadata.examples),
    ] {
        if !items.is_empty() {
            output.push_str(&format!("\n## {heading}\n\n"));
            for item in items {
                output.push_str(&format!("- {item}\n"));
            }
        }
    }
}

fn prompt_source_url(prompt: &Prompt) -> String {
    if prompt.is_local {
        // Scratchpad prompts are private and have no published detail page.
        "https://jeffreysprompts.com".into()
    } else {
        format!("https://jeffreysprompts.com/prompts/{}", anchor_fragment(&prompt.id))
    }
}

fn append_prompt_source(output: &mut String, prompt: &Prompt, source: Option<&str>) {
    let url = source.map(str::to_owned).unwrap_or_else(|| prompt_source_url(prompt));
    output.push_str(&format!("\n---\n\n*From [JeffreysPrompts.com]({url})*\n"));
}

/// Render a complete standalone prompt, also used for every bundle member.
fn format_markdown(prompt: &Prompt) -> String {
    format_markdown_with_source(prompt, None)
}

pub(super) fn format_collection_markdown(prompt: &Prompt, private: bool) -> String {
    format_markdown_with_source(prompt, private.then_some(ACCOUNT_SOURCE_URL))
}

fn format_markdown_with_source(prompt: &Prompt, source: Option<&str>) -> String {
    let mut output = format!("# {}\n\n", prompt.title);
    if let Some(description) = &prompt.description {
        output.push_str(&format!("> {description}\n\n"));
    }
    if let Some(category) = &prompt.category {
        output.push_str(&format!("**Category:** {category}\n"));
    }
    if !prompt.tags.is_empty() {
        output.push_str(&format!("**Tags:** {}\n", prompt.tags.join(", ")));
    }
    if let Some(author) = &prompt.author {
        output.push_str(&format!("**Author:** {author}"));
        if let Some(twitter) = &prompt.metadata.twitter {
            output.push_str(&format!(" ({twitter})"));
        }
        output.push('\n');
    }
    if let Some(version) = &prompt.version {
        output.push_str(&format!("**Version:** {version}\n"));
    }
    let longest = prompt.content.split(|ch| ch != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(3.max(longest + 1));
    output.push_str(&format!("\n## Prompt\n\n{fence}\n{}\n{fence}\n", prompt.content));
    append_prompt_guidance(&mut output, prompt);
    append_prompt_source(&mut output, prompt, source);
    output
}

#[derive(Serialize)]
struct SkillMetadata<'a> {
    name: &'a str,
    description: &'a str,
    version: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    author: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    category: Option<&'a str>,
    tags: &'a [String],
    source: String,
    x_jfp_generated: bool,
}

/// Export the already-supported skill document without installing or managing it.
fn format_skill(prompt: &Prompt) -> anyhow::Result<String> {
    format_skill_with_source(prompt, None)
}

fn format_skill_with_source(prompt: &Prompt, source: Option<&str>) -> anyhow::Result<String> {
    let metadata = SkillMetadata {
        name: &prompt.id,
        description: prompt.description.as_deref().filter(|text| !text.trim().is_empty())
            .unwrap_or(&prompt.title),
        version: prompt.version.as_deref().unwrap_or("1.0.0"),
        author: prompt.author.as_deref(),
        category: prompt.category.as_deref(),
        tags: &prompt.tags,
        source: source.map(str::to_owned).unwrap_or_else(|| prompt_source_url(prompt)),
        x_jfp_generated: true,
    };
    // A YAML serializer preserves quoted, multiline and numeric-looking values.
    let frontmatter = serde_yaml_ng::to_string(&metadata)?;
    let mut output = format!("---\n{frontmatter}---\n\n# {}\n\n{}\n",
        prompt.title, prompt.content);
    append_prompt_guidance(&mut output, prompt);
    append_prompt_source(&mut output, prompt, source);
    Ok(output)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    use tempfile::tempdir;

    use super::{build_safe_export_filename, format_bundle, format_markdown, format_skill, validate_export_target_path};
    use crate::types::Prompt;

    #[test]
    fn skill_frontmatter_roundtrips_special_values_and_retains_raw_instructions() {
        let mut prompt = Prompt::new("safe-name", "Quoted prompt", "```rust\nlet value = true;\n```\nReview {{NAME}}.");
        prompt.version = Some("1.2.3".into());
        prompt.author = Some("A: \"quoted\" author".into());
        prompt.category = Some("testing".into());
        prompt.tags = vec!["true".into(), "tag: value".into(), "quoted\"tag".into()];
        prompt.metadata = serde_json::from_value(serde_json::json!({
            "whenToUse":["Before a release"], "tips":["Read every finding"], "examples":["Review the latest diff"]
        })).unwrap();
        prompt.variables = serde_json::from_value(serde_json::json!([
            {"name":"NAME","label":"Project name","type":"text","required":true,"default":"Atlas"}
        ])).unwrap();
        for description in ["true", "123", "Review: # notes", "First line\n---\nname: injected\n\"Unicode 🦀\""] {
            prompt.description = Some(description.into());
            let document = format_skill(&prompt).unwrap();
            let (yaml, body) = document.strip_prefix("---\n").unwrap().split_once("\n---\n").unwrap();
            let metadata: serde_json::Value = serde_yaml_ng::from_str(yaml).unwrap();
            assert_eq!(metadata["name"], prompt.id);
            assert_eq!(metadata["description"], description);
            assert_eq!(metadata["version"], "1.2.3");
            assert_eq!(metadata["author"], prompt.author.as_deref().unwrap());
            assert_eq!(metadata["category"], "testing");
            assert_eq!(metadata["tags"], serde_json::json!(prompt.tags));
            assert_eq!(metadata["x_jfp_generated"], true);
            assert_eq!(metadata["source"], "https://jeffreysprompts.com/prompts/safe-name");
            assert!(body.contains(&prompt.content));
            assert!(body.contains("Project name (text, required)"));
            assert!(body.contains("Default: Atlas"));
            assert!(body.contains("## When to Use\n\n- Before a release"));
            assert!(body.contains("## Tips\n\n- Read every finding"));
            assert!(body.contains("## Examples\n\n- Review the latest diff"));
            assert!(!body.contains("## Metadata"));
        }
    }

    #[test]
    fn markdown_and_bundle_exports_keep_authored_guidance_and_nested_fences() {
        let ticks = "`".repeat(120);
        let mut prompt = Prompt::new("review", "Review", format!("{ticks}\nRaw prompt\n{ticks}"));
        prompt.description = Some("Review every change".into());
        prompt.author = Some("Author".into());
        prompt.version = Some("2.0.0".into());
        prompt.metadata = serde_json::from_value(serde_json::json!({
            "twitter":"@author", "whenToUse":["Before release"], "tips":["Check evidence"], "examples":["Review this diff"]
        })).unwrap();
        let markdown = format_markdown(&prompt);
        let safe_fence = "`".repeat(121);
        assert!(markdown.contains(&format!("{safe_fence}\n{}\n{safe_fence}\n", prompt.content)));
        assert!(markdown.contains("**Author:** Author (@author)"));
        assert!(markdown.contains("**Version:** 2.0.0"));
        for guidance in ["## When to Use\n\n- Before release", "## Tips\n\n- Check evidence", "## Examples\n\n- Review this diff"] {
            assert!(markdown.contains(guidance));
        }
        assert!(markdown.ends_with("https://jeffreysprompts.com/prompts/review)*\n"));
        let bundle = format_bundle("review-kit", None, &[&prompt]);
        assert!(bundle.contains(&markdown));
        assert_eq!(bundle.matches("Raw prompt").count(), 1);
    }

    #[test]
    fn legacy_and_local_skills_have_required_metadata_without_inventing_a_public_page() {
        let mut prompt = Prompt::new("private-prompt", "Private prompt", "My private instructions");
        prompt.is_local = true;
        let skill = format_skill(&prompt).unwrap();
        let (yaml, _) = skill.strip_prefix("---\n").unwrap().split_once("\n---\n").unwrap();
        let metadata: serde_json::Value = serde_yaml_ng::from_str(yaml).unwrap();
        assert_eq!(metadata["description"], "Private prompt");
        assert_eq!(metadata["version"], "1.0.0");
        assert_eq!(metadata["source"], "https://jeffreysprompts.com");
        assert!(!skill.contains("/prompts/private-prompt"));
        assert!(!format_markdown(&prompt).contains("/prompts/private-prompt"));
    }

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
