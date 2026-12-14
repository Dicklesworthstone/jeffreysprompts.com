//! Pack lifecycle and failures through the executable, HTTP, and the native cache.
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use rusqlite::{Connection, OpenFlags};
use serde_json::{Value, json};
use tempfile::tempdir;

const PACK: &str = "release-pack";
const PROMPT: &str = "aaaaaaaa-1111-4111-8111-111111111111";
const TOKEN: &str = "pack-validation-token";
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
                    Err(error) => panic!("Missing pack request {n}: {error}"),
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
            assert!(length <= 64 * 1024);
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
            drop(reader);
            let (status, value) = handler(
                n,
                Request {
                    method: request[0].to_owned(),
                    path: request[1].to_owned(),
                    bearer,
                    body: if body.is_empty() {
                        Value::Null
                    } else {
                        serde_json::from_slice(&body).unwrap()
                    },
                },
            );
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
        "Pack command exceeded 15 seconds: {}",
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
        "pack-stored-token",
        "pack-other-login",
        "pack-refresh-secret",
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

fn page(kind: &str, rows: Vec<Value>) -> Value {
    ok(json!({kind:rows,"pagination":{"page":1,"limit":100,"total":rows.len(),"hasMore":false}}))
}

fn rich_prompt(version: u8) -> Value {
    json!({"id":PROMPT,"title":"Release review","version":version,
    "content":format!("Revision {version}: ") + "{{MODE}} / {{INPUT}}",
    "metadata":{
        "author":"Release author","category":"testing","tags":["release"],
        "whenToUse":["Before shipping"],"tips":["Verify the source"],
        "variables":[
            {"name":"MODE","label":"Mode","type":"select","required":true,"options":["careful","fast"],"default":"careful"},
            {"name":"INPUT","label":"Input","type":"file","required":true,"default":"server-selected.txt"}
        ]
    }})
}

fn account_prompt(version: u8) -> Value {
    let mut prompt = rich_prompt(version);
    prompt["source"] = json!("pack");
    prompt["sources"] = json!(["pack"]);
    prompt
}

fn install_receipt(already: bool) -> Value {
    ok(json!({"installed":true,"packId":PACK,"alreadyInstalled":already,"installedAt":DATE}))
}

fn install_reply(
    step: usize,
    request: &Request,
    version: u8,
    preview: Value,
    account: Value,
) -> (u16, Value) {
    match step {
        0 => {
            assert_eq!(request.method, "POST");
            assert_eq!(
                request.path,
                format!("/api/cli/premium-packs/{PACK}/install")
            );
            assert!(request.body.is_null());
            (200, install_receipt(version > 1))
        }
        1 => {
            assert_eq!(request.method, "GET");
            assert_eq!(request.path, format!("/api/cli/premium-packs/{PACK}"));
            (
                200,
                ok(json!({"pack":{
                    "id":PACK,"title":"Release pack","version":format!("{version}.0.0"),
                    "promptCount":1,"isInstalled":true,"installedAt":DATE,"publishedAt":DATE,
                    "prompts":[preview]
                }})),
            )
        }
        2 => {
            assert_eq!(request.method, "GET");
            assert!(request.path.starts_with("/api/cli/prompts?"));
            (200, page("prompts", vec![account]))
        }
        3 => {
            assert_eq!(request.method, "GET");
            assert!(request.path.starts_with("/api/cli/saved?"));
            (200, page("saved", vec![]))
        }
        _ => panic!("Unexpected install request"),
    }
}

fn database(root: &Path) -> PathBuf {
    let paths: Vec<_> = fs::read_dir(root.join(".config/jfp/library/native"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "sqlite3")
        })
        .collect();
    assert_eq!(paths.len(), 1);
    paths[0].clone()
}

type CachedState = (String, Vec<u8>, Option<String>, String, Vec<u8>);

