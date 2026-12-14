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
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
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

#[test]
fn default_account_lookup_follows_a_user_miss_to_a_premium_document_only() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(3, |n, path| {
        let source = if n == 1 { "premium" } else { "user" };
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source={source}"));
        if source == "user" {
            (404, json!({"ok":false}))
        } else {
            (200, detail_row(source))
        }
    });
    let found = detail_command(dir.path(), &url, &["show", DETAIL_ID, "--json"])
        .output().unwrap();
    assert!(found.status.success(), "{}", String::from_utf8_lossy(&found.stdout));
    let found: Value = serde_json::from_slice(&found.stdout).unwrap();
    assert_eq!(found["source"], "premium");
    assert_eq!(found["content"], "Private review of {{PROJECT}}.");

    let strict = detail_command(dir.path(), &url,
        &["show", DETAIL_ID, "--prompt-source=user", "--json"])
        .output().unwrap();
    assert!(!strict.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&strict.stdout).unwrap()["error"], "not_found");
    worker.join().unwrap();
}

#[test]
fn account_export_preserves_templates_and_attribution_across_stdout_files_and_skills() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(3, |_, path| {
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=premium"));
        (200, detail_row("premium"))
    });
    let output = detail_command(dir.path(), &url,
        &["export", &DETAIL_ID.to_uppercase(), "--prompt-source=premium", "--stdout", "--json"])
        .output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
    let output: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(output["count"], 1);
    assert_eq!(output["exported"][0]["id"], DETAIL_ID);
    let markdown = output["exported"][0]["content"].as_str().unwrap();
    assert!(markdown.contains("Private review of {{PROJECT}}."));
    assert!(markdown.contains("## Variables"));
    assert!(markdown.contains("(https://pro.jeffreysprompts.com)"));
    assert!(!markdown.contains(&format!("/prompts/{DETAIL_ID}")));

    let output = detail_command(dir.path(), &url,
        &["export", DETAIL_ID, "--prompt-source=premium", "--output-dir", "exports", "--json"])
        .output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
    assert_eq!(fs::read_to_string(dir.path().join(format!("exports/{DETAIL_ID}.md"))).unwrap(), markdown);
    let skill = detail_command(dir.path(), &url,
        &["export", DETAIL_ID, "--prompt-source=premium", "--format=skill", "--stdout"])
        .output().unwrap();
    assert!(skill.status.success(), "stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&skill.stdout), String::from_utf8_lossy(&skill.stderr));
    let skill = String::from_utf8(skill.stdout).unwrap();
    let yaml = skill.strip_prefix("---\n").unwrap().split_once("\n---\n").unwrap().0;
    let metadata: Value = serde_yaml_ng::from_str(yaml).unwrap();
    assert_eq!(metadata["source"], "https://pro.jeffreysprompts.com");
    assert!(skill.contains("Private review of {{PROJECT}}."));
    worker.join().unwrap();

    // Explicit account exports have no reason to create or modify the public DB.
    assert!(!dir.path().join(".cache/jfp/jfp.db").exists());
    // Recovery exports require an existing database. Initialize the public
    // catalog independently, then verify that its backup has no account data.
    let catalog = detail_command(dir.path(), &url,
        &["show", "idea-wizard", "--prompt-source=registry", "--json"])
        .output().unwrap();
    assert!(catalog.status.success(), "{}", String::from_utf8_lossy(&catalog.stdout));
    let backup = dir.path().join("catalog.jsonl");
    let output = detail_command(dir.path(), &url, &["export-jsonl", backup.to_str().unwrap()])
        .output().unwrap();
    assert!(output.status.success());
    let backup = fs::read_to_string(backup).unwrap();
    assert!(backup.contains("idea-wizard"));
    assert!(!backup.contains("Private review") && !backup.contains(DETAIL_ID));
}

