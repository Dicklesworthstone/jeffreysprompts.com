use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

fn command(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .env("JFP_HOME", root.join("home"))
        .current_dir(root)
        .args(args);
    command
}

fn run(root: &Path, args: &[&str]) -> Output {
    command(root, args).output().expect("run jfp")
}

fn fixture() -> TempDir {
    let dir = tempdir().unwrap();
    let prompt = json!({
        "id": "template", "title": "Template", "content": "Review {{ NAME }} in {{STYLE}} style.\n{{SOURCE}}\n{{PATH}}\n{{OPTIONAL}}",
        "variables": [
            { "name": "NAME", "type": "text", "required": true },
            { "name": "STYLE", "type": "select", "options": ["brief", "detailed"], "default": "brief" },
            { "name": "SOURCE", "type": "file" },
            { "name": "PATH", "type": "path" },
            { "name": "OPTIONAL" }
        ]
    });
    fs::write(dir.path().join("prompts.jsonl"), format!("{prompt}\n")).unwrap();
    let imported = run(dir.path(), &["import-jsonl", "prompts.jsonl", "--json"]);
    assert!(
        imported.status.success(),
        "{}",
        String::from_utf8_lossy(&imported.stdout)
    );
    dir
}

fn json_output(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "invalid JSON: {error}; stdout: {}; stderr: {}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

#[test]
fn imported_templates_accept_variables_and_append_plain_text_context() {
    let dir = fixture();
    fs::write(dir.path().join("source.txt"), "Use {{STYLE}} literally").unwrap();
    fs::write(
        dir.path().join("README.md"),
        "# Project context\nSome notes",
    )
    .unwrap();
    let output = run(
        dir.path(),
        &[
            "render",
            "template",
            "--NAME=Example",
            "--var",
            "STYLE=detailed",
            "--SOURCE=source.txt",
            "--PATH=nonexistent/path",
            "--context",
            "README.md",
            "--json",
        ],
    );
    assert!(output.status.success());
    let value = json_output(&output);
    assert_eq!(
        value["rendered"],
        "Review Example in detailed style.\nUse {{STYLE}} literally\nnonexistent/path\n{{OPTIONAL}}\n\n---\n\n## Context\n\n# Project context\nSome notes"
    );
    assert_eq!(value["context"]["source"], "README.md");
    assert_eq!(value["context"]["truncated"], false);
}

#[test]
fn render_and_copy_reject_incomplete_or_invalid_variables_before_output() {
    let dir = fixture();
    for action in ["render", "copy"] {
        let output = run(dir.path(), &[action, "template", "--json"]);
        assert!(!output.status.success());
        let value = json_output(&output);
        assert_eq!(value["error"], "missing_variables");
        assert_eq!(value["missing"], json!(["NAME"]));
        assert!(value.get("rendered").is_none());
        assert!(value.get("copied").is_none());
        let output = run(
            dir.path(),
            &[
                action,
                "template",
                "--NAME=Example",
                "--STYLE=unknown",
                "--json",
            ],
        );
        assert!(!output.status.success());
        assert_eq!(json_output(&output)["error"], "invalid_variables");
    }
    let output = run(dir.path(), &["render", "template", "--fill", "--json"]);
    assert!(!output.status.success());
    assert_eq!(json_output(&output)["error"], "interactive_required");
}

#[test]
fn piped_context_is_bounded_on_unicode_boundaries() {
    let dir = fixture();
    let mut child = command(
        dir.path(),
        &[
            "render",
            "template",
            "--NAME=Example",
            "--stdin",
            "--max-context=4",
            "--json",
        ],
    )
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .spawn()
    .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all("a😀 trailing".as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let value = json_output(&output);
    assert!(
        value["rendered"]
            .as_str()
            .unwrap()
            .ends_with("## Context\n\na\n\n[Context truncated to 4 bytes]")
    );
    assert_eq!(
        value["context"],
        json!({"source":"stdin", "truncated":true, "characters":1, "bytes":1})
    );
}

#[test]
fn invalid_context_inputs_return_a_single_json_error() {
    let dir = fixture();
    for (options, error) in [
        (vec!["--context", "missing\"file"], "context_error"),
        (vec!["--context", "."], "context_error"),
        (vec!["--stdin", "--context", "README.md"], "invalid_context"),
        (vec!["--max-context=10000001"], "invalid_max_context"),
    ] {
        let mut args = vec!["render", "template", "--NAME=Example", "--json"];
        args.extend(options);
        let output = run(dir.path(), &args);
        assert!(!output.status.success());
        let value = json_output(&output);
        assert_eq!(value["error"], error);
        assert!(value.get("rendered").is_none());
    }
}
