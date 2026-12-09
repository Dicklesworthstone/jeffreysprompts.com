//! Copy command implementation
//!
//! From EXISTING_JFP_STRUCTURE.md section 8 (copy):
//! - Copies prompt content to clipboard
//! - Optional --fill for interactive variable substitution
//! - Uses platform clipboard tools

use std::collections::BTreeMap;
use std::io::Write;
use std::process::{Command, ExitCode, Stdio};

use serde::Serialize;

use super::prompt_detail::{resolve, PromptSource};
use super::render::compile_prompt;

#[derive(Serialize)]
struct CopyOutput {
    id: String,
    title: String,
    copied: bool,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    variables: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_length: Option<usize>,
}

pub fn run(id: &str, source: Option<PromptSource>, fill: bool, supplied: Vec<String>, use_json: bool) -> ExitCode {
    let resolved = match resolve(id, source) {
        Ok(prompt) => prompt,
        Err(error) => return error.report(use_json),
    };

    // Process content (with variable filling if requested)
    let prompt = &resolved.prompt;
    let compiled = match compile_prompt(prompt, &supplied, fill) {
        Ok(compiled) => compiled,
        Err(error) => return error.report(use_json),
    };
    let content = compiled.rendered;

    if let Err(error) = resolved.check_session() {
        return error.report(use_json);
    }

    // Copy to clipboard
    let copied = match copy_to_clipboard(&content) {
        Ok(()) => true,
        Err(e) => {
            if !use_json {
                eprintln!("Warning: Failed to copy to clipboard: {}", e);
            }
            false
        }
    };

    if use_json {
        let output = CopyOutput {
            id: prompt.id.clone(),
            title: prompt.title.clone(),
            copied,
            variables: compiled.variables,
            content_length: Some(content.len()),
        };
        match serde_json::to_string_pretty(&output) {
            Ok(json) => println!("{}", json),
            Err(e) => {
                println!(r#"{{"error": "serialization_error", "message": "{}"}}"#, e);
                return ExitCode::FAILURE;
            }
        }
    } else {
        if copied {
            println!("Copied '{}' to clipboard!", prompt.title);
        } else {
            println!("Content ({} characters):", content.len());
            println!("{}", content);
        }
    }

    if copied { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}

/// Copy text to clipboard using platform tools
pub(super) fn copy_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("pbcopy");

    #[cfg(target_os = "linux")]
    let mut cmd = {
        // Try xclip first, fall back to xsel
        if Command::new("which").arg("xclip").output().map(|o| o.status.success()).unwrap_or(false) {
            let mut c = Command::new("xclip");
            c.arg("-selection").arg("clipboard");
            c
        } else {
            let mut c = Command::new("xsel");
            c.arg("--clipboard").arg("--input");
            c
        }
    };

    #[cfg(target_os = "windows")]
    let mut cmd = Command::new("clip");

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    return Err("Clipboard not supported on this platform".to_string());

    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to spawn clipboard command: {}", e))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|e| format!("Failed to write to clipboard: {}", e))?;
    }

    let status = child.wait().map_err(|e| format!("Clipboard command failed: {}", e))?;

    if status.success() {
        Ok(())
    } else {
        Err("Clipboard command returned non-zero exit code".to_string())
    }
}
