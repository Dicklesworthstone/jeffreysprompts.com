use serde_json::{Value, json};
use std::process::{Command, Output};

#[test]
fn graph_export_connects_installed_items_and_supports_pipeable_diagrams() {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| -> Output {
        Command::new(env!("CARGO_BIN_EXE_jfp"))
            .env("JFP_HOME", dir.path())
            .env_remove("XDG_CONFIG_HOME")
            .env_remove("JFP_REGISTRY_URL")
            .env_remove("JFP_CACHE_TTL")
            .arg("graph")
            .args(args)
            .output()
            .unwrap()
    };
    let json = |args: &[&str]| -> Value {
        let output = run(args);
        assert!(output.status.success(), "{output:?}");
        serde_json::from_slice(&output.stdout).unwrap()
    };

    let plain = json(&[]);
    let meta = json(&["export", "--include-meta", "--json"]);
    let edges = plain["edges"].as_array().unwrap();
    for (kind, id) in [("bundle", "getting-started"), ("workflow", "new-feature")] {
        assert!(
            edges.contains(&json!({"from":"idea-wizard","to":id,"type":format!("prompt->{kind}")}))
        );
    }
    assert!(meta["totals"]["nodes"].as_u64().unwrap() > plain["totals"]["nodes"].as_u64().unwrap());
    assert!(
        meta["edges"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["type"] == "prompt->tag")
    );
    assert!(edges.iter().all(|edge| edge["type"] != "prompt->tag"));
    for (format, header) in [("dot", "digraph PromptGraph"), ("mermaid", "graph TD")] {
        let raw = run(&["export", "--format", format]);
        assert!(raw.status.success());
        let text = std::str::from_utf8(&raw.stdout).unwrap().trim_end();
        assert!(text.starts_with(header));
        let envelope = json(&["export", "--format", format, "--json"]);
        assert_eq!(envelope["graph"], text);
        assert_eq!(envelope["edges"], plain["edges"]);
    }
    let bad = run(&["--format", "invalid", "--json"]);
    assert!(!bad.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&bad.stdout).unwrap()["code"],
        "invalid_format"
    );
}
