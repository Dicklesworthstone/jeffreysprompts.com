//! Collections through the native executable and canonical account HTTP API.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

const CLOUD: &str = "abcdef00-1234-4234-8234-abcdef123456";
const COLLECTION: &str = "11111111-2222-4333-8444-555555555555";
const NAME: &str = "Team / Release";
const ROUTE: &str = "/api/cli/collections/Team%20%2F%20Release";
const TOKEN: &str = "collections-token";
const DATE: &str = "2026-01-11T01:00:00Z";

fn fixture() -> TempDir {
    let dir = tempdir().unwrap();
    fs::create_dir(dir.path().join("work")).unwrap();
    dir
}
fn summary(count: usize) -> Value {
    json!({"id":COLLECTION,"name":NAME,"description":"Release prompts","promptCount":count,
        "createdAt":DATE,"updatedAt":DATE,"isPublic":false})
}
fn cloud() -> Value {
    json!({"id":CLOUD.to_uppercase(),"title":"Cloud release review","category":"testing",
        "content":"Review {{PROJECT}} using {{MODE}} and {{INPUT}}. Current account instructions.",
        "version":3,"metadata":{
            "author":"Account author","twitter":"@author","tags":["release"],
            "variables":[
                {"name":"PROJECT","label":"Project","type":"text","required":true},
                {"name":"MODE","label":"Mode","type":"select","options":["careful","fast"],"default":"careful"},
                {"name":"INPUT","label":"Input","type":"file","required":true,"default":"server-selected.txt"}],
            "whenToUse":["Before shipping"],"tips":["Check release evidence"],"examples":["Review a migration"]}})
}
fn detail() -> Value {
    let mut data = summary(2);
    data["prompts"] = json!([
        {"id":CLOUD,"title":"Cloud release review","content":null,"metadata":{"whenToUse":["Before release"]}},
        {"id":"idea-wizard","title":"idea-wizard","content":null,"metadata":null}
    ]);
    data["items"] = json!([
        {"promptId":CLOUD.to_uppercase(),"position":0,"prompt":cloud()},
        {"promptId":"idea-wizard","position":1,"prompt":null}
    ]);
    data
}
fn ok(value: Value) -> Value {
    json!({"ok":true,"data":value})
}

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
                        thread::sleep(Duration::from_millis(5))
                    }
                    Err(error) => panic!("Missing collection request {n}: {error}"),
                }
            };
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let lines: Vec<_> = reader
                .by_ref()
                .lines()
                .map_while(Result::ok)
                .take_while(|line| !line.is_empty())
                .collect();
            let header = |name: &str| {
                lines
                    .iter()
                    .skip(1)
                    .filter_map(|line| line.split_once(':'))
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value.trim())
            };
            let size = header("content-length")
                .map(|value| value.parse::<usize>().unwrap())
                .unwrap_or(0);
            assert!(size <= 65536);
            let mut body = vec![0; size];
            reader.read_exact(&mut body).unwrap();
            let mut first = lines[0].split_whitespace();
            let request = Request {
                method: first.next().unwrap().to_owned(),
                path: first.next().unwrap().to_owned(),
                bearer: header("authorization").unwrap_or("").to_owned(),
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
    let mut command = command_without_json(root, base, args);
    command.arg("--json");
    command
}
fn command_without_json(root: &Path, base: &str, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .current_dir(root.join("work"))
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
        .args(args);
    command
}
fn bounded_output(mut command: Command) -> Output {
    let mut child = command.spawn().unwrap();
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        if child.try_wait().unwrap().is_some() {
            return child.wait_with_output().unwrap();
        }
        if Instant::now() >= until {
            child.kill().unwrap();
            let output = child.wait_with_output().unwrap();
            panic!(
                "CLI exceeded 15 seconds: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        thread::sleep(Duration::from_millis(5));
    }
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
    assert!(!stdout.contains(TOKEN) && !stderr.contains(TOKEN));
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
fn credentials(root: &Path, token: &str) -> PathBuf {
    let path = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, credential_data(token).to_string()).unwrap();
    path
}
fn credential_data(token: &str) -> Value {
    json!({"access_token":token,"refresh_token":"collections-refresh","user_id":"user-a",
        "email":"user@example.org","tier":"premium","expires_at":"2099-01-01T00:00:00Z"})
}

#[test]
fn creates_adds_browses_and_exports_hydrated_and_public_members_in_order() {
    let dir = fixture();
    let local = dir.path().join(".config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    for id in [CLOUD, "idea-wizard"] {
        fs::write(local.join(format!("{id}.md")), "STALE LOCAL SHADOW").unwrap();
    }
    let (base, worker) = server(9, |n, request| {
        assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
        match n {
            0 => {
                assert_eq!(request.method, "POST");
                assert_eq!(request.path, "/api/cli/collections");
                assert_eq!(
                    request.body,
                    json!({"name":NAME,"description":"Release prompts"})
                );
                (201, ok(summary(0)))
            }
            1 | 3 => {
                let id = if n == 1 { CLOUD } else { "idea-wizard" };
                assert_eq!(request.method, "POST");
                assert_eq!(request.path, format!("{ROUTE}/items"));
                assert_eq!(request.body, json!({"promptId":id}));
                (
                    201,
                    ok(
                        json!({"added":true,"alreadyExists":false,"collection":{"id":COLLECTION,"name":NAME},
                    "addedItems":[{"promptId":if n == 1 { CLOUD.to_uppercase() } else { id.to_owned() }}]}),
                    ),
                )
            }
            2 | 8 => {
                assert_eq!(request.path, format!("{ROUTE}/items"));
                assert_eq!(request.method, "POST");
                assert_eq!(request.body, json!({"promptId":CLOUD}));
                let mut receipt = json!({"added":false,"alreadyExists":true,
                    "collection":{"id":COLLECTION,"name":NAME}});
                if n == 2 {
                    receipt["promptIds"] = json!([CLOUD]);
                } else {
                    receipt["addedItems"] = json!([]);
                    receipt["skipped"] = json!(1);
                }
                (200, ok(receipt))
            }
            4 => {
                assert_eq!(request.path, "/api/cli/collections");
                assert_eq!(request.method, "GET");
                (200, ok(json!({"collections":[summary(2)]})))
            }
            _ => {
                assert_eq!(request.path, ROUTE);
                assert_eq!(request.method, "GET");
                (200, ok(detail()))
            }
        }
    });
    let created = run(
        dir.path(),
        &base,
        &[
            "collections",
            "create",
            "  Team / Release  ",
            "--description",
            "Release prompts",
        ],
        true,
    );
    assert_eq!(created["created"], true);
    assert_eq!(created["collection"]["promptCount"], 0);
    let added = run(
        dir.path(),
        &base,
        &["collections", "add", NAME, &CLOUD.to_uppercase()],
        true,
    );
    assert_eq!(added["added"], true);
    assert_eq!(added["prompt_id"], CLOUD);
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["collections", NAME, "--add", CLOUD],
            true
        )["already_exists"],
        true
    );
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["collections", "add", NAME, "idea-wizard"],
            true
        )["added"],
        true
    );
    let listed = run(dir.path(), &base, &["collections"], true);
    assert_eq!(listed["count"], 1);
    assert_eq!(listed["collections"][0]["promptCount"], 2);
    let shown = run(dir.path(), &base, &["collections", NAME], true);
    assert_eq!(shown["count"], 2);
    assert_eq!(shown["items"][0]["id"], CLOUD);
    assert_eq!(shown["items"][0]["version"], "3");
    assert_eq!(shown["items"][0]["variables"][0]["required"], true);
    assert_eq!(
        shown["items"][0]["variables"][1]["options"],
        json!(["careful", "fast"])
    );
    assert!(shown["items"][0]["variables"][2]["default"].is_null());
    let stdout = run(
        dir.path(),
        &base,
        &["collections", NAME, "--export", "--stdout"],
        true,
    );
    assert_eq!(stdout["success"], true);
    assert_eq!(stdout["collection"], NAME);
    assert_eq!(stdout["exported"][0]["id"], CLOUD);
    assert_eq!(stdout["exported"][1]["id"], "idea-wizard");
    let private = stdout["exported"][0]["content"].as_str().unwrap();
    for text in [
        "Current account instructions",
        "**Version:** 3",
        "Before release",
        "Check release evidence",
        "Review a migration",
        "Project (text, required)",
        "https://pro.jeffreysprompts.com",
    ] {
        assert!(private.contains(text), "Missing {text}: {private}");
    }
    assert!(!private.contains("server-selected.txt") && !private.contains("STALE LOCAL SHADOW"));
    assert!(!private.contains(&format!("/prompts/{CLOUD}")));
    let public = stdout["exported"][1]["content"].as_str().unwrap();
    assert!(public.contains("scrutiny"));
    assert!(public.contains("https://jeffreysprompts.com/prompts/idea-wizard"));
    assert!(!public.contains("STALE LOCAL SHADOW"));
    let files = run(dir.path(), &base, &["collections", "export", NAME], true);
    assert_eq!(files["success"], true);
    assert_eq!(files["count"], 2);
    assert_eq!(
        fs::read_to_string(dir.path().join("work").join(format!("{CLOUD}.md"))).unwrap(),
        private
    );
    assert_eq!(
        fs::read_to_string(dir.path().join("work/idea-wizard.md")).unwrap(),
        public
    );
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["collections", "add", NAME, CLOUD],
            true
        )["already_exists"],
        true
    );
    let listener = worker.join().unwrap();
    assert_eq!(
        run(dir.path(), &base, &["sync", "--status"], true)["synced"],
        false
    );
    assert!(!dir.path().join(".config/jfp/library/native").exists());
    no_requests(&listener);
}

