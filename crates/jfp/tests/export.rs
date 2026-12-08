use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Output};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

fn run(root: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_jfp"))
        .env("JFP_HOME", root.join("jfp"))
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .current_dir(root)
        .args(args)
        .output()
        .expect("run jfp")
}

fn export(root: &Path, args: &[&str]) -> Output {
    run(root, &[&["export"], args].concat())
}

fn successful(output: Output) -> Value {
    assert!(output.status.success(), "stdout={}; stderr={}",
        String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout).unwrap()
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

#[test]
fn curated_bundle_exports_one_complete_document_in_published_order() {
    let dir = tempdir().unwrap();
    let raw = export(dir.path(), &["--bundle", "getting-started", "--stdout"]);
    assert!(raw.status.success());
    let raw = String::from_utf8(raw.stdout).unwrap();
    assert!(raw.starts_with("# Getting Started\n"));
    assert!(raw.contains("A collection of 3 prompts"));
    assert!(raw.contains("Essential prompts for any project"));
    assert!(raw.contains("## Table of Contents\n"));
    assert!(raw.contains("[The Idea Wizard](#idea-wizard)"));
    let first = raw.find("<a id=\"idea-wizard\"></a>").unwrap();
    let second = raw.find("<a id=\"readme-reviser\"></a>").unwrap();
    let third = raw.find("<a id=\"robot-mode-maker\"></a>").unwrap();
    assert!(first < second && second < third);
    assert!(raw[first..second].contains("First generate a list of 30 ideas"));

    let output = successful(export(dir.path(), &["--bundle", "getting-started", "--stdout", "--json"]));
    assert_eq!(output["count"], 1);
    assert_eq!(output["exported"][0]["id"], "getting-started");
    assert_eq!(output["exported"][0]["content"], raw);
    assert!(!dir.path().join("getting-started.md").exists());
}

#[test]
fn named_bundles_deduplicate_selection_and_write_one_markdown_file() {
    let dir = tempdir().unwrap();
    let args = ["readme-reviser", "idea-wizard", "readme-reviser", "--bundle", "kickoff"];
    let output = successful(export(dir.path(), &args));
    assert_eq!(output["count"], 1);
    assert_eq!(output["exported"][0]["id"], "kickoff");
    let document = fs::read_to_string(dir.path().join("kickoff.md")).unwrap();
    assert!(document.starts_with("# kickoff\n"));
    assert!(document.contains("A collection of 2 prompts"));
    assert_eq!(document.matches("<a id=\"readme-reviser\"></a>").count(), 1);
    assert!(document.find("<a id=\"readme-reviser\"").unwrap()
        < document.find("<a id=\"idea-wizard\"").unwrap());
    assert!(!dir.path().join("readme-reviser.md").exists());

    let output = successful(export(dir.path(), &[
        "readme-reviser", "idea-wizard", "--bundle", "kickoff", "--stdout", "--json",
    ]));
    assert_eq!(output["exported"][0]["content"], document);
    let output = successful(export(dir.path(), &["--all", "--bundle", "entire-catalog", "--json"]));
    assert_eq!(output["count"], 1);
    let document = fs::read_to_string(dir.path().join("entire-catalog.md")).unwrap();
    assert!(document.contains("<a id=\"idea-wizard\"></a>"));
    assert!(document.contains("<a id=\"stub-eliminator\"></a>"));
}

#[test]
fn invalid_bundle_selections_fail_before_creating_output_directories() {
    let dir = tempdir().unwrap();
    for (args, expected) in [
        (vec![], "missing_ids"),
        (vec!["--bundle", "missing-bundle"], "not_found"),
        (vec!["idea-wizard", "not-a-prompt", "--bundle", "kickoff"], "not_found"),
        (vec!["idea-wizard", "--bundle", "../escape"], "invalid_bundle_name"),
        (vec!["idea-wizard", "--bundle", ""], "invalid_bundle_name"),
        (vec!["--bundle", "getting-started", "--format", "skill"], "invalid_format"),
    ] {
        let args = [args.as_slice(), &["--output-dir", "out", "--json"]].concat();
        let output = export(dir.path(), &args);
        assert!(!output.status.success(), "{args:?}");
        let value: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(value["error"], expected, "{args:?}");
        assert!(!dir.path().join("out").exists());
    }
}

#[test]
fn prompt_only_restores_do_not_recreate_embedded_bundles() {
    let dir = tempdir().unwrap();
    let backup = ["idea-wizard", "readme-reviser", "robot-mode-maker"].iter()
        .map(|id| json!({"id":id, "title":"Restored", "content":"Restored prompt instructions"}).to_string())
        .collect::<Vec<_>>().join("\n");
    fs::write(dir.path().join("prompts.jsonl"), backup).unwrap();
    successful(run(dir.path(), &["import-jsonl", "prompts.jsonl", "--json"]));
    let output = export(dir.path(), &["--bundle", "getting-started", "--stdout", "--json"]);
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"], "not_found");
    assert!(value.get("exported").is_none());
}

#[test]
fn refreshed_bundle_exports_current_members_and_protected_local_overrides() {
    let dir = tempdir().unwrap();
    let backup = json!({
        "id":"first", "title":"Local First", "content":"Preserved local instructions", "is_local":true,
    });
    fs::write(dir.path().join("local.jsonl"), backup.to_string()).unwrap();
    successful(run(dir.path(), &["import-jsonl", "local.jsonl", "--json"]));

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let endpoint = format!("http://{}/catalog", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "refresh never requested the catalog");
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("accept request: {error}"),
            }
        };
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let headers = BufReader::new(&stream).lines().map_while(Result::ok)
            .take_while(|line| !line.is_empty()).collect::<Vec<_>>();
        assert!(headers[0].starts_with("GET /catalog HTTP/1.1"));
        let body = json!({
            "prompts":[
                {"id":"first", "title":"Remote First", "content":"Do not replace the local override"},
                {"id":"second", "title":"Second [review]", "content":"Newest published instructions"},
            ],
            "bundles":[
                {"id":"release", "title":"Release checklist", "description":"From the refreshed registry", "promptIds":["second","first"]},
                {"id":"empty", "title":"Empty", "promptIds":[]},
            ],
        }).to_string();
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    });
    successful(run(dir.path(), &["config", "set", "registry.url", &endpoint, "--json"]));
    let refreshed = run(dir.path(), &["refresh", "--json"]);
    worker.join().unwrap();
    successful(refreshed);

    let output = successful(export(dir.path(), &["--bundle", "release", "--stdout", "--json"]));
    let document = output["exported"][0]["content"].as_str().unwrap();
    assert!(document.starts_with("# Release checklist\n"));
    assert!(document.contains("From the refreshed registry"));
    assert!(document.contains("[Second \\[review\\]](#second)"));
    assert!(document.find("Newest published instructions").unwrap()
        < document.find("Preserved local instructions").unwrap());
    assert!(!document.contains("Do not replace the local override"));

    let output = export(dir.path(), &["--bundle", "empty", "--output-dir", "out", "--json"]);
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["error"], "incomplete_bundle");
    assert_eq!(value["missing"], json!([]));
    assert!(!dir.path().join("out").exists());
}

