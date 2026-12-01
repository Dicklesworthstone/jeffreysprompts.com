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
        "id":"not-a-prompt","title":"workflow","content":"This reserved extension is never a prompt."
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