#[test]
fn invalid_options_and_deprecated_skill_exports_do_not_contact_the_api() {
    let dir = fixture();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}/api", listener.local_addr().unwrap());
    for (args, code) in [
        (vec!["collections", "create"], "missing_argument"),
        (vec!["collections", "create", " "], "invalid_name"),
        (vec!["collections", ".."], "invalid_name"),
        (vec!["collections", "add", NAME, "../escape"], "invalid_id"),
        (
            vec!["collections", NAME, "--add", CLOUD, "--export"],
            "invalid_options",
        ),
        (vec!["collections", "--stdout"], "invalid_options"),
        (
            vec!["collections", "export", NAME, "--format", "json"],
            "invalid_format",
        ),
        (
            vec!["collections", "export", NAME, "--format", "skill"],
            "deprecated_command",
        ),
    ] {
        let output = run(dir.path(), &base, &args, false);
        assert_eq!(output["code"], code, "{args:?}");
        if code == "deprecated_command" {
            assert!(output["message"].as_str().unwrap().contains("jsm"));
        }
    }
    assert_eq!(fs::read_dir(dir.path().join("work")).unwrap().count(), 0);
    no_requests(&listener);
}

#[test]
fn malformed_membership_metadata_and_receipts_never_report_success_or_write_exports() {
    let dir = fixture();
    let preserved = dir.path().join("work").join(format!("{CLOUD}.md"));
    fs::write(&preserved, "KEEP EXISTING EXPORT").unwrap();
    let mut wrong_name = summary(0);
    wrong_name["name"] = json!("Another collection");
    let mut count = detail();
    count["promptCount"] = json!(3);
    let mut mismatch = detail();
    mismatch["items"][0]["promptId"] = json!("different-prompt");
    let mut duplicate = detail();
    duplicate["prompts"][1]["id"] = json!(CLOUD.to_uppercase());
    duplicate["items"][1]["promptId"] = json!(CLOUD.to_uppercase());
    let mut invalid_template = detail();
    invalid_template["items"][0]["prompt"]["metadata"]["variables"][0]
        .as_object_mut()
        .unwrap()
        .remove("type");
    let mut empty_body = detail();
    empty_body["items"][0]["prompt"]["content"] = json!("");
    let mut bad_date = summary(0);
    bad_date["createdAt"] = json!("not-a-date");
    let cases = vec![
        (vec!["collections"], json!({})),
        (vec!["collections", NAME], json!({})),
        (vec!["collections", "create", NAME], wrong_name),
        (vec!["collections", "create", NAME], bad_date),
        (
            vec!["collections", "add", NAME, CLOUD],
            json!({"added":true,"alreadyExists":false,
            "collection":{"id":COLLECTION,"name":NAME},"addedItems":[{"promptId":"different-prompt"}]}),
        ),
        (
            vec!["collections", "add", NAME, CLOUD],
            json!({"added":true,"alreadyExists":true,
            "collection":{"id":COLLECTION,"name":NAME},"addedItems":[{"promptId":CLOUD}]}),
        ),
        (
            vec!["collections", "add", NAME, CLOUD],
            json!({"added":false,"alreadyExists":true,
            "collection":{"id":COLLECTION,"name":NAME},"promptIds":["different-prompt"]}),
        ),
        (vec!["collections", "export", NAME], count),
        (vec!["collections", "export", NAME], mismatch),
        (vec!["collections", "export", NAME], duplicate),
        (vec!["collections", "export", NAME], invalid_template),
        (vec!["collections", "export", NAME], empty_body),
    ];
    let payloads: Vec<_> = cases.iter().map(|(_, data)| data.clone()).collect();
    let (base, worker) = server(cases.len(), move |n, _| (200, ok(payloads[n].clone())));
    for (args, _) in cases {
        let output = run(dir.path(), &base, &args, false);
        assert_eq!(output["code"], "invalid_response", "{args:?}: {output}");
        assert!(output.get("exported").is_none());
        assert_eq!(
            fs::read_to_string(&preserved).unwrap(),
            "KEEP EXISTING EXPORT"
        );
        assert_eq!(fs::read_dir(dir.path().join("work")).unwrap().count(), 1);
    }
    no_requests(&worker.join().unwrap());
}

