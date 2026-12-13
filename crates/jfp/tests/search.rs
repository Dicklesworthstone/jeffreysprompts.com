//! Account search at the CLI/HTTP boundary, including use of returned IDs.

use std::collections::BTreeSet;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;

const OWNED: &str = "11111111-1111-4111-8111-111111111111";
const BOTH: &str = "22222222-2222-4222-8222-222222222222";
const PACK: &str = "33333333-3333-4333-8333-333333333333";
const REMOVED: &str = "44444444-4444-4444-8444-444444444444";

fn prompt(id: &str, sources: &[&str]) -> Value {
    json!({"id":id, "title":format!("Account {id}"),
        "content":"Private searchneedle for {{PROJECT}}.", "description":"An account prompt",
        "category":"testing", "tags":["review"],
        "sources":sources, "source":sources.first()})
}

fn bookmark(id: &str, prompt: Value) -> Value {
    json!({"promptId":id, "savedAt":"2026-01-01T00:00:00Z", "prompt":prompt})
}

fn page(kind: &str, number: usize, total: usize, rows: Vec<Value>) -> Value {
    json!({"ok":true,"data":{kind:rows,"pagination":{
        "page":number,"limit":2,"total":total,"hasMore":number*2 < total}}})
}

fn server(
    count: usize,
    handler: impl Fn(usize, &str) -> (u16, Value) + Send + 'static,
) -> (String, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}/api", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        for n in 0..count {
            let end = Instant::now() + Duration::from_secs(8);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < end => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("Missing search request {n}: {error}"),
                }
            };
            stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
            let lines: Vec<_> = BufReader::new(&stream).lines().map_while(Result::ok)
                .take_while(|line| !line.is_empty()).collect();
            let mut request = lines[0].split_whitespace();
            assert_eq!(request.next(), Some("GET"));
            let target = request.next().unwrap();
            assert!(lines.iter().any(|line| line.eq_ignore_ascii_case("authorization: Bearer search-access")));
            let (status, data) = handler(n, target);
            let body = data.to_string();
            write!(stream, "HTTP/1.1 {status} Status\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    (base, worker)
}

fn command(root: &Path, url: &str, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command.current_dir(root)
        .env("JFP_HOME", root)
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env("JFP_PREMIUM_API_URL", url)
        .env("JFP_TOKEN", "search-access")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .stdin(Stdio::null())
        .args(args);
    command
}

fn payload(output: Output, success: bool) -> Value {
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.success(), success, "stdout: {stdout}\nstderr: {stderr}");
    assert!(!stdout.contains("search-access") && !stderr.contains("search-access"));
    serde_json::from_str(&stdout).unwrap()
}

fn search(root: &Path, url: &str, args: &[&str], success: bool) -> Value {
    let mut full = vec!["search", "searchneedle", "--json"];
    full.extend_from_slice(args);
    payload(command(root, url, &full).output().unwrap(), success)
}

