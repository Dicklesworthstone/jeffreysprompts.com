//! Notes through the actual native executable and authenticated HTTP API.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;

const PROMPT: &str = "aaaaaaaa-1111-4111-8111-111111111111";
const NOTE: &str = "bbbbbbbb-2222-4222-8222-222222222222";
const TOKEN: &str = "notes-integration-token";
const REFRESH: &str = "notes-refresh-secret";
const DATE: &str = "2026-01-11T01:00:00.000Z";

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
            let until = Instant::now() + Duration::from_secs(20);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < until =>
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("Missing notes request {n}: {error}"),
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
            assert!(length <= 128 * 1024, "unexpected request size");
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
            let (status, value) = handler(n, request);
            let body = value.to_string();
            write!(stream, "HTTP/1.1 {status} Status\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.len()).unwrap();
        }
        listener
    });
    (base, worker)
}

fn command(root: &Path, base: &str, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .current_dir(root)
        .env("JFP_HOME", root)
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env("JFP_PREMIUM_API_URL", base)
        .env("JFP_TOKEN", TOKEN)
        .env("NO_PROXY", "127.0.0.1,localhost")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(args)
        .arg("--json");
    command
}

fn bounded_output(mut command: Command) -> Output {
    let mut child = command.spawn().unwrap();
    // Drain both pipes while waiting: the UTF-16 boundary fixture exceeds a
    // typical pipe buffer, and must not deadlock on perfectly valid output.
    let mut stdout = child.stdout.take().unwrap();
    let out = thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).unwrap();
        bytes
    });
    let mut stderr = child.stderr.take().unwrap();
    let err = thread::spawn(move || {
        let mut bytes = Vec::new();
        stderr.read_to_end(&mut bytes).unwrap();
        bytes
    });
    let until = Instant::now() + Duration::from_secs(15);
    let mut timed_out = false;
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() >= until {
            timed_out = true;
            child.kill().unwrap();
            break child.wait().unwrap();
        }
        thread::sleep(Duration::from_millis(5));
    };
    let output = Output {
        status,
        stdout: out.join().unwrap(),
        stderr: err.join().unwrap(),
    };
    assert!(
        !timed_out,
        "Notes command exceeded 15 seconds: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

fn result(command: Command, success: bool) -> Value {
    let output = bounded_output(command);
    let stdout = String::from_utf8(output.stdout).unwrap();
    let stderr = String::from_utf8(output.stderr).unwrap();
    assert_eq!(
        output.status.success(),
        success,
        "stdout: {stdout}\nstderr: {stderr}"
    );
    assert!(stderr.is_empty(), "stderr: {stderr}");
    for secret in [
        TOKEN,
        REFRESH,
        "notes-token-a",
        "notes-token-b",
        "notes-other-login",
    ] {
        assert!(!stdout.contains(secret) && !stderr.contains(secret));
    }
    serde_json::from_str(&stdout).unwrap()
}

fn run(root: &Path, base: &str, args: &[&str], success: bool) -> Value {
    result(command(root, base, args), success)
}

fn no_requests(listener: &TcpListener) {
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

fn ok(value: Value) -> Value {
    json!({"ok":true,"data":value})
}

fn wire_note(content: &str) -> Value {
    json!({"id":NOTE,"promptId":PROMPT,"content":content,"createdAt":DATE,"updatedAt":DATE})
}

fn credentials(root: &Path, token: &str, user: &str) -> PathBuf {
    let path = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, credential_data(token, user).to_string()).unwrap();
    path
}

fn credential_data(token: &str, user: &str) -> Value {
    json!({"access_token":token,"refresh_token":REFRESH,"user_id":user,
        "email":"owner@example.org","tier":"premium","expires_at":"2099-01-01T00:00:00Z"})
}

#[test]
fn creates_lists_and_deletes_notes_on_an_unsynced_prompt_without_a_registry() {
    let dir = tempdir().unwrap();
    let config = dir.path().join(".config/jfp");
    fs::create_dir_all(&config).unwrap();
    // Deliberately unusable catalog data must not block remote personal notes.
    fs::write(config.join("registry.json"), "not a registry").unwrap();
    let text = "Keep the release checklist nearby.\nReview migration evidence.";
    let (base, worker) = server(5, move |n, request| {
        assert_eq!(request.path, format!("/api/cli/notes/{PROMPT}"));
        assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
        match n {
            0 | 4 => {
                assert_eq!(request.method, "GET");
                assert!(request.body.is_null());
                (200, ok(json!({"promptId":PROMPT,"notes":[]})))
            }
            1 => {
                assert_eq!(request.method, "POST");
                assert_eq!(request.body, json!({"content":text}));
                (201, ok(wire_note(text)))
            }
            2 => {
                assert_eq!(request.method, "GET");
                (
                    200,
                    ok(json!({"promptId":PROMPT,"notes":[wire_note(text)]})),
                )
            }
            _ => {
                assert_eq!(request.method, "DELETE");
                assert_eq!(request.body, json!({"noteId":NOTE}));
                (200, ok(json!({"deleted":true,"noteId":NOTE})))
            }
        }
    });
    let empty = json!({"prompt_id":PROMPT,"notes":[],"count":0});
    assert_eq!(run(dir.path(), &base, &["notes", PROMPT], true), empty);
    let added = run(
        dir.path(),
        &base,
        &["notes", PROMPT, "--add", &format!("  {text} \n")],
        true,
    );
    let expected =
        json!({"id":NOTE,"prompt_id":PROMPT,"content":text,"created_at":DATE,"updated_at":DATE});
    assert_eq!(
        added,
        json!({"added":true,"prompt_id":PROMPT,"note":expected})
    );
    assert_eq!(
        run(dir.path(), &base, &["notes", PROMPT], true),
        json!({"prompt_id":PROMPT,"notes":[expected],"count":1}),
    );
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["notes", PROMPT, "--delete", NOTE],
            true
        ),
        json!({"deleted":true,"prompt_id":PROMPT,"note_id":NOTE}),
    );
    assert_eq!(run(dir.path(), &base, &["notes", PROMPT], true), empty);
    assert_eq!(
        fs::read_to_string(config.join("registry.json")).unwrap(),
        "not a registry"
    );
    assert!(!config.join("library").exists());
    no_requests(&worker.join().unwrap());
}