#[test]
fn account_and_api_failures_keep_their_meaning_and_never_fall_back_to_public_results() {
    let dir = fixture();
    let (base, worker) = server(5, |n, _| {
        let status = [401, 403, 404, 409, 500][n];
        (
            status,
            json!({"ok":false,"error":{"message":"Rejected collection request"}}),
        )
    });
    let mut logged_out = command(dir.path(), &base, &["collections"]);
    logged_out.env_remove("JFP_TOKEN");
    assert_eq!(result(logged_out, false)["code"], "not_authenticated");
    for (args, code) in [
        (vec!["collections"], "not_authenticated"),
        (vec!["collections"], "premium_required"),
        (vec!["collections", NAME], "not_found"),
        (vec!["collections", "create", NAME], "already_exists"),
        (vec!["collections"], "api_error"),
    ] {
        let output = run(dir.path(), &base, &args, false);
        assert_eq!(output["code"], code);
        assert!(output.get("collections").is_none() && output.get("created").is_none());
    }
    no_requests(&worker.join().unwrap());
}

#[test]
fn export_preflight_preserves_existing_files_when_any_member_or_target_is_unavailable() {
    let dir = fixture();
    let preserved = dir.path().join("work").join(format!("{CLOUD}.md"));
    fs::write(&preserved, "KEEP EXISTING EXPORT").unwrap();
    let count = if cfg!(unix) { 3 } else { 2 };
    let (base, worker) = server(count, |n, request| {
        assert_eq!(request.method, "GET");
        assert_eq!(request.path, ROUTE);
        let mut data = detail();
        if n < 2 {
            let id = if n == 0 {
                "unavailable-public-member"
            } else {
                "../escape"
            };
            data["prompts"][1]["id"] = json!(id);
            data["items"][1]["promptId"] = json!(id);
        }
        (200, ok(data))
    });
    for code in ["incomplete_collection", "invalid_response"] {
        let output = run(dir.path(), &base, &["collections", "export", NAME], false);
        assert_eq!(output["code"], code);
        assert_eq!(
            fs::read_to_string(&preserved).unwrap(),
            "KEEP EXISTING EXPORT"
        );
        assert_eq!(fs::read_dir(dir.path().join("work")).unwrap().count(), 1);
    }
    #[cfg(unix)]
    {
        let outside = dir.path().join("outside.md");
        fs::write(&outside, "OUTSIDE").unwrap();
        std::os::unix::fs::symlink(&outside, dir.path().join("work/idea-wizard.md")).unwrap();
        let output = run(dir.path(), &base, &["collections", "export", NAME], false);
        assert_eq!(output["code"], "invalid_selection");
        assert_eq!(
            fs::read_to_string(&preserved).unwrap(),
            "KEEP EXISTING EXPORT"
        );
        assert_eq!(fs::read_to_string(outside).unwrap(), "OUTSIDE");
    }
    no_requests(&worker.join().unwrap());
}

