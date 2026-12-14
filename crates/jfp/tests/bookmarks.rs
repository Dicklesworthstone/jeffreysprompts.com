//! Exercise native bookmark changes through real processes, HTTP, and SQLite.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::Connection;
use serde_json::{Value, json};
use tempfile::tempdir;

const OWNED: &str = "aaaaaaaa-1111-4111-8111-111111111111";

struct Request {
    method: String,
    path: String,
    bearer: String,
    body: Value,
}

fn server(
    count: usize,
    mut handler: impl FnMut(usize, Request) -> (u16, Value) + Send + 'static,
) -> (String, thread::JoinHandle<TcpListener>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}/api", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        for n in 0..count {
            let until = Instant::now() + Duration::from_secs(10);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < until =>
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("Missing bookmark request {n}: {error}"),
                }
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut first = String::new();
            reader.read_line(&mut first).unwrap();
            let request: Vec<_> = first.split_whitespace().collect();
            let mut length = 0;
            let mut bearer = String::new();
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line.trim().is_empty() {
                    break;
                }
                let (name, value) = line.split_once(':').unwrap();
                if name.eq_ignore_ascii_case("content-length") {
                    length = value.trim().parse::<usize>().unwrap();
                }
                if name.eq_ignore_ascii_case("authorization") {
                    bearer = value.trim().to_owned();
                }
            }
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            drop(reader);
            let request = Request {
                method: request[0].to_owned(),
                path: request[1].to_owned(),
                bearer,
                body: if body.is_empty() {
                    Value::Null
                } else {
                    serde_json::from_slice(&body).unwrap()
                },
            };
            let (status, data) = handler(n, request);
            let body = data.to_string();
            write!(stream, "HTTP/1.1 {status} Status\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
        listener
    });
    (base, worker)
}

fn credentials(root: &Path, token: &str) -> PathBuf {
    let path = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, json!({"access_token":token,"refresh_token":"bookmark-refresh-secret",
        "user_id":"account-a","email":"owner@example.org","tier":"premium","expires_at":"2099-01-01T00:00:00Z"}).to_string()).unwrap();
    path
}

fn command(root: &Path, base: &str, args: &[&str]) -> Command {
    let mut process = Command::new(env!("CARGO_BIN_EXE_jfp"));
    process
        .current_dir(root)
        .env("JFP_HOME", root)
        .env("JFP_PREMIUM_API_URL", base)
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_TOKEN")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(args)
        .arg("--json");
    process
}

