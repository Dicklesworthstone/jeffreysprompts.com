//! Complete native sync and offline consumption at the process/HTTP boundary.

use std::collections::BTreeSet;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;

const MINE: &str = "aaaaaaaa-1111-4111-8111-111111111111";
const BOTH: &str = "bbbbbbbb-2222-4222-8222-222222222222";
const PACK: &str = "cccccccc-3333-4333-8333-333333333333";
const REMOVED: &str = "dddddddd-4444-4444-8444-444444444444";

fn prompt(id: &str, sources: &[&str], body: &str) -> Value {
    json!({"id":id,"title":format!("Account {id}"),"content":body,
        "category":"testing","tags":["review"],"source":sources.first(),"sources":sources,
        "created_at":"2026-01-01T00:00:00Z","updated_at":"2026-05-01T00:00:00Z"})
}

fn template() -> Value {
    let mut value = prompt(BOTH, &["mine"], "Private syncneedle {{TARGET}} in {{MODE}} using {{INPUT}}.");
    value["metadata"] = json!({
        "author":"Account author","version":"2.0.0","whenToUse":["Before release"],
        "variables":[
            {"name":"TARGET","label":"Target","type":"text","required":true},
            {"name":"MODE","label":"Mode","type":"select","options":["careful","fast"],"default":"careful"},
            {"name":"INPUT","label":"Context","type":"file","required":true,"default":"server-selected.txt"}
        ]
    });
    value
}

fn bookmark(id: &str, prompt: Value) -> Value {
    json!({"promptId":id,"savedAt":"2026-06-01T00:00:00Z","prompt":prompt,
        "tags":["personal-label"],"personalRating":4.5})
}

fn page(kind: &str, number: usize, total: usize, rows: Vec<Value>) -> Value {
    json!({"ok":true,"data":{kind:rows,"pagination":{
        "page":number,"limit":2,"total":total,"hasMore":number*2 < total}}})
}

/// The returned listener stays open, exposing any accidental offline requests.
fn server(count: usize, mut handler: impl FnMut(usize, &str, &str) -> (u16, Value) + Send + 'static)
    -> (String, thread::JoinHandle<TcpListener>)
{
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}/api", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        for n in 0..count {
            let until = Instant::now() + Duration::from_secs(8);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < until => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("Missing sync request {n}: {error}"),
                }
            };
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let lines: Vec<_> = BufReader::new(&stream).lines().map_while(Result::ok)
                .take_while(|line| !line.is_empty()).collect();
            let request: Vec<_> = lines[0].split_whitespace().collect();
            assert_eq!(request[0], "GET");
            let bearer = lines.iter().filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
                .map(|(_, value)| value.trim()).unwrap_or("");
            let (status, data) = handler(n, request[1], bearer);
            // Simulate a connection lost before headers, including a session
            // replacement while the request was in flight.
            if status == 0 {
                continue;
            }
            let body = data.to_string();
            write!(stream, "HTTP/1.1 {status} Status\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
        listener
    });
    (base, worker)
}

fn session(root: &Path, user: &str, token: &str, expired: bool) -> PathBuf {
    let path = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, json!({"access_token":token,"refresh_token":format!("sync-refresh-{user}"),
        "user_id":user,"email":format!("{user}@example.org"),"tier":"premium",
        "expires_at":if expired {"2000-01-01T00:00:00Z"} else {"2099-01-01T00:00:00Z"}}).to_string()).unwrap();
    path
}

fn command(root: &Path, base: &str, token: Option<&str>, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command.current_dir(root).env("JFP_HOME", root).env("JFP_PREMIUM_API_URL", base)
        .env_remove("XDG_CONFIG_HOME").env_remove("JFP_TOKEN")
        .env_remove("JFP_REGISTRY_URL").env_remove("JFP_CACHE_TTL")
        .env("NO_PROXY", "127.0.0.1,localhost").stdin(Stdio::null())
        .stdout(Stdio::piped()).stderr(Stdio::piped()).args(args).arg("--json");
    if let Some(token) = token { command.env("JFP_TOKEN", token); }
    command
}

