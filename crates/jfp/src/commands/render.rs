//! Shared prompt compilation for rendering and clipboard use.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, IsTerminal, Read, Write};
use std::path::Path;
use std::process::{Command, ExitCode};
use std::sync::mpsc;
use std::time::Duration;

use serde::Serialize;
use serde_json::json;

use crate::storage::Database;
use crate::types::{Prompt, PromptVariable, VariableType};

pub const DEFAULT_MAX_CONTEXT: usize = 204_800;
const MAX_CONTEXT: usize = 10_000_000;
const MAX_FILE_VARIABLE: usize = 102_400;

#[derive(Debug, Serialize)]
pub struct RenderError {
    #[serde(rename = "error")]
    code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    missing: Vec<String>,
}

impl RenderError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            missing: Vec::new(),
        }
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    pub fn missing(&self) -> &[String] {
        &self.missing
    }

    pub fn report(&self, use_json: bool) -> ExitCode {
        if use_json {
            let mut output = json!({ "error": self.code, "message": self.message });
            if !self.missing.is_empty() {
                output["missing"] = json!(self.missing);
                output["hint"] = json!("Use --fill in a terminal or provide --VAR=value flags");
            }
            println!("{output}");
        } else {
            eprintln!("{}", self.message);
        }
        ExitCode::FAILURE
    }
}

#[derive(Debug, Serialize)]
pub struct CompiledPrompt {
    pub rendered: String,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub variables: BTreeMap<String, String>,
}

#[derive(Serialize)]
struct ContextInfo {
    source: String,
    truncated: bool,
    characters: usize,
    bytes: usize,
}

#[derive(Serialize)]
struct RenderOutput {
    id: String,
    title: String,
    #[serde(flatten)]
    compiled: CompiledPrompt,
    #[serde(skip_serializing_if = "Option::is_none")]
    context: Option<ContextInfo>,
}

pub fn run(
    id: &str,
    fill: bool,
    context: Option<String>,
    stdin: bool,
    max_context: usize,
    variables: Vec<String>,
    use_json: bool,
) -> ExitCode {
    let result = (|| {
        if max_context > MAX_CONTEXT {
            return Err(RenderError::new(
                "invalid_max_context",
                format!("--max-context must be between 0 and {MAX_CONTEXT} bytes"),
            ));
        }
        if stdin && context.is_some() {
            return Err(RenderError::new(
                "invalid_context",
                "Use either --stdin or --context, not both.",
            ));
        }
        if stdin && io::stdin().is_terminal() {
            return Err(RenderError::new(
                "invalid_context",
                "--stdin requires piped input.",
            ));
        }
        let prompt = load_prompt(id)?;
        let mut compiled = compile_prompt(&prompt, &variables, fill)?;
        let context_data = if stdin {
            Some(("stdin".to_string(), read_stdin(max_context)?))
        } else if let Some(path) = context {
            let data = read_file(&path, max_context)
                .map_err(|message| RenderError::new("context_error", message))?;
            Some((path, data))
        } else {
            None
        };
        let context = context_data.and_then(|(source, (text, truncated))| {
            if text.is_empty() && !truncated {
                return None;
            }
            compiled.rendered.push_str("\n\n---\n\n## Context\n\n");
            compiled.rendered.push_str(&text);
            if truncated {
                let note = if source == "stdin" {
                    format!("\n\n[Context truncated to {max_context} bytes]")
                } else {
                    format!("\n\n[Context from {source} truncated to {max_context} bytes]")
                };
                compiled.rendered.push_str(&note);
            }
            Some(ContextInfo {
                source,
                truncated,
                characters: text.chars().count(),
                bytes: text.len(),
            })
        });
        Ok(RenderOutput {
            id: prompt.id,
            title: prompt.title,
            compiled,
            context,
        })
    })();

    match result {
        Ok(output) => {
            if use_json {
                println!("{}", json!(output));
            } else {
                println!("{}", output.compiled.rendered);
            }
            ExitCode::SUCCESS
        }
        Err(error) => error.report(use_json),
    }
}

