//! Compile real local workflow files through the native CLI and export commands.

use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

fn run(root: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_jfp"))
        .args(args)
        .env("JFP_HOME", root.join("home"))
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("XDG_CONFIG_HOME")
        .current_dir(root)
        .output()
        .expect("run native CLI")
}

fn output_json(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!("{error}; stdout: {}; stderr: {}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
    })
}

fn success(output: Output) -> Value {
    assert!(output.status.success(), "stdout: {}; stderr: {}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    output_json(&output)
}

fn workflow() -> Value {
    json!({
        "id":"repeat-review", "title":"Review twice", "description":"Draft then verify",
        "whenToUse":["Before publication"],
        "steps":[
            {"id":"draft", "promptId":"review-template", "note":"Prepare the first pass"},
            {"id":"verify", "promptId":"review-template", "note":"Check the earlier findings"}
        ]
    })
}

fn fixture() -> TempDir {
    let root = tempdir().unwrap();
    success(run(root.path(), &["config", "set", "registry.cacheTtl", "2592000", "--json"]));
    let local = root.path().join("home/.config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    fs::write(local.join("review.json"), json!({
        "id":"review-template", "title":"Review template", "description":"Review a target",
        "category":"testing", "tags":["workflow"], "author":"Local", "version":"1.0.0",
        "content":"Review {{TARGET}} in {{STYLE}} style.\n{{NOTE}}\n{{FILE}}\n{{PATH}}\n{{UNDECLARED}}",
        "variables":[
            {"name":"TARGET", "required":true},
            {"name":"STYLE", "type":"select", "default":"brief", "options":["brief", "full"]},
            {"name":"NOTE", "default":"Authored note"},
            {"name":"FILE", "type":"file"},
            {"name":"PATH", "type":"path", "default":"project/path"}
        ]
    }).to_string()).unwrap();
    fs::write(local.join("review.workflow.json"), workflow().to_string()).unwrap();
    root
}

#[test]
fn repeated_steps_compile_independently_and_export_the_same_complete_document() {
    let root = fixture();
    let root = root.path();
    fs::write(root.join("source.txt"), "Literal {{TARGET}} text").unwrap();
    fs::write(root.join("inputs.json"), json!({
        "variables":{"TARGET":"Shared", "STYLE":"full", "NOTE":"Shared note", "FILE":"source.txt", "UNDECLARED":"scratchpad input"},
        "steps":{
            "draft":{"variables":{"TARGET":"Draft", "NOTE":""}, "context":"Earlier {{TARGET}} findings."},
            "verify":{"variables":{"TARGET":"{{STYLE}}"}, "context":"   "}
        }
    }).to_string()).unwrap();
    let detail = success(run(root, &["workflow", "repeat-review", "--inputs", "inputs.json", "--json"]));
    assert_eq!(detail["compiled"], true);
    assert_eq!(detail["steps"][0]["id"], "draft");
    assert_eq!(detail["steps"][1]["id"], "verify");
    let first = "Review Draft in full style.\n\nLiteral {{TARGET}} text\nproject/path\nscratchpad input\n\n---\n\n**Context:**\nEarlier {{TARGET}} findings.";
    let second = "Review {{STYLE}} in full style.\nShared note\nLiteral {{TARGET}} text\nproject/path\nscratchpad input";
    assert_eq!(detail["steps"][0]["prompt"]["content"], first);
    assert_eq!(detail["steps"][1]["prompt"]["content"], second);
    assert_eq!(detail["steps"][0]["variables"]["NOTE"], "");
    assert_eq!(detail["steps"][0]["variables"]["FILE"], "Literal {{TARGET}} text");
    assert!(detail["steps"][0]["prompt"]["variables"].as_array().unwrap().iter().any(|variable| variable["name"] == "UNDECLARED"));

    let raw = run(root, &["export", "--workflow", "repeat-review", "--inputs", "inputs.json", "--stdout"]);
    assert!(raw.status.success(), "{}", String::from_utf8_lossy(&raw.stdout));
    let document = String::from_utf8(raw.stdout.clone()).unwrap();
    assert!(document.contains(first));
    assert!(document.contains(second));
    assert!(document.find(first).unwrap() < document.find(second).unwrap());
    assert!(document.contains("**Step ID:** `draft`"));
    assert!(document.contains("**Step ID:** `verify`"));
    let exported = success(run(root, &["export", "--workflow", "repeat-review", "--inputs", "inputs.json", "--output-dir", "out", "--json"]));
    assert_eq!(exported["count"], 1);
    assert_eq!(fs::read(root.join("out/repeat-review.md")).unwrap(), raw.stdout);
    let enveloped = success(run(root, &["export", "--workflow", "repeat-review", "--inputs", "inputs.json", "--stdout", "--json"]));
    assert_eq!(enveloped["exported"][0]["content"], document);

    let unchanged = success(run(root, &["workflow", "repeat-review", "--json"]));
    assert!(unchanged.get("compiled").is_none());
    assert!(unchanged["steps"][0]["prompt"]["content"].as_str().unwrap().contains("{{TARGET}}"));
    let definition = run(root, &["export", "--workflow", "repeat-review", "--format", "json", "--stdout"]);
    assert!(definition.status.success());
    assert_eq!(output_json(&definition), workflow());
}