#[cfg(unix)]
#[test]
fn bundle_export_preserves_a_symlinked_destination() {
    let dir = tempdir().unwrap();
    let outside = dir.path().join("outside.md");
    fs::write(&outside, "Unrelated content").unwrap();
    let link = dir.path().join("getting-started.md");
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    let output = export(dir.path(), &["--bundle", "getting-started", "--json"]);
    assert!(!output.status.success());
    let value: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(value["count"], 0);
    assert_eq!(value["failed"][0]["id"], "getting-started");
    assert!(link.is_symlink());
    assert_eq!(fs::read_to_string(outside).unwrap(), "Unrelated content");
}

#[test]
fn workflow_export_preserves_step_order_and_agrees_across_outputs() {
    let dir = tempdir().unwrap();
    let base = ["--workflow", "new-feature"];
    let raw = export(dir.path(), &[base[0], base[1], "--stdout"]);
    assert!(
        raw.status.success(),
        "{}",
        String::from_utf8_lossy(&raw.stderr)
    );
    let document = String::from_utf8(raw.stdout).unwrap();
    assert!(document.starts_with("# New Feature Development"));
    assert!(
        document.find("The Idea Wizard").unwrap() < document.find("The README Reviser").unwrap()
    );
    assert!(document.contains("Generate and evaluate improvement ideas"));
    assert!(document.contains("First generate a list of 30 ideas"));
    let json = export(dir.path(), &[base[0], base[1], "--stdout", "--json"]);
    assert!(json.status.success());
    let result: Value = serde_json::from_slice(&json.stdout).unwrap();
    assert_eq!(result["count"], 1);
    assert_eq!(result["exported"][0]["content"], document);
    assert!(
        export(dir.path(), &[base[0], base[1], "--output-dir", "out"])
            .status
            .success()
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("out/new-feature.md")).unwrap(),
        document
    );
}