#[test]
fn body_search_reads_complete_scopes_and_applies_filters_before_limits() {
    let dir = tempdir().unwrap();
    for (args, expected) in [
        (vec!["--mine"], vec![OWNED, BOTH]),
        (vec!["--saved"], vec![BOTH]),
        (vec!["--mine", "--saved"], vec![OWNED, BOTH]),
        (vec!["--all"], vec![OWNED, BOTH, PACK]),
        (vec!["--mine", "--saved", "--category", "testing", "--tag", "absent,review", "--limit", "1"], vec![BOTH]),
    ] {
        let owned = args.contains(&"--mine") || args.contains(&"--all");
        let saved = args.contains(&"--saved") || args.contains(&"--all");
        let mut feeds = Vec::new();
        if owned { feeds.extend(["prompts", "prompts"]); }
        if saved { feeds.extend(["saved", "saved"]); }
        let (url, worker) = server(feeds.len(), move |n, path| {
            let kind = feeds[n];
            let number = if n > 0 && feeds[n - 1] == kind { 2 } else { 1 };
            assert_eq!(path, format!("/api/cli/{kind}?page={number}&limit=100"));
            let rows = match (kind, number) {
                ("prompts", 1) => {
                    let mut excluded = prompt(OWNED, &["mine"]);
                    excluded["category"] = json!("automation");
                    excluded["tags"] = json!(["unrelated"]);
                    vec![excluded, prompt(REMOVED, &["saved"])]
                }
                ("prompts", 2) => vec![prompt(BOTH, &["mine", "saved"]), prompt(PACK, &["pack"])],
                ("saved", 1) => vec![],
                _ => {
                    let mut hydrated = prompt(BOTH, &["saved"]);
                    hydrated["title"] = json!("Current bookmark title");
                    vec![bookmark(BOTH, hydrated), bookmark("idea-wizard", Value::Null)]
                }
            };
            (200, page(kind, number, 4, rows))
        });
        let data = search(dir.path(), &url, &args, true);
        worker.join().unwrap();
        let rows = data["results"].as_array().unwrap();
        let ids: BTreeSet<_> = rows.iter().map(|row| row["id"].as_str().unwrap()).collect();
        assert_eq!(ids, expected.into_iter().collect());
        assert_eq!(data["authenticated"], true);
        assert_eq!(data["count"], rows.len());
        for row in rows {
            assert!(row["score"].as_f64().is_some_and(|s| s.is_finite() && s > 0.0));
            assert!(row.get("content").is_none());
            if row["id"] == OWNED {
                assert_eq!(row["source"], "mine");
                assert_eq!(row["promptSource"], "user");
            } else if row["id"] == PACK {
                assert_eq!(row["source"], "pack");
                assert!(row.get("promptSource").is_none());
            } else if saved {
                assert_eq!(row["title"], "Current bookmark title");
                assert_eq!(row["sources"], if owned { json!(["mine", "saved"]) } else { json!(["saved"]) });
                assert_eq!(row["source"], if owned { "mine" } else { "saved" });
                if !owned { assert!(row.get("promptSource").is_none()); }
            }
        }
    }
}

#[test]
fn all_search_merges_public_bookmarks_without_duplicate_hits() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(2, |n, path| {
        if n == 0 {
            assert_eq!(path, "/api/cli/prompts?page=1&limit=100");
            (200, page("prompts", 1, 0, vec![]))
        } else {
            assert_eq!(path, "/api/cli/saved?page=1&limit=100");
            (200, page("saved", 1, 1, vec![bookmark("idea-wizard", Value::Null)]))
        }
    });
    let data = payload(command(dir.path(), &url, &["search", "wizard", "--all", "--json"]).output().unwrap(), true);
    worker.join().unwrap();
    let saved: Vec<_> = data["results"].as_array().unwrap().iter().filter(|r| r["id"] == "idea-wizard").collect();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0]["source"], "saved");
    assert_eq!(saved[0]["sources"], json!(["saved"]));
    assert_eq!(saved[0]["promptSource"], "registry");
}

