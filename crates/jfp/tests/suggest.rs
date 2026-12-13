use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::{Value, json};
use tempfile::tempdir;

fn run(root: &Path, args: &[&str], success: bool) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_jfp"))
        .env("JFP_HOME", root.join("home"))
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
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

#[test]
fn filters_select_candidates_before_limits_and_semantic_reranking() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    // More excluded, high-ranked results than the semantic candidate pool.
    // Post-filtering a limited query would incorrectly report no suggestions.
    let mut prompts: Vec<_> = (0..20).map(|index| json!({
        "id": format!("excluded-{index:02}"), "title": "Storage Profile",
        "content": "draft", "category": "documentation", "tags": ["other"]
    })).collect();
    prompts.extend([
        json!({"id":"a-first", "title":"Storage Recipes", "content":"draft", "category":"testing", "tags":["rust", "sqlite"]}),
        json!({"id":"z-match", "title":"Storage Profile", "content":"draft", "category":"testing", "tags":["rust", "other"]}),
        json!({"id":"other-tag", "title":"Storage Profile", "content":"draft", "category":"testing", "tags":["python"]}),
    ]);
    fs::write(root.join("prompts.jsonl"),
        prompts.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    run(root, &["import-jsonl", "prompts.jsonl"], true);

    let task = "profiling storage";
    let filters = ["--category", "Testing", "--tag", "absent, RUST ", "--tag", "sqlite"];
    for command in ["search", "suggest"] {
        let mut args = vec![command, task, "--limit", "1"];
        args.extend(filters);
        let lexical = run(root, &args, true);
        let key = if command == "search" { "results" } else { "suggestions" };
        assert_eq!(lexical[key].as_array().unwrap().len(), 1);
        assert_eq!(lexical[key][0]["id"], "a-first");
    }
    let mut args = vec!["suggest", task, "--limit", "1", "--semantic"];
    args.extend(filters);
    let semantic = run(root, &args, true);
    assert_eq!(semantic["total"], 1);
    assert_eq!(semantic["suggestions"][0]["id"], "z-match");

    let all = run(root, &["search", "storage", "-c", "testing", "-t", "rust,sqlite", "-t", "rust"], true);
    assert_eq!(all["count"], 2, "matching two tags must not duplicate a result");
    assert_eq!(run(root, &["search", "storage", "--tag", "rust' OR 1=1 --"], true)["count"], 0);
    assert_eq!(run(root, &["suggest", task, "--category", "missing", "--semantic"], true)["total"], 0);
    assert_eq!(run(root, &["search", "storage", "--tag", " , "], true)["results"],
        run(root, &["search", "storage"], true)["results"]);
}

#[test]
fn filters_are_applied_to_prefix_alias_and_typo_recovery() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let prompts = [
        json!({"id":"excluded", "title":"Review docs documntaton", "content":"draft", "category":"other", "tags":["no"]}),
        json!({"id":"prefix", "title":"Reviewer", "content":"draft", "category":"testing", "tags":["rust"]}),
        json!({"id":"documentation", "title":"Documentation", "content":"draft", "category":"testing", "tags":["rust"]}),
    ];
    fs::write(root.join("prompts.jsonl"),
        prompts.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    run(root, &["import-jsonl", "prompts.jsonl"], true);

    for (query, expected) in [("review", "prefix"), ("docs", "documentation"), ("documntaton", "documentation")] {
        for command in ["search", "suggest"] {
            let output = run(root, &[command, query, "-c", "testing", "-t", "rust", "--limit", "1"], true);
            let key = if command == "search" { "results" } else { "suggestions" };
            assert_eq!(output[key][0]["id"], expected, "{command} {query}: {output}");
        }
    }
}

#[test]
fn excluded_spelling_variants_cannot_crowd_out_an_eligible_typo_correction() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    // All five spellings are one edit from "reviwe". The four excluded
    // spellings occur in more documents, so a global top-four shortlist
    // loses the only correction that satisfies the requested selection.
    let mut prompts: Vec<_> = (0..3).map(|index| json!({
        "id":format!("excluded-{index}"), "title":"Excluded alternatives",
        "content":"reviwa reviwb reviwc reviwd", "category":"documentation", "tags":["other"]
    })).collect();
    prompts.push(json!({
        "id":"wanted", "title":"Review", "content":"Inspect complete code changes",
        "category":"testing", "tags":["rust"]
    }));
    fs::write(root.join("prompts.jsonl"),
        prompts.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    run(root, &["import-jsonl", "prompts.jsonl"], true);

    for filters in [
        vec!["--category", "testing"],
        vec!["--tag", "rust"],
        vec!["--category", "testing", "--tag", "rust"],
    ] {
        for (command, semantic) in [("search", false), ("suggest", false), ("suggest", true)] {
            let mut args = vec![command, "reviwe", "--limit", "1"];
            args.extend(filters.iter().copied());
            if semantic { args.push("--semantic"); }
            let output = run(root, &args, true);
            let key = if command == "search" { "results" } else { "suggestions" };
            let results = output[key].as_array().unwrap();
            assert_eq!(results.len(), 1, "{args:?}: {output}");
            assert_eq!(results[0]["id"], "wanted", "{args:?}: {output}");
        }
    }
}