#[test]
fn rejected_workflow_selections_leave_the_destination_untouched() {
    let dir = tempdir().unwrap();
    for args in [
        vec!["--workflow", "missing"],
        vec!["--workflow", "new-feature", "--all"],
        vec!["--workflow", "new-feature", "--bundle", "getting-started"],
        vec!["idea-wizard", "--workflow", "new-feature"],
        vec!["--workflow", "new-feature", "--format", "skill"],
        vec!["idea-wizard", "--format", "json"],
        vec!["--bundle", "getting-started", "--format", "json"],
        vec!["--all", "--format", "json"],
    ] {
        let args = [args, vec!["--output-dir", "out", "--json"]].concat();
        assert!(!export(dir.path(), &args).status.success());
        assert!(!dir.path().join("out").exists());
    }
}

#[test]
fn browser_json_round_trips_unresolved_and_repeated_steps_across_all_outputs() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    successful(run(root, &["list", "--json"]));
    // A previously valid catalog can outlive a referenced prompt. Its portable
    // definition must remain editable even when Markdown cannot be rendered.
    let db = rusqlite::Connection::open(root.join("jfp/.cache/jfp/jfp.db")).unwrap();
    let mut workflow = json!({
        "id": "review-cycle", "title": "  Review cycle  ", "description": "Two passes",
        "steps": [
            {"id":"first","promptId":"removed-prompt","note":"Collect evidence"},
            {"id":"second","promptId":"removed-prompt","note":"Recheck evidence"}
        ],
        "whenToUse": ["Before shipping"]
    });
    let save = |value: &Value| {
        let count = db.execute("UPDATE registry_meta SET value=?1 WHERE key='registry_workflows'",
            [json!([value]).to_string()]).unwrap();
        assert_eq!(count, 1);
    };
    save(&workflow);
    let args = ["--workflow", "review-cycle", "--format", "json"];
    let invoke = |extra: &[&str]| export(root, &[args.as_slice(), extra].concat());
    workflow["title"] = json!("Review cycle");
    let raw = invoke(&["--stdout"]);
    assert!(raw.status.success(), "{}", String::from_utf8_lossy(&raw.stderr));
    assert_eq!(serde_json::from_slice::<Value>(&raw.stdout).unwrap(), workflow);
    let envelope = successful(invoke(&["--stdout", "--json"]));
    assert_eq!(envelope["format"], "json");
    assert_eq!(envelope["exported"][0]["content"].as_str().unwrap().as_bytes(), raw.stdout);
    let written = successful(invoke(&["--output-dir", "out", "--json"]));
    assert_eq!(Path::new(written["exported"][0]["file"].as_str().unwrap()), Path::new("out/review-cycle.workflow.json"));
    assert_eq!(fs::read(root.join("out/review-cycle.workflow.json")).unwrap(), raw.stdout);
    assert!(!export(root, &["--workflow", "review-cycle", "--stdout"]).status.success());

    // JS string constraints count pairs of UTF-16 code units. Size is measured
    // on the actual UTF-8 JSON bytes, including JSON escaping and whitespace.
    let mut compact_only = workflow.clone();
    compact_only["steps"] = json!((0..180).map(|i| json!({
        "id": i.to_string(), "promptId": "missing", "note": "a".repeat(1382)
    })).collect::<Vec<_>>());
    let mut remaining = 256 * 1024 - serde_json::to_vec(&compact_only).unwrap().len();
    for step in compact_only["steps"].as_array_mut().unwrap() {
        let note = step["note"].as_str().unwrap();
        let extra = remaining.min(4000 - note.len());
        step["note"] = json!(format!("{note}{}", "a".repeat(extra)));
        remaining -= extra;
        if remaining == 0 { break; }
    }
    assert_eq!(remaining, 0);
    assert!(serde_json::to_string_pretty(&compact_only).unwrap().len() > 256 * 1024);
    save(&compact_only);
    let compact = invoke(&["--stdout"]);
    assert!(compact.status.success());
    assert_eq!(compact.stdout.len(), 256 * 1024);
    assert_eq!(serde_json::from_slice::<Value>(&compact.stdout).unwrap(), compact_only);

    let mut invalid = workflow.clone();
    invalid["title"] = json!("😀".repeat(101));
    let mut duplicate = workflow.clone();
    duplicate["steps"][1]["id"] = duplicate["steps"][0]["id"].clone();
    let mut too_large = workflow.clone();
    too_large["steps"] = json!((0..100).map(|i| json!({
        "id":i.to_string(),"promptId":"missing","note":"a".repeat(3000)
    })).collect::<Vec<_>>());
    for invalid in [invalid, duplicate, too_large] {
        save(&invalid);
        let output = invoke(&["--output-dir", "rejected", "--json"]);
        assert!(!output.status.success());
        assert_eq!(serde_json::from_slice::<Value>(&output.stdout).unwrap()["error"], "invalid_workflow");
        assert!(!root.join("rejected").exists());
    }
}