#[test]
fn public_bookmark_results_select_the_registry_version_through_every_consumer() {
    let dir = tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let offline_url = format!("http://{}/api", listener.local_addr().unwrap());
    let offline = |args: &[&str]| {
        let mut process = command(dir.path(), &offline_url, args);
        process.env_remove("JFP_TOKEN");
        process
    };
    let original = payload(offline(&["show", "idea-wizard", "--prompt-source", "registry", "--json"])
        .output().unwrap(), true);
    let body = original["content"].as_str().unwrap();
    assert!(body.contains("scrutiny"));
    let local = dir.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    fs::write(local.join("idea-wizard.md"), "---\ntitle: Scratchpad version\n---\nPrivate shadowonly body.\n").unwrap();
    fs::write(local.join("local-only.md"), "Private scratchpad document.\n").unwrap();

    let (url, worker) = server(1, |_, path| {
        assert_eq!(path, "/api/cli/saved?page=1&limit=100");
        (200, page("saved", 1, 1, vec![bookmark("idea-wizard", Value::Null)]))
    });
    let found = payload(command(dir.path(), &url, &["search", "scrutiny", "--saved", "--json"])
        .output().unwrap(), true);
    worker.join().unwrap();
    assert_eq!(found["count"], 1);
    let id = found["results"][0]["id"].as_str().unwrap();
    let source = found["results"][0]["promptSource"].as_str().unwrap();
    assert_eq!(id, "idea-wizard");
    assert_eq!(source, "registry");

    // Published content remains available offline even with a broken session.
    fs::write(dir.path().join(".config/jfp/credentials.json"), "invalid session file").unwrap();
    let shown = payload(offline(&["show", id, "--prompt-source", source, "--json"]).output().unwrap(), true);
    assert_eq!(shown, original);
    let rendered = payload(offline(&["render", id, "--prompt-source", source, "--json"]).output().unwrap(), true);
    assert_eq!(rendered["rendered"], body);
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let clipboard = dir.path().join("clipboard");
        let clip = bin.join("xclip");
        fs::write(&clip, "#!/bin/sh\ncat > \"$JFP_TEST_CLIPBOARD\"\n").unwrap();
        fs::set_permissions(&clip, fs::Permissions::from_mode(0o755)).unwrap();
        let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
        let copied = payload(offline(&["copy", id, "--prompt-source", source, "--json"])
            .env("PATH", path).env("JFP_TEST_CLIPBOARD", &clipboard).output().unwrap(), true);
        assert_eq!(copied["copied"], true);
        assert_eq!(fs::read_to_string(clipboard).unwrap(), body);
    }
    for ids in [vec![id], vec![id, "readme-reviser", "--bundle", "published-selection"]] {
        let mut args = vec!["export"];
        args.extend(ids);
        args.extend(["--prompt-source", source, "--stdout", "--json"]);
        let exported = payload(offline(&args).output().unwrap(), true);
        let markdown = exported["exported"][0]["content"].as_str().unwrap();
        assert!(markdown.contains(body));
        assert!(!markdown.contains("shadowonly"));
        assert!(markdown.contains("https://jeffreysprompts.com/prompts/idea-wizard"));
    }
    for source_flags in [vec![], vec!["--prompt-source", "local"]] {
        let mut args = vec!["show", id, "--json"];
        args.extend(source_flags);
        let shown = payload(offline(&args).output().unwrap(), true);
        assert!(shown["content"].as_str().unwrap().contains("shadowonly"));
    }
    for missing in ["local-only", OWNED] {
        assert_eq!(payload(offline(&["show", missing, "--prompt-source", source, "--json"])
            .output().unwrap(), false)["error"], "not_found");
    }
    assert_eq!(listener.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
}

#[test]
fn later_page_failures_never_publish_partial_search_results() {
    for (case, code) in [
        ("counts", "invalid_response"), ("duplicate", "invalid_response"),
        ("missing-membership", "invalid_response"), ("empty-body", "invalid_response"),
        ("denied", "premium_required"), ("expired", "not_authenticated"),
    ] {
        let dir = tempdir().unwrap();
        let (url, worker) = server(2, move |n, _| {
            if n == 0 {
                return (200, page("prompts", 1, 3, vec![prompt(OWNED, &["mine"]), prompt(BOTH, &["mine"])]));
            }
            match case {
                "counts" => (200, page("prompts", 2, 4, vec![prompt(PACK, &["mine"])])),
                "duplicate" => (200, page("prompts", 2, 3, vec![prompt(OWNED, &["mine"])])),
                "missing-membership" => (200, page("prompts", 2, 3, vec![prompt(PACK, &[])])),
                "denied" => (403, json!({})),
                "expired" => (401, json!({})),
                _ => {
                    let mut invalid = prompt(PACK, &["mine"]);
                    invalid["content"] = json!(" ");
                    (200, page("prompts", 2, 3, vec![invalid]))
                }
            }
        });
        let data = search(dir.path(), &url, &["--mine", "--limit", "1"], false);
        worker.join().unwrap();
        assert_eq!(data["code"], code, "{case}: {data}");
        assert!(data.get("results").is_none());
    }
}

