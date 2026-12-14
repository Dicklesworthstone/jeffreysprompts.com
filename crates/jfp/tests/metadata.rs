//! Real CLI processes against isolated catalogs and shared TypeScript reference
//! results. These commands need no external account or model download.

use serde_json::{Value, json};
use std::fs;
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Output};
use tempfile::tempdir;

fn cli(root: &Path, endpoint: &str) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .current_dir(root)
        .env("JFP_HOME", root)
        .env("JFP_PREMIUM_API_URL", endpoint)
        .env_remove("JFP_TOKEN")
        .env_remove("JFP_TAG_MAPPINGS")
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env_remove("JFP_PREMIUM_URL")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .arg("--json");
    command
}

fn response(output: Output, success: bool) -> Value {
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.success(), success, "{stdout}\n{stderr}");
    for secret in ["secret-access", "secret-refresh"] {
        assert!(!stdout.contains(secret) && !stderr.contains(secret));
    }
    serde_json::from_str(&stdout).unwrap_or_else(|error| panic!("{error}: {stdout}\n{stderr}"))
}

fn run(root: &Path, endpoint: &str, args: &[&str], success: bool) -> Value {
    response(cli(root, endpoint).args(args).output().unwrap(), success)
}

fn listener() -> (String, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    (
        format!("http://{}/api", listener.local_addr().unwrap()),
        listener,
    )
}

fn session(root: &Path, tier: &str, expiry: &str) {
    let path = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        path,
        json!({
            "access_token":"secret-access", "expires_at":expiry,
            "user_id":"metadata-account", "email":"metadata@example.org", "tier":tier,
        })
        .to_string(),
    )
    .unwrap();
}

fn catalog(root: &Path, endpoint: &str, prompts: &[Value]) {
    let path = root.join("metadata-catalog.jsonl");
    fs::write(
        &path,
        prompts
            .iter()
            .map(|prompt| prompt.to_string() + "\n")
            .collect::<String>(),
    )
    .unwrap();
    run(
        root,
        endpoint,
        &["import-jsonl", path.to_str().unwrap()],
        true,
    );
}

fn reference() -> Value {
    serde_json::from_str(include_str!("fixtures/metadata-reference.json")).unwrap()
}

fn same_json(actual: &Value, expected: &Value, path: &str) {
    match (actual, expected) {
        (Value::Number(a), Value::Number(b)) => {
            let (a, b) = (a.as_f64().unwrap(), b.as_f64().unwrap());
            assert!(
                (a - b).abs() <= 1e-11 * b.abs().max(1.0),
                "{path}: {a} != {b}"
            );
        }
        (Value::Array(a), Value::Array(b)) => {
            assert_eq!(a.len(), b.len(), "{path}");
            for (index, (a, b)) in a.iter().zip(b).enumerate() {
                same_json(a, b, &format!("{path}[{index}]"));
            }
        }
        (Value::Object(a), Value::Object(b)) => {
            assert_eq!(
                a.keys().collect::<Vec<_>>(),
                b.keys().collect::<Vec<_>>(),
                "{path}"
            );
            for (key, value) in a {
                same_json(value, &b[key], &format!("{path}.{key}"));
            }
        }
        _ => assert_eq!(actual, expected, "{path}"),
    }
}

