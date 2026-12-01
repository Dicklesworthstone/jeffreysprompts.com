use std::fs;
use std::process::Command;

use serde_json::{Value, json};

#[test]
fn file_overrides_are_searchable_renderable_and_independent_of_backups() {
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        let output = Command::new(env!("CARGO_BIN_EXE_jfp"))
            .env("JFP_HOME", home.path()).env_remove("XDG_CONFIG_HOME")
            .env_remove("JFP_REGISTRY_URL").env_remove("JFP_CACHE_TTL")
            .current_dir(home.path()).args(args).output().unwrap();
        assert!(output.status.success(), "{args:?}: {output:?}");
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let original = run(&["show", "idea-wizard", "--json"]);
    let local = home.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    fs::write(local.join("custom.MD"), "\u{feff}---\r\nid: idea-wizard\r\ntitle: Private review\r\ntags: [local, local]\r\nvariables:\r\n  - name: NAME\r\n    type: text\r\n    label: Name\r\n---\r\nReview {{NAME}} with uniquequartz.\r\n").unwrap();
    fs::write(local.join("daily-notes.md"), "Summarize today's decisions and next steps.").unwrap();
    fs::write(local.join("extras.json"), json!([
        {"id":"bad id"},
        {"id":"daily-notes","title":"Later definition","description":"Daily decisions","category":"workflow",
         "tags":["local"],"author":"Local","created":"2026-01-01","version":"1.0.0",
         "content":"Outline the outstanding decisions before review."}
    ]).to_string()).unwrap();
    fs::write(local.join("reserved.workflow.json"), json!({
        "id":"not-a-prompt","title":"workflow","content":"This incomplete record fails prompt validation."
    }).to_string()).unwrap();
    fs::write(local.join("broken.md"), "---\ntitle: Never closed").unwrap();

    assert_eq!(run(&["show", "daily-notes", "--json"])["title"], "Later definition");
    assert_eq!(run(&["show", "idea-wizard", "--json"])["tags"], json!(["local"]));
    assert_eq!(run(&["search", "uniquequartz", "--json"])["results"][0]["id"], "idea-wizard");
    assert_eq!(run(&["render", "idea-wizard", "--var", "NAME=Atlas", "--json"])["rendered"],
        "Review Atlas with uniquequartz.\n");
    let prompts = run(&["list", "--json"]);
    let listed = prompts["prompts"].as_array().unwrap();
    assert_eq!(listed.iter().filter(|p| p["id"] == "idea-wizard").count(), 1);
    assert!(!listed.iter().any(|p| p["id"] == "not-a-prompt" || p["id"] == "broken"));

    run(&["export-jsonl", "backup.jsonl", "--json"]);
    let backup = fs::read_to_string(home.path().join("backup.jsonl")).unwrap();
    assert!(!backup.contains("uniquequartz") && !backup.contains("daily-notes"));
    assert_eq!(backup.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .find(|p| p["id"] == "idea-wizard").unwrap()["content"], original["content"]);

    run(&["config", "set", "localPrompts.enabled", "false"]);
    assert_eq!(run(&["show", "idea-wizard", "--json"]), original);
    run(&["config", "set", "localPrompts.enabled", "true"]);
    fs::remove_file(local.join("custom.MD")).unwrap();
    fs::remove_file(local.join("extras.json")).unwrap();
    assert_eq!(run(&["show", "idea-wizard", "--json"]), original);
    assert_eq!(run(&["show", "daily-notes", "--json"])["title"], "daily notes");
    fs::rename(&local, home.path().join("notes")).unwrap();
    run(&["config", "set", "localPrompts.dir", "notes"]);
    assert_eq!(run(&["show", "daily-notes", "--json"])["tags"], json!(["local"]));
}