#[test]
fn treats_prompt_ids_as_one_encoded_component_and_note_ids_as_json_data() {
    let dir = tempdir().unwrap();
    const ID: &str = "personal/notes ?#%2e.é";
    const OPAQUE_NOTE: &str = "opaque/note?x#%";
    let (base, worker) = server(2, |n, request| {
        assert_eq!(
            request.path,
            "/api/cli/notes/personal%2Fnotes%20%3F%23%252e.%C3%A9"
        );
        assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
        if n == 0 {
            assert_eq!(request.method, "GET");
            (
                200,
                json!({"promptId":ID,"notes":[{
                    "id":OPAQUE_NOTE,"content":"Private annotation","createdAt":DATE,"updatedAt":DATE
                }]}),
            )
        } else {
            assert_eq!(request.method, "DELETE");
            assert_eq!(request.body, json!({"noteId":OPAQUE_NOTE}));
            (200, json!({"deleted":true,"noteId":OPAQUE_NOTE}))
        }
    });
    let listed = run(dir.path(), &base, &["notes", ID], true);
    assert_eq!(listed["prompt_id"], ID);
    assert_eq!(listed["notes"][0]["id"], OPAQUE_NOTE);
    assert_eq!(listed["notes"][0]["prompt_id"], ID);
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["notes", ID, "--delete", OPAQUE_NOTE],
            true
        ),
        json!({"deleted":true,"prompt_id":ID,"note_id":OPAQUE_NOTE}),
    );
    no_requests(&worker.join().unwrap());
}

#[test]
fn validates_before_auth_and_network_and_counts_trimmed_utf16_units() {
    let dir = tempdir().unwrap();
    let accepted = ["😀".repeat(5000), "a".repeat(10_000), "\u{85}".to_owned()];
    let expected = accepted.clone();
    let (base, worker) = server(expected.len(), move |n, request| {
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, format!("/api/cli/notes/{PROMPT}"));
        assert_eq!(request.body, json!({"content":expected[n]}));
        (201, ok(wire_note(&expected[n])))
    });
    let too_many_emoji = format!("{}x", "😀".repeat(5000));
    let too_many_ascii = "a".repeat(10_001);
    let cases = [
        (
            vec!["notes", PROMPT, "--add", "text", "--delete", NOTE],
            "invalid_options",
        ),
        (vec!["notes", PROMPT, "--add", ""], "empty_note"),
        (
            vec!["notes", PROMPT, "--add", " \t\n\u{feff}\u{a0}"],
            "empty_note",
        ),
        (
            vec!["notes", PROMPT, "--add", too_many_emoji.as_str()],
            "invalid_note",
        ),
        (
            vec!["notes", PROMPT, "--add", too_many_ascii.as_str()],
            "invalid_note",
        ),
        (
            vec!["notes", PROMPT, "--delete", " \t\u{feff}"],
            "invalid_note_id",
        ),
        (vec!["notes", ""], "invalid_prompt_id"),
        (vec!["notes", "."], "invalid_prompt_id"),
        (vec!["notes", ".."], "invalid_prompt_id"),
        (vec!["notes", " \u{feff}"], "invalid_prompt_id"),
    ];
    for (args, code) in cases {
        let mut process = command(dir.path(), &base, &args);
        process.env_remove("JFP_TOKEN");
        assert_eq!(result(process, false)["code"], code, "{args:?}");
    }
    for content in accepted {
        let supplied = format!("\u{feff} \t{content}\r\n\u{feff}");
        let added = run(
            dir.path(),
            &base,
            &["notes", PROMPT, "--add", &supplied],
            true,
        );
        assert_eq!(added["note"]["content"], content);
    }
    no_requests(&worker.join().unwrap());
}

