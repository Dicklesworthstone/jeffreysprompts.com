use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::{Value, json};
use tempfile::tempdir;

fn run(root: &Path, args: &[&str], success: bool) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_jfp"))
        .env("JFP_HOME", root.join("home"))
        .current_dir(root)
        .arg("--json")
        .args(args)
        .output()
        .unwrap();
    assert_eq!(output.status.success(), success, "{output:?}");
    // Parsing the entire stream also catches the old error-plus-success output.
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn semantic_reranking_can_promote_a_candidate_beyond_the_requested_limit() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let prompts = [
        json!({"id":"a-first", "title":"Storage Recipes", "content":"draft"}),
        json!({"id":"z-match", "title":"Storage Profile", "content":"draft"}),
    ];
    let backup = prompts.iter().map(Value::to_string).collect::<Vec<_>>().join("\n");
    fs::write(root.join("prompts.jsonl"), backup).unwrap();
    run(root, &["import-jsonl", "prompts.jsonl"], true);

    let task = "profiling storage";
    let lexical = run(root, &["suggest", task, "--limit", "1"], true);
    assert_eq!(lexical["suggestions"][0]["id"], "a-first");
    let semantic = run(root, &["suggest", task, "--limit", "1", "--semantic"], true);
    assert_eq!(semantic["semantic"], true);
    assert_eq!(semantic["total"], 1);
    assert_eq!(semantic["suggestions"][0]["id"], "z-match");

    let quoted = run(root, &["suggest", "storage \"bad:", "--semantic"], true);
    assert_eq!(quoted["total"], 2);
    let empty = run(root, &["suggest", "unrelated", "--semantic"], true);
    assert_eq!(empty["suggestions"], json!([]));
}

#[test]
fn invalid_tasks_and_limits_have_one_error_document() {
    let dir = tempdir().unwrap();
    for (args, code) in [
        (vec!["suggest", "  ", "--semantic"], "empty_task"),
        (vec!["suggest", "storage", "--limit", "0"], "invalid_limit"),
    ] {
        assert_eq!(run(dir.path(), &args, false)["error"], code);
    }
}