pub fn load_prompt(id: &str) -> Result<Prompt, RenderError> {
    let db = Database::open_catalog()
        .map_err(|error| RenderError::new("database_error", error.to_string()))?;
    db.get_prompt(id)
        .map_err(|error| RenderError::new("database_error", error.to_string()))?
        .ok_or_else(|| RenderError::new("not_found", format!("Prompt '{id}' not found.")))
}

/// Resolve values once; replacement text is data and must never be re-expanded.
pub fn compile_prompt(
    prompt: &Prompt,
    supplied: &[String],
    fill: bool,
) -> Result<CompiledPrompt, RenderError> {
    let mut values = dynamic_defaults();
    for variable in &prompt.variables {
        if let Some(default) = &variable.default {
            values.insert(variable.name.clone(), default.clone());
        }
    }
    for argument in supplied {
        let (name, value) = argument.split_once('=').ok_or_else(|| {
            RenderError::new(
                "variable_error",
                "Expected --var NAME=value or --NAME=value",
            )
        })?;
        if !valid_variable_name(name) {
            return Err(RenderError::new(
                "variable_error",
                format!("Invalid variable name: {name}"),
            ));
        }
        let has_default = prompt
            .variables
            .iter()
            .any(|v| v.name == name && v.default.is_some());
        if !value.is_empty() || !has_default {
            values.insert(name.to_string(), value.to_string());
        }
    }

    if fill {
        let names = placeholder_names(&prompt.content);
        for variable in &prompt.variables {
            if !names.contains(&variable.name)
                || values
                    .get(&variable.name)
                    .is_some_and(|v| !v.trim().is_empty())
            {
                continue;
            }
            if !io::stdin().is_terminal() {
                return Err(RenderError::new(
                    "interactive_required",
                    "Interactive variable entry requires a terminal. Provide --VAR=value flags instead.",
                ));
            }
            let choices = if variable.options.is_empty() {
                String::new()
            } else {
                format!(" [{}]", variable.options.join(", "))
            };
            eprint!("{}{}: ", variable.name, choices);
            io::stderr()
                .flush()
                .map_err(|e| RenderError::new("input_error", e.to_string()))?;
            let mut input = String::new();
            let read = io::stdin()
                .read_line(&mut input)
                .map_err(|e| RenderError::new("input_error", e.to_string()))?;
            if read == 0 {
                return Err(RenderError::new("cancelled", "Variable entry cancelled."));
            }
            values.insert(
                variable.name.clone(),
                input.trim_end_matches(['\r', '\n']).to_string(),
            );
        }
    }
    compile_cli_values(prompt, values)
}

/// Compute environment defaults once when preparing a multi-step workflow.
/// MCP callers use compile_text instead and never inspect the host environment.
pub fn dynamic_defaults() -> BTreeMap<String, String> {
    let mut values = BTreeMap::new();
    if let Ok(cwd) = std::env::current_dir() {
        values.insert("CWD".to_string(), cwd.display().to_string());
        if let Some(name) = cwd.file_name() {
            values.insert(
                "PROJECT_NAME".to_string(),
                name.to_string_lossy().into_owned(),
            );
        }
        if let Ok(output) = Command::new("git")
            .args(["branch", "--show-current"])
            .output()
        {
            if output.status.success() {
                let branch = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !branch.is_empty() {
                    values.insert("GIT_BRANCH".to_string(), branch);
                }
            }
        }
    }
    values
}

/// Compile strings supplied by an MCP client. File/path values and authored
/// defaults remain literal text: no filesystem, environment or subprocess IO.
pub fn compile_text(
    prompt: &Prompt,
    supplied: &BTreeMap<String, String>,
) -> Result<CompiledPrompt, RenderError> {
    let mut values: BTreeMap<_, _> = prompt.variables.iter()
        .filter_map(|variable| variable.default.as_ref()
            .map(|value| (variable.name.clone(), value.clone())))
        .collect();
    for (name, value) in supplied {
        if !value.is_empty() || !values.contains_key(name) {
            values.insert(name.clone(), value.clone());
        }
    }
    validate_and_render(prompt, values)
}