fn bounded_output(mut command: Command) -> Output {
    let mut child = command.spawn().unwrap();
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        if child.try_wait().unwrap().is_some() { return child.wait_with_output().unwrap(); }
        if Instant::now() >= until {
            child.kill().unwrap();
            let output = child.wait_with_output().unwrap();
            panic!("CLI exceeded 15 seconds: {}", String::from_utf8_lossy(&output.stderr));
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn result(command: Command, success: bool) -> Value {
    let output = bounded_output(command);
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.success(), success, "stdout: {stdout}\nstderr: {stderr}");
    for secret in ["sync-token-", "sync-refresh-"] {
        assert!(!stdout.contains(secret) && !stderr.contains(secret));
    }
    serde_json::from_str(&stdout).unwrap()
}

fn run(root: &Path, base: &str, token: Option<&str>, args: &[&str], success: bool) -> Value {
    result(command(root, base, token, args), success)
}

fn ids(data: &Value, field: &str) -> BTreeSet<String> {
    data[field].as_array().unwrap().iter().map(|p| p["id"].as_str().unwrap().to_owned()).collect()
}

fn native_dir(root: &Path) -> PathBuf { root.join(".config/jfp/library/native") }

fn databases(root: &Path) -> Vec<PathBuf> {
    fs::read_dir(native_dir(root)).unwrap().map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|extension| extension == "sqlite3")).collect()
}

fn assert_no_requests(listener: &TcpListener) {
    assert_eq!(listener.accept().unwrap_err().kind(), std::io::ErrorKind::WouldBlock);
}

#[test]
fn discovery_uses_a_complete_snapshot_during_outages_and_reports_its_age_and_source() {
    let dir = tempdir().unwrap();
    session(dir.path(), "user-a", "sync-token-a", false);
    let (base, worker) = server(7, |n, path, bearer| {
        assert_eq!(bearer, "Bearer sync-token-a");
        match n {
            0 => (
                200,
                page(
                    "prompts",
                    1,
                    2,
                    vec![
                        prompt(MINE, &["mine"], "Owned fallbackneedle content."),
                        prompt(PACK, &["pack"], "Pack fallbackneedle content."),
                    ],
                ),
            ),
            1 => (
                200,
                page("saved", 1, 1, vec![bookmark("idea-wizard", Value::Null)]),
            ),
            2..=5 => (
                503,
                json!({"error":"sync-token-server-detail-must-stay-private"}),
            ),
            _ => {
                assert!(path.starts_with("/api/cli/prompts?"));
                (200, page("prompts", 1, 0, vec![]))
            }
        }
    });
    let synced = run(dir.path(), &base, None, &["sync"], true);
    for (scope, expected) in [("--mine", MINE), ("--saved", "idea-wizard")] {
        let listed = run(
            dir.path(),
            &base,
            None,
            &["list", scope, "--limit", "1"],
            true,
        );
        assert_eq!(
            ids(&listed, "prompts"),
            BTreeSet::from([expected.to_owned()])
        );
        assert_eq!(listed["source"], "cache");
        assert_eq!(listed["promptSource"], "cache");
        assert_eq!(listed["offline"], true);
        assert_eq!(listed["lastSync"], synced["lastSync"]);
        assert!(
            listed["warning"]
                .as_str()
                .unwrap()
                .contains("last complete synced library")
        );
        if scope == "--saved" {
            assert_eq!(listed["prompts"][0]["bookmark"]["personalRating"], 4.5);
        }
    }
    for (scope, query, expected) in [
        (
            "--all",
            "fallbackneedle",
            BTreeSet::from([MINE.to_owned(), PACK.to_owned()]),
        ),
        (
            "--saved",
            "scrutiny",
            BTreeSet::from(["idea-wizard".to_owned()]),
        ),
    ] {
        let found = run(dir.path(), &base, None, &["search", query, scope], true);
        assert_eq!(ids(&found, "results"), expected);
        assert_eq!(found["authenticated"], false);
        assert_eq!(found["offline"], true);
        assert_eq!(found["lastSync"], synced["lastSync"]);
        assert!(found["warning"].is_string());
        assert!(
            found["results"]
                .as_array()
                .unwrap()
                .iter()
                .all(|row| row["promptSource"] == "cache")
        );
    }
    // An authoritative empty response must win over a nonempty older snapshot.
    let online = run(dir.path(), &base, None, &["list", "--mine"], true);
    assert_eq!(online["count"], 0);
    assert_eq!(online["source"], "premium");
    assert!(online.get("offline").is_none() && online.get("warning").is_none());
    let listener = worker.join().unwrap();
    let status = run(dir.path(), &base, None, &["sync", "--status"], true);
    assert_eq!(status["lastSync"], synced["lastSync"]);
    assert_eq!(status["promptCount"], 3);
    let explicit = run(
        dir.path(),
        &base,
        None,
        &["list", "--mine", "--offline"],
        true,
    );
    assert!(explicit.get("warning").is_none());
    assert_no_requests(&listener);
}