fn cached_state(path: &Path) -> CachedState {
    let database = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let (synced_at, records): (String, Vec<u8>) = database
        .query_row(
            "SELECT synced_at, records FROM account_snapshot WHERE singleton=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    let (version, cached_at, members): (Option<String>, String, Vec<u8>) = database
        .query_row(
            "SELECT version, cached_at, members FROM pack_cache WHERE pack_id=?1",
            [PACK],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    (synced_at, records, version, cached_at, members)
}

fn credentials(root: &Path, token: &str) -> PathBuf {
    let path = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(
        &path,
        json!({
            "access_token":token,"refresh_token":"pack-refresh-secret",
            "user_id":"account-a","email":"owner@example.org","tier":"premium",
            "expires_at":"2099-01-01T00:00:00Z"
        })
        .to_string(),
    )
    .unwrap();
    path
}

#[test]
fn authored_select_and_file_constraints_must_survive_the_full_account_download() {
    for mismatch in [
        "select-options",
        "file-required",
        "missing-variables",
        "explicit-empty",
    ] {
        let dir = tempdir().unwrap();
        let (base, worker) = server(8, move |n, request| {
            assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
            let version = if n < 4 { 1 } else { 2 };
            let mut preview = rich_prompt(version);
            let mut account = account_prompt(version);
            if version == 2 {
                match mismatch {
                    "select-options" => {
                        account["metadata"]["variables"][0]["options"] = json!(["careful"])
                    }
                    "file-required" => {
                        account["metadata"]["variables"][1]["required"] = json!(false)
                    }
                    "missing-variables" => {
                        account["metadata"]
                            .as_object_mut()
                            .unwrap()
                            .remove("variables");
                    }
                    "explicit-empty" => preview["metadata"]["variables"] = json!([]),
                    _ => unreachable!(),
                }
            }
            install_reply(n % 4, &request, version, preview, account)
        });
        let installed = run(dir.path(), &base, &["packs", "install", PACK], true);
        assert_eq!(installed["cache"]["ok"], true);
        let path = database(dir.path());
        let before = cached_state(&path);
        assert_eq!(before.2.as_deref(), Some("1.0.0"));

        let failed = run(dir.path(), &base, &["packs", "update", PACK], false);
        assert_eq!(
            failed["code"], "cache_update_failed",
            "{mismatch}: {failed}"
        );
        assert_eq!(failed["installed"], true);
        assert_eq!(failed["cache"]["ok"], false);
        assert_eq!(cached_state(&path), before, "{mismatch}");

        // The earlier complete snapshot remains usable with its authored
        // constraints; failed downloads never replace it with optional text.
        let shown = run(
            dir.path(),
            &base,
            &["show", PROMPT, "--prompt-source", "cache"],
            true,
        );
        assert_eq!(shown["version"], "1");
        assert_eq!(shown["variables"][0]["type"], "select");
        assert_eq!(shown["variables"][0]["options"], json!(["careful", "fast"]));
        assert_eq!(shown["variables"][1]["type"], "file");
        assert_eq!(shown["variables"][1]["required"], true);
        assert!(shown["variables"][1]["default"].is_null());
        let source = dir.path().join("source.txt");
        fs::write(&source, "local excerpt").unwrap();
        let file = format!("INPUT={}", source.display());
        let rendered = run(
            dir.path(),
            &base,
            &[
                "render",
                PROMPT,
                "--prompt-source",
                "cache",
                "--var",
                "MODE=careful",
                "--var",
                &file,
            ],
            true,
        );
        assert_eq!(rendered["rendered"], "Revision 1: careful / local excerpt");
        no_requests(&worker.join().unwrap());
    }
}

#[test]
fn sparse_pack_previews_accept_richer_authoritative_templates_and_cache_their_constraints() {
    let dir = tempdir().unwrap();
    let (base, worker) = server(4, |n, request| {
        assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
        let mut preview = rich_prompt(1);
        preview.as_object_mut().unwrap().remove("metadata");
        install_reply(n, &request, 1, preview, account_prompt(1))
    });
    let installed = run(dir.path(), &base, &["packs", "subscribe", PACK], true);
    assert_eq!(installed["action"], "subscribe");
    assert_eq!(installed["cache"]["ok"], true);
    assert_eq!(installed["cache"]["version"], "1.0.0");
    let shown = run(
        dir.path(),
        &base,
        &["show", PROMPT, "--prompt-source", "cache"],
        true,
    );
    assert_eq!(shown["author"], "Release author");
    assert_eq!(shown["tips"], json!(["Verify the source"]));
    assert_eq!(shown["variables"][0]["type"], "select");
    assert_eq!(shown["variables"][0]["required"], true);
    assert_eq!(shown["variables"][0]["options"], json!(["careful", "fast"]));
    assert_eq!(shown["variables"][1]["type"], "file");
    assert_eq!(shown["variables"][1]["required"], true);
    assert!(shown["variables"][1]["default"].is_null());

    let source = dir.path().join("source.txt");
    fs::write(&source, "checked locally").unwrap();
    let file = format!("INPUT={}", source.display());
    let invalid = run(
        dir.path(),
        &base,
        &[
            "render",
            PROMPT,
            "--prompt-source",
            "cache",
            "--var",
            "MODE=unlisted",
            "--var",
            &file,
        ],
        false,
    );
    assert_eq!(invalid["error"], "invalid_variables");
    let rendered = run(
        dir.path(),
        &base,
        &[
            "render",
            PROMPT,
            "--prompt-source",
            "cache",
            "--var",
            "MODE=fast",
            "--var",
            &file,
        ],
        true,
    );
    assert_eq!(rendered["rendered"], "Revision 1: fast / checked locally");
    no_requests(&worker.join().unwrap());
}

#[test]
fn malformed_or_mismatched_mutation_receipts_never_trigger_followup_downloads_or_cache_changes() {
    let dir = tempdir().unwrap();
    let cases: Vec<(&str, Value)> = vec![
        (
            "update",
            ok(json!({"installed":true,"packId":"other-pack"})),
        ),
        ("install", ok(json!({"installed":true}))),
        ("subscribe", ok(json!({"installed":false,"packId":PACK}))),
        (
            "update",
            ok(json!({"installed":true,"packId":PACK,"alreadyInstalled":"yes"})),
        ),
        (
            "update",
            ok(json!({"installed":true,"packId":PACK,"installedAt":"not-a-date"})),
        ),
        (
            "update",
            json!({"ok":false,"data":{"installed":true,"packId":PACK}}),
        ),
        (
            "uninstall",
            ok(json!({"uninstalled":true,"removed":true,"packId":"other-pack"})),
        ),
        (
            "remove",
            ok(json!({"uninstalled":false,"removed":true,"packId":PACK})),
        ),
        (
            "unsubscribe",
            ok(json!({"uninstalled":true,"removed":"true","packId":PACK})),
        ),
        ("uninstall", ok(json!({"uninstalled":true,"packId":PACK}))),
    ];
    let replies = cases.clone();
    let (base, worker) = server(4 + replies.len(), move |n, request| {
        assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
        if n < 4 {
            return install_reply(n, &request, 1, rich_prompt(1), account_prompt(1));
        }
        let (action, receipt) = &replies[n - 4];
        let remove = matches!(*action, "uninstall" | "remove" | "unsubscribe");
        assert_eq!(request.method, if remove { "DELETE" } else { "POST" });
        assert_eq!(
            request.path,
            format!("/api/cli/premium-packs/{PACK}/install")
        );
        assert!(request.body.is_null());
        (if remove { 200 } else { 201 }, receipt.clone())
    });
    assert_eq!(
        run(dir.path(), &base, &["packs", "install", PACK], true)["cache"]["ok"],
        true
    );
    let path = database(dir.path());
    let before = cached_state(&path);
    for (action, _) in cases {
        let output = run(dir.path(), &base, &["packs", action, PACK], false);
        assert_eq!(output["code"], "invalid_response", "{action}: {output}");
        assert!(output.get("installed").is_none() && output.get("uninstalled").is_none());
        assert!(output.get("cache").is_none());
        assert_eq!(cached_state(&path), before, "{action}");
    }
    no_requests(&worker.join().unwrap());
}

#[test]
fn an_independent_login_during_snapshot_download_cannot_replace_the_previous_pack_cache() {
    for (changed_at, status) in [(2_usize, 200_u16), (2, 401), (3, 200)] {
        let dir = tempdir().unwrap();
        let session_path = credentials(dir.path(), "pack-stored-token");
        let root = dir.path().to_owned();
        let (base, worker) = server(4 + changed_at + 1, move |n, request| {
            assert_eq!(request.bearer, "Bearer pack-stored-token");
            if n < 4 {
                return install_reply(n, &request, 1, rich_prompt(1), account_prompt(1));
            }
            let step = n - 4;
            let response = install_reply(step, &request, 2, rich_prompt(2), account_prompt(2));
            if step == changed_at {
                // The user is unchanged, but this is a separate login. It must
                // win over both successful headers and a rejected page request.
                credentials(&root, "pack-other-login");
                if status == 401 {
                    return (
                        401,
                        json!({"ok":false,"error":{"message":"Session expired"}}),
                    );
                }
            }
            response
        });
        let mut install = command(dir.path(), &base, &["packs", "install", PACK]);
        install.env_remove("JFP_TOKEN");
        assert_eq!(result(install, true)["cache"]["ok"], true);
        let path = database(dir.path());
        let before = cached_state(&path);
        let mut update = command(dir.path(), &base, &["packs", "update", PACK]);
        update.env_remove("JFP_TOKEN");
        let output = result(update, false);
        assert_eq!(
            output["code"], "session_changed",
            "page {changed_at}, status {status}: {output}"
        );
        assert!(output.get("installed").is_none() && output.get("cache").is_none());
        assert_eq!(cached_state(&path), before);
        let stored: Value = serde_json::from_slice(&fs::read(session_path).unwrap()).unwrap();
        assert_eq!(stored["access_token"], "pack-other-login");
        assert_eq!(stored["user_id"], "account-a");
        // A stale-page continuation, refresh, or replay would leave a queued
        // connection on the listener, which intentionally remains open.
        no_requests(&worker.join().unwrap());
    }
}

fn lifecycle_prompt(id: &str, version: u8, sources: &[&str]) -> Value {
    json!({
        "id":id,"title":format!("Review {id}"),"version":version,
        "content":format!("Revision {version}: ") + "{{TARGET}}",
        "category":"testing","source":sources.first(),"sources":sources,
        "variables":[{"name":"TARGET","label":"Target","type":"text","required":true}]
    })
}

fn lifecycle_pack(version: u8, installed: bool, prompts: Vec<Value>) -> Value {
    json!({
        "id":PACK,"title":"Release pack","version":format!("{version}.0.0"),
        "promptCount":prompts.len(),"isInstalled":installed,
        "changelog":"Added templated review.","prompts":prompts
    })
}

#[test]
fn browse_install_update_and_offline_use_follow_actual_downloaded_versions() {
    const ID: &str = "private-pack-template";
    let dir = tempdir().unwrap();
    let (base, worker) = server(16, move |n, request| {
        assert_eq!(
            request.bearer,
            format!(
                "Bearer {}",
                if n == 13 {
                    "other-account-token"
                } else {
                    TOKEN
                }
            )
        );
        match n {
            0 | 7 | 12 | 13 => {
                assert_eq!(request.method, "GET");
                assert_eq!(
                    request.path,
                    if n == 0 {
                        "/api/cli/premium-packs"
                    } else {
                        "/api/cli/premium-packs?installed=true"
                    }
                );
                let mut pack = lifecycle_pack(
                    if n == 0 { 1 } else { 2 },
                    n != 0,
                    vec![lifecycle_prompt(ID, 1, &["pack"])],
                );
                pack.as_object_mut().unwrap().remove("prompts");
                (200, ok(json!({"packs":[pack],"installedOnly":n != 0})))
            }
            1 | 2 => {
                assert_eq!(request.method, "GET");
                assert_eq!(request.path, format!("/api/cli/premium-packs/{PACK}"));
                let mut preview = lifecycle_prompt(ID, 1, &[]);
                preview["content"] = json!("");
                (
                    200,
                    ok(json!({"pack":lifecycle_pack(1, false, vec![preview])})),
                )
            }
            3 | 8 | 14 => {
                assert_eq!(request.method, "POST");
                assert_eq!(
                    request.path,
                    format!("/api/cli/premium-packs/{PACK}/install")
                );
                assert_eq!(
                    request.body,
                    if n == 3 {
                        json!({"tool":"claude-code"})
                    } else {
                        Value::Null
                    }
                );
                (200, install_receipt(n != 3))
            }
            4 | 9 => {
                assert_eq!(request.method, "GET");
                assert_eq!(request.path, format!("/api/cli/premium-packs/{PACK}"));
                let version = if n == 4 { 1 } else { 2 };
                (
                    200,
                    ok(
                        json!({"pack":lifecycle_pack(version, true, vec![lifecycle_prompt(ID, version, &["pack"])])}),
                    ),
                )
            }
            5 | 10 => {
                assert_eq!(request.method, "GET");
                assert!(request.path.starts_with("/api/cli/prompts?"));
                (
                    200,
                    page(
                        "prompts",
                        vec![lifecycle_prompt(ID, if n == 5 { 1 } else { 2 }, &["pack"])],
                    ),
                )
            }
            6 | 11 => {
                assert_eq!(request.method, "GET");
                assert!(request.path.starts_with("/api/cli/saved?"));
                (200, page("saved", vec![]))
            }
            15 => {
                assert_eq!(request.method, "GET");
                assert_eq!(request.path, format!("/api/cli/premium-packs/{PACK}"));
                (503, json!({"error":"temporarily unavailable"}))
            }
            _ => unreachable!(),
        }
    });
    let available = run(dir.path(), &base, &["packs"], true);
    assert_eq!(available["updatesAvailable"], 0);
    assert!(available["packs"][0]["cachedVersion"].is_null());
    let preview = run(dir.path(), &base, &["packs", "info", PACK], true);
    assert_eq!(preview["pack"]["prompts"][0]["id"], ID);
    assert!(preview["pack"]["prompts"][0].get("content").is_none());
    let changelog = run(dir.path(), &base, &["packs", "changelog", PACK], true);
    assert_eq!(changelog["hasChangelog"], true);
    assert_eq!(changelog["changelog"], "Added templated review.");
    let installed = run(
        dir.path(),
        &base,
        &["packs", "subscribe", PACK, "--tool", " claude-code "],
        true,
    );
    assert_eq!(installed["action"], "subscribe");
    assert_eq!(installed["cache"]["ok"], true);
    assert_eq!(installed["cache"]["version"], "1.0.0");
    assert_eq!(
        run(
            dir.path(),
            &base,
            &[
                "render",
                ID,
                "--prompt-source",
                "cache",
                "--var",
                "TARGET=Atlas"
            ],
            true
        )["rendered"],
        "Revision 1: Atlas"
    );
    let pending = run(dir.path(), &base, &["packs", "--installed"], true);
    assert_eq!(pending["updatesAvailable"], 1);
    assert_eq!(pending["packs"][0]["cachedVersion"], "1.0.0");
    let updated = run(dir.path(), &base, &["packs", "update", PACK], true);
    assert_eq!(updated["alreadyInstalled"], true);
    assert_eq!(updated["cache"]["version"], "2.0.0");
    assert_eq!(updated["cache"]["previousVersion"], "1.0.0");
    assert_eq!(
        run(
            dir.path(),
            &base,
            &[
                "render",
                ID,
                "--prompt-source",
                "cache",
                "--var",
                "TARGET=Atlas"
            ],
            true
        )["rendered"],
        "Revision 2: Atlas"
    );
    let current = run(dir.path(), &base, &["packs", "list", "--installed"], true);
    assert_eq!(current["updatesAvailable"], 0);
    assert_eq!(current["packs"][0]["cachedVersion"], "2.0.0");
    assert!(current["packs"][0]["cachedAt"].is_string());
    let mut other = command(dir.path(), &base, &["packs", "--installed"]);
    other.env("JFP_TOKEN", "other-account-token");
    let other = result(other, true);
    assert_eq!(other["updatesAvailable"], 1);
    assert!(other["packs"][0]["cachedVersion"].is_null());
    let mut other = command(dir.path(), &base, &["show", ID, "--prompt-source", "cache"]);
    other.env("JFP_TOKEN", "other-account-token");
    assert_eq!(result(other, false)["error"], "offline_scope_unavailable");
    let before = cached_state(&database(dir.path()));
    let failed = run(dir.path(), &base, &["packs", "update", PACK], false);
    assert_eq!(failed["code"], "cache_update_failed");
    assert_eq!(failed["installed"], true);
    assert_eq!(failed["cache"]["ok"], false);
    assert_eq!(cached_state(&database(dir.path())), before);
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["show", ID, "--prompt-source", "cache"],
            true
        )["content"],
        "Revision 2: {{TARGET}}"
    );
    no_requests(&worker.join().unwrap());
}