/// Compile values whose precedence has already been resolved by a CLI client.
/// File variables are read once, after explicit empty values clear defaults.
pub fn compile_cli_values(
    prompt: &Prompt,
    mut values: BTreeMap<String, String>,
) -> Result<CompiledPrompt, RenderError> {
    for variable in &prompt.variables {
        if variable.var_type == VariableType::File {
            if let Some(path) = values.get(&variable.name).filter(|value| !value.is_empty()) {
                let (mut text, truncated) =
                    read_file(path, MAX_FILE_VARIABLE).map_err(|message| {
                        RenderError::new("variable_error", format!("{}: {message}", variable.name))
                    })?;
                if truncated {
                    text.push_str(&format!(
                        "\n\n[File truncated to {MAX_FILE_VARIABLE} bytes]"
                    ));
                }
                values.insert(variable.name.clone(), text);
            }
        }
    }
    validate_and_render(prompt, values)
}

fn validate_and_render(
    prompt: &Prompt,
    values: BTreeMap<String, String>,
) -> Result<CompiledPrompt, RenderError> {
    let missing: Vec<_> = prompt
        .variables
        .iter()
        .filter(|v| {
            v.required
                && values
                    .get(&v.name)
                    .is_none_or(|value| value.trim().is_empty())
        })
        .map(|v| v.name.clone())
        .collect();
    if !missing.is_empty() {
        return Err(RenderError {
            code: "missing_variables",
            message: format!("Missing required variables: {}", missing.join(", ")),
            missing,
        });
    }
    for variable in &prompt.variables {
        if variable.var_type == VariableType::Select && !variable.options.is_empty() {
            if let Some(value) = values.get(&variable.name).filter(|value| !value.is_empty()) {
                if !variable.options.contains(value) {
                    return Err(RenderError::new(
                        "invalid_variables",
                        format!(
                            "{}: choose one of {}",
                            variable.name,
                            variable.options.join(", ")
                        ),
                    ));
                }
            }
        }
    }
    Ok(CompiledPrompt {
        rendered: substitute(&prompt.content, &values),
        variables: values,
    })
}

pub fn valid_variable_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

fn placeholder_names(content: &str) -> Vec<String> {
    let mut names = Vec::new();
    visit_placeholders(content, |name, _| {
        if !names.iter().any(|value| value == name) {
            names.push(name.to_string());
        }
    });
    names
}

/// Preserve authored definitions and discover optional inputs in plain Markdown.
pub fn prompt_variables(prompt: &Prompt) -> Vec<PromptVariable> {
    let mut variables = Vec::new();
    for variable in &prompt.variables {
        if !variables.iter().any(|existing: &PromptVariable| existing.name == variable.name) {
            variables.push(variable.clone());
        }
    }
    for name in placeholder_names(&prompt.content) {
        if !variables.iter().any(|variable| variable.name == name) {
            variables.push(PromptVariable {
                label: Some(name.replace('_', " ")),
                name,
                var_type: VariableType::Text,
                required: false,
                description: None,
                default: None,
                options: Vec::new(),
            });
        }
    }
    variables
}

fn visit_placeholders(content: &str, mut visit: impl FnMut(&str, std::ops::Range<usize>)) {
    let mut offset = 0;
    while let Some(start) = content[offset..].find("{{").map(|index| offset + index) {
        let Some(end) = content[start + 2..]
            .find("}}")
            .map(|index| start + 2 + index)
        else {
            break;
        };
        let name = content[start + 2..end].trim();
        if valid_variable_name(name) {
            visit(name, start..end + 2);
            offset = end + 2;
        } else {
            offset = start + 2;
        }
    }
}

fn substitute(content: &str, values: &BTreeMap<String, String>) -> String {
    let mut result = String::with_capacity(content.len());
    let mut offset = 0;
    visit_placeholders(content, |name, range| {
        result.push_str(&content[offset..range.start]);
        result.push_str(
            values
                .get(name)
                .map(String::as_str)
                .unwrap_or(&content[range.clone()]),
        );
        offset = range.end;
    });
    result.push_str(&content[offset..]);
    result
}