#[test]
fn discovery_recovers_from_connection_failure_without_an_offline_flag() {
    let dir = tempdir().unwrap();
    session(dir.path(), "user-a", "sync-token-a", false);
    let (base, worker) = server(2, |n, _, _| {
        if n == 0 {
            (
                200,
                page(
                    "prompts",
                    1,
                    1,
                    vec![prompt(MINE, &["mine"], "Cached fallbackneedle.")],
                ),
            )
        } else {
            (200, page("saved", 1, 0, vec![]))
        }
    });
    run(dir.path(), &base, None, &["sync"], true);
    drop(worker.join().unwrap());
    let listed = run(
        dir.path(),
        &base,
        None,
        &["list", "--mine", "--category", "testing", "--tag", "review"],
        true,
    );
    assert_eq!(ids(&listed, "prompts"), BTreeSet::from([MINE.to_owned()]));
    assert_eq!(listed["source"], "cache");
    let found = run(
        dir.path(),
        &base,
        None,
        &["search", "fallbackneedle", "--mine"],
        true,
    );
    assert_eq!(ids(&found, "results"), BTreeSet::from([MINE.to_owned()]));
    assert_eq!(found["offline"], true);
}

#[test]
fn failed_online_pagination_cannot_mix_fresh_partial_records_into_the_cached_library() {
    let dir = tempdir().unwrap();
    session(dir.path(), "user-a", "sync-token-a", false);
    let (base, worker) = server(4, |n, path, _| match n {
        0 => (
            200,
            page(
                "prompts",
                1,
                1,
                vec![prompt(MINE, &["mine"], "Original fallbackneedle.")],
            ),
        ),
        1 => (200, page("saved", 1, 0, vec![])),
        2 => (
            200,
            page(
                "prompts",
                1,
                3,
                vec![
                    prompt(MINE, &["mine"], "Uncommitted replacement fallbackneedle."),
                    prompt(REMOVED, &["mine"], "Uncommitted new fallbackneedle."),
                ],
            ),
        ),
        _ => {
            assert!(path.contains("page=2"));
            (502, json!({"ok":false}))
        }
    });
    let synced = run(dir.path(), &base, None, &["sync"], true);
    let found = run(
        dir.path(),
        &base,
        None,
        &["search", "fallbackneedle", "--mine"],
        true,
    );
    assert_eq!(ids(&found, "results"), BTreeSet::from([MINE.to_owned()]));
    assert_eq!(found["lastSync"], synced["lastSync"]);
    let listener = worker.join().unwrap();
    assert_eq!(
        run(
            dir.path(),
            &base,
            None,
            &["show", MINE, "--prompt-source", "cache"],
            true
        )["content"],
        "Original fallbackneedle."
    );
    assert_no_requests(&listener);
}

#[test]
fn discovery_never_masks_rejection_redirect_rate_limits_or_invalid_records_with_cache() {
    let dir = tempdir().unwrap();
    let cases = [
        (401, "not_authenticated"),
        (403, "premium_required"),
        (400, "api_error"),
        (404, "api_error"),
        (429, "api_error"),
        (302, "api_error"),
        (200, "invalid_response"),
    ];
    let (base, worker) = server(2 + cases.len() * 2, move |n, _, _| match n {
        0 => (
            200,
            page(
                "prompts",
                1,
                1,
                vec![prompt(MINE, &["mine"], "Cached fallbackneedle.")],
            ),
        ),
        1 => (200, page("saved", 1, 0, vec![])),
        _ => (
            cases[(n - 2) / 2].0,
            json!({"error":"sync-token-sensitive-server-response"}),
        ),
    });
    let token = Some("sync-token-env-a");
    run(dir.path(), &base, token, &["sync"], true);
    for (_, code) in cases {
        for args in [
            &["list", "--mine"][..],
            &["search", "fallbackneedle", "--mine"][..],
        ] {
            let failed = run(dir.path(), &base, token, args, false);
            assert_eq!(failed["code"], code);
            assert!(failed.get("prompts").is_none() && failed.get("results").is_none());
            assert!(failed.get("warning").is_none());
        }
    }
    assert_no_requests(&worker.join().unwrap());
}

