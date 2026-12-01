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