#[test]
fn mixed_catalog_and_account_exports_prepare_one_complete_named_bundle() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("inputs.json"), json!({
        "variables":{"PROJECT":"billing"},
        "steps":{DETAIL_ID:{"context":"Earlier findings."}}
    }).to_string()).unwrap();
    let (url, worker) = server(2, |n, path| {
        let source = if n == 0 { "user" } else { "premium" };
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source={source}"));
        if n == 0 { (404, json!({"ok":false})) } else { (200, detail_row(source)) }
    });
    let output = detail_command(dir.path(), &url, &[
        "export", "idea-wizard", DETAIL_ID, DETAIL_ID, "--bundle", "review-session",
        "--inputs", "inputs.json", "--stdout", "--json",
    ]).output().unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stdout));
    let output: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(output["count"], 1);
    assert_eq!(output["exported"][0]["id"], "review-session");
    let markdown = output["exported"][0]["content"].as_str().unwrap();
    assert!(markdown.contains("A collection of 2 prompts"));
    assert_eq!(markdown.matches("Private review of billing.").count(), 1);
    assert!(markdown.contains("Earlier findings."));
    assert!(!markdown.contains("Private review of {{PROJECT}}."));
    assert!(markdown.find("# The Idea Wizard").unwrap() < markdown.find("# Account review").unwrap());
    assert!(markdown.contains("https://jeffreysprompts.com/prompts/idea-wizard"));
    assert!(markdown.contains("(https://pro.jeffreysprompts.com)"));
    worker.join().unwrap();
}

#[test]
fn failed_account_export_preflight_publishes_neither_partial_documents_nor_directories() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(2, |n, path| {
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=user"));
        if n == 0 { (200, detail_row("user")) } else { (403, json!({"ok":false})) }
    });
    let incomplete = detail_command(dir.path(), &url, &[
        "export", "idea-wizard", DETAIL_ID, "does-not-exist", "--output-dir", "unpublished", "--json",
    ]).output().unwrap();
    assert!(!incomplete.status.success());
    let incomplete: Value = serde_json::from_slice(&incomplete.stdout).unwrap();
    assert_eq!(incomplete["error"], "not_found");
    assert_eq!(incomplete["id"], "does-not-exist");
    assert!(!dir.path().join("unpublished").exists());

    let forbidden = detail_command(dir.path(), &url,
        &["export", "idea-wizard", DETAIL_ID, "--stdout", "--json"])
        .output().unwrap();
    assert!(!forbidden.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&forbidden.stdout).unwrap()["error"], "premium_required");
    assert!(!String::from_utf8_lossy(&forbidden.stdout).contains("Private review"));
    worker.join().unwrap();
}

#[test]
fn account_export_keeps_existing_files_when_inputs_are_invalid_or_session_changes() {
    let dir = tempdir().unwrap();
    let destination = dir.path().join(format!("{DETAIL_ID}.md"));
    fs::write(&destination, "Existing document").unwrap();
    // Inferred Markdown variables are optional. Malformed input is an actual
    // preparation failure and must not replace an existing exported document.
    fs::write(dir.path().join("inputs.json"), "{").unwrap();
    let session = write_session(dir.path(), "2099-01-01T00:00:00Z");
    let (url, worker) = http_server(2, move |n, method, path, _, _| {
        assert_eq!(method, "GET");
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=user"));
        if n == 1 { fs::rename(&session, session.with_extension("detached")).unwrap(); }
        (200, detail_row("user"))
    });
    let missing = detail_command(dir.path(), &url, &[
        "export", DETAIL_ID, "--prompt-source=user", "--inputs", "inputs.json", "--json",
    ]).output().unwrap();
    assert!(!missing.status.success());
    assert_eq!(fs::read_to_string(&destination).unwrap(), "Existing document");
    assert!(!String::from_utf8_lossy(&missing.stdout).contains("Private review"));

    let changed = detail_command(dir.path(), &url,
        &["export", DETAIL_ID, "--prompt-source=user", "--json"])
        .env_remove("JFP_TOKEN").output().unwrap();
    assert!(!changed.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&changed.stdout).unwrap()["error"], "session_changed");
    assert_eq!(fs::read_to_string(destination).unwrap(), "Existing document");
    worker.join().unwrap();
}