/// Read at most limit + 1 bytes, preserving UTF-8 boundaries when clipped.
fn read_bounded(reader: impl Read, limit: usize) -> io::Result<(String, bool)> {
    let mut bytes = Vec::new();
    reader.take((limit + 1) as u64).read_to_end(&mut bytes)?;
    let truncated = bytes.len() > limit;
    bytes.truncate(limit);
    if truncated && !bytes.is_empty() {
        let tail = bytes
            .iter()
            .rposition(|byte| byte & 0xc0 != 0x80)
            .unwrap_or(0);
        let expected = match bytes[tail] {
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => 1,
        };
        if bytes.len() - tail < expected {
            bytes.truncate(tail);
        }
    }
    Ok((String::from_utf8_lossy(&bytes).into_owned(), truncated))
}

fn read_file(path: &str, limit: usize) -> Result<(String, bool), String> {
    let path = Path::new(path);
    let read = || -> io::Result<_> {
        if !path.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Path is not a regular file",
            ));
        }
        let file = File::open(path)?;
        if !file.metadata()?.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Path is not a regular file",
            ));
        }
        read_bounded(file, limit)
    };
    read().map_err(|error| format!("Failed to read {}: {error}", path.display()))
}

fn read_stdin(limit: usize) -> Result<(String, bool), RenderError> {
    let (sender, receiver) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let result = read_bounded(io::stdin().lock(), limit);
        let _ = sender.send(result);
    });
    receiver
        .recv_timeout(Duration::from_secs(30))
        .map_err(|_| RenderError::new("stdin_timeout", "Timed out waiting for stdin input (30s)"))?
        .map_err(|error| RenderError::new("read_error", error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn template() -> Prompt {
        serde_json::from_value(json!({
            "id": "template", "title": "Template", "content": "{{ NAME }} / {{STYLE}} / {{OPTIONAL}}",
            "variables": [
                { "name": "NAME", "required": true },
                { "name": "STYLE", "type": "select", "options": ["brief", "detailed"], "default": "brief" },
                { "name": "OPTIONAL" }
            ]
        })).unwrap()
    }

    #[test]
    fn values_are_substituted_once_with_authored_defaults() {
        let output = compile_prompt(
            &template(),
            &["NAME={{STYLE}}".into(), "STYLE=".into()],
            false,
        )
        .unwrap();
        assert_eq!(output.rendered, "{{STYLE}} / brief / {{OPTIONAL}}");
    }

    #[test]
    fn missing_required_and_invalid_selections_fail() {
        let error = compile_prompt(&template(), &[], false).unwrap_err();
        assert_eq!(error.code, "missing_variables");
        assert_eq!(error.missing, vec!["NAME"]);
        let error = compile_prompt(
            &template(),
            &["NAME=Example".into(), "STYLE=invalid".into()],
            false,
        )
        .unwrap_err();
        assert_eq!(error.code, "invalid_variables");
    }

    #[test]
    fn file_variables_read_content_but_paths_stay_literal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.txt");
        std::fs::write(&path, "Literal {{PATH}} text").unwrap();
        let mut prompt = template();
        prompt.content = "{{NAME}} / {{PATH}}".into();
        prompt.variables = serde_json::from_value(json!([
            { "name": "NAME", "type": "file", "required": true, "default": path },
            { "name": "PATH", "type": "path" }
        ]))
        .unwrap();
        let output = compile_prompt(&prompt, &["PATH=missing/path".into()], false).unwrap();
        assert_eq!(output.rendered, "Literal {{PATH}} text / missing/path");
        std::fs::write(&path, "").unwrap();
        assert_eq!(
            compile_prompt(&prompt, &[], false).unwrap_err().code,
            "missing_variables"
        );
    }

    #[test]
    fn bounded_context_reads_preserve_complete_unicode_codepoints() {
        assert_eq!(
            read_bounded("a😀z".as_bytes(), 4).unwrap(),
            ("a".into(), true)
        );
        assert_eq!(
            read_bounded("a😀z".as_bytes(), 5).unwrap(),
            ("a😀".into(), true)
        );
        assert_eq!(
            read_bounded("a😀z".as_bytes(), 6).unwrap(),
            ("a😀z".into(), false)
        );
        assert_eq!(
            read_bounded("x".as_bytes(), 0).unwrap(),
            (String::new(), true)
        );
    }
}