#[test]
fn metadata_matches_shared_core_rankings_aliases_unicode_reasons_and_limits() {
    let dir = tempdir().unwrap();
    let (base, listener) = listener();
    let reference = reference();
    catalog(dir.path(), &base, reference["prompts"].as_array().unwrap());
    session(dir.path(), "premium", "2099-01-01T00:00:00Z");
    let credentials = fs::read(dir.path().join(".config/jfp/credentials.json")).unwrap();
    for case in reference["cases"].as_array().unwrap() {
        let args: Vec<_> = case["args"]
            .as_array()
            .unwrap()
            .iter()
            .map(|arg| arg.as_str().unwrap())
            .collect();
        let mut command = cli(dir.path(), &base);
        command.args(&args);
        if let Some(mappings) = case["mappings"].as_str() {
            command.env("JFP_TAG_MAPPINGS", mappings);
        }
        same_json(
            &response(command.output().unwrap(), true),
            &case["expected"],
            &format!("{args:?}"),
        );
    }
    assert_eq!(
        fs::read(dir.path().join(".config/jfp/credentials.json")).unwrap(),
        credentials
    );
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn tags_remain_public_and_analysis_requires_the_active_stored_premium_session() {
    let dir = tempdir().unwrap();
    let (base, listener) = listener();
    let plain = run(dir.path(), &base, &["tags"], true);
    assert_eq!(plain, run(dir.path(), &base, &["tags", "list"], true));
    assert!(plain["total"].as_u64().unwrap() > 0);
    for args in [&["tags", "suggest", "idea-wizard"][..], &["dedupe", "scan"]] {
        assert_eq!(
            run(dir.path(), &base, args, false)["code"],
            "not_authenticated"
        );
    }
    session(dir.path(), "free", "2099-01-01T00:00:00Z");
    assert_eq!(
        run(dir.path(), &base, &["dedupe"], false)["code"],
        "premium_required"
    );
    session(dir.path(), "premium", "2000-01-01T00:00:00Z");
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["tags", "suggest", "idea-wizard"],
            false
        )["code"],
        "session_expired"
    );
    session(dir.path(), "premium", "2099-01-01T00:00:00Z");
    let path = dir.path().join(".config/jfp/credentials.json");
    let before = fs::read(&path).unwrap();
    let output = response(
        cli(dir.path(), &base)
            .env("JFP_TOKEN", "environment-token")
            .args(["dedupe"])
            .output()
            .unwrap(),
        false,
    );
    assert_eq!(output["code"], "premium_required");
    assert_eq!(fs::read(path).unwrap(), before);
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn invalid_actions_and_numbers_fail_before_loading_or_refreshing_an_account() {
    let dir = tempdir().unwrap();
    let (base, listener) = listener();
    for (args, code) in [
        (vec!["tags", "suggest"], "missing_prompt"),
        (vec!["tags", "unknown"], "unknown_action"),
        (vec!["dedupe", "unknown"], "unknown_action"),
        (vec!["tags", "list", "--limit", "2"], "invalid_arguments"),
        (vec!["tags", "list", "idea-wizard"], "invalid_arguments"),
        (
            vec!["tags", "suggest", "idea-wizard", "--limit", "0"],
            "invalid_limit",
        ),
        (
            vec!["tags", "suggest", "idea-wizard", "--limit", "2.5"],
            "invalid_limit",
        ),
        (
            vec!["tags", "suggest", "idea-wizard", "--similar", "0"],
            "invalid_similar",
        ),
        (
            vec!["tags", "suggest", "idea-wizard", "--threshold", "NaN"],
            "invalid_threshold",
        ),
        (
            vec!["tags", "suggest", "idea-wizard", "--threshold=1.01"],
            "invalid_threshold",
        ),
        (vec!["dedupe", "--min-score=-0.1"], "invalid_min_score"),
        (vec!["dedupe", "--min-score", "inf"], "invalid_min_score"),
        (vec!["dedupe", "--limit", "0"], "invalid_limit"),
        (
            vec!["dedupe", "--limit", "184467440737095516160"],
            "invalid_limit",
        ),
    ] {
        assert_eq!(
            run(dir.path(), &base, &args, false)["code"],
            code,
            "{args:?}"
        );
    }
    let unknown = cli(dir.path(), &base)
        .args(["dedupe", "--force"])
        .output()
        .unwrap();
    assert!(!unknown.status.success());
    assert!(
        String::from_utf8(unknown.stderr)
            .unwrap()
            .contains("unexpected argument")
    );
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn local_overrides_are_analyzed_without_changing_the_installed_catalog() {
    let dir = tempdir().unwrap();
    let (base, _) = listener();
    catalog(
        dir.path(),
        &base,
        &[
            json!({"id":"seed","title":"Installed Review","content":"Review the public code.","category":"refactoring","tags":["review"]}),
            json!({"id":"other","title":"Other Document","content":"Design an unrelated system.","category":"workflow","tags":["design"]}),
        ],
    );
    session(dir.path(), "premium", "2099-01-01T00:00:00Z");
    let local = dir.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    for id in ["seed", "local-copy"] {
        fs::write(local.join(format!("{id}.md")), format!(
            "---\nid: {id}\ntitle: Local Kitchen\ncategory: workflow\ntags: [cooking]\n---\nPlan three dinners with seasonal vegetables.\n"
        )).unwrap();
    }
    let suggestions = run(dir.path(), &base, &["tags", "suggest", "seed"], true);
    assert_eq!(suggestions["promptTitle"], "Local Kitchen");
    assert_eq!(
        suggestions["suggestions"]["descriptions"][0]["description"],
        "Plan three dinners with seasonal vegetables."
    );
    assert_eq!(suggestions["similar"][0]["id"], "local-copy");
    let duplicates = run(dir.path(), &base, &["dedupe", "--min-score", "1"], true);
    assert!(duplicates.as_array().unwrap().iter().any(|pair| {
        let ids = [
            pair["promptA"]["id"].as_str().unwrap(),
            pair["promptB"]["id"].as_str().unwrap(),
        ];
        ids.contains(&"seed") && ids.contains(&"local-copy") && pair["titleMatch"] == true
    }));
    let db = rusqlite::Connection::open(dir.path().join(".cache/jfp/jfp.db")).unwrap();
    assert_eq!(
        db.query_row("SELECT title FROM prompts WHERE id='seed'", [], |row| {
            row.get::<_, String>(0)
        })
        .unwrap(),
        "Installed Review"
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM prompts WHERE id='local-copy'",
            [],
            |row| row.get::<_, u32>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn unknown_prompts_and_legacy_unscoped_saves_never_produce_metadata_or_duplicates() {
    let dir = tempdir().unwrap();
    let (base, _) = listener();
    catalog(
        dir.path(),
        &base,
        &[
            json!({"id":"public","title":"Shared Title","content":"Public instructions.","category":"workflow","tags":["public"]}),
            json!({"id":"old-private","title":"Shared Title","content":"PRIVATE BODY","category":"workflow","tags":["private"],"saved_at":"2026-01-01T00:00:00Z"}),
        ],
    );
    session(dir.path(), "premium", "2099-01-01T00:00:00Z");
    for id in ["missing", "old-private"] {
        let output = run(dir.path(), &base, &["tags", "suggest", id], false);
        assert_eq!(output["code"], "prompt_not_found");
        assert!(!output.to_string().contains("PRIVATE BODY"));
    }
    assert_eq!(run(dir.path(), &base, &["dedupe"], true), json!([]));
    let suggestions = run(
        dir.path(),
        &base,
        &["tags", "suggest", "public", "--threshold", "0"],
        true,
    );
    assert_eq!(suggestions["similar"], json!([]));
    assert_eq!(suggestions["suggestions"]["tags"], json!([]));
}

#[test]
fn malformed_alias_configuration_does_not_change_results_and_scans_are_repeatable() {
    let dir = tempdir().unwrap();
    let (base, _) = listener();
    catalog(
        dir.path(),
        &base,
        reference()["prompts"].as_array().unwrap(),
    );
    session(dir.path(), "premium", "2099-01-01T00:00:00Z");
    let args = ["dedupe", "--min-score", "0", "--limit", "5"];
    let expected = run(dir.path(), &base, &args, true);
    for aliases in ["{broken", "[]", "null", r#"{"perf":1,"empty":""}"#] {
        let output = response(
            cli(dir.path(), &base)
                .env("JFP_TAG_MAPPINGS", aliases)
                .args(args)
                .output()
                .unwrap(),
            true,
        );
        assert_eq!(output, expected);
    }
}