#[test]
fn fallback_requires_a_complete_snapshot_for_the_exact_account_and_api() {
    let dir = tempdir().unwrap();
    session(dir.path(), "user-a", "sync-token-a", false);
    let (base, worker) = server(4, |n, _, _| match n {
        0 => (
            200,
            page(
                "prompts",
                1,
                1,
                vec![prompt(MINE, &["mine"], "Cached fallbackneedle.")],
            ),
        ),
        1 => (200, page("saved", 1, 0, vec![])),
        _ => (503, json!({"ok":false})),
    });
    run(dir.path(), &base, None, &["sync"], true);
    let (other_api, other_worker) = server(1, |_, _, _| (503, json!({"ok":false})));
    assert_eq!(
        run(dir.path(), &other_api, None, &["list", "--mine"], false)["code"],
        "offline_scope_unavailable"
    );
    assert_no_requests(&other_worker.join().unwrap());
    assert_eq!(
        run(
            dir.path(),
            &base,
            Some("sync-token-different-account"),
            &["search", "fallbackneedle", "--mine"],
            false
        )["code"],
        "offline_scope_unavailable"
    );
    let db = rusqlite::Connection::open(&databases(dir.path())[0]).unwrap();
    db.execute("UPDATE account_snapshot SET mine_complete=0", [])
        .unwrap();
    drop(db);
    assert_eq!(
        run(dir.path(), &base, None, &["list", "--mine"], false)["code"],
        "offline_scope_unavailable"
    );
    assert_no_requests(&worker.join().unwrap());
}

#[test]
fn a_connection_failure_during_account_replacement_cannot_disclose_either_snapshot() {
    let dir = tempdir().unwrap();
    let root = dir.path().to_owned();
    let (base, worker) = server(5, move |n, _, bearer| match n {
        0 => (
            200,
            page(
                "prompts",
                1,
                1,
                vec![prompt(MINE, &["mine"], "First account fallbackneedle.")],
            ),
        ),
        2 => (
            200,
            page(
                "prompts",
                1,
                1,
                vec![prompt(BOTH, &["mine"], "Second account fallbackneedle.")],
            ),
        ),
        1 | 3 => (200, page("saved", 1, 0, vec![])),
        _ => {
            assert_eq!(bearer, "Bearer sync-token-a");
            session(&root, "user-b", "sync-token-b", false);
            (0, Value::Null)
        }
    });
    session(dir.path(), "user-a", "sync-token-a", false);
    run(dir.path(), &base, None, &["sync"], true);
    session(dir.path(), "user-b", "sync-token-b", false);
    run(dir.path(), &base, None, &["sync"], true);
    session(dir.path(), "user-a", "sync-token-a", false);
    let failed = run(
        dir.path(),
        &base,
        None,
        &["search", "fallbackneedle", "--mine"],
        false,
    );
    assert_eq!(failed["code"], "session_changed");
    assert!(failed.get("results").is_none());
    let listener = worker.join().unwrap();
    let current = run(
        dir.path(),
        &base,
        None,
        &["show", BOTH, "--prompt-source", "cache"],
        true,
    );
    assert_eq!(current["content"], "Second account fallbackneedle.");
    assert_no_requests(&listener);
}

