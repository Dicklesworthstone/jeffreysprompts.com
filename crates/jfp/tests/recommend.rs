//! Recommendation behavior through real CLI processes and account snapshots.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;

fn listener() -> (String, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    (
        format!("http://{}/api", listener.local_addr().unwrap()),
        listener,
    )
}

fn server(
    count: usize,
    mut handler: impl FnMut(usize, &str, &str, &str, Value) -> Value + Send + 'static,
) -> (String, thread::JoinHandle<TcpListener>) {
    let (base, listener) = listener();
    let worker = thread::spawn(move || {
        for index in 0..count {
            let deadline = Instant::now() + Duration::from_secs(8);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("Missing recommendation request {index}: {error}"),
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
            let request: Vec<_> = lines[0].split_whitespace().collect();
            let header = |name: &str| {
                lines
                    .iter()
                    .skip(1)
                    .filter_map(|line| line.split_once(':'))
                    .find(|(key, _)| key.eq_ignore_ascii_case(name))
                    .map(|(_, value)| value.trim())
            };
            let size: usize = header("content-length")
                .map(|value| value.parse().unwrap())
                .unwrap_or(0);
            assert!(size < 64 * 1024);
            let mut bytes = vec![0; size];
            reader.read_exact(&mut bytes).unwrap();
            let data = if size == 0 {
                Value::Null
            } else {
                serde_json::from_slice(&bytes).unwrap()
            };
            let reply = handler(
                index,
                request[0],
                request[1],
                header("authorization").unwrap_or(""),
                data,
            )
            .to_string();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{reply}",
                reply.len()
            )
            .unwrap();
        }
        listener
    });
    (base, worker)
}

fn session(
    root: &Path,
    user: &str,
    token: &str,
    tier: &str,
    expiry: &str,
    refresh: Option<&str>,
) -> PathBuf {
    let path = root.join(".config/jfp/credentials.json");
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut data = json!({"access_token":token,"user_id":user,"email":format!("{user}@example.org"),
        "tier":tier,"expires_at":expiry});
    if let Some(refresh) = refresh {
        data["refresh_token"] = json!(refresh);
    }
    fs::write(&path, data.to_string()).unwrap();
    path
}

fn command(root: &Path, base: &str, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .current_dir(root)
        .env("JFP_HOME", root)
        .env("JFP_PREMIUM_API_URL", base)
        .env_remove("JFP_TOKEN")
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .args(args)
        .arg("--json");
    command
}

fn result(mut command: Command, success: bool) -> Value {
    let mut child = command.spawn().unwrap();
    // Drain both pipes while waiting: the 50-result response can exceed the
    // operating system's pipe capacity, even though it is a bounded payload.
    let drain = |mut pipe: Box<dyn Read + Send>| {
        thread::spawn(move || {
            let mut bytes = Vec::new();
            pipe.read_to_end(&mut bytes).unwrap();
            bytes
        })
    };
    let stdout = drain(Box::new(child.stdout.take().unwrap()));
    let stderr = drain(Box::new(child.stderr.take().unwrap()));
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut timed_out = false;
    loop {
        if child.try_wait().unwrap().is_some() {
            break;
        }
        if Instant::now() >= deadline {
            child.kill().unwrap();
            timed_out = true;
            break;
        }
        thread::sleep(Duration::from_millis(5));
    }
    let status = child.wait().unwrap();
    let stdout = String::from_utf8(stdout.join().unwrap()).unwrap();
    let stderr = String::from_utf8(stderr.join().unwrap()).unwrap();
    assert!(!timed_out, "Recommendation process timed out: {stderr}");
    assert_eq!(
        status.success(),
        success,
        "stdout: {stdout}\nstderr: {stderr}"
    );
    for secret in ["secret-token", "secret-refresh", "PRIVATE BODY"] {
        assert!(
            !stdout.contains(secret) && !stderr.contains(secret),
            "Unexpected private data in output"
        );
    }
    serde_json::from_str(&stdout).unwrap()
}

fn run(root: &Path, base: &str, args: &[&str], success: bool) -> Value {
    result(command(root, base, args), success)
}

fn prompt(id: &str, tags: &[&str], category: &str) -> Value {
    json!({"id":id,"title":id,"content":"Public template", "description":format!("Description for {id}"),
        "category":category,"tags":tags})
}

fn catalog(root: &Path, base: &str, prompts: Vec<Value>) {
    let path = root.join("recommendation-catalog.jsonl");
    fs::write(
        &path,
        prompts
            .into_iter()
            .map(|prompt| prompt.to_string() + "\n")
            .collect::<String>(),
    )
    .unwrap();
    run(root, base, &["import-jsonl", path.to_str().unwrap()], true);
}