#[test]
fn editable_workflows_overlay_the_catalog_and_round_trip_without_persisting() {
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        let output = Command::new(env!("CARGO_BIN_EXE_jfp"))
            .env("JFP_HOME", home.path()).env_remove("XDG_CONFIG_HOME")
            .env_remove("JFP_REGISTRY_URL").env_remove("JFP_CACHE_TTL")
            .current_dir(home.path()).args(args).output().unwrap();
        assert!(output.status.success(), "{args:?}: {output:?}");
        serde_json::from_slice::<Value>(&output.stdout).unwrap()
    };
    let original = run(&["workflow", "new-feature", "--json"]);
    let db = rusqlite::Connection::open(home.path().join(".cache/jfp/jfp.db")).unwrap();
    let installed = || db.query_row(
        "SELECT value FROM registry_meta WHERE key='registry_workflows'", [],
        |row| row.get::<_, String>(0),
    ).unwrap();
    let installed_before = installed();
    let local = home.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    let file = local.join("release.workflow.json");
    let mut workflow = json!({
        "id":"new-feature", "title":"  Private review  ", "description":"Two passes",
        "whenToUse":["Before a release"],
        "steps":[
            {"id":"first","promptId":"idea-wizard","note":"Collect evidence"},
            {"id":"second","promptId":"idea-wizard","note":"Recheck evidence"}
        ]
    });
    fs::write(&file, workflow.to_string()).unwrap();
    workflow["title"] = json!("Private review");
    let listed = run(&["workflows", "--json"]);
    let listed = listed.as_array().unwrap();
    assert_eq!(listed.iter().filter(|w| w["id"] == "new-feature").count(), 1);
    assert_eq!(listed.iter().find(|w| w["id"] == "new-feature").unwrap()["title"], "Private review");
    let exported = run(&["export", "--workflow", "new-feature", "--format", "json", "--output-dir", "out", "--json"]);
    let exported_file = exported["exported"][0]["file"].as_str().unwrap();
    assert!(exported_file.ends_with("new-feature.workflow.json"));
    assert_eq!(
        serde_json::from_str::<Value>(&fs::read_to_string(home.path().join(exported_file)).unwrap()).unwrap(),
        workflow
    );
    assert_eq!(installed(), installed_before);

    fs::write(local.join("idea-wizard.md"),
        "This private local prompt body must be used in both workflow steps.").unwrap();
    let expanded = run(&["workflow", "new-feature", "--json"]);
    assert_eq!(expanded["steps"].as_array().unwrap().len(), 2);
    assert_eq!(expanded["steps"][0]["prompt"]["is_local"], true);
    assert_eq!(expanded["steps"][0]["prompt"], expanded["steps"][1]["prompt"]);
    let md = run(&["export", "--workflow", "new-feature", "--stdout", "--json"]);
    assert_eq!(md["exported"][0]["content"].as_str().unwrap()
        .matches("This private local prompt body must be used in both workflow steps.").count(), 2);
    let portable = run(&["export", "--workflow", "new-feature", "--format", "json", "--stdout", "--json"]);
    assert_eq!(serde_json::from_str::<Value>(portable["exported"][0]["content"].as_str().unwrap()).unwrap(), workflow);
    assert!(!portable.to_string().contains("This private local prompt body"));
    let impact = run(&["impact", "idea-wizard", "--json"]);
    assert!(impact["impact"]["workflows"].as_array().unwrap()
        .iter().any(|w| w["id"] == "new-feature" && w["title"] == "Private review"));
    let graph = run(&["graph", "export", "--json"]);
    assert!(graph["nodes"].as_array().unwrap().iter()
        .any(|n| n["type"] == "workflow" && n["id"] == "new-feature" && n["title"] == "Private review"));
    assert_eq!(installed(), installed_before);

    run(&["config", "set", "localPrompts.enabled", "false"]);
    assert_eq!(run(&["workflow", "new-feature", "--json"]), original);
    run(&["config", "set", "localPrompts.enabled", "true"]);
    fs::remove_file(file).unwrap();
    fs::remove_file(local.join("idea-wizard.md")).unwrap();
    assert_eq!(run(&["workflow", "new-feature", "--json"]), original);
    // A native export can be copied back into the scratchpad unchanged.
    fs::copy(home.path().join(exported_file), local.join("imported.WORKFLOW.JSON")).unwrap();
    assert_eq!(run(&["workflow", "new-feature", "--json"])["title"], "Private review");

    let legacy = json!({
        "id":"legacy-local", "title":"Legacy prompt", "description":"Existing scratchpad",
        "category":"workflow", "tags":["local"], "author":"Local", "version":"1.0.0",
        "content":"This prompt predates reserved workflow filenames."
    });
    fs::write(local.join("legacy.workflow.json"), legacy.to_string()).unwrap();
    assert_eq!(run(&["show", "legacy-local", "--json"])["title"], "Legacy prompt");
    fs::write(local.join("legacy.workflow.json"), json!([legacy]).to_string()).unwrap();
    assert_eq!(run(&["show", "legacy-local", "--json"])["is_local"], true);
}