#[test]
fn rejects_malformed_or_mismatched_receipts_without_partial_success() {
    let dir = tempdir().unwrap();
    let list = |notes: Value| json!({"promptId":PROMPT,"notes":notes});
    let note = wire_note("Keep this note");
    let mut missing_date = note.clone();
    missing_date.as_object_mut().unwrap().remove("createdAt");
    let mut invalid_date = note.clone();
    invalid_date["updatedAt"] = json!("not-a-timestamp");
    let mut date_without_time = note.clone();
    date_without_time["createdAt"] = json!("2026-01-11");
    let mut numeric_content = note.clone();
    numeric_content["content"] = json!(42);
    let mut empty_id = note.clone();
    empty_id["id"] = json!("");
    let mut other_prompt = note.clone();
    other_prompt["promptId"] = json!("different-prompt");
    let mut other_content = note.clone();
    other_content["content"] = json!("Different note");
    let cases: Vec<(&str, Value)> = vec![
        ("list", json!({"promptId":PROMPT})),
        ("list", json!({"promptId":"different-prompt","notes":[]})),
        ("list", list(json!({}))),
        ("list", list(json!([missing_date.clone()]))),
        ("list", list(json!([invalid_date.clone()]))),
        ("list", list(json!([date_without_time]))),
        ("list", list(json!([numeric_content]))),
        ("list", list(json!([empty_id.clone()]))),
        ("list", list(json!([note.clone(), note.clone()]))),
        ("add", json!({})),
        ("add", other_prompt),
        ("add", other_content),
        ("add", missing_date),
        ("add", invalid_date),
        ("add", empty_id),
        ("delete", json!({"deleted":false,"noteId":NOTE})),
        ("delete", json!({"deleted":"true","noteId":NOTE})),
        ("delete", json!({"deleted":true})),
        ("delete", json!({"deleted":true,"noteId":"other-note"})),
        ("envelope", json!({"ok":false,"data":note})),
        ("envelope", json!({"ok":true})),
    ];
    let replies = cases.clone();
    let (base, worker) = server(replies.len(), move |n, request| {
        let (action, reply) = &replies[n];
        assert_eq!(request.path, format!("/api/cli/notes/{PROMPT}"));
        let method = match *action {
            "list" => "GET",
            "delete" => "DELETE",
            _ => "POST",
        };
        assert_eq!(request.method, method);
        (
            200,
            if *action == "envelope" {
                reply.clone()
            } else {
                ok(reply.clone())
            },
        )
    });
    for (action, _) in cases {
        let args = match action {
            "list" => vec!["notes", PROMPT],
            "delete" => vec!["notes", PROMPT, "--delete", NOTE],
            _ => vec!["notes", PROMPT, "--add", "Keep this note"],
        };
        let output = run(dir.path(), &base, &args, false);
        assert_eq!(output["code"], "invalid_response", "{action}: {output}");
        for key in ["notes", "added", "deleted", "note"] {
            assert!(output.get(key).is_none(), "{action}: {output}");
        }
    }
    no_requests(&worker.join().unwrap());
}

#[test]
fn preserves_auth_and_http_errors_without_replaying_failed_mutations() {
    let dir = tempdir().unwrap();
    let cases = [
        (401, "GET", "authentication_required"),
        (403, "POST", "premium_required"),
        (404, "DELETE", "not_found"),
        (409, "POST", "api_error"),
        (429, "GET", "api_error"),
        (503, "POST", "api_error"),
        (503, "DELETE", "api_error"),
    ];
    let (base, worker) = server(cases.len(), move |n, request| {
        let (status, method, _) = cases[n];
        assert_eq!(request.method, method);
        assert_eq!(request.path, format!("/api/cli/notes/{PROMPT}"));
        (
            status,
            json!({"ok":false,"error":{"message":"Rejected request"}}),
        )
    });
    let mut unauthenticated = command(dir.path(), &base, &["notes", PROMPT]);
    unauthenticated.env_remove("JFP_TOKEN");
    assert_eq!(result(unauthenticated, false)["code"], "not_authenticated");
    for (status, method, code) in cases {
        let args = match method {
            "GET" => vec!["notes", PROMPT],
            "POST" => vec!["notes", PROMPT, "--add", "A note"],
            _ => vec!["notes", PROMPT, "--delete", NOTE],
        };
        let output = run(dir.path(), &base, &args, false);
        assert_eq!(output["code"], code, "{status}: {output}");
        if code == "api_error" {
            assert_eq!(output["status"], status);
        }
        assert!(output.get("added").is_none() && output.get("deleted").is_none());
    }
    no_requests(&worker.join().unwrap());
}