#[test]
fn complete_sync_supports_all_offline_consumers_and_keeps_private_data_separate() {
    let dir = tempdir().unwrap();
    session(dir.path(), "user-a", "sync-token-a", false);
    fs::write(dir.path().join("server-selected.txt"), "SERVER CHOSEN PRIVATE FILE").unwrap();
    fs::write(dir.path().join("selected.txt"), "explicit context").unwrap();
    let (base, worker) = server(4, |n, path, bearer| {
        assert_eq!(bearer, "Bearer sync-token-a");
        let (kind, number) = if n < 2 { ("prompts", n + 1) } else { ("saved", n - 1) };
        assert_eq!(path, format!("/api/cli/{kind}?page={number}&limit=100"));
        let rows = match n {
            0 => {
                let mut excluded = prompt(MINE, &["mine"], "Owned syncneedle body.");
                excluded["category"] = json!("automation"); excluded["tags"] = json!(["excluded"]);
                let mut owned = template(); owned["id"] = json!(BOTH.to_uppercase());
                vec![excluded, owned]
            }
            1 => vec![prompt(PACK, &["pack"], "Pack syncneedle body."), prompt(REMOVED, &["saved"], "Stale bookmark syncneedle.")],
            2 => vec![],
            _ => vec![bookmark(BOTH, template()), bookmark("idea-wizard", Value::Null)],
        };
        (200, page(kind, number, 4, rows))
    });
    let synced = run(dir.path(), &base, None, &["sync"], true);
    let listener = worker.join().unwrap();
    assert_eq!(synced["synced"], true); assert_eq!(synced["promptCount"], 4);
    assert_eq!(synced["added"], 4); assert_eq!(synced["removed"], 0);
    let last_sync = synced["lastSync"].clone();
    assert!(last_sync.as_str().is_some_and(|s| !s.is_empty()));
    session(dir.path(), "user-a", "sync-token-a-rotated", true);
    let status = run(dir.path(), &base, None, &["sync", "--status"], true);
    assert_eq!(status["lastSync"], last_sync); assert_eq!(status["promptCount"], 4);
    for scope in ["--mine", "--saved"] {
        let listed = run(dir.path(), &base, None,
            &["list", scope, "--offline", "--category", "testing", "--tag", "review", "--limit", "1"], true);
        assert_eq!(ids(&listed, "prompts"), BTreeSet::from([BOTH.to_owned()]));
        assert_eq!(listed["offline"], true); assert_eq!(listed["lastSync"], last_sync);
        assert_eq!(listed["prompts"][0]["sources"], json!(["mine", "saved"]));
    }
    let found = run(dir.path(), &base, None, &["search", "syncneedle", "--all", "--offline", "--limit", "20"], true);
    assert_eq!(ids(&found, "results"), BTreeSet::from([MINE.to_owned(), BOTH.to_owned(), PACK.to_owned()]));
    assert_eq!(found["offline"], true); assert_eq!(found["lastSync"], last_sync);
    assert!(found["results"].as_array().unwrap().iter().all(|p| p["promptSource"] == "cache"));
    let public = run(dir.path(), &base, None, &["search", "scrutiny", "--saved", "--offline"], true);
    assert_eq!(ids(&public, "results"), BTreeSet::from(["idea-wizard".to_owned()]));
    assert_eq!(public["results"][0]["promptSource"], "cache");
    let local = dir.path().join(".config/jfp/local"); fs::create_dir_all(&local).unwrap();
    fs::write(local.join("idea-wizard.md"), "Local scratchpad shadow must not replace the bookmark.").unwrap();
    let shown = run(dir.path(), &base, None, &["show", &BOTH.to_uppercase(), "--prompt-source", "cache"], true);
    assert_eq!(shown["id"], BOTH); assert_eq!(shown["author"], "Account author");
    assert_eq!(shown["variables"][0]["required"], true);
    assert_eq!(shown["variables"][1]["options"], json!(["careful", "fast"]));
    assert!(shown["variables"][2]["default"].is_null());
    let missing = run(dir.path(), &base, None, &["render", BOTH, "--prompt-source", "cache"], false);
    assert_eq!(missing["error"], "missing_variables");
    let rendered = run(dir.path(), &base, None,
        &["render", BOTH, "--prompt-source", "cache", "--TARGET=billing", "--INPUT=selected.txt"], true);
    assert_eq!(rendered["rendered"], "Private syncneedle billing in careful using explicit context.");
    assert_eq!(run(dir.path(), &base, None,
        &["render", BOTH, "--prompt-source", "cache", "--TARGET=billing", "--INPUT=selected.txt", "--MODE=bad"], false)["error"], "invalid_variables");
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.path().join("bin"); fs::create_dir(&bin).unwrap();
        let clip = bin.join("xclip");
        fs::write(&clip, "#!/bin/sh\ncat > \"$JFP_TEST_CLIPBOARD\"\n").unwrap();
        fs::set_permissions(&clip, fs::Permissions::from_mode(0o755)).unwrap();
        let clipboard = dir.path().join("clipboard");
        let path = std::env::join_paths(std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap()))).unwrap();
        let mut copy = command(dir.path(), &base, None, &["copy", BOTH, "--prompt-source", "cache", "--TARGET=billing", "--INPUT=selected.txt"]);
        copy.env("PATH", path).env("JFP_TEST_CLIPBOARD", &clipboard);
        assert_eq!(result(copy, true)["copied"], true);
        assert_eq!(fs::read_to_string(clipboard).unwrap(), rendered["rendered"].as_str().unwrap());
    }
    fs::write(dir.path().join("inputs.json"), json!({"variables":{"TARGET":"billing","MODE":"fast","INPUT":"selected.txt"},
        "steps":{BOTH:{"context":"Earlier findings"}}}).to_string()).unwrap();
    let exported = run(dir.path(), &base, None, &["export", BOTH, "idea-wizard", "--prompt-source", "cache",
        "--bundle", "offline-review", "--inputs", "inputs.json", "--stdout"], true);
    let document = exported["exported"][0]["content"].as_str().unwrap();
    for text in ["Private syncneedle billing in fast using explicit context.", "Earlier findings", "Before release",
        "https://pro.jeffreysprompts.com", "https://jeffreysprompts.com/prompts/idea-wizard", "scrutiny"] {
        assert!(document.contains(text), "Missing {text}: {document}");
    }
    assert!(!document.contains("Local scratchpad shadow") && !document.contains("SERVER CHOSEN PRIVATE FILE"));
    assert!(!document.contains(&format!("/prompts/{BOTH}")));
    run(dir.path(), &base, None, &["export-jsonl", "public.jsonl"], true);
    let public_backup = fs::read_to_string(dir.path().join("public.jsonl")).unwrap();
    assert!(!public_backup.contains("syncneedle") && !public_backup.contains(BOTH));
    assert_eq!(run(dir.path(), &base, None, &["search", "syncneedle", "--local"], true)["count"], 0);
    let files = databases(dir.path()); assert_eq!(files.len(), 1);
    for file in fs::read_dir(native_dir(dir.path())).unwrap() {
        let data = fs::read(file.unwrap().path()).unwrap();
        let text = String::from_utf8_lossy(&data);
        assert!(!text.contains("sync-token-") && !text.contains("sync-refresh-"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&files[0]).unwrap().permissions().mode() & 0o777, 0o600);
    }
    assert_no_requests(&listener);
}