#[test]
fn authored_prompt_exports_agree_across_stdout_json_files_and_bundles() {
    let dir = tempdir().unwrap();
    let local = dir.path().join("jfp/.config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    let ticks = "`".repeat(101);
    let body = format!("{ticks}rust\nReview {{{{STYLE}}}} and preserve this entire body.\n{ticks}");
    let prompt = json!({
        "id":"authored-export", "title":"Authored export", "description":"Review: \"all\" changes\nPreserve # details",
        "category":"testing", "tags":["local"], "author":"Author", "version":"1.2.0", "created":"2026-01-01",
        "twitter":"@author", "content":body,
        "whenToUse":["Before a release"], "tips":["Read every finding"], "examples":["Review a diff"],
        "variables":[{"name":"STYLE","label":"Review style","type":"select","required":true,
            "default":"brief","options":["brief","detailed"]}]
    });
    fs::write(local.join("authored.json"), prompt.to_string()).unwrap();
    let mut markdown = String::new();
    for format in ["md", "skill"] {
        let raw = export(dir.path(), &["authored-export", "--format", format, "--stdout"]);
        assert!(raw.status.success(), "{raw:?}");
        let content = String::from_utf8(raw.stdout.clone()).unwrap();
        assert!(content.contains(&body));
        assert!(content.contains("Review style (select, required)"));
        assert!(content.contains("Choices: brief, detailed"));
        assert!(content.contains("## When to Use\n\n- Before a release"));
        assert!(content.contains("## Tips\n\n- Read every finding"));
        assert!(content.contains("## Examples\n\n- Review a diff"));
        let wrapped = successful(export(dir.path(),
            &["authored-export", "--format", format, "--stdout", "--json"]));
        assert_eq!(wrapped["exported"][0]["content"], content);
        let output_dir = format!("out-{format}");
        let written = successful(export(dir.path(),
            &["authored-export", "--format", format, "--output-dir", &output_dir, "--json"]));
        let written_path = written["exported"][0]["file"].as_str().unwrap();
        assert_eq!(fs::read(dir.path().join(written_path)).unwrap(), raw.stdout);
        if format == "skill" {
            let (yaml, _) = content.strip_prefix("---\n").unwrap().split_once("\n---\n").unwrap();
            let header: Value = serde_yaml_ng::from_str(yaml).unwrap();
            assert_eq!(header["name"], "authored-export");
            assert_eq!(header["description"], prompt["description"]);
            assert_eq!(header["version"], "1.2.0");
            assert_eq!(header["author"], "Author");
            assert_eq!(header["tags"], json!(["local"]));
            assert_eq!(header["x_jfp_generated"], true);
        } else {
            let safe_fence = "`".repeat(102);
            assert!(content.contains(&format!("{safe_fence}\n{body}\n{safe_fence}")));
            assert!(content.contains("**Author:** Author (@author)"));
            markdown = content;
        }
    }
    let bundle = successful(export(dir.path(),
        &["authored-export", "--bundle", "review-kit", "--stdout", "--json"]));
    assert!(bundle["exported"][0]["content"].as_str().unwrap().contains(&markdown));
    assert!(!dir.path().join(".claude").exists());
    assert!(!dir.path().join("jfp/.config/claude").exists());
}