#[test]
fn invalid_inputs_or_steps_never_create_or_replace_an_export() {
    let root = fixture();
    let root = root.path();
    fs::create_dir(root.join("existing")).unwrap();
    fs::write(root.join("existing/repeat-review.md"), "Keep the previous export").unwrap();
    for (inputs, code) in [
        (json!({}), "workflow_compilation_failed"),
        (json!([]), "invalid_inputs"),
        (json!([{}, {}]), "invalid_inputs"),
        (json!({"variables":{"TARGET":"Ready", "STYLE":"invalid"}}), "workflow_compilation_failed"),
        (json!({"variables":{"TARGET":"Ready"}, "steps":{"typo":{}}}), "workflow_compilation_failed"),
        (json!({"variables":{"TARGET":"Ready", "FILE":"missing-file"}}), "workflow_compilation_failed"),
        (json!({"variables":{"TARGET":10}}), "invalid_inputs"),
        (json!({"variables":{"TARGET":"Ready"}, "steps":{"draft":{"context":null}}}), "invalid_inputs"),
        (json!({"variables":{"TARGET":"Ready"}, "steps":{"draft":[]}}), "invalid_inputs"),
        (json!({"variables":{"TARGET":"Ready"}, "steps":{"draft":{"extra":"ignored?"}}}), "invalid_inputs"),
        (json!({"variables":{"TARGET":"Ready", "BAD-NAME":"no"}}), "invalid_inputs"),
        (json!({"variables":{"TARGET":"Ready"}, "extra":true}), "invalid_inputs"),
    ] {
        fs::write(root.join("bad.json"), inputs.to_string()).unwrap();
        for output_dir in ["new-directory", "existing"] {
            let output = run(root, &["export", "--workflow", "repeat-review", "--inputs", "bad.json", "--output-dir", output_dir, "--json"]);
            assert!(!output.status.success(), "unexpected success: {inputs}");
            let error = output_json(&output);
            assert_eq!(error["code"], code, "{inputs}: {error}");
            assert!(error.get("exported").is_none());
        }
        assert!(!root.join("new-directory").exists());
        assert_eq!(fs::read_to_string(root.join("existing/repeat-review.md")).unwrap(), "Keep the previous export");
    }
    fs::write(root.join("bad.json"), "{}").unwrap();
    let output = run(root, &["workflow", "repeat-review", "--inputs", "bad.json", "--json"]);
    let error = output_json(&output);
    assert_eq!(error["issues"].as_array().unwrap().len(), 2);
    assert_eq!(error["issues"][0]["stepId"], "draft");
    assert_eq!(error["issues"][1]["stepId"], "verify");
    assert_eq!(error["issues"][0]["missing"], json!(["TARGET"]));
    assert!(error.get("steps").is_none());

    let mut incomplete = workflow();
    incomplete["steps"][1]["promptId"] = json!("unavailable-prompt");
    fs::write(root.join("home/.config/jfp/local/review.workflow.json"), incomplete.to_string()).unwrap();
    fs::write(root.join("inputs.json"), json!({"variables":{"TARGET":"Ready"}}).to_string()).unwrap();
    for output_dir in ["new-directory", "existing"] {
        let output = run(root, &["export", "--workflow", "repeat-review", "--inputs", "inputs.json", "--output-dir", output_dir, "--json"]);
        assert!(!output.status.success());
        let error = output_json(&output);
        assert_eq!(error["error"], "incomplete_workflow");
        assert_eq!(error["missing"], json!(["unavailable-prompt"]));
        assert!(error.get("exported").is_none());
    }
    assert!(!root.join("new-directory").exists());
    assert_eq!(fs::read_to_string(root.join("existing/repeat-review.md")).unwrap(), "Keep the previous export");
}