#[test]
fn failed_refreshes_preserve_the_snapshot_and_complete_empty_sync_removes_it() {
    let dir = tempdir().unwrap(); session(dir.path(), "user-a", "sync-token-a", false);
    let (base, worker) = server(8, |n, path, _| match n {
        0 => { assert!(path.contains("/prompts?")); (200, page("prompts", 1, 1, vec![prompt(MINE, &["mine"], "Original cached body")])) }
        1 | 7 => (200, page("saved", 1, 0, vec![])),
        2 => (200, page("prompts", 1, 1, vec![prompt(MINE, &["mine"], "Uncommitted replacement body")])),
        3 => (200, page("saved", 1, 3, vec![])),
        4 => { assert!(path.contains("saved?page=2")); (503, json!({"ok":false})) }
        5 => (403, json!({"ok":false})),
        _ => (200, page("prompts", 1, 0, vec![])),
    });
    let original = run(dir.path(), &base, None, &["sync"], true);
    for _ in 0..2 {
        run(dir.path(), &base, None, &["sync", "--force"], false);
        let status = run(dir.path(), &base, None, &["sync", "--status"], true);
        assert_eq!(status["lastSync"], original["lastSync"]); assert_eq!(status["promptCount"], 1);
        assert_eq!(run(dir.path(), &base, None, &["show", MINE, "--prompt-source", "cache"], true)["content"], "Original cached body");
    }
    let empty = run(dir.path(), &base, None, &["sync"], true);
    let listener = worker.join().unwrap();
    assert_eq!(empty["removed"], 1); assert_eq!(empty["promptCount"], 0);
    assert_eq!(run(dir.path(), &base, None, &["list", "--mine", "--offline"], true)["prompts"], json!([]));
    let status = run(dir.path(), &base, None, &["sync", "--status"], true);
    assert_eq!(status["synced"], true); assert_eq!(status["lastSync"], empty["lastSync"]);
    assert_eq!(run(dir.path(), &base, None, &["show", MINE, "--prompt-source", "cache"], false)["error"], "not_found");
    assert_no_requests(&listener);
}