fn preparation_fixture() -> TempDir {
    let dir = tempdir().unwrap();
    let prompts = ["draft-template", "review-template"].map(|id| json!({
        "id":id, "title":id, "description":"Prepare a complete project review",
        "category":"testing", "tags":["review"], "author":"Author", "version":"1.0.0",
        "content":format!("{id}: Review {{{{TARGET}}}} in {{{{STYLE}}}} style.\n{{{{NOTE}}}}\n{{{{FILE}}}}"),
        "variables":[
            {"name":"TARGET", "required":true},
            {"name":"STYLE", "type":"select", "default":"brief", "options":["brief", "full"]},
            {"name":"NOTE", "default":"Authored note"},
            {"name":"FILE", "type":"file"}
        ],
        "whenToUse":["Before release"], "tips":["Keep the full review context"]
    }));
    let header = json!({"_meta":{
        "schema_version":5, "version":"prepared-v1", "count":prompts.len(),
        "exported_at":"2026-01-01T00:00:00Z", "catalog":{"workflows":[], "bundles":[{
            "id":"review-cycle", "title":"Published review cycle", "description":"Prepare, draft, verify",
            "promptIds":["review-template", "draft-template", "review-template"],
            "whenToUse":["Before shipping"]
        }]}
    }});
    let records = std::iter::once(&header).chain(&prompts)
        .map(Value::to_string).collect::<Vec<_>>().join("\n");
    fs::write(dir.path().join("templates.jsonl"), records).unwrap();
    successful(run(dir.path(), &["import-jsonl", "templates.jsonl", "--json"]));
    fs::write(dir.path().join("context.txt"), "Literal {{TARGET}} file contents").unwrap();
    fs::write(dir.path().join("inputs.json"), json!({
        "variables":{"TARGET":"Shared", "STYLE":"full", "FILE":"context.txt"},
        "steps":{
            "review-template":{"variables":{"TARGET":"Reviewed", "NOTE":""}, "context":"Earlier {{TARGET}} findings."},
            "draft-template":{"variables":{"TARGET":"{{STYLE}}"}}
        }
    }).to_string()).unwrap();
    dir
}

