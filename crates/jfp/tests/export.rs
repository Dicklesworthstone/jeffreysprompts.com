use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use serde_json::Value;
use tempfile::tempdir;

fn export(root: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_jfp"))
        .env("JFP_HOME", root.join("jfp"))
        .current_dir(root)
        .arg("export")
        .args(args)
        .output()
        .expect("run jfp export")
}

#[test]
fn redirected_exports_contain_the_requested_documents_in_order() {
    let dir = tempdir().unwrap();
    let args = ["readme-reviser", "idea-wizard", "--stdout"];
    let raw = export(dir.path(), &args);
    assert!(raw.status.success());
    let raw = String::from_utf8(raw.stdout).unwrap();
    assert!(raw.starts_with("# The README Reviser\n"));
    assert!(raw.contains("\n---\n\n# The Idea Wizard\n"));
    assert!(raw.contains("First generate a list of 30 ideas"));
    assert!(!raw.trim_end().ends_with("---"));

    let json = export(
        dir.path(),
        &["readme-reviser", "idea-wizard", "--stdout", "--json"],
    );
    assert!(json.status.success());
    let value: Value = serde_json::from_slice(&json.stdout).unwrap();
    assert_eq!(value["count"], 2);
    let documents = value["exported"].as_array().unwrap();
    assert_eq!(documents[0]["id"], "readme-reviser");
    assert_eq!(documents[1]["id"], "idea-wizard");
    assert_eq!(
        raw,
        documents
            .iter()
            .map(|p| p["content"].as_str().unwrap())
            .collect::<Vec<_>>()
            .join("\n---\n\n")
    );
    assert!(!dir.path().join("idea-wizard.md").exists());
}

#[test]
fn missing_id_returns_one_json_error_before_publishing_any_files() {
    let dir = tempdir().unwrap();
    let id = "unknown-\"prompt";
    let output = export(dir.path(), &["idea-wizard", id, "--json"]);
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"], "not_found");
    assert_eq!(value["id"], id);
    assert!(!dir.path().join("idea-wizard.md").exists());
}

#[test]
fn bulk_export_reports_individual_write_failures_and_succeeds_on_retry() {
    let dir = tempdir().unwrap();
    let out = dir.path().join("out");
    fs::create_dir_all(out.join("idea-wizard.md")).unwrap();
    let export_all = || export(dir.path(), &["--all", "--output-dir", "out", "--json"]);

    let output = export_all();
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["success"], false);
    assert_eq!(value["failed"].as_array().unwrap().len(), 1);
    assert_eq!(value["failed"][0]["id"], "idea-wizard");
    assert!(
        fs::read_to_string(out.join("readme-reviser.md"))
            .unwrap()
            .starts_with("# The README Reviser")
    );

    fs::remove_dir(out.join("idea-wizard.md")).unwrap();
    let output = export_all();
    assert!(output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        value["count"].as_u64(),
        Some(value["exported"].as_array().unwrap().len() as u64)
    );
    assert!(value.get("failed").is_none());
    assert!(
        fs::read_to_string(out.join("idea-wizard.md"))
            .unwrap()
            .starts_with("# The Idea Wizard")
    );
}

#[cfg(unix)]
#[test]
fn dangling_symlink_target_is_preserved() {
    let dir = tempdir().unwrap();
    let link = dir.path().join("idea-wizard.md");
    let target = dir.path().join("outside");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let output = export(dir.path(), &["idea-wizard", "--json"]);
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["count"], 0);
    assert_eq!(value["failed"][0]["id"], "idea-wizard");
    assert!(link.is_symlink());
    assert!(!target.exists());
}