#[test]
fn account_tokens_and_api_endpoints_have_separate_recoverable_snapshots() {
    let dir = tempdir().unwrap();
    let (base, worker) = server(6, |n, path, bearer| {
        let (id, token) = match n / 2 { 0 => (MINE, "sync-token-a"), 1 => (BOTH, "sync-token-b"), _ => (PACK, "sync-token-env-a") };
        assert_eq!(bearer, format!("Bearer {token}"));
        if n % 2 == 0 {
            assert!(path.contains("/prompts?")); (200, page("prompts", 1, 1, vec![prompt(id, &["mine"], "Account-specific body")]))
        } else { (200, page("saved", 1, 0, vec![])) }
    });
    for (user, token) in [("user-a", "sync-token-a"), ("user-b", "sync-token-b")] {
        session(dir.path(), user, token, false); run(dir.path(), &base, None, &["sync"], true);
    }
    run(dir.path(), &base, Some("sync-token-env-a"), &["sync"], true);
    let listener = worker.join().unwrap();
    for (user, expected, absent) in [("user-a", MINE, BOTH), ("user-b", BOTH, MINE)] {
        session(dir.path(), user, "sync-token-rotated", true);
        let listed = run(dir.path(), &base, None, &["list", "--mine", "--offline"], true);
        assert_eq!(ids(&listed, "prompts"), BTreeSet::from([expected.to_owned()]));
        assert_eq!(run(dir.path(), &base, None, &["show", absent, "--prompt-source", "cache"], false)["error"], "not_found");
    }
    assert_eq!(ids(&run(dir.path(), &base, Some("sync-token-env-a"), &["list", "--mine", "--offline"], true), "prompts"), BTreeSet::from([PACK.to_owned()]));
    assert_eq!(run(dir.path(), &base, Some("sync-token-env-b"), &["sync", "--status"], true)["synced"], false);
    assert_eq!(run(dir.path(), &base, Some("sync-token-env-b"), &["search", "body", "--all", "--offline"], false)["code"], "offline_scope_unavailable");
    let other = TcpListener::bind("127.0.0.1:0").unwrap(); other.set_nonblocking(true).unwrap();
    let other_base = format!("http://{}/api", other.local_addr().unwrap());
    assert_eq!(run(dir.path(), &other_base, Some("sync-token-env-a"), &["sync", "--status"], true)["synced"], false);
    assert_eq!(run(dir.path(), &other_base, Some("sync-token-env-a"), &["list", "--mine", "--offline"], false)["code"], "offline_scope_unavailable");
    assert_eq!(databases(dir.path()).len(), 3);
    assert_no_requests(&listener); assert_no_requests(&other);
}

#[test]
fn an_independent_same_user_login_during_sync_cannot_replace_the_snapshot() {
    let dir = tempdir().unwrap(); session(dir.path(), "user-a", "sync-token-a", false);
    let root = dir.path().to_owned();
    let (base, worker) = server(4, move |n, _, bearer| {
        assert_eq!(bearer, "Bearer sync-token-a");
        if n == 3 { session(&root, "user-a", "sync-token-independent", false); }
        if n % 2 == 0 {
            (200, page("prompts", 1, 1, vec![prompt(MINE, &["mine"], if n == 0 { "Original body" } else { "New uncommitted body" })]))
        } else { (200, page("saved", 1, 0, vec![])) }
    });
    let original = run(dir.path(), &base, None, &["sync"], true);
    let failed = run(dir.path(), &base, None, &["sync"], false);
    let listener = worker.join().unwrap();
    assert_eq!(failed["code"], "session_changed");
    assert_eq!(run(dir.path(), &base, None, &["sync", "--status"], true)["lastSync"], original["lastSync"]);
    assert_eq!(run(dir.path(), &base, None, &["show", MINE, "--prompt-source", "cache"], true)["content"], "Original body");
    let stored: Value = serde_json::from_slice(&fs::read(dir.path().join(".config/jfp/credentials.json")).unwrap()).unwrap();
    assert_eq!(stored["access_token"], "sync-token-independent");
    assert_no_requests(&listener);
}