fn bounded(mut process: Command) -> Output {
    let mut child = process.spawn().unwrap();
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        if child.try_wait().unwrap().is_some() {
            return child.wait_with_output().unwrap();
        }
        if Instant::now() >= until {
            child.kill().unwrap();
            let output = child.wait_with_output().unwrap();
            panic!(
                "Bookmark command timed out: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn run(root: &Path, base: &str, args: &[&str], success: bool) -> Value {
    let output = bounded(command(root, base, args));
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(
        output.status.success(),
        success,
        "{args:?}\nstdout: {stdout}\nstderr: {stderr}"
    );
    for secret in ["bookmark-token", "bookmark-refresh-secret"] {
        assert!(!stdout.contains(secret) && !stderr.contains(secret));
    }
    serde_json::from_str(&stdout).unwrap()
}

fn page(kind: &str, rows: Vec<Value>) -> Value {
    json!({"ok":true,"data":{kind:rows,"pagination":{"page":1,"limit":100,"total":rows.len(),"hasMore":false}}})
}

fn owned() -> Value {
    json!({"id":OWNED,"title":"Private account template","content":"Account body for {{TARGET}}.",
        "sources":["mine","pack"],"source":"mine","tags":["authored"],"category":"testing",
        "metadata":{"author":"Account author","variables":[{"name":"TARGET","label":"Target","type":"text","required":true}]}})
}

fn receipt(id: &str, tags: Value, rating: Value) -> Value {
    json!({"ok":true,"data":{"id":"bookmark-row","promptId":id,"savedAt":"2026-12-01T00:00:00Z","tags":tags,"personalRating":rating}})
}

fn database(root: &Path) -> PathBuf {
    fs::read_dir(root.join(".config/jfp/library/native"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|ext| ext == "sqlite3"))
        .unwrap()
}

fn snapshot(root: &Path) -> (String, Vec<u8>) {
    Connection::open(database(root))
        .unwrap()
        .query_row(
            "SELECT synced_at,records FROM account_snapshot WHERE singleton=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap()
}

fn record(root: &Path, id: &str) -> Value {
    let data: Value = serde_json::from_slice(&snapshot(root).1).unwrap();
    data.as_array()
        .unwrap()
        .iter()
        .find(|row| row["prompt"]["id"] == id)
        .unwrap()
        .clone()
}

fn no_requests(listener: &TcpListener) {
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn save_update_and_remove_reconcile_complete_snapshots_without_changing_other_memberships() {
    let dir = tempdir().unwrap();
    credentials(dir.path(), "bookmark-token-a");
    let (base, worker) = server(10, |n, request| {
        assert_eq!(request.bearer, "Bearer bookmark-token-a");
        match n {
            0 => {
                assert_eq!(request.method, "GET");
                assert!(request.path.starts_with("/api/cli/prompts?"));
                (200, page("prompts", vec![owned()]))
            }
            1 => {
                assert!(request.path.starts_with("/api/cli/saved?"));
                (200, page("saved", vec![]))
            }
            2 => {
                assert_eq!(request.method, "POST");
                assert_eq!(request.path, "/api/cli/saved");
                assert_eq!(
                    request.body,
                    json!({"promptId":"idea-wizard","tags":["work","review"],"personalRating":4.5})
                );
                (
                    201,
                    receipt("idea-wizard", json!(["work", "review"]), json!(4.5)),
                )
            }
            3 => {
                assert_eq!(request.method, "GET");
                assert_eq!(
                    request.path,
                    format!("/api/cli/prompts/{OWNED}?source=user")
                );
                let mut prompt = owned();
                prompt["source"] = json!("user");
                (200, json!({"ok":true,"data":prompt}))
            }
            4 => {
                assert_eq!(request.method, "POST");
                assert_eq!(request.body, json!({"promptId":OWNED}));
                (201, receipt(OWNED, json!(["personal"]), json!(3)))
            }
            5 => {
                assert_eq!(request.method, "DELETE");
                assert_eq!(request.path, "/api/cli/saved");
                assert_eq!(request.body, json!({"promptId":OWNED}));
                (
                    200,
                    json!({"ok":true,"data":{"deleted":true,"promptId":OWNED}}),
                )
            }
            6 => {
                assert_eq!(request.method, "POST");
                assert_eq!(
                    request.body,
                    json!({"promptId":"idea-wizard","tags":[],"personalRating":null})
                );
                (200, receipt("idea-wizard", json!([]), Value::Null))
            }
            7 => {
                assert_eq!(request.body, json!({"promptId":"idea-wizard"}));
                (409, json!({"code":"already_saved"}))
            }
            8 => {
                assert_eq!(request.method, "DELETE");
                assert_eq!(request.body, json!({"promptId":"idea-wizard"}));
                (200, json!({"deleted":true,"promptId":"idea-wizard"}))
            }
            9 => {
                assert_eq!(request.method, "DELETE");
                assert_eq!(request.body, json!({"promptId":"removed-source"}));
                (
                    404,
                    json!({"ok":false,"error":{"code":"NOT_FOUND","message":"Saved prompt not found"}}),
                )
            }
            _ => unreachable!(),
        }
    });
    let synced = run(dir.path(), &base, &["sync"], true);
    let original_time = synced["lastSync"].clone();
    let local = dir.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    fs::write(
        local.join("idea-wizard.md"),
        "Unrelated local override must not become a bookmark.",
    )
    .unwrap();
    let saved = run(
        dir.path(),
        &base,
        &[
            "save",
            "idea-wizard",
            "--labels",
            "work, review",
            "--rating",
            "4.5",
        ],
        true,
    );
    assert_eq!(saved["saved"], true);
    assert_eq!(saved["offline_cached"], true);
    assert_eq!(
        saved["bookmark"],
        json!({"tags":["work","review"],"personalRating":4.5})
    );
    let listed = run(dir.path(), &base, &["list", "--saved", "--offline"], true);
    assert_eq!(listed["prompts"][0]["bookmark"], saved["bookmark"]);
    let public = record(dir.path(), "idea-wizard");
    assert_eq!(public["public"], true);
    assert!(
        public["prompt"]["content"]
            .as_str()
            .unwrap()
            .contains("scrutiny")
    );
    assert!(
        !public["prompt"]["content"]
            .as_str()
            .unwrap()
            .contains("Unrelated local override")
    );

    assert_eq!(
        run(dir.path(), &base, &["save", &OWNED.to_uppercase()], true)["offline_cached"],
        true
    );
    let both = record(dir.path(), OWNED);
    assert_eq!(both["sources"], json!(["mine", "pack", "saved"]));
    assert_eq!(both["bookmark"]["tags"], json!(["personal"]));
    assert_eq!(both["prompt"]["tags"], json!(["authored"]));
    assert_eq!(both["prompt"]["variables"][0]["required"], true);
    assert_eq!(
        run(dir.path(), &base, &["unsave", OWNED], true)["offline_reconciled"],
        true
    );
    let remaining = record(dir.path(), OWNED);
    assert_eq!(remaining["sources"], json!(["mine", "pack"]));
    assert!(remaining.get("bookmark").is_none());
    assert!(remaining["prompt"]["saved_at"].is_null());
    assert_eq!(remaining["prompt"]["variables"][0]["required"], true);

    let updated = run(
        dir.path(),
        &base,
        &["save", "idea-wizard", "--clear-labels", "--rating", "none"],
        true,
    );
    assert_eq!(updated["already_saved"], true);
    assert_eq!(
        updated["bookmark"],
        json!({"tags":[],"personalRating":null})
    );
    let legacy = run(dir.path(), &base, &["save", "idea-wizard"], true);
    assert_eq!(legacy["already_saved"], true);
    assert!(legacy.get("saved_at").is_none());
    assert_eq!(
        record(dir.path(), "idea-wizard")["bookmark"],
        updated["bookmark"]
    );
    assert_eq!(
        run(dir.path(), &base, &["unsave", "idea-wizard"], true)["offline_reconciled"],
        true
    );
    assert_eq!(
        run(dir.path(), &base, &["unsave", "removed-source"], true)["already_absent"],
        true
    );
    let listener = worker.join().unwrap();
    assert_eq!(
        run(dir.path(), &base, &["list", "--saved", "--offline"], true)["count"],
        0
    );
    let status = run(dir.path(), &base, &["sync", "--status"], true);
    assert_eq!(status["promptCount"], 1);
    assert_eq!(status["lastSync"], original_time);
    no_requests(&listener);
}

#[test]
fn invalid_bookmark_arguments_fail_before_network_access() {
    let dir = tempdir().unwrap();
    credentials(dir.path(), "bookmark-token-a");
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}/api", listener.local_addr().unwrap());
    for options in [
        vec!["--labels", "a,b,c,d,e,f,g,h,i,j,k"],
        vec!["--labels", "work", "--clear-labels"],
        vec!["--rating", "4.25"],
        vec!["--rating", "NaN"],
        vec!["--rating", "6"],
        vec!["--rating", ""],
    ] {
        let mut args = vec!["save", "idea-wizard"];
        args.extend(options);
        assert_eq!(
            run(dir.path(), &base, &args, false)["code"],
            "invalid_bookmark"
        );
    }
    for action in ["save", "unsave"] {
        assert_eq!(
            run(dir.path(), &base, &[action, "../other"], false)["code"],
            "invalid_id"
        );
    }
    no_requests(&listener);
}

#[test]
fn a_confirmed_save_without_a_full_snapshot_does_not_invent_offline_completeness() {
    let dir = tempdir().unwrap();
    credentials(dir.path(), "bookmark-token-a");
    let (base, worker) = server(2, |n, request| {
        assert_eq!(request.path, "/api/cli/saved");
        if n == 0 {
            assert_eq!(request.method, "POST");
            assert_eq!(request.body["personalRating"].as_f64(), Some(4.0));
            (201, receipt("idea-wizard", json!([]), json!(4)))
        } else {
            assert_eq!(request.method, "DELETE");
            assert_eq!(request.body["promptId"], OWNED);
            (
                404,
                json!({"ok":false,"error":{"code":"NOT_FOUND","message":"Saved prompt not found"}}),
            )
        }
    });
    let saved = run(
        dir.path(),
        &base,
        &["save", "idea-wizard", "--rating", "4"],
        true,
    );
    assert_eq!(saved["saved"], true);
    assert_eq!(saved["offline_cached"], false);
    assert!(saved["warning"].as_str().unwrap().contains("sync"));
    assert_eq!(
        run(dir.path(), &base, &["sync", "--status"], true)["synced"],
        false
    );
    assert_eq!(
        run(dir.path(), &base, &["list", "--saved", "--offline"], false)["code"],
        "offline_scope_unavailable"
    );
    let absent = run(dir.path(), &base, &["unsave", OWNED], true);
    assert_eq!(absent["already_absent"], true);
    assert_eq!(absent["offline_reconciled"], true);
    no_requests(&worker.join().unwrap());
}

#[test]
fn confirmed_server_success_survives_a_local_snapshot_write_failure() {
    let dir = tempdir().unwrap();
    credentials(dir.path(), "bookmark-token-a");
    let (base, worker) = server(3, |n, request| match n {
        0 => (200, page("prompts", vec![])),
        1 => (200, page("saved", vec![])),
        _ => {
            assert_eq!(request.method, "POST");
            assert_eq!(request.path, "/api/cli/saved");
            (201, receipt("idea-wizard", json!([]), Value::Null))
        }
    });
    run(dir.path(), &base, &["sync"], true);
    let before = snapshot(dir.path());
    Connection::open(database(dir.path()))
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER reject_snapshot_update BEFORE UPDATE ON account_snapshot
         BEGIN SELECT RAISE(ABORT, 'simulated local write failure'); END;",
        )
        .unwrap();
    let saved = run(dir.path(), &base, &["save", "idea-wizard"], true);
    assert_eq!(saved["saved"], true);
    assert_eq!(saved["offline_cached"], false);
    assert!(saved["warning"].as_str().unwrap().contains("sync"));
    assert_eq!(snapshot(dir.path()), before);
    no_requests(&worker.join().unwrap());
}

#[test]
fn inconsistent_receipts_and_rejected_mutations_leave_the_complete_snapshot_unchanged() {
    for (case, expected) in [
        ("wrong-id", "invalid_response"),
        ("wrong-labels", "invalid_response"),
        ("wrong-rating", "invalid_response"),
        ("missing-date", "invalid_response"),
        ("false-success", "invalid_response"),
        ("unknown-conflict", "save_failed"),
        ("legacy-with-metadata", "save_failed"),
        ("denied", "premium_required"),
        ("failed", "save_failed"),
        ("wrong-delete", "invalid_response"),
        ("false-delete", "invalid_response"),
        ("unrelated-404", "not_found"),
    ] {
        let dir = tempdir().unwrap();
        credentials(dir.path(), "bookmark-token-a");
        let delete = matches!(case, "wrong-delete" | "false-delete" | "unrelated-404");
        let (base, worker) = server(3, move |n, request| match n {
            0 => (200, page("prompts", vec![])),
            1 => (
                200,
                page(
                    "saved",
                    vec![
                        json!({"promptId":"idea-wizard","savedAt":"2026-12-01T00:00:00Z",
                "prompt":null,"tags":["before"],"personalRating":2}),
                    ],
                ),
            ),
            _ => {
                assert_eq!(request.method, if delete { "DELETE" } else { "POST" });
                assert_eq!(request.path, "/api/cli/saved");
                match case {
                    "wrong-id" => (201, receipt("other-id", json!(["work"]), json!(4))),
                    "wrong-labels" => (200, receipt("idea-wizard", json!(["other"]), json!(4))),
                    "wrong-rating" => (200, receipt("idea-wizard", json!(["work"]), json!(3.5))),
                    "missing-date" => (
                        201,
                        json!({"id":"row","promptId":"idea-wizard","tags":["work"],"personalRating":4}),
                    ),
                    "false-success" => (200, json!({"ok":false,"data":{"id":"row"}})),
                    "unknown-conflict" => (409, json!({"code":"conflict"})),
                    "legacy-with-metadata" => (409, json!({"code":"already_saved"})),
                    "denied" => (403, json!({"ok":false})),
                    "failed" => (503, json!({"ok":false})),
                    "wrong-delete" => (200, json!({"deleted":true,"promptId":"other-id"})),
                    "false-delete" => (200, json!({"deleted":false,"promptId":"idea-wizard"})),
                    _ => (
                        404,
                        json!({"ok":false,"error":{"code":"NOT_FOUND","message":"Collection not found"}}),
                    ),
                }
            }
        });
        run(dir.path(), &base, &["sync"], true);
        let before = snapshot(dir.path());
        let args = if delete {
            vec!["unsave", "idea-wizard"]
        } else {
            vec!["save", "idea-wizard", "--labels", "work", "--rating", "4"]
        };
        let output = run(dir.path(), &base, &args, false);
        assert_eq!(output["code"], expected, "{case}: {output}");
        assert_eq!(snapshot(dir.path()), before, "{case}");
        no_requests(&worker.join().unwrap());
    }
}

#[test]
fn bookmark_changes_lock_before_fetching_the_prompt_or_sending_mutations() {
    let dir = tempdir().unwrap();
    credentials(dir.path(), "bookmark-token-a");
    let (base, worker) = server(2, |n, _| {
        (200, page(if n == 0 { "prompts" } else { "saved" }, vec![]))
    });
    run(dir.path(), &base, &["sync"], true);
    let listener = worker.join().unwrap();
    let db = Connection::open(database(dir.path())).unwrap();
    db.execute_batch("BEGIN IMMEDIATE").unwrap();
    assert_eq!(
        run(dir.path(), &base, &["save", OWNED], false)["code"],
        "sync_busy"
    );
    db.execute_batch("ROLLBACK").unwrap();
    no_requests(&listener);
}

#[test]
fn a_guarded_token_refresh_retries_only_the_rejected_mutation_and_keeps_the_account_cache() {
    let dir = tempdir().unwrap();
    let path = credentials(dir.path(), "bookmark-token-a");
    let (base, worker) = server(5, |n, request| match n {
        0 => (200, page("prompts", vec![])),
        1 => (200, page("saved", vec![])),
        2 => {
            assert_eq!(request.path, "/api/cli/saved");
            assert_eq!(request.method, "POST");
            assert_eq!(request.bearer, "Bearer bookmark-token-a");
            (401, json!({"ok":false}))
        }
        3 => {
            assert_eq!(request.path, "/api/cli/token/refresh");
            assert_eq!(request.method, "POST");
            assert_eq!(request.body["refresh_token"], "bookmark-refresh-secret");
            (
                200,
                json!({"access_token":"bookmark-token-rotated","user_id":"account-a","email":"owner@example.org",
                "tier":"premium","expires_at":"2099-01-01T00:00:00Z"}),
            )
        }
        _ => {
            assert_eq!(request.path, "/api/cli/saved");
            assert_eq!(request.method, "POST");
            assert_eq!(request.bearer, "Bearer bookmark-token-rotated");
            (201, receipt("idea-wizard", json!([]), Value::Null))
        }
    });
    run(dir.path(), &base, &["sync"], true);
    assert_eq!(
        run(dir.path(), &base, &["save", "idea-wizard"], true)["offline_cached"],
        true
    );
    assert!(
        fs::read_to_string(path)
            .unwrap()
            .contains("bookmark-token-rotated")
    );
    let listener = worker.join().unwrap();
    assert_eq!(
        run(dir.path(), &base, &["list", "--saved", "--offline"], true)["count"],
        1
    );
    no_requests(&listener);
}

#[test]
fn an_independent_login_during_a_mutation_cannot_publish_or_change_the_snapshot() {
    for status in [201_u16, 401] {
        let dir = tempdir().unwrap();
        let path = credentials(dir.path(), "bookmark-token-a");
        let root = dir.path().to_owned();
        let (base, worker) = server(3, move |n, request| match n {
            0 => (200, page("prompts", vec![])),
            1 => (200, page("saved", vec![])),
            _ => {
                assert_eq!(request.method, "POST");
                assert_eq!(request.path, "/api/cli/saved");
                assert_eq!(request.bearer, "Bearer bookmark-token-a");
                credentials(&root, "bookmark-token-other-login");
                let body = if status == 201 {
                    receipt("idea-wizard", json!([]), Value::Null)
                } else {
                    json!({"ok":false,"error":{"message":"Session expired"}})
                };
                (status, body)
            }
        });
        run(dir.path(), &base, &["sync"], true);
        let before = snapshot(dir.path());
        let output = run(dir.path(), &base, &["save", "idea-wizard"], false);
        assert_eq!(output["code"], "session_changed", "{status}: {output}");
        assert!(output.get("saved").is_none());
        assert_eq!(snapshot(dir.path()), before);
        let stored: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(stored["access_token"], "bookmark-token-other-login");
        // The listener stays open: any refresh or replay would be observable.
        no_requests(&worker.join().unwrap());
    }
}