#[test]
fn redirected_stdout_is_markdown_unless_json_is_explicitly_requested() {
    let dir = fixture();
    let (base, worker) = server(2, |_, request| {
        assert_eq!(request.method, "GET");
        assert_eq!(request.path, ROUTE);
        assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
        (200, ok(detail()))
    });
    let args = ["collections", "export", NAME, "--stdout"];
    let raw = bounded_output(command_without_json(dir.path(), &base, &args));
    let stdout = String::from_utf8(raw.stdout).unwrap();
    let stderr = String::from_utf8(raw.stderr).unwrap();
    assert!(raw.status.success(), "stdout: {stdout}\nstderr: {stderr}");
    assert!(stderr.is_empty(), "stderr: {stderr}");
    assert!(stdout.starts_with("# Cloud release review\n"));
    assert!(stdout.contains("Current account instructions"));
    assert!(stdout.contains("scrutiny"));
    assert!(!stdout.contains(TOKEN));
    assert!(serde_json::from_str::<Value>(&stdout).is_err());

    let structured = run(dir.path(), &base, &args, true);
    assert_eq!(structured["success"], true);
    assert_eq!(structured["collection"], NAME);
    assert_eq!(structured["exported"][0]["id"], CLOUD);
    assert_eq!(structured["exported"][1]["id"], "idea-wizard");
    let private = structured["exported"][0]["content"].as_str().unwrap();
    let public = structured["exported"][1]["content"].as_str().unwrap();
    assert!(private.contains("https://pro.jeffreysprompts.com"));
    assert!(public.contains("https://jeffreysprompts.com/prompts/idea-wizard"));
    assert_eq!(stdout, format!("{private}\n---\n\n{public}"));
    assert_eq!(fs::read_dir(dir.path().join("work")).unwrap().count(), 0);
    no_requests(&worker.join().unwrap());
}