#[test]
fn input_and_expanded_file_limits_apply_before_output() {
    let root = fixture();
    let root = root.path();
    for inputs in [
        json!({"variables":{"TARGET":"x".repeat(200 * 1024 + 1)}}).to_string(),
        format!("{}{}", " ".repeat(256 * 1024), "{}"),
    ] {
        fs::write(root.join("large.json"), inputs).unwrap();
        let output = run(root, &["export", "--workflow", "repeat-review", "--inputs", "large.json", "--output-dir", "too-large", "--json"]);
        assert!(!output.status.success());
        assert_eq!(output_json(&output)["code"], "inputs_too_large");
        assert!(!root.join("too-large").exists());
    }
    let mut definition = workflow();
    definition["steps"].as_array_mut().unwrap().push(json!({"id":"final", "promptId":"review-template", "note":"Final review"}));
    fs::write(root.join("home/.config/jfp/local/review.workflow.json"), definition.to_string()).unwrap();
    fs::write(root.join("large.txt"), "a".repeat(100 * 1024)).unwrap();
    fs::write(root.join("inputs.json"), json!({"variables":{"TARGET":"Review", "FILE":"large.txt"}}).to_string()).unwrap();
    let output = run(root, &["export", "--workflow", "repeat-review", "--inputs", "inputs.json", "--output-dir", "expanded", "--json"]);
    assert!(!output.status.success());
    assert_eq!(output_json(&output)["code"], "inputs_too_large");
    assert!(!root.join("expanded").exists());
}

#[test]
fn fill_is_terminal_only_when_answers_are_needed_and_json_definitions_stay_editable() {
    let root = fixture();
    let root = root.path();
    let output = run(root, &["workflow", "repeat-review", "--fill", "--json"]);
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(output_json(&output)["code"], "interactive_required");
    fs::write(root.join("inputs.json"), json!({"variables":{
        "TARGET":"Ready", "FILE":"", "NOTE":"", "PATH":"", "UNDECLARED":""
    }}).to_string()).unwrap();
    let compiled = success(run(root, &["workflow", "repeat-review", "--fill", "--inputs", "inputs.json", "--json"]));
    assert_eq!(compiled["steps"][0]["prompt"]["content"], "Review Ready in brief style.\n\n\n\n");
    let prompt = success(run(root, &["export", "review-template", "--inputs", "inputs.json", "--stdout", "--json"]));
    assert!(prompt["exported"][0]["content"].as_str().unwrap().contains("Review Ready in brief style.\n\n\n\n"));
    let unfilled = run(root, &["export", "--all", "--fill", "--output-dir", "invalid-selection", "--json"]);
    assert_eq!(unfilled.status.code(), Some(2));
    assert_eq!(output_json(&unfilled)["code"], "interactive_required");
    assert!(!root.join("invalid-selection").exists());
    for args in [
        vec!["export", "--workflow", "repeat-review", "--format", "json", "--inputs", "inputs.json"],
        vec!["export", "--workflow", "repeat-review", "--format", "json", "--fill"],
    ] {
        let mut args = args;
        args.extend(["--output-dir", "invalid-selection", "--json"]);
        let output = run(root, &args);
        assert!(!output.status.success());
        assert_eq!(output_json(&output)["code"], "invalid_options");
        assert!(!root.join("invalid-selection").exists());
    }
}
