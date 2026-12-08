//! Exercise native account commands as subprocesses against a real device endpoint.

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;

fn cli(root: &Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_jfp"));
    cmd.arg("--json")
        .env("JFP_HOME", root)
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_TOKEN")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env("NO_PROXY", "127.0.0.1,localhost");
    cmd
}

fn account(email: &str) -> Value {
    json!({"access_token":"private-access", "refresh_token":"private-refresh",
        "email":email, "tier":"premium", "user_id":"account-1", "expires_at":"2099-12-31T23:59:59Z"})
}

fn path(root: &Path) -> PathBuf {
    root.join(".config/jfp/credentials.json")
}

fn events(out: &Output) -> Vec<Value> {
    let stdout = String::from_utf8(out.stdout.clone()).unwrap();
    let stderr = String::from_utf8(out.stderr.clone()).unwrap();
    for secret in ["private-access", "private-refresh", "private-device"] {
        assert!(!stdout.contains(secret) && !stderr.contains(secret));
    }
    stdout
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn device(base: &str) -> Value {
    json!({"device_code":"private-device", "user_code":"ABCD1234", "verification_url":format!("{base}/verify"),
           "expires_in":30, "interval":1})
}

fn server(
    count: usize,
    handle: impl Fn(usize, &str, &str, Value) -> (u16, Value) + Send + 'static,
) -> (String, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let endpoint = base.clone();
    let worker = thread::spawn(move || {
        for i in 0..count {
            let end = Instant::now() + Duration::from_secs(12);
            let mut socket = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < end =>
                    {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("Missing device request {i}: {e}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            assert!(request.starts_with("POST "));
            let mut size = None;
            loop {
                let mut row = String::new();
                reader.read_line(&mut row).unwrap();
                if row == "\r\n" {
                    break;
                }
                if let Some((key, val)) = row.split_once(':') {
                    if key.eq_ignore_ascii_case("content-length") {
                        size = Some(val.trim().parse::<usize>().unwrap());
                    }
                }
            }
            let mut body = vec![0; size.unwrap()];
            reader.read_exact(&mut body).unwrap();
            let (status, data) = handle(
                i,
                &endpoint,
                request.split_whitespace().nth(1).unwrap(),
                serde_json::from_slice(&body).unwrap(),
            );
            let body = data.to_string();
            let _ = write!(
                socket,
                "HTTP/1.1 {status} Status\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
        }
    });
    (base, worker)
}

#[test]
fn device_login_polls_and_persists_a_bun_compatible_session_and_signs_out() {
    let dir = tempdir().unwrap();
    let (base, worker) = server(3, |i, base, path, body| {
        if i == 0 {
            assert_eq!(path, "/api/cli/device-code");
            assert_eq!(body, json!({"client_id":"jfp-cli"}));
            (200, device(base))
        } else {
            assert_eq!(path, "/api/cli/device-token");
            assert_eq!(
                body,
                json!({"client_id":"jfp-cli","device_code":"private-device"})
            );
            if i == 1 {
                (400, json!({"error":"authorization_pending"}))
            } else {
                (200, account("user@example.org"))
            }
        }
    });
    let out = cli(dir.path())
        .env("JFP_PREMIUM_URL", &base)
        .args(["login", "--remote", "--timeout", "9500"])
        .output()
        .unwrap();
    worker.join().unwrap();
    let data = events(&out);
    assert!(out.status.success(), "{data:?}");
    assert_eq!(data.len(), 2);
    assert_eq!(data[0]["verification_url"], format!("{base}/verify"));
    assert_eq!(data[0]["user_code"], "ABCD-1234");
    assert_eq!(data[1]["authenticated"], true);
    let disk = path(dir.path());
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&disk).unwrap()).unwrap(),
        account("user@example.org")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&disk).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    for command in ["whoami", "login"] {
        let out = cli(dir.path()).arg(command).output().unwrap();
        assert!(out.status.success());
        assert_eq!(events(&out)[0]["source"], "credentials_file");
    }
    assert!(cli(dir.path()).arg("logout").status().unwrap().success());
    assert!(!disk.exists());
    let out = cli(dir.path()).arg("whoami").output().unwrap();
    assert!(!out.status.success());
    assert_eq!(events(&out)[0]["code"], "not_authenticated");
}

#[test]
fn environment_token_has_precedence_and_never_overwrites_or_removes_file_credentials() {
    let dir = tempdir().unwrap();
    let xdg = dir.path().join("xdg");
    fs::create_dir_all(xdg.join("jfp")).unwrap();
    let disk = xdg.join("jfp/credentials.json");
    let original = account("stored@example.org").to_string();
    fs::write(&disk, &original).unwrap();
    for (command, success) in [("login", true), ("whoami", true), ("logout", false)] {
        let out = cli(dir.path())
            .env("XDG_CONFIG_HOME", &xdg)
            .env("JFP_TOKEN", "private-access")
            .arg(command)
            .output()
            .unwrap();
        assert_eq!(out.status.success(), success);
        let row = &events(&out)[0];
        assert!(row.get("email").is_none());
        if success {
            assert_eq!(row["source"], "environment");
        }
        assert_eq!(fs::read_to_string(&disk).unwrap(), original);
    }
    let out = cli(dir.path())
        .env("XDG_CONFIG_HOME", xdg)
        .arg("whoami")
        .output()
        .unwrap();
    assert_eq!(events(&out)[0]["email"], "stored@example.org");
}

#[test]
fn a_foreign_verification_url_or_denied_expired_or_malformed_token_never_installs_credentials() {
    let workers: Vec<_> = ["foreign","denied","expired","malformed","time_limit"].into_iter().map(|case| thread::spawn(move || {
        let dir = tempdir().unwrap();
        let (base, worker) = server(if matches!(case,"foreign" | "time_limit") {1} else {2}, move |i, base, _, _| {
            if i == 0 {
                let mut response = device(base);
                if case == "foreign" { response["verification_url"] = json!("https://other.example/verify"); }
                if case == "time_limit" { response["interval"] = json!(3000); }
                return (200,response);
            }
            match case {
                "denied" => (400,json!({"error":"access_denied","error_description":"private-access"})),
                "expired" => { let mut c = account("me@example.org"); c["expires_at"] = json!("2000-01-01T00:00:00Z"); (200,c) }
                _ => (200, json!({"access_token":"private-access"})),
            }
        });
        let timeout = if case == "time_limit" { "550" } else { "5500" };
        let out = cli(dir.path()).env("JFP_PREMIUM_URL",base).args(["login","--timeout",timeout]).output().unwrap();
        worker.join().unwrap();
        assert!(!out.status.success(), "{case}");
        assert!(!path(dir.path()).exists());
        let data = events(&out);
        assert_eq!(data.last().unwrap()["code"],match case {
            "denied" => "access_denied", "time_limit" => "timeout", _ => "invalid_response"
        }, "{case}");
        if case == "foreign" { assert_eq!(data.len(), 1); }
    })).collect();
    for worker in workers {
        worker.join().unwrap();
    }
}

#[test]
fn session_written_by_another_cli_during_poll_survives() {
    let dir = tempdir().unwrap();
    let disk = path(dir.path());
    let replacement = account("other@example.org").to_string();
    let (base, worker) = server(2, move |i, base, _, _| {
        if i == 0 {
            (200, device(base))
        } else {
            fs::write(&disk, &replacement).unwrap();
            (200, account("late@example.org"))
        }
    });
    let out = cli(dir.path())
        .env("JFP_PREMIUM_URL", base)
        .args(["login", "--timeout", "5500"])
        .output()
        .unwrap();
    worker.join().unwrap();
    assert!(!out.status.success());
    assert_eq!(events(&out).last().unwrap()["code"], "session_changed");
    let out = cli(dir.path()).arg("whoami").output().unwrap();
    assert_eq!(events(&out)[0]["email"], "other@example.org");
}