#[test]
fn complete_empty_collection_is_a_successful_empty_result_and_export() {
    let dir = fixture();
    let (base, worker) = server(4, |n, _| {
        if n == 0 {
            return (200, ok(json!({"collections":[]})));
        }
        let mut empty = summary(0);
        empty["prompts"] = json!([]);
        empty["items"] = json!([]);
        (200, ok(empty))
    });
    assert_eq!(run(dir.path(), &base, &["collections"], true)["count"], 0);
    let shown = run(dir.path(), &base, &["collections", NAME], true);
    assert_eq!(shown["count"], 0);
    assert_eq!(shown["items"], json!([]));
    for args in [
        vec!["collections", "export", NAME, "--stdout"],
        vec!["collections", NAME, "--export"],
    ] {
        let output = run(dir.path(), &base, &args, true);
        assert_eq!(output["success"], true);
        assert_eq!(output["exported"], json!([]));
        assert_eq!(output["count"], 0);
        assert_eq!(output["collection"], NAME);
    }
    assert_eq!(fs::read_dir(dir.path().join("work")).unwrap().count(), 0);
    no_requests(&worker.join().unwrap());
}

#[test]
fn legacy_member_resolution_and_token_refresh_share_the_collection_session() {
    let dir = fixture();
    let path = credentials(dir.path(), "collections-token-a");
    let (base, worker) = server(4, |n, request| match n {
        0 => {
            assert_eq!(request.path, ROUTE);
            assert_eq!(request.bearer, "Bearer collections-token-a");
            let mut data = detail();
            data.as_object_mut().unwrap().remove("items");
            (200, ok(data))
        }
        1 => {
            assert_eq!(
                request.path,
                format!("/api/cli/prompts/{CLOUD}?source=user")
            );
            assert_eq!(request.bearer, "Bearer collections-token-a");
            (401, json!({"ok":false,"error":{"message":"Expired"}}))
        }
        2 => {
            assert_eq!(request.path, "/api/cli/token/refresh");
            assert_eq!(request.method, "POST");
            assert_eq!(
                request.body,
                json!({"refresh_token":"collections-refresh","client_id":"jfp-cli"})
            );
            (200, credential_data("collections-token-b"))
        }
        _ => {
            assert_eq!(
                request.path,
                format!("/api/cli/prompts/{CLOUD}?source=user")
            );
            assert_eq!(request.bearer, "Bearer collections-token-b");
            let mut prompt = cloud();
            prompt["source"] = json!("user");
            (200, ok(prompt))
        }
    });
    let mut export = command(
        dir.path(),
        &base,
        &["collections", "export", NAME, "--stdout"],
    );
    export.env_remove("JFP_TOKEN");
    let output = result(export, true);
    assert_eq!(output["count"], 2);
    assert!(
        output["exported"][0]["content"]
            .as_str()
            .unwrap()
            .contains("Current account instructions")
    );
    let stored: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(stored["access_token"], "collections-token-b");
    no_requests(&worker.join().unwrap());
}

