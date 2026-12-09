//! Exercise native account discovery at its actual CLI and HTTP boundaries.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::Command;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;

fn account_prompt(id: &str, sources: &[&str]) -> Value {
    json!({"id":id,"title":format!("Title {id}"),"content":"Private body",
        "tags":["review"],"category":"testing","source":sources.first(),"sources":sources,
        "metadata":{"featured":true},"saved_at":"2026-01-01T00:00:00Z"})
}
fn bookmark(id: &str, prompt: Value) -> Value {
    json!({"promptId":id,"savedAt":"2026-01-01T00:00:00Z","prompt":prompt})
}
fn page(kind: &str, number: usize, total: usize, rows: Vec<Value>) -> Value {
    json!({"ok":true,"data":{kind:rows, "pagination":{
        "page":number,"limit":2,"total":total,"hasMore":number*2 < total}}})
}
fn list(root: &Path, url: &str, args: &[&str], token: Option<&str>) -> (bool, Value) {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_jfp"));
    cmd.env("JFP_HOME", root)
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_TOKEN")
        .env("JFP_PREMIUM_API_URL", url)
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env("NO_PROXY", "127.0.0.1,localhost");
    if let Some(token) = token {
        cmd.env("JFP_TOKEN", token);
    }
    let out = cmd.args(["list", "--json"]).args(args).output().unwrap();
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(
        !stdout.contains("secret-access")
            && !String::from_utf8_lossy(&out.stderr).contains("secret-access")
    );
    (out.status.success(), serde_json::from_str(&stdout).unwrap())
}

type Reply = (u16, Value);
fn server(
    count: usize,
    handler: impl Fn(usize, &str) -> Reply + Send + 'static,
) -> (String, thread::JoinHandle<()>) {
    http_server(count, move |n, method, path, auth, _| {
        assert_eq!(method, "GET");
        assert_eq!(auth, Some("Bearer secret-access"));
        handler(n, path)
    })
}