#[test]
fn search_and_suggestions_agree_on_prose_and_literal_punctuation() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let prompts = [
        json!({"id":"storage", "title":"Storage", "content":"Review persistence failures"}),
        json!({"id":"review", "title":"Review", "content":"Find defects"}),
        json!({"id":"other", "title":"Unrelated", "content":"Write a biography"}),
    ];
    fs::write(root.join("prompts.jsonl"),
        prompts.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    run(root, &["import-jsonl", "prompts.jsonl"], true);

    for query in [
        "storage review", "storage/review", "storage OR (((unclosed:",
        "storage \"bad:", "storage -absent", "\"review\"", "  STORAGE storage  ",
        "(((:\"*", "nevermatchingword",
    ] {
        let search = run(root, &["search", query, "--limit", "10"], true);
        let suggest = run(root, &["suggest", query, "--limit", "10"], true);
        let ids = |items: &Value| items.as_array().unwrap().iter()
            .map(|item| item["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(ids(&search["results"]), ids(&suggest["suggestions"]), "{query}");
        assert_eq!(search["query"], query);
    }
    let matches = run(root, &["search", "storage review"], true);
    assert_eq!(matches["count"], 2);
    assert_eq!(run(root, &["search", "storage (((unclosed:"], true)["count"], 1);
    let limited = run(root, &["search", "review", "--limit", "1"], true);
    assert_eq!(limited["count"], 1);
    assert_eq!(limited["results"][0]["id"], "review");
    assert_eq!(run(root, &["search", "storage/storage"], true)["results"],
        run(root, &["search", "storage"], true)["results"]);
}

#[test]
fn search_validation_and_filesystem_errors_are_single_json_documents() {
    let dir = tempdir().unwrap();
    for (args, code) in [
        (vec!["search", "  "], "empty_query"),
        (vec!["search", "storage", "--limit", "0"], "invalid_limit"),
        (vec!["search", "storage", "--limit", "101"], "invalid_limit"),
    ] {
        assert_eq!(run(dir.path(), &args, false)["error"], code);
    }

    // Quotes (or Windows path separators) in a real filesystem error must not
    // break JSON output. Windows does not permit quotes in a filename.
    let component = if cfg!(windows) { "home-path" } else { "home\"with-quotes" };
    let quoted = dir.path().join(component);
    fs::write(&quoted, "this is a file, not a directory").unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_jfp"))
        .env("JFP_HOME", &quoted)
        .env("XDG_CONFIG_HOME", dir.path().join("config"))
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .current_dir(dir.path())
        .args(["search", "storage", "--json"])
        .output().unwrap();
    assert!(!output.status.success(), "{output:?}");
    let error: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(error["error"], "database_error");
    assert!(error["message"].as_str().unwrap().contains(component));
}

#[test]
fn native_discovery_recovers_prefixes_aliases_and_typos_from_imported_catalogs() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let prompts = [
        json!({"id":"z-exact", "title":"Review", "content":"Inspect changes"}),
        json!({"id":"a-prefix", "title":"Reviewer", "content":"Inspect a proposal"}),
        json!({"id":"documentation", "title":"Documentation", "content":"Write a README"}),
        json!({"id":"speed", "title":"Performance", "content":"Optimize latency"}),
        json!({"id":"ideas", "title":"Brainstorm", "content":"Explore alternatives"}),
        json!({"id":"unrelated", "title":"Recipes", "content":"Bake bread"}),
    ];
    fs::write(root.join("prompts.jsonl"), prompts.iter().map(Value::to_string).collect::<Vec<_>>().join("\n")).unwrap();
    run(root, &["import-jsonl", "prompts.jsonl"], true);
    for (query, expected) in [
        ("brainst", "ideas"), ("docs", "documentation"),
        ("perf", "speed"), ("reviwe", "z-exact"),
        ("xeview", "z-exact"), ("eview", "z-exact"),
        ("documntation", "documentation"),
    ] {
        let search = run(root, &["search", query, "--limit", "10"], true);
        let suggest = run(root, &["suggest", query, "--limit", "10"], true);
        let ids = |items: &Value| items.as_array().unwrap().iter()
            .map(|item| item["id"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        assert_eq!(ids(&search["results"]), ids(&suggest["suggestions"]), "{query}");
        assert!(ids(&search["results"]).contains(&expected.to_string()), "{query}: {search}");
        assert!(search["results"].as_array().unwrap().iter().all(|item| item["score"].as_f64().is_some_and(|score| score.is_finite() && score > 0.0)));
    }
    let ranked = run(root, &["search", "review", "--limit", "2"], true);
    assert_eq!(ranked["results"][0]["id"], "z-exact");
    assert_eq!(ranked["results"][1]["id"], "a-prefix");
    assert!(ranked["results"][0]["score"].as_f64().unwrap() > ranked["results"][1]["score"].as_f64().unwrap());
    assert_eq!(run(root, &["search", "review", "--limit", "1"], true)["count"], 1);
    assert_eq!(run(root, &["search", "qqq"], true)["count"], 0);
    assert_eq!(run(root, &["search", "--", "---(((\"*"], true)["count"], 0);
    let semantic = run(root, &["suggest", "documntation", "--semantic"], true);
    assert_eq!(semantic["suggestions"][0]["id"], "documentation");
    assert!(semantic["suggestions"][0]["relevance"].as_f64().is_some_and(|score| (0.0..=1.0).contains(&score)));
}