#[test]
fn an_independent_login_during_collection_reads_or_mutations_cannot_publish_success() {
    for mutate in [false, true] {
        let dir = fixture();
        let path = credentials(dir.path(), "collections-token-a");
        let preserved = dir.path().join("work").join(format!("{CLOUD}.md"));
        fs::write(&preserved, "KEEP EXISTING EXPORT").unwrap();
        let root = dir.path().to_owned();
        let (base, worker) = server(1, move |_, request| {
            assert_eq!(request.bearer, "Bearer collections-token-a");
            credentials(&root, "collections-token-independent");
            if mutate {
                assert_eq!(request.method, "POST");
                (201, ok(summary(0)))
            } else {
                assert_eq!(request.method, "GET");
                (200, ok(detail()))
            }
        });
        let args = if mutate {
            vec!["collections", "create", NAME]
        } else {
            vec!["collections", "export", NAME]
        };
        let mut command = command(dir.path(), &base, &args);
        command.env_remove("JFP_TOKEN");
        let output = result(command, false);
        assert_eq!(output["code"], "session_changed");
        assert!(output.get("created").is_none() && output.get("exported").is_none());
        assert_eq!(
            fs::read_to_string(&preserved).unwrap(),
            "KEEP EXISTING EXPORT"
        );
        assert_eq!(fs::read_dir(dir.path().join("work")).unwrap().count(), 1);
        let stored: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
        assert_eq!(stored["access_token"], "collections-token-independent");
        no_requests(&worker.join().unwrap());
    }
}