#[test]
fn account_export_requires_explicit_ids_without_contacting_the_service() {
    let dir = tempdir().unwrap();
    for args in [
        vec!["export", "--all", "--prompt-source=user", "--json"],
        vec!["export", "all", "--prompt-source=premium", "--json"],
        vec!["export", "--bundle=getting-started", "--prompt-source=user", "--json"],
        vec!["export", "--workflow=code-review", "--prompt-source=premium", "--json"],
    ] {
        let output = detail_command(dir.path(), "http://127.0.0.1:1/api", &args).output().unwrap();
        assert!(!output.status.success());
        assert_eq!(serde_json::from_slice::<Value>(&output.stdout).unwrap()["error"], "invalid_selection");
    }
}

#[test]
fn ambiguous_local_and_cloud_ids_require_an_explicit_export_source() {
    let dir = tempdir().unwrap();
    let local = dir.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    fs::write(local.join(format!("{DETAIL_ID}.md")), "---\ntitle: Local review\n---\nLocal review instructions.\n").unwrap();
    let (url, worker) = server(2, |_, path| {
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=user"));
        (200, detail_row("user"))
    });
    let upper = DETAIL_ID.to_uppercase();
    let ambiguous = detail_command(dir.path(), &url, &[
        "export", DETAIL_ID, &upper, "--output-dir", "unpublished", "--json",
    ]).output().unwrap();
    assert!(!ambiguous.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&ambiguous.stdout).unwrap()["error"], "ambiguous_selection");
    assert!(!dir.path().join("unpublished").exists());

    let selected = detail_command(dir.path(), &url, &[
        "export", DETAIL_ID, "--prompt-source=user", "--stdout", "--json",
    ]).output().unwrap();
    assert!(selected.status.success(), "{}", String::from_utf8_lossy(&selected.stdout));
    let selected: Value = serde_json::from_slice(&selected.stdout).unwrap();
    let document = selected["exported"][0]["content"].as_str().unwrap();
    assert!(document.contains("Private review of {{PROJECT}}."));
    assert!(!document.contains("Local review instructions."));
    worker.join().unwrap();
}