fn ids(output: &Value) -> Vec<&str> {
    output["recommendations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect()
}

fn assert_no_requests(listener: &TcpListener) {
    assert_eq!(
        listener.accept().unwrap_err().kind(),
        std::io::ErrorKind::WouldBlock
    );
}

#[test]
fn recommendations_require_the_entitlement_of_the_active_stored_session() {
    let dir = tempdir().unwrap();
    let (base, listener) = listener();
    assert_eq!(
        run(dir.path(), &base, &["recommend"], false)["code"],
        "not_authenticated"
    );
    session(
        dir.path(),
        "reader",
        "secret-token-a",
        "free",
        "2099-01-01T00:00:00Z",
        None,
    );
    assert_eq!(
        run(dir.path(), &base, &["recommend"], false)["code"],
        "premium_required"
    );
    session(
        dir.path(),
        "reader",
        "secret-token-a",
        "premium",
        "2000-01-01T00:00:00Z",
        None,
    );
    assert_eq!(
        run(dir.path(), &base, &["recommend"], false)["code"],
        "session_expired"
    );
    session(
        dir.path(),
        "reader",
        "secret-token-a",
        "premium",
        "2099-01-01T00:00:00Z",
        None,
    );
    let mut env_session = command(dir.path(), &base, &["recommend"]);
    env_session.env("JFP_TOKEN", "secret-token-different-account");
    assert_eq!(result(env_session, false)["code"], "premium_required");
    assert_no_requests(&listener);
}

#[test]
fn related_mode_and_explicit_preferences_rank_the_real_catalog() {
    let dir = tempdir().unwrap();
    let (base, listener) = listener();
    session(
        dir.path(),
        "reader",
        "secret-token-a",
        "premium",
        "2099-01-01T00:00:00Z",
        None,
    );
    let mut strong = prompt("strong", &["code", "review"], "testing");
    strong["featured"] = json!(true);
    let mut legacy = prompt("legacy-private", &["code", "review"], "testing");
    legacy["saved_at"] = json!("2026-12-01T00:00:00Z");
    legacy["featured"] = json!(true);
    legacy["content"] = json!("PRIVATE BODY legacy");
    catalog(
        dir.path(),
        &base,
        vec![
            prompt("seed", &["code", "review"], "testing"),
            strong,
            legacy,
            prompt("tag-only", &["review"], "workflow"),
            prompt("unrelated", &["other"], "communication"),
        ],
    );
    let related = run(
        dir.path(),
        &base,
        &[
            "recommend",
            "seed",
            "--exclude-tags",
            "review",
            "--limit",
            "2",
        ],
        true,
    );
    assert_eq!(related["mode"], "related");
    assert_eq!(related["seedId"], "seed");
    assert_eq!(ids(&related), vec!["strong", "tag-only"]);
    assert_eq!(
        related["recommendations"][0]["reasons"],
        json!([
            "Similar tags: code, review",
            "Same category: testing",
            "Featured prompt"
        ])
    );
    assert!(related["warning"].as_str().unwrap().contains("ignored"));
    let personalized = run(
        dir.path(),
        &base,
        &[
            "recommend",
            "--prefer-tags",
            " REVIEW, ",
            "--exclude-categories",
            "testing",
        ],
        true,
    );
    assert_eq!(personalized["mode"], "for_you");
    assert_eq!(ids(&personalized), vec!["tag-only"]);
    assert_eq!(
        personalized["recommendations"][0]["reasons"],
        json!(["Matches your preferences: review"])
    );
    let excluded = run(
        dir.path(),
        &base,
        &[
            "recommend",
            "--exclude-categories",
            "testing,workflow,communication",
        ],
        true,
    );
    assert!(ids(&excluded).is_empty());
    assert_eq!(excluded["mode"], "for_you");
    assert_eq!(
        run(dir.path(), &base, &["recommend", "missing"], false)["code"],
        "prompt_not_found"
    );
    assert_eq!(
        run(dir.path(), &base, &["recommend", "legacy-private"], false)["code"],
        "prompt_not_found"
    );
    assert_eq!(
        run(dir.path(), &base, &["recommend", "--limit", "0"], false)["code"],
        "invalid_limit"
    );
    assert_no_requests(&listener);
}

#[test]
fn featured_fallback_caps_results_and_orders_equal_scores_consistently() {
    let dir = tempdir().unwrap();
    let (base, listener) = listener();
    session(
        dir.path(),
        "reader",
        "secret-token-a",
        "premium",
        "2099-01-01T00:00:00Z",
        None,
    );
    let mut prompts: Vec<_> = (0..55)
        .rev()
        .map(|n| {
            let mut prompt = prompt(&format!("prompt-{n:02}"), &[], "workflow");
            prompt["title"] = json!("Shared title");
            prompt
        })
        .collect();
    prompts[0]["featured"] = json!(true);
    catalog(dir.path(), &base, prompts);
    let first = run(dir.path(), &base, &["recommend", "--limit", "999"], true);
    assert_eq!(first["mode"], "featured");
    assert_eq!(first["total"], 50);
    assert_eq!(ids(&first)[0], "prompt-54");
    assert_eq!(ids(&first)[1], "prompt-00");
    assert!(first["warning"].as_str().unwrap().contains("jfp sync"));
    assert_eq!(
        first,
        run(dir.path(), &base, &["recommend", "--limit", "999"], true)
    );
    assert_no_requests(&listener);
}

#[test]
fn synced_saves_personalize_without_using_owned_pack_or_bookmark_labels_as_interests() {
    let dir = tempdir().unwrap();
    session(
        dir.path(),
        "reader",
        "secret-token-a",
        "premium",
        "2099-01-01T00:00:00Z",
        None,
    );
    let (base, worker) = server(2, |index, method, path, bearer, _| {
        assert_eq!(method, "GET");
        assert_eq!(bearer, "Bearer secret-token-a");
        let page = |kind, rows: Vec<Value>| {
            json!({"ok":true,"data":{kind:rows,"pagination":{
            "page":1,"limit":100,"total":2,"hasMore":false}}})
        };
        if index == 0 {
            assert_eq!(path, "/api/cli/prompts?page=1&limit=100");
            page(
                "prompts",
                vec![
                    json!({"id":"11111111-1111-4111-8111-111111111111","title":"Owned","content":"PRIVATE BODY owned",
                    "category":"automation","tags":["owned"],"sources":["mine"]}),
                    json!({"id":"22222222-2222-4222-8222-222222222222","title":"Pack","content":"PRIVATE BODY pack",
                    "category":"workflow","tags":["pack"],"sources":["pack"]}),
                ],
            )
        } else {
            assert_eq!(path, "/api/cli/saved?page=1&limit=100");
            let now = chrono::Utc::now().to_rfc3339();
            page(
                "saved",
                vec![
                    json!({"promptId":"33333333-3333-4333-8333-333333333333","savedAt":now,
                    "prompt":{"id":"33333333-3333-4333-8333-333333333333","title":"Saved private","content":"PRIVATE BODY saved",
                        "category":"testing","tags":["review"]},"tags":["personal-label"],"personalRating":5}),
                    json!({"promptId":"saved-public","savedAt":now,"prompt":null}),
                ],
            )
        }
    });
    catalog(
        dir.path(),
        &base,
        vec![
            prompt("saved-public", &["review"], "testing"),
            prompt("review-match", &["review"], "testing"),
            prompt("owned-match", &["owned"], "automation"),
            prompt("pack-match", &["pack"], "workflow"),
            prompt("label-match", &["personal-label"], "communication"),
        ],
    );
    assert_eq!(run(dir.path(), &base, &["sync"], true)["promptCount"], 4);
    let listener = worker.join().unwrap();
    let personalized = run(dir.path(), &base, &["recommend"], true);
    assert_eq!(personalized["mode"], "for_you");
    assert_eq!(ids(&personalized), vec!["review-match"]);
    assert_eq!(
        personalized["recommendations"][0]["reasons"],
        json!([
            "Because you saved prompts tagged: review",
            "Because you saved prompts in testing"
        ])
    );
    assert!(personalized["recommendations"][0].get("content").is_none());

    session(
        dir.path(),
        "other",
        "secret-token-b",
        "premium",
        "2099-01-01T00:00:00Z",
        None,
    );
    assert_eq!(
        run(dir.path(), &base, &["recommend"], true)["mode"],
        "featured"
    );
    session(
        dir.path(),
        "reader",
        "secret-token-rotated",
        "premium",
        "2099-01-01T00:00:00Z",
        None,
    );
    assert_eq!(
        ids(&run(dir.path(), &base, &["recommend"], true)),
        vec!["review-match"]
    );
    let (different_base, different_listener) = self::listener();
    assert_eq!(
        run(dir.path(), &different_base, &["recommend"], true)["mode"],
        "featured"
    );
    assert_no_requests(&listener);
    assert_no_requests(&different_listener);
}

#[test]
fn recommendation_refresh_uses_the_same_account_and_rejects_a_concurrent_replacement() {
    for replace in [false, true] {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let credentials = session(
            &root,
            "reader",
            "secret-token-old",
            "premium",
            "2000-01-01T00:00:00Z",
            Some("secret-refresh-old"),
        );
        let (base, worker) = server(1, move |_, method, path, _, body| {
            assert_eq!(method, "POST");
            assert_eq!(path, "/api/cli/token/refresh");
            assert_eq!(
                body,
                json!({"client_id":"jfp-cli","refresh_token":"secret-refresh-old"})
            );
            if replace {
                session(
                    &root,
                    "other",
                    "secret-token-replacement",
                    "premium",
                    "2099-01-01T00:00:00Z",
                    None,
                );
            }
            json!({"access_token":"secret-token-refreshed","refresh_token":"secret-refresh-new", "user_id":"reader",
                "email":"reader@example.org","tier":"premium","expires_at":"2099-01-01T00:00:00Z"})
        });
        let response = run(
            dir.path(),
            &base,
            &["recommend", "--prefer-categories", "testing"],
            !replace,
        );
        if replace {
            assert_eq!(response["code"], "session_changed");
            assert_eq!(
                serde_json::from_slice::<Value>(&fs::read(credentials).unwrap()).unwrap()["user_id"],
                "other"
            );
        } else {
            assert_eq!(response["mode"], "for_you");
            assert!(response["total"].as_u64().unwrap() > 0);
            assert_eq!(
                serde_json::from_slice::<Value>(&fs::read(credentials).unwrap()).unwrap()["access_token"],
                "secret-token-refreshed"
            );
        }
        assert_no_requests(&worker.join().unwrap());
    }
}