fn http_server(
    count: usize,
    handler: impl Fn(usize, &str, &str, Option<&str>, Value) -> Reply + Send + 'static,
) -> (String, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/api", listener.local_addr().unwrap());
    listener.set_nonblocking(true).unwrap();
    let worker = thread::spawn(move || {
        for n in 0..count {
            let end = Instant::now() + Duration::from_secs(4);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < end =>
                    {
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(e) => panic!("Missing library request {n}: {e}"),
                }
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let lines = reader
                .by_ref()
                .lines()
                .map_while(Result::ok)
                .take_while(|line| !line.is_empty())
                .collect::<Vec<_>>();
            let header = |name: &str| {
                lines
                    .iter()
                    .skip(1)
                    .filter_map(|line| line.split_once(':'))
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, val)| val.trim())
            };
            let size = header("content-length")
                .map(|s| s.parse().unwrap())
                .unwrap_or(0usize);
            assert!(size <= 65536);
            let mut body = vec![0; size];
            reader.read_exact(&mut body).unwrap();
            let mut first = lines[0].split_whitespace();
            let (status, value) = handler(
                n,
                first.next().unwrap(),
                first.next().unwrap(),
                header("authorization"),
                if size == 0 {
                    Value::Null
                } else {
                    serde_json::from_slice(&body).unwrap()
                },
            );
            let location = value
                .get("location")
                .and_then(Value::as_str)
                .map(|url| format!("Location: {url}\r\n"))
                .unwrap_or_default();
            let body = value.to_string();
            write!(
                stream,
                "HTTP/1.1 {status} Status\r\n{location}Connection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    (url, worker)
}

#[test]
fn redirected_or_unresolvable_bookmarks_never_return_a_partial_private_library() {
    let dir = tempdir().unwrap();
    let sink = TcpListener::bind("127.0.0.1:0").unwrap();
    sink.set_nonblocking(true).unwrap();
    let other_url = format!("http://{}/redirected", sink.local_addr().unwrap());
    for case in ["redirect", "unknown", "mismatch", "duplicate"] {
        let target = other_url.clone();
        let (url, worker) = server(1, move |_, _| {
            let rows = match case {
                "redirect" => return (302, json!({"location":target})),
                "unknown" => vec![bookmark("unknown-public-id", Value::Null)],
                "mismatch" => vec![bookmark("first", account_prompt("other", &["saved"]))],
                _ => vec![
                    bookmark("idea-wizard", Value::Null),
                    bookmark("idea-wizard", Value::Null),
                ],
            };
            (200, page("saved", 1, rows.len(), rows))
        });
        let (ok, data) = list(dir.path(), &url, &["--saved"], Some("secret-access"));
        worker.join().unwrap();
        assert!(!ok);
        assert!(data.get("prompts").is_none());
        assert_eq!(
            data["code"],
            match case {
                "redirect" => "api_error",
                "unknown" => "registry_error",
                _ => "invalid_response",
            }
        );
    }
    assert_eq!(
        sink.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn owned_saved_and_combined_lists_read_distinct_feeds_and_resolve_public_bookmarks() {
    let dir = tempdir().unwrap();
    for (args, expected) in [
        (vec!["--mine"], vec!["owned", "both"]),
        (vec!["--saved"], vec!["both", "idea-wizard"]),
        (
            vec!["--mine", "--saved"],
            vec!["owned", "both", "idea-wizard"],
        ),
        (
            vec![
                "--mine",
                "--saved",
                "--tag",
                "absent,review",
                "--category",
                "testing",
                "--featured",
                "--limit",
                "1",
            ],
            vec!["owned"],
        ),
    ] {
        let mut feed = Vec::new();
        if args.contains(&"--mine") {
            feed.extend(["prompts", "prompts"]);
        }
        if args.contains(&"--saved") {
            feed.extend(["saved", "saved"]);
        }
        let (url, worker) = server(feed.len(), move |n, path| {
            let kind = feed[n];
            let number = if n > 0 && feed[n - 1] == kind { 2 } else { 1 };
            assert_eq!(path, format!("/api/cli/{kind}?page={number}&limit=100"));
            let rows = match (kind, number) {
                ("prompts", 1) => vec![
                    account_prompt("owned", &["mine"]),
                    account_prompt("removed", &["saved"]),
                ],
                ("prompts", 2) => vec![
                    account_prompt("both", &["mine", "saved"]),
                    account_prompt("pack-only", &["pack"]),
                ],
                ("saved", 1) => vec![],
                _ => {
                    let mut detail = account_prompt("both", &["saved"]);
                    detail["title"] = json!("Hydrated bookmark");
                    vec![
                        bookmark("both", detail),
                        bookmark("idea-wizard", Value::Null),
                    ]
                }
            };
            (200, page(kind, number, 4, rows))
        });
        let (ok, data) = list(dir.path(), &url, &args, Some("secret-access"));
        worker.join().unwrap();
        assert!(ok, "{data}");
        assert_eq!(data["count"], expected.len());
        let rows = data["prompts"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .map(|r| r["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            expected
        );
        if args.contains(&"--saved") {
            if let Some(row) = rows.iter().find(|r| r["id"] == "both") {
                assert_eq!(row["title"], "Hydrated bookmark");
                assert_eq!(
                    row["sources"],
                    if args.contains(&"--mine") {
                        json!(["mine", "saved"])
                    } else {
                        json!(["saved"])
                    }
                );
            }
        }
    }
    let (ok, public) = list(dir.path(), "http://127.0.0.1:1/api", &[], None);
    assert!(ok);
    assert!(
        public["prompts"]
            .as_array()
            .unwrap()
            .iter()
            .all(|r| r["id"] != "owned")
    );
}

#[test]
fn later_page_failures_even_with_a_limit_return_only_an_error() {
    let dir = tempdir().unwrap();
    for case in [
        "counts",
        "duplicate",
        "missing-membership",
        "empty-body",
        "not-authorized",
        "revoked",
        "broken-envelope",
    ] {
        let (url, worker) = server(2, move |i, _| {
            if i == 0 {
                return (
                    200,
                    page(
                        "prompts",
                        1,
                        3,
                        vec![
                            account_prompt("first", &["mine"]),
                            account_prompt("other", &["mine"]),
                        ],
                    ),
                );
            }
            match case {
                "not-authorized" => (403, json!({})),
                "revoked" => (401, json!({})),
                "counts" => (
                    200,
                    page("prompts", 2, 4, vec![account_prompt("later", &["mine"])]),
                ),
                "duplicate" => (
                    200,
                    page("prompts", 2, 3, vec![account_prompt("first", &["mine"])]),
                ),
                "missing-membership" => (
                    200,
                    page("prompts", 2, 3, vec![account_prompt("later", &[])]),
                ),
                "broken-envelope" => (200, json!({"ok":true,"data":42})),
                _ => {
                    let mut p = account_prompt("later", &["mine"]);
                    p["content"] = json!(" ");
                    (200, page("prompts", 2, 3, vec![p]))
                }
            }
        });
        let (ok, v) = list(
            dir.path(),
            &url,
            &["--mine", "--limit", "1"],
            Some("secret-access"),
        );
        worker.join().unwrap();
        assert!(!ok, "{case}");
        assert!(v.get("prompts").is_none());
        assert_eq!(
            v["code"],
            match case {
                "not-authorized" => "premium_required",
                "revoked" => "not_authenticated",
                _ => "invalid_response",
            }
        );
    }
}

#[test]
fn signout_during_account_read_drops_results_and_expired_or_missing_sessions_do_not_fetch() {
    let dir = tempdir().unwrap();
    let config = dir.path().join(".config/jfp");
    fs::create_dir_all(&config).unwrap();
    let file = config.join("credentials.json");
    let mut credentials = json!({"access_token":"secret-access","email":"test@example.org","user_id":"one","tier":"premium","expires_at":"2099-01-01T00:00:00Z"});
    fs::write(&file, credentials.to_string()).unwrap();
    let detached = file.clone();
    let (url, worker) = server(1, move |_, _| {
        fs::rename(&detached, detached.with_extension("logged-out")).unwrap();
        (
            200,
            page(
                "prompts",
                1,
                1,
                vec![account_prompt("old-account", &["mine"])],
            ),
        )
    });
    let (ok, v) = list(dir.path(), &url, &["--mine"], None);
    worker.join().unwrap();
    assert!(!ok);
    assert_eq!(v["code"], "session_changed");
    assert!(v.get("prompts").is_none());
    let (ok, v) = list(dir.path(), &url, &["--saved"], None);
    assert!(!ok);
    assert_eq!(v["code"], "not_authenticated");
    credentials["expires_at"] = json!("2000-01-01T00:00:00Z");
    fs::write(file, credentials.to_string()).unwrap();
    let (ok, v) = list(dir.path(), &url, &["--saved"], None);
    assert!(!ok);
    assert_eq!(v["code"], "session_expired");
}

fn write_session(root: &Path, expires_at: &str) -> std::path::PathBuf {
    let file = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(
        &file,
        json!({
            "access_token": "old-access", "refresh_token": "old-refresh", "user_id":"one",
            "tier":"premium", "email":"one@example.org", "expires_at":expires_at
        })
        .to_string(),
    )
    .unwrap();
    file
}

fn rotated() -> Value {
    json!({"access_token":"new-access","refresh_token":"new-refresh","user_id":"one",
           "tier":"premium","email":"one@example.org","expires_at":"2099-01-01T00:00:00Z"})
}

#[test]
fn expired_or_server_rejected_accounts_rotate_once_and_retry_the_read() {
    for expired in [true, false] {
        let dir = tempdir().unwrap();
        let file = write_session(
            dir.path(),
            if expired {
                "2000-01-01T00:00:00Z"
            } else {
                "2099-01-01T00:00:00Z"
            },
        );
        let (url, worker) = http_server(
            if expired { 2 } else { 3 },
            move |n, method, path, bearer, body| {
                if !expired && n == 0 {
                    assert_eq!(bearer, Some("Bearer old-access"));
                    return (401, json!({}));
                }
                if method == "POST" {
                    assert_eq!(path, "/api/cli/token/refresh");
                    assert_eq!(bearer, None);
                    assert_eq!(
                        body,
                        json!({"refresh_token":"old-refresh","client_id":"jfp-cli"})
                    );
                    return (200, rotated());
                }
                assert!(path.starts_with("/api/cli/prompts?"));
                assert_eq!(bearer, Some("Bearer new-access"));
                (
                    200,
                    page("prompts", 1, 1, vec![account_prompt("new-item", &["mine"])]),
                )
            },
        );
        let (ok, data) = list(dir.path(), &url, &["--mine"], None);
        worker.join().unwrap();
        assert!(ok, "{data}");
        assert_eq!(data["prompts"][0]["id"], "new-item");
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(file).unwrap()).unwrap(),
            rotated()
        );
    }
}

#[test]
fn simultaneous_processes_share_one_rotation_and_preserve_an_omitted_refresh_token() {
    let dir = tempdir().unwrap();
    let file = write_session(dir.path(), "2000-01-01T00:00:00Z");
    let (url, worker) = http_server(3, |n, method, _, bearer, _| {
        if n == 0 {
            assert_eq!(method, "POST");
            thread::sleep(Duration::from_millis(150));
            let mut response = rotated();
            response.as_object_mut().unwrap().remove("refresh_token");
            return (200, response);
        }
        assert_eq!(method, "GET");
        assert_eq!(bearer, Some("Bearer new-access"));
        (200, page("prompts", 1, 0, vec![]))
    });
    thread::scope(|s| {
        let other = s.spawn(|| list(dir.path(), &url, &["--mine"], None));
        assert!(list(dir.path(), &url, &["--mine"], None).0);
        assert!(other.join().unwrap().0);
    });
    worker.join().unwrap();
    let saved: Value = serde_json::from_slice(&fs::read(file).unwrap()).unwrap();
    assert_eq!(saved["refresh_token"], "old-refresh");
}

#[test]
fn temporary_proactive_refresh_failure_uses_only_still_valid_access() {
    for expired in [false, true] {
        let dir = tempdir().unwrap();
        let expiry = chrono::Utc::now() + chrono::Duration::seconds(if expired { -30 } else { 90 });
        let file = write_session(dir.path(), &expiry.to_rfc3339());
        let before = fs::read(&file).unwrap();
        let (url, worker) = http_server(if expired { 1 } else { 2 }, |n, method, _, bearer, _| {
            if n == 0 {
                assert_eq!(method, "POST");
                return (503, json!({}));
            }
            assert_eq!(bearer, Some("Bearer old-access"));
            (200, page("prompts", 1, 0, vec![]))
        });
        let (ok, data) = list(dir.path(), &url, &["--mine"], None);
        worker.join().unwrap();
        assert_eq!(ok, !expired, "{data}");
        if expired {
            assert_eq!(data["code"], "refresh_unavailable");
        }
        assert_eq!(fs::read(file).unwrap(), before);
    }
}

#[test]
fn revoked_invalid_and_superseded_refresh_responses_never_publish_a_session() {
    for (mode, code) in [
        ("revoked", "session_expired"),
        ("foreign", "invalid_response"),
        ("expired", "invalid_response"),
        ("logout", "session_changed"),
    ] {
        let dir = tempdir().unwrap();
        let file = write_session(dir.path(), "2000-01-01T00:00:00Z");
        let before = fs::read(&file).unwrap();
        let session = file.clone();
        let (url, worker) = http_server(1, move |_, method, _, _, _| {
            assert_eq!(method, "POST");
            let mut response = rotated();
            match mode {
                "revoked" => return (400, json!({"error":"invalid_grant"})),
                "foreign" => response["user_id"] = json!("another"),
                "expired" => response["expires_at"] = json!("2000-01-01T00:00:00Z"),
                "logout" => fs::rename(&session, session.with_extension("detached")).unwrap(),
                _ => unreachable!(),
            };
            (200, response)
        });
        let (ok, data) = list(dir.path(), &url, &["--mine"], None);
        worker.join().unwrap();
        assert!(!ok);
        assert_eq!(data["code"], code);
        if mode == "logout" {
            assert!(!file.exists());
        } else {
            assert_eq!(fs::read(file).unwrap(), before);
        }
    }
}

const DETAIL_ID: &str = "abcdef00-1234-5678-9012-abcdef123456";

fn detail_row(source: &str) -> Value {
    json!({"ok":true, "data":{
        "source":source, "id":DETAIL_ID, "title":"Account review",
        "description":"Review a project", "content":"Private review of {{PROJECT}}.",
        "createdAt":"2026-03-01T10:00:00Z", "updatedAt":"2026-04-01T10:00:00Z",
        "userId":null, "visibility":null, "categoryId":null, "isSaved":true
    }})
}

fn detail_command(root: &Path, url: &str, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .env("JFP_HOME", root)
        .current_dir(root)
        .env("JFP_PREMIUM_API_URL", url)
        .env("JFP_TOKEN", "secret-access")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .args(args);
    command
}

#[test]
fn account_prompts_open_and_render_without_copying_private_content_into_the_catalog() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(3, |n, path| {
        let source = if n == 1 { "premium" } else { "user" };
        assert_eq!(
            path,
            format!("/api/cli/prompts/{DETAIL_ID}?source={source}")
        );
        (200, detail_row(source))
    });
    let detail = detail_command(
        dir.path(),
        &url,
        &["show", &DETAIL_ID.to_uppercase(), "--json"],
    )
    .output()
    .unwrap();
    assert!(
        detail.status.success(),
        "{}",
        String::from_utf8_lossy(&detail.stdout)
    );
    let detail: Value = serde_json::from_slice(&detail.stdout).unwrap();
    assert_eq!(detail["id"], DETAIL_ID);
    assert_eq!(detail["source"], "user");
    assert_eq!(detail["variables"][0]["name"], "PROJECT");
    assert_eq!(detail["updatedAt"], "2026-04-01T10:00:00Z");

    let raw = detail_command(
        dir.path(),
        &url,
        &["show", DETAIL_ID, "--prompt-source", "premium", "--raw"],
    )
    .output()
    .unwrap();
    assert!(raw.status.success());
    assert_eq!(raw.stdout, b"Private review of {{PROJECT}}.");
    let rendered = detail_command(
        dir.path(),
        &url,
        &[
            "render",
            DETAIL_ID,
            "--prompt-source=user",
            "--PROJECT=billing",
            "--json",
        ],
    )
    .output()
    .unwrap();
    assert!(rendered.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&rendered.stdout).unwrap()["rendered"],
        "Private review of billing."
    );
    worker.join().unwrap();

    let local = detail_command(
        dir.path(),
        &url,
        &["show", DETAIL_ID, "--prompt-source", "local"],
    )
    .output()
    .unwrap();
    assert!(!local.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&local.stdout).unwrap(),
        json!({"error":"not_found"})
    );
    let no_auth = detail_command(dir.path(), &url, &["show", DETAIL_ID])
        .env_remove("JFP_TOKEN")
        .output()
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&no_auth.stdout).unwrap(),
        json!({"error":"not_found"})
    );
    let public = detail_command(dir.path(), &url, &["show", "idea-wizard", "--raw"])
        .output()
        .unwrap();
    assert!(public.status.success());
    let file = dir.path().join("public.jsonl");
    let backup = detail_command(dir.path(), &url, &["export-jsonl", file.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(backup.status.success());
    let backup = fs::read_to_string(file).unwrap();
    assert!(backup.contains("idea-wizard"));
    assert!(!backup.contains(DETAIL_ID) && !backup.contains("Private review"));
}

#[test]
fn account_detail_rejects_wrong_ids_sources_and_incomplete_documents() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(5, |n, path| {
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=premium"));
        let mut payload = detail_row("premium");
        match n {
            0 => payload["data"]["id"] = json!("other"),
            1 => payload["data"]["source"] = json!("user"),
            2 => payload["data"]["content"] = json!("  "),
            3 => return (404, json!({"ok":false})),
            _ => return (403, json!({"ok":false})),
        }
        (200, payload)
    });
    for code in [
        "invalid_response",
        "invalid_response",
        "prompt_content_missing",
        "not_found",
        "premium_required",
    ] {
        let out = detail_command(
            dir.path(),
            &url,
            &["show", DETAIL_ID, "--prompt-source=premium", "--raw"],
        )
        .output()
        .unwrap();
        assert!(!out.status.success());
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap()["error"],
            code
        );
        assert!(!String::from_utf8_lossy(&out.stdout).contains("Private review"));
    }
    worker.join().unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn copy_compiles_the_requested_account_document_and_writes_the_clipboard() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempdir().unwrap();
    let bin = dir.path().join("bin");
    fs::create_dir(&bin).unwrap();
    let clipboard = dir.path().join("clipboard");
    let clip = bin.join("xclip");
    fs::write(&clip, "#!/bin/sh\ncat > \"$JFP_TEST_CLIPBOARD\"\n").unwrap();
    fs::set_permissions(&clip, fs::Permissions::from_mode(0o755)).unwrap();
    let (url, worker) = server(1, |_, path| {
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=premium"));
        (200, detail_row("premium"))
    });
    let path = std::env::join_paths(
        std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let out = detail_command(
        dir.path(),
        &url,
        &[
            "copy",
            DETAIL_ID,
            "--prompt-source=premium",
            "--PROJECT={{literal}}",
            "--json",
        ],
    )
    .env("PATH", path)
    .env("JFP_TEST_CLIPBOARD", &clipboard)
    .output()
    .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["copied"],
        true
    );
    assert_eq!(
        fs::read_to_string(clipboard).unwrap(),
        "Private review of {{literal}}."
    );
    worker.join().unwrap();
}