#[test]
fn prepared_prompt_exports_share_inputs_and_keep_selected_order_across_output_modes() {
    let dir = preparation_fixture();
    let root = dir.path();
    let ids = ["review-template", "draft-template", "review-template"];
    let args = [&ids[..], &["--inputs", "inputs.json"]].concat();
    let output = successful(export(root, &[args.as_slice(), &["--stdout", "--json"]].concat()));
    assert_eq!(output["count"], 3);
    let documents = output["exported"].as_array().unwrap();
    assert_eq!(documents.iter().map(|item| item["id"].as_str().unwrap()).collect::<Vec<_>>(), ids);
    let review = "review-template: Review Reviewed in full style.\n\nLiteral {{TARGET}} file contents\n\n---\n\n**Context:**\nEarlier {{TARGET}} findings.";
    let draft = "draft-template: Review {{STYLE}} in full style.\nAuthored note\nLiteral {{TARGET}} file contents";
    assert!(documents[0]["content"].as_str().unwrap().contains(review));
    assert!(documents[1]["content"].as_str().unwrap().contains(draft));
    assert_eq!(documents[0]["content"], documents[2]["content"]);
    assert!(documents[0]["content"].as_str().unwrap().contains("## When to Use\n\n- Before release"));
    let raw = export(root, &[args.as_slice(), &["--stdout"]].concat());
    assert!(raw.status.success());
    assert_eq!(String::from_utf8(raw.stdout).unwrap(), documents.iter()
        .map(|item| item["content"].as_str().unwrap()).collect::<Vec<_>>().join("\n---\n\n"));

    let written = successful(export(root, &[args.as_slice(), &["--output-dir", "prepared", "--json"]].concat()));
    assert_eq!(written["count"], 3);
    for item in documents {
        let name = format!("prepared/{}.md", item["id"].as_str().unwrap());
        assert_eq!(fs::read_to_string(root.join(name)).unwrap(), item["content"].as_str().unwrap());
    }
    // Preparation is opt-in and must never persist rendered values in the catalog.
    let raw_template = successful(export(root, &["review-template", "--stdout", "--json"]));
    assert!(raw_template["exported"][0]["content"].as_str().unwrap()
        .contains("review-template: Review {{TARGET}} in {{STYLE}} style.\n{{NOTE}}\n{{FILE}}"));
}

#[test]
fn prepared_curated_named_and_all_exports_keep_bundle_metadata_and_membership() {
    let dir = preparation_fixture();
    let root = dir.path();
    let curated = successful(export(root, &[
        "--bundle", "review-cycle", "--inputs", "inputs.json", "--stdout", "--json",
    ]));
    let document = curated["exported"][0]["content"].as_str().unwrap();
    assert_eq!(curated["count"], 1);
    assert!(document.starts_with("# Published review cycle\n"));
    assert!(document.contains("Prepare, draft, verify"));
    assert!(document.contains("Before shipping"));
    assert!(document.contains("A collection of 3 prompts"));
    assert_eq!(document.matches("review-template: Review Reviewed in full style.").count(), 2);
    assert!(document.find("review-template: Review Reviewed").unwrap()
        < document.find("draft-template: Review {{STYLE}}").unwrap());
    assert!(document.rfind("review-template: Review Reviewed").unwrap()
        > document.find("draft-template: Review {{STYLE}}").unwrap());

    let named = successful(export(root, &[
        "review-template", "draft-template", "review-template", "--bundle", "my-review",
        "--inputs", "inputs.json", "--output-dir", "bundles", "--json",
    ]));
    assert_eq!(named["count"], 1);
    let document = fs::read_to_string(root.join("bundles/my-review.md")).unwrap();
    assert!(document.starts_with("# my-review\n"));
    assert!(document.contains("A collection of 2 prompts"));
    assert_eq!(document.matches("review-template: Review Reviewed in full style.").count(), 1);

    let all = successful(export(root, &["--all", "--inputs", "inputs.json", "--stdout", "--json"]));
    assert_eq!(all["count"], 2);
    assert!(all["exported"].as_array().unwrap().iter().all(|item|
        item["content"].as_str().unwrap().contains("Literal {{TARGET}} file contents")));
    let all_bundle = successful(export(root, &[
        "--all", "--bundle", "prepared-catalog", "--inputs", "inputs.json", "--stdout", "--json",
    ]));
    assert_eq!(all_bundle["count"], 1);
    assert!(all_bundle["exported"][0]["content"].as_str().unwrap().contains("A collection of 2 prompts"));
}