#[test]
fn account_export_shares_its_own_token_rotation_across_every_selected_document() {
    const SECOND_ID: &str = "bbbbbb00-1234-5678-9012-abcdef123456";
    let dir = tempdir().unwrap();
    let credentials = write_session(dir.path(), "2099-01-01T00:00:00Z");
    let (url, worker) = http_server(4, |n, method, path, bearer, body| {
        if n == 2 {
            assert_eq!(method, "POST");
            assert_eq!(path, "/api/cli/token/refresh");
            assert_eq!(bearer, None);
            assert_eq!(body, json!({"refresh_token":"old-refresh","client_id":"jfp-cli"}));
            return (200, rotated());
        }
        assert_eq!(method, "GET");
        assert_eq!(bearer, Some(if n == 3 { "Bearer new-access" } else { "Bearer old-access" }));
        let id = if n == 0 { DETAIL_ID } else { SECOND_ID };
        assert_eq!(path, format!("/api/cli/prompts/{id}?source=user"));
        if n == 1 {
            return (401, json!({}));
        }
        let mut document = detail_row("user");
        document["data"]["id"] = json!(id);
        if n == 3 {
            document["data"]["title"] = json!("Second account document");
            document["data"]["content"] = json!("The second private document.");
        }
        (200, document)
    });
    let result = detail_command(dir.path(), &url, &[
        "export", DETAIL_ID, SECOND_ID, "--prompt-source=user", "--stdout", "--json",
    ]).env_remove("JFP_TOKEN").output().unwrap();
    assert!(result.status.success(), "stdout: {}\nstderr: {}",
        String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
    worker.join().unwrap();
    let result: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(result["count"], 2);
    assert_eq!(result["exported"][0]["id"], DETAIL_ID);
    assert_eq!(result["exported"][1]["id"], SECOND_ID);
    assert!(result["exported"][0]["content"].as_str().unwrap().contains("Private review of {{PROJECT}}."));
    assert!(result["exported"][1]["content"].as_str().unwrap().contains("The second private document."));
    assert_eq!(serde_json::from_slice::<Value>(&fs::read(credentials).unwrap()).unwrap(), rotated());
}

#[test]
fn account_export_rejects_independent_logins_even_when_the_user_id_is_unchanged() {
    const SECOND_ID: &str = "bbbbbb00-1234-5678-9012-abcdef123456";
    for same_user in [true, false] {
        let dir = tempdir().unwrap();
        let credentials = write_session(dir.path(), "2099-01-01T00:00:00Z");
        let mut replacement = rotated();
        if !same_user {
            replacement["user_id"] = json!("other");
            replacement["email"] = json!("other@example.org");
        }
        let saved = replacement.clone();
        let path = credentials.clone();
        let (url, worker) = http_server(2, move |n, method, endpoint, bearer, _| {
            assert_eq!(method, "GET");
            assert_eq!(bearer, Some("Bearer old-access"));
            let id = if n == 0 { DETAIL_ID } else { SECOND_ID };
            assert_eq!(endpoint, format!("/api/cli/prompts/{id}?source=user"));
            if n == 1 {
                // This replacement did not come from this operation's refresh.
                fs::write(&path, replacement.to_string()).unwrap();
            }
            let mut document = detail_row("user");
            document["data"]["id"] = json!(id);
            (200, document)
        });
        let result = detail_command(dir.path(), &url, &[
            "export", DETAIL_ID, SECOND_ID, "--prompt-source=user", "--output-dir", "unpublished", "--json",
        ]).env_remove("JFP_TOKEN").output().unwrap();
        assert!(!result.status.success());
        let result: Value = serde_json::from_slice(&result.stdout).unwrap();
        assert_eq!(result["error"], "session_changed");
        worker.join().unwrap();
        assert!(result.get("exported").is_none());
        assert!(!dir.path().join("unpublished").exists());
        assert_eq!(serde_json::from_slice::<Value>(&fs::read(credentials).unwrap()).unwrap(), saved);
    }
}

fn authored_account_prompt() -> Value {
    json!({
        "id":DETAIL_ID.to_uppercase(), "title":"Authored account template",
        "content":"Target {{TARGET}}; mode {{MODE}}; {{INPUT}}; note {{EXTRA}}",
        "description":"A complete authored template", "category":"TESTING", "tags":["review"],
        "author":"Top-level author", "version":7, "created_at":"2026-01-02T03:04:05Z",
        "source":"mine", "sources":["mine"],
        "metadata":{
            "author":"Ignored nested author", "twitter":"@template_author", "featured":true,
            "difficulty":"advanced", "estimated_tokens":321,
            "updated_at":"2026-05-04T00:00:00Z",
            "when_to_use":["Before releasing"], "tips":["Check the evidence"], "examples":["Review the billing service"],
            "changelog":[{"version":"2.3.0","date":"2026-05-04","type":"improvement","summary":"Add preparation inputs"}],
            "variables":[
                {"name":"TARGET","label":"Target service","type":"text","required":true,"description":"The service to review"},
                {"name":"MODE","label":"Review mode","type":"select","options":["careful","fast"],"default":"careful"},
                {"name":"INPUT","label":"Input document","type":"file","required":true,"default":"server-selected.txt"}
            ]
        }
    })
}

fn detail_payload(output: std::process::Output, success: bool) -> Value {
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(output.status.success(), success, "stdout: {stdout}\nstderr: {stderr}");
    assert!(!stdout.contains("secret-access") && !stderr.contains("secret-access"));
    serde_json::from_str(&stdout).unwrap()
}

#[test]
fn account_metadata_preserves_constraints_guidance_and_explicit_file_input() {
    let dir = tempdir().unwrap();
    fs::write(dir.path().join("server-selected.txt"), "SERVER SELECTED CONTENT MUST STAY UNREAD").unwrap();
    fs::write(dir.path().join("selected.txt"), "Explicit file context").unwrap();
    let (url, worker) = server(6, |_, path| {
        assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=user"));
        let mut prompt = authored_account_prompt();
        prompt["source"] = json!("user");
        (200, json!({"ok":true,"data":prompt}))
    });
    let shown = detail_payload(detail_command(dir.path(), &url,
        &["show", DETAIL_ID, "--prompt-source=user", "--json"]).output().unwrap(), true);
    assert_eq!(shown["id"], DETAIL_ID);
    assert_eq!(shown["category"], "testing");
    assert_eq!(shown["author"], "Top-level author");
    assert_eq!(shown["version"], "7");
    assert_eq!(shown["created"], "2026-01-02T03:04:05Z");
    assert_eq!(shown["updatedAt"], "2026-05-04T00:00:00Z");
    assert_eq!(shown["twitter"], "@template_author");
    assert_eq!(shown["difficulty"], "advanced");
    assert_eq!(shown["estimatedTokens"], 321);
    assert_eq!(shown["featured"], true);
    assert_eq!(shown["whenToUse"], json!(["Before releasing"]));
    assert_eq!(shown["changelog"][0]["version"], "2.3.0");
    let variables = shown["variables"].as_array().unwrap();
    assert_eq!(variables.len(), 4);
    assert_eq!(variables[0]["required"], true);
    assert_eq!(variables[1]["options"], json!(["careful", "fast"]));
    assert_eq!(variables[1]["default"], "careful");
    assert_eq!(variables[2]["type"], "file");
    assert_eq!(variables[2]["required"], true);
    assert!(variables[2]["default"].is_null());
    assert_eq!(variables[3]["name"], "EXTRA");

    let missing = detail_payload(detail_command(dir.path(), &url,
        &["render", DETAIL_ID, "--prompt-source=user", "--json"]).output().unwrap(), false);
    assert_eq!(missing["error"], "missing_variables");
    assert_eq!(missing["missing"], json!(["TARGET", "INPUT"]));
    assert!(!missing.to_string().contains("SERVER SELECTED CONTENT"));
    let rendered = detail_payload(detail_command(dir.path(), &url, &[
        "render", DETAIL_ID, "--prompt-source=user", "--TARGET=billing", "--INPUT=selected.txt", "--json",
    ]).output().unwrap(), true);
    assert_eq!(rendered["rendered"], "Target billing; mode careful; Explicit file context; note {{EXTRA}}");
    let invalid = detail_payload(detail_command(dir.path(), &url, &[
        "render", DETAIL_ID, "--prompt-source=user", "--TARGET=billing", "--INPUT=selected.txt", "--MODE=unlisted", "--json",
    ]).output().unwrap(), false);
    assert_eq!(invalid["error"], "invalid_variables");

    for format in ["md", "skill"] {
        let exported = detail_payload(detail_command(dir.path(), &url, &[
            "export", DETAIL_ID, "--prompt-source=user", "--format", format, "--stdout", "--json",
        ]).output().unwrap(), true);
        let content = exported["exported"][0]["content"].as_str().unwrap();
        for text in ["Target {{TARGET}}", "Target service (text, required)", "careful", "Before releasing", "Check the evidence", "Review the billing service"] {
            assert!(content.contains(text), "Missing {text}: {content}");
        }
        assert!(content.contains("https://pro.jeffreysprompts.com"));
        assert!(!content.contains("server-selected.txt"));
        assert!(!content.contains("SERVER SELECTED CONTENT"));
    }
    worker.join().unwrap();
}

#[test]
fn invalid_authored_metadata_is_rejected_by_listing_and_detail_reads() {
    let invalid_variables = [
        json!([{"name":"TARGET","label":"Target","required":true}]),
        json!([{"name":"TARGET","type":"text","required":true}]),
        json!([{"name":"bad name","label":"Target","type":"text"}]),
        json!([{"name":"TARGET","label":"Target","type":"text","required":"yes"}]),
        json!([{"name":"TARGET","label":"Target","type":"unknown"}]),
        json!([{"name":"TARGET","label":"Target","type":"select","options":"fast"}]),
        json!([{"name":"TARGET","label":"Target","type":"select","options":["fast"],"default":"unlisted"}]),
        json!([{"name":"TARGET","label":"Target","type":"text"},{"name":"TARGET","label":"Duplicate","type":"file"}]),
        json!([{"name":"GIT_BRANCH","label":"Remote file","type":"file"}]),
    ];
    let mut records: Vec<_> = invalid_variables.into_iter().map(|variables| {
        let mut prompt = authored_account_prompt();
        prompt["metadata"]["variables"] = variables;
        prompt
    }).collect();
    for (field, value) in [
        ("created_at", json!("not a date")),
        ("metadata", json!([])),
        ("difficulty", json!("impossible")),
        ("changelog", json!([{"version":"bad","date":"2026-05-04","type":"fix","summary":"Invalid version"}])),
    ] {
        let mut prompt = authored_account_prompt();
        prompt[field] = value;
        records.push(prompt);
    }
    let cases = records.len();
    let (url, worker) = server(cases * 2, move |n, path| {
        let mut prompt = records[n / 2].clone();
        if n % 2 == 0 {
            assert_eq!(path, "/api/cli/prompts?page=1&limit=100");
            (200, page("prompts", 1, 1, vec![prompt]))
        } else {
            assert_eq!(path, format!("/api/cli/prompts/{DETAIL_ID}?source=user"));
            prompt["source"] = json!("user");
            (200, json!({"ok":true,"data":prompt}))
        }
    });
    let dir = tempdir().unwrap();
    for _ in 0..cases {
        let (ok, listed) = list(dir.path(), &url, &["--mine"], Some("secret-access"));
        assert!(!ok, "{listed}");
        assert_eq!(listed["code"], "invalid_response");
        assert!(listed.get("prompts").is_none());
        let detail = detail_payload(detail_command(dir.path(), &url,
            &["show", DETAIL_ID, "--prompt-source=user", "--json"]).output().unwrap(), false);
        assert_eq!(detail["error"], "invalid_response");
        assert!(detail.get("content").is_none());
    }
    worker.join().unwrap();
}

#[test]
fn mixed_case_account_uuids_merge_memberships_and_cannot_hide_duplicates() {
    let dir = tempdir().unwrap();
    let (url, worker) = server(4, |n, path| match n {
        0 => {
            assert_eq!(path, "/api/cli/prompts?page=1&limit=100");
            (200, page("prompts", 1, 1, vec![authored_account_prompt()]))
        }
        1 => {
            assert_eq!(path, "/api/cli/saved?page=1&limit=100");
            let mut prompt = authored_account_prompt();
            prompt["id"] = json!(DETAIL_ID);
            prompt["title"] = json!("Current bookmark template");
            let mut saved = bookmark(&DETAIL_ID.to_uppercase(), prompt);
            saved["tags"] = json!(["personal-label"]);
            saved["personalRating"] = json!(4.5);
            (200, page("saved", 1, 1, vec![saved]))
        }
        2 => {
            assert_eq!(path, "/api/cli/prompts?page=1&limit=100");
            (200, page("prompts", 1, 2, vec![account_prompt(DETAIL_ID, &["mine"]), authored_account_prompt()]))
        }
        _ => {
            assert_eq!(path, "/api/cli/saved?page=1&limit=100");
            (200, page("saved", 1, 2, vec![
                bookmark(DETAIL_ID, account_prompt(DETAIL_ID, &["saved"])),
                bookmark(&DETAIL_ID.to_uppercase(), authored_account_prompt()),
            ]))
        }
    });
    let (ok, listed) = list(dir.path(), &url, &["--mine", "--saved"], Some("secret-access"));
    assert!(ok, "{listed}");
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["prompts"][0]["id"], DETAIL_ID);
    assert_eq!(listed["prompts"][0]["title"], "Current bookmark template");
    assert_eq!(listed["prompts"][0]["sources"], json!(["mine", "saved"]));
    assert_eq!(listed["prompts"][0]["tags"], json!(["review"]));
    for scope in ["--mine", "--saved"] {
        let (ok, duplicate) = list(dir.path(), &url, &[scope], Some("secret-access"));
        assert!(!ok);
        assert_eq!(duplicate["code"], "invalid_response");
        assert!(duplicate.get("prompts").is_none());
    }
    worker.join().unwrap();
}
