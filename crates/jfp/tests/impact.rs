use std::process::Command;

use serde_json::{Value, json};

#[test]
fn impact_reports_live_memberships_zero_counts_and_missing_prompts() {
    let dir = tempfile::tempdir().unwrap();
    let run = |id| {
        let output = Command::new(env!("CARGO_BIN_EXE_jfp"))
            .env("JFP_HOME", dir.path())
            .env_remove("XDG_CONFIG_HOME")
            .env_remove("JFP_REGISTRY_URL")
            .env_remove("JFP_CACHE_TTL")
            .args(["impact", id, "--json"])
            .output()
            .unwrap();
        (
            output.status.success(),
            serde_json::from_slice::<Value>(&output.stdout).unwrap(),
        )
    };
    let (ok, impact) = run("idea-wizard");
    assert!(ok);
    assert_eq!(impact["prompt"]["title"], "The Idea Wizard");
    assert_eq!(
        impact["totals"],
        json!({"bundles":2, "workflows":1, "total":3})
    );
    assert_eq!(impact["impact"]["bundles"][0]["id"], "getting-started");
    assert_eq!(impact["impact"]["workflows"][0]["id"], "new-feature");

    let (ok, impact) = run("stub-eliminator");
    assert!(ok);
    assert_eq!(impact["totals"]["total"], 0);
    let (ok, error) = run("absent");
    assert!(!ok);
    assert_eq!(error["code"], "prompt_not_found");
}