#[test]
fn uninstall_preserves_other_pack_owned_and_saved_memberships() {
    let dir = tempdir().unwrap();
    let (base, worker) = server(7, |n, request| {
        assert_eq!(request.bearer, format!("Bearer {TOKEN}"));
        let original = || {
            vec![
                lifecycle_prompt("shared-pack-prompt", 1, &["pack"]),
                lifecycle_prompt("owned-prompt", 1, &["mine", "pack"]),
                lifecycle_prompt("bookmarked-prompt", 1, &["pack"]),
                lifecycle_prompt("removed-prompt", 1, &["pack"]),
            ]
        };
        match n {
            0 => {
                assert_eq!(request.method, "POST");
                assert_eq!(
                    request.path,
                    format!("/api/cli/premium-packs/{PACK}/install")
                );
                (200, install_receipt(false))
            }
            1 => {
                assert_eq!(request.method, "GET");
                assert_eq!(request.path, format!("/api/cli/premium-packs/{PACK}"));
                (200, ok(json!({"pack":lifecycle_pack(1, true, original())})))
            }
            2 | 5 => {
                assert_eq!(request.method, "GET");
                assert!(request.path.starts_with("/api/cli/prompts?"));
                let rows = if n == 2 {
                    original()
                } else {
                    vec![
                        lifecycle_prompt("shared-pack-prompt", 1, &["pack"]),
                        lifecycle_prompt("owned-prompt", 1, &["mine"]),
                    ]
                };
                (200, page("prompts", rows))
            }
            3 | 6 => {
                assert_eq!(request.method, "GET");
                assert!(request.path.starts_with("/api/cli/saved?"));
                (
                    200,
                    page(
                        "saved",
                        vec![json!({
                            "promptId":"bookmarked-prompt","savedAt":DATE,
                            "prompt":lifecycle_prompt("bookmarked-prompt", 1, &[]),
                            "tags":["keep"],"personalRating":4.5
                        })],
                    ),
                )
            }
            4 => {
                assert_eq!(request.method, "DELETE");
                assert_eq!(
                    request.path,
                    format!("/api/cli/premium-packs/{PACK}/install")
                );
                assert!(request.body.is_null());
                (
                    200,
                    ok(json!({"uninstalled":true,"removed":true,"packId":PACK})),
                )
            }
            _ => unreachable!(),
        }
    });
    assert_eq!(
        run(dir.path(), &base, &["packs", "install", PACK], true)["cache"]["ok"],
        true
    );
    let removed = run(dir.path(), &base, &["packs", "unsubscribe", PACK], true);
    assert_eq!(removed["uninstalled"], true);
    assert_eq!(removed["cache"]["ok"], true);
    for id in ["shared-pack-prompt", "owned-prompt", "bookmarked-prompt"] {
        assert_eq!(
            run(
                dir.path(),
                &base,
                &["show", id, "--prompt-source", "cache"],
                true
            )["id"],
            id
        );
    }
    assert_eq!(
        run(
            dir.path(),
            &base,
            &["show", "removed-prompt", "--prompt-source", "cache"],
            false
        )["error"],
        "not_found"
    );
    let mine = run(dir.path(), &base, &["list", "--mine", "--offline"], true);
    assert_eq!(mine["prompts"].as_array().unwrap().len(), 1);
    assert_eq!(mine["prompts"][0]["id"], "owned-prompt");
    let saved = run(dir.path(), &base, &["list", "--saved", "--offline"], true);
    assert_eq!(saved["prompts"].as_array().unwrap().len(), 1);
    assert_eq!(saved["prompts"][0]["id"], "bookmarked-prompt");
    let database =
        Connection::open_with_flags(database(dir.path()), OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    assert_eq!(
        database
            .query_row("SELECT COUNT(*) FROM pack_cache", [], |row| row
                .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let records: Vec<u8> = database
        .query_row(
            "SELECT records FROM account_snapshot WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let records: Vec<Value> = serde_json::from_slice(&records).unwrap();
    let shared = records
        .iter()
        .find(|record| record["prompt"]["id"] == "shared-pack-prompt")
        .unwrap();
    assert_eq!(shared["sources"], json!(["pack"]));
    no_requests(&worker.join().unwrap());
}