#[test]
fn public_search_is_offline_and_invalid_scopes_do_not_make_requests() {
    let dir = tempdir().unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/api", listener.local_addr().unwrap());
    let credentials = dir.path().join(".config/jfp/credentials.json");
    fs::create_dir_all(credentials.parent().unwrap()).unwrap();
    fs::write(&credentials, "invalid session file").unwrap();
    for flags in [vec![], vec!["--local"], vec!["--offline"]] {
        let mut args = vec!["search", "idea", "--json"];
        args.extend_from_slice(&flags);
        let data = payload(command(dir.path(), &url, &args).env_remove("JFP_TOKEN").output().unwrap(), true);
        assert_eq!(data["authenticated"], false);
        assert!(data["count"].as_u64().unwrap() > 0);
        if flags.contains(&"--offline") { assert_eq!(data["offline"], true); }
    }
    for flags in [vec!["--mine", "--offline"], vec!["--saved", "--offline"], vec!["--all", "--offline"]] {
        let data = search(dir.path(), &url, &flags, false);
        assert_eq!(data["code"], "offline_scope_unavailable");
    }
    for flags in [vec!["--local", "--mine"], vec!["--local", "--saved"], vec!["--local", "--all"], vec!["--local", "--offline"]] {
        assert_eq!(search(dir.path(), &url, &flags, false)["error"], "invalid_scope");
    }
    assert_eq!(search(dir.path(), &url, &["--mine", "--limit", "0"], false)["error"], "invalid_limit");
    let empty = payload(command(dir.path(), &url, &["search", " ", "--mine", "--json"]).output().unwrap(), false);
    assert_eq!(empty["error"], "empty_query");
    assert_eq!(listener.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
}

#[test]
fn returned_account_ids_can_be_shown_rendered_and_copied_without_persisting_them() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(if cfg!(target_os = "linux") { 4 } else { 3 }, |n, path| {
        if n == 0 {
            assert_eq!(path, "/api/cli/prompts?page=1&limit=100");
            return (200, page("prompts", 1, 1, vec![prompt(OWNED, &["mine"])]));
        }
        assert_eq!(path, format!("/api/cli/prompts/{OWNED}?source=user"));
        (200, json!({"ok":true,"data":{
            "id":OWNED,"title":"Account document","content":"Private searchneedle for {{PROJECT}}.","source":"user"
        }}))
    });
    let found = search(dir.path(), &url, &["--mine"], true);
    let id = found["results"][0]["id"].as_str().unwrap();
    let source = found["results"][0]["promptSource"].as_str().unwrap();
    let shown = payload(command(dir.path(), &url, &["show", id, "--prompt-source", source, "--json"]).output().unwrap(), true);
    assert_eq!(shown["id"], id);
    assert_eq!(shown["content"], "Private searchneedle for {{PROJECT}}.");
    let rendered = payload(command(dir.path(), &url, &["render", id, "--prompt-source", source, "--PROJECT=billing", "--json"]).output().unwrap(), true);
    assert_eq!(rendered["rendered"], "Private searchneedle for billing.");
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.path().join("bin");
        fs::create_dir(&bin).unwrap();
        let clipboard = dir.path().join("clipboard");
        let clip = bin.join("xclip");
        fs::write(&clip, "#!/bin/sh\ncat > \"$JFP_TEST_CLIPBOARD\"\n").unwrap();
        fs::set_permissions(&clip, fs::Permissions::from_mode(0o755)).unwrap();
        let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
        let copied = payload(command(dir.path(), &url, &["copy", id, "--prompt-source", source, "--PROJECT=billing", "--json"])
            .env("PATH", path).env("JFP_TEST_CLIPBOARD", &clipboard).output().unwrap(), true);
        assert_eq!(copied["copied"], true);
        assert_eq!(fs::read_to_string(clipboard).unwrap(), "Private searchneedle for billing.");
    }
    worker.join().unwrap();
    assert_eq!(search(dir.path(), &url, &["--local"], true)["count"], 0);
    let backup = dir.path().join("public.jsonl");
    payload(command(dir.path(), &url, &["export-jsonl", backup.to_str().unwrap(), "--json"]).output().unwrap(), true);
    let contents = fs::read_to_string(backup).unwrap();
    assert!(!contents.contains(OWNED) && !contents.contains("searchneedle"));
}

#[test]
fn account_changes_while_loading_drop_all_results() {
    let dir = tempdir().unwrap();
    let file = dir.path().join(".config/jfp/credentials.json");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, json!({"access_token":"search-access","user_id":"one","email":"one@example.org", "tier":"premium", "expires_at":"2099-01-01T00:00:00Z"}).to_string()).unwrap();
    let (url, worker) = server(1, move |_, _| {
        fs::rename(&file, file.with_extension("logged-out")).unwrap();
        (200, page("prompts", 1, 1, vec![prompt(OWNED, &["mine"])]))
    });
    let data = payload(command(dir.path(), &url, &["search", "searchneedle", "--mine", "--json"])
        .env_remove("JFP_TOKEN").output().unwrap(), false);
    worker.join().unwrap();
    assert_eq!(data["code"], "session_changed");
    assert!(data.get("results").is_none());
}