#[test]
fn sync_serializes_before_downloading_and_status_does_not_create_a_missing_cache() {
    let dir = tempdir().unwrap();
    let (base, worker) = server(2, |n, _, _| {
        if n == 0 { (200, page("prompts", 1, 1, vec![prompt(MINE, &["mine"], "Original body")])) }
        else { (200, page("saved", 1, 0, vec![])) }
    });
    let logged_out = run(dir.path(), &base, None, &["sync", "--status"], true);
    assert_eq!(logged_out["synced"], false);
    assert_eq!(logged_out["lastSync"], Value::Null);
    assert_eq!(logged_out["promptCount"], 0);
    assert!(logged_out["hint"].as_str().unwrap().contains("jfp login"));
    assert!(!native_dir(dir.path()).exists());
    assert!(!dir.path().join(".config/jfp").exists());
    session(dir.path(), "user-a", "sync-token-a", false);
    assert_eq!(run(dir.path(), &base, None, &["sync", "--status"], true)["synced"], false);
    assert!(!native_dir(dir.path()).exists());
    run(dir.path(), &base, None, &["sync"], true);
    let listener = worker.join().unwrap();
    let db = rusqlite::Connection::open(&databases(dir.path())[0]).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    let blocked = run(dir.path(), &base, None, &["sync"], false);
    assert_eq!(blocked["code"], "sync_busy");
    assert_no_requests(&listener);
    db.execute_batch("ROLLBACK").unwrap();
    assert_eq!(run(dir.path(), &base, None, &["show", MINE, "--prompt-source", "cache"], true)["content"], "Original body");
    assert_no_requests(&listener);
}

#[test]
fn force_repairs_invalid_snapshots_only_after_a_complete_successful_download() {
    for corruption in ["saved_complete", "invalid-json", "variables", "type", "required"] {
        let dir = tempdir().unwrap(); session(dir.path(), "user-a", "sync-token-a", false);
        let (base, worker) = server(5, |n, _, _| match n {
            0 | 3 => {
                let mut value = prompt(MINE, &["mine"], if n == 0 { "Original body" } else { "Repaired body" });
                value["variables"] = json!([{"name":"TARGET","label":"Target","type":"text","required":true}]);
                (200, page("prompts", 1, 1, vec![value]))
            }
            2 => (503, json!({"ok":false})),
            _ => (200, page("saved", 1, 0, vec![])),
        });
        run(dir.path(), &base, None, &["sync"], true);
        let db = rusqlite::Connection::open(&databases(dir.path())[0]).unwrap();
        match corruption {
            "saved_complete" => { db.execute("UPDATE account_snapshot SET saved_complete=0", []).unwrap(); }
            "invalid-json" => { db.execute("UPDATE account_snapshot SET records=?1", [b"invalid-json".as_slice()]).unwrap(); }
            field => {
                let bytes: Vec<u8> = db.query_row("SELECT records FROM account_snapshot", [], |row| row.get(0)).unwrap();
                let mut records: Value = serde_json::from_slice(&bytes).unwrap();
                let prompt = records[0]["prompt"].as_object_mut().unwrap();
                if field == "variables" {
                    prompt.remove("variables");
                } else {
                    prompt.get_mut("variables").unwrap()[0].as_object_mut().unwrap().remove(field);
                }
                db.execute("UPDATE account_snapshot SET records=?1", [serde_json::to_vec(&records).unwrap()]).unwrap();
            }
        }
        let stored = || db.query_row("SELECT synced_at,saved_complete,records FROM account_snapshot", [], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, Vec<u8>>(2)?))
        }).unwrap();
        let original = stored();
        for args in [vec!["sync", "--status"], vec!["list", "--mine", "--offline"], vec!["sync"]] {
            assert_eq!(run(dir.path(), &base, None, &args, false)["code"], "offline_scope_unavailable");
        }
        run(dir.path(), &base, None, &["sync", "--force"], false);
        assert_eq!(stored(), original);
        let repaired = run(dir.path(), &base, None, &["sync", "--force"], true);
        let listener = worker.join().unwrap();
        assert_eq!(repaired["synced"], true); assert_eq!(repaired["promptCount"], 1);
        for field in ["added", "changed", "removed"] { assert!(repaired.get(field).is_none()); }
        assert_eq!(run(dir.path(), &base, None, &["sync", "--status"], true)["lastSync"], repaired["lastSync"]);
        assert_eq!(run(dir.path(), &base, None, &["show", MINE, "--prompt-source", "cache"], true)["content"], "Repaired body");
        assert_no_requests(&listener);
    }
}