#[test]
fn show_preserves_authored_metadata_variables_and_source_state() {
    let home = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_jfp"))
            .env("JFP_HOME", home.path()).env_remove("XDG_CONFIG_HOME")
            .env_remove("JFP_REGISTRY_URL").env_remove("JFP_CACHE_TTL")
            .current_dir(home.path()).args(args).output().unwrap()
    };
    let local = home.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    let authored = json!({
        "id":"authored", "title":"Authored prompt", "description":"A complete local template",
        "category":"testing", "tags":["local"], "author":"Author", "version":"1.1.0",
        "twitter":"@author", "difficulty":"advanced", "estimatedTokens":42.5,
        "created":"2026-01-01", "updatedAt":"2026-02-01",
        "content":"Review {{STYLE}} and explain every finding.",
        "whenToUse":["Before release"], "tips":["Read every finding"], "examples":["Review this diff"],
        "changelog":[{"version":"1.1.0","date":"2026-02-01","type":"fix","summary":"Clearer instructions"}],
        "variables":[{"name":"STYLE","label":"Review style","description":"Depth of review",
            "type":"select","required":true,"default":"brief","options":["brief","detailed"]}],
        "saved_at":"2026-01-01T12:00:00Z"
    });
    fs::write(local.join("authored.json"), authored.to_string()).unwrap();
    let result = run(&["show", "authored", "--json"]);
    assert!(result.status.success(), "{result:?}");
    let shown: Value = serde_json::from_slice(&result.stdout).unwrap();
    for (key, value) in authored.as_object().unwrap() {
        if key != "saved_at" {
            assert_eq!(&shown[key], value, "lost field {key}");
        }
    }
    assert_eq!(shown["is_local"], true);
    assert_eq!(shown["saved_at"], Value::Null);
    assert!(shown.get("metadata").is_none());
    let raw = run(&["show", "authored", "--raw"]);
    assert!(raw.status.success());
    assert_eq!(String::from_utf8(raw.stdout).unwrap(), authored["content"].as_str().unwrap());

    fs::write(local.join("yaml.md"), "---\ntitle: YAML guidance\ncreated: 2026-03-01\nwhenToUse:\n  - Before review\ntips:\n  - Inspect evidence\nexamples:\n  - Review this patch\nvariables:\n  - name: NAME\n    label: Project name\n---\nReview {{NAME}} and explain every finding.\n").unwrap();
    let result = run(&["show", "yaml", "--json"]);
    assert!(result.status.success(), "{result:?}");
    let yaml: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(yaml["created"], "2026-03-01");
    assert_eq!(yaml["whenToUse"], json!(["Before review"]));
    assert_eq!(yaml["tips"], json!(["Inspect evidence"]));
    assert_eq!(yaml["examples"], json!(["Review this patch"]));
    assert_eq!(yaml["variables"][0]["label"], "Project name");

    let db = rusqlite::Connection::open(home.path().join(".cache/jfp/jfp.db")).unwrap();
    assert_eq!(db.query_row("SELECT COUNT(*) FROM prompts WHERE id IN ('authored', 'yaml')", [],
        |row| row.get::<_, i64>(0)).unwrap(), 0);
    // Saved status comes from the installed catalog, never from a local file.
    db.execute("UPDATE prompts SET saved_at = '2026-03-02T12:00:00Z' WHERE id = 'idea-wizard'", []).unwrap();
    let saved = run(&["show", "idea-wizard", "--json"]);
    assert!(saved.status.success());
    let saved: Value = serde_json::from_slice(&saved.stdout).unwrap();
    assert_eq!(saved["saved_at"], "2026-03-02T12:00:00Z");
    assert_eq!(saved["is_local"], false);
}

#[test]
fn show_database_errors_remain_valid_json_with_quoted_paths() {
    let home = tempfile::tempdir().unwrap();
    let invalid_home = home.path().join("quoted\"home");
    fs::create_dir_all(invalid_home.join(".cache/jfp/jfp.db")).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_jfp"))
        .env("JFP_HOME", invalid_home).env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL").env_remove("JFP_CACHE_TTL")
        .args(["show", "idea-wizard", "--json"]).output().unwrap();
    assert!(!output.status.success());
    let error: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(error["error"], "database_error");
    assert!(error["message"].as_str().is_some());
}