#[test]
fn refreshes_only_a_rejected_request_and_keeps_the_pinned_account() {
    let dir = tempdir().unwrap();
    let path = credentials(dir.path(), "notes-token-a", "account-a");
    let (base, worker) = server(3, |n, request| match n {
        0 | 2 => {
            assert_eq!(request.method, "POST");
            assert_eq!(request.path, format!("/api/cli/notes/{PROMPT}"));
            assert_eq!(request.body, json!({"content":"Keep this note"}));
            if n == 0 {
                assert_eq!(request.bearer, "Bearer notes-token-a");
                (401, json!({"ok":false}))
            } else {
                assert_eq!(request.bearer, "Bearer notes-token-b");
                (201, ok(wire_note("Keep this note")))
            }
        }
        _ => {
            assert_eq!(request.method, "POST");
            assert_eq!(request.path, "/api/cli/token/refresh");
            assert_eq!(
                request.body,
                json!({"refresh_token":REFRESH,"client_id":"jfp-cli"})
            );
            (200, credential_data("notes-token-b", "account-a"))
        }
    });
    let mut process = command(
        dir.path(),
        &base,
        &["notes", PROMPT, "--add", "Keep this note"],
    );
    process.env_remove("JFP_TOKEN");
    assert_eq!(result(process, true)["added"], true);
    let stored: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(stored["access_token"], "notes-token-b");
    assert_eq!(stored["user_id"], "account-a");
    assert!(!dir.path().join(".config/jfp/library").exists());
    no_requests(&worker.join().unwrap());
}

#[test]
fn independent_logins_during_reads_or_mutations_cannot_publish_or_replay() {
    for (method, status) in [
        ("GET", 200_u16),
        ("POST", 201),
        ("DELETE", 200),
        ("POST", 401),
        ("DELETE", 401),
    ] {
        let dir = tempdir().unwrap();
        let path = credentials(dir.path(), "notes-token-a", "account-a");
        let root = dir.path().to_owned();
        let (base, worker) = server(1, move |_, request| {
            assert_eq!(request.method, method);
            assert_eq!(request.path, format!("/api/cli/notes/{PROMPT}"));
            assert_eq!(request.bearer, "Bearer notes-token-a");
            credentials(&root, "notes-other-login", "account-a");
            let receipt = match method {
                "GET" => json!({"promptId":PROMPT,"notes":[wire_note("Private annotation")]}),
                "POST" => wire_note("Keep this note"),
                _ => json!({"deleted":true,"noteId":NOTE}),
            };
            (
                status,
                if status == 401 {
                    json!({"ok":false})
                } else {
                    ok(receipt)
                },
            )
        });
        let args = match method {
            "GET" => vec!["notes", PROMPT],
            "POST" => vec!["notes", PROMPT, "--add", "Keep this note"],
            _ => vec!["notes", PROMPT, "--delete", NOTE],
        };
        let mut process = command(dir.path(), &base, &args);
        process.env_remove("JFP_TOKEN");
        let output = result(process, false);
        assert_eq!(
            output["code"], "session_changed",
            "{method} {status}: {output}"
        );
        assert!(
            output.get("notes").is_none()
                && output.get("added").is_none()
                && output.get("deleted").is_none()
        );
        assert_eq!(
            fs::read_to_string(path).unwrap(),
            credential_data("notes-other-login", "account-a").to_string()
        );
        assert!(!dir.path().join(".config/jfp/library").exists());
        no_requests(&worker.join().unwrap());
    }
}

#[test]
fn a_refresh_cannot_switch_the_account_or_retry_under_different_credentials() {
    let dir = tempdir().unwrap();
    let path = credentials(dir.path(), "notes-token-a", "account-a");
    let before = fs::read(&path).unwrap();
    let (base, worker) = server(2, |n, request| {
        if n == 0 {
            assert_eq!(request.method, "DELETE");
            assert_eq!(request.path, format!("/api/cli/notes/{PROMPT}"));
            (401, json!({"ok":false}))
        } else {
            assert_eq!(request.path, "/api/cli/token/refresh");
            (200, credential_data("notes-token-b", "account-b"))
        }
    });
    let mut process = command(dir.path(), &base, &["notes", PROMPT, "--delete", NOTE]);
    process.env_remove("JFP_TOKEN");
    assert_eq!(result(process, false)["code"], "invalid_response");
    assert_eq!(fs::read(path).unwrap(), before);
    no_requests(&worker.join().unwrap());
}