#[test]
fn incomplete_prepared_exports_do_not_publish_partial_output_or_replace_existing_files() {
    let dir = preparation_fixture();
    let root = dir.path();
    fs::create_dir(root.join("existing")).unwrap();
    fs::write(root.join("existing/review-template.md"), "Keep the previous export").unwrap();
    for (inputs, code) in [
        (json!({}), "workflow_compilation_failed"),
        (json!({"variables":{"TARGET":"Ready", "STYLE":"unsupported"}}), "workflow_compilation_failed"),
        (json!({"variables":{"TARGET":"Ready"}, "steps":{"typo":{}}}), "workflow_compilation_failed"),
        (json!({"variables":{"TARGET":"Ready", "FILE":"missing.txt"}}), "workflow_compilation_failed"),
        (json!({"steps":{"review-template":{"variables":{"TARGET":"Ready"}}}}), "workflow_compilation_failed"),
        (json!([]), "invalid_inputs"),
        (json!({"variables":{"TARGET":42}}), "invalid_inputs"),
        (json!({"variables":{"TARGET":"x".repeat(200 * 1024 + 1)}}), "inputs_too_large"),
    ] {
        fs::write(root.join("invalid.json"), inputs.to_string()).unwrap();
        for selection in [
            vec!["review-template", "draft-template"],
            vec!["--bundle", "review-cycle"],
        ] {
            for destination in [vec!["--stdout"], vec!["--output-dir", "new-directory"], vec!["--output-dir", "existing"]] {
                let args = [selection.as_slice(), &["--inputs", "invalid.json", "--json"], &destination].concat();
                let output = export(root, &args);
                assert!(!output.status.success(), "{args:?}: {inputs}");
                let error: Value = serde_json::from_slice(&output.stdout).unwrap();
                assert_eq!(error["code"], code, "{args:?}: {error}");
                assert!(error.get("exported").is_none());
            }
        }
        assert!(!root.join("new-directory").exists());
        assert!(!root.join("existing/draft-template.md").exists());
        assert!(!root.join("existing/review-cycle.md").exists());
        assert_eq!(fs::read_to_string(root.join("existing/review-template.md")).unwrap(), "Keep the previous export");
    }
}

#[test]
fn prepared_fill_requires_a_terminal_only_for_missing_values_and_supports_skill_documents() {
    let dir = preparation_fixture();
    let root = dir.path();
    let output = export(root, &["review-template", "--fill", "--output-dir", "unfilled", "--json"]);
    assert_eq!(output.status.code(), Some(2));
    assert_eq!(serde_json::from_slice::<Value>(&output.stdout).unwrap()["code"], "interactive_required");
    assert!(!root.join("unfilled").exists());
    fs::write(root.join("single.json"), json!({
        "variables":{"TARGET":"Ready", "NOTE":"", "FILE":""}
    }).to_string()).unwrap();
    for format in ["md", "skill"] {
        let output = successful(export(root, &[
            "review-template", "--inputs", "single.json", "--fill", "--format", format, "--stdout", "--json",
        ]));
        let document = output["exported"][0]["content"].as_str().unwrap();
        assert!(document.contains("review-template: Review Ready in brief style.\n\n"));
        if format == "skill" {
            let (yaml, _) = document.strip_prefix("---\n").unwrap().split_once("\n---\n").unwrap();
            assert_eq!(serde_yaml_ng::from_str::<Value>(yaml).unwrap()["name"], "review-template");
        }
    }
}
