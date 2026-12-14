//! Exercise native account commands as subprocesses against real local HTTP endpoints.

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
        .env_remove("JFP_PREMIUM_API_URL")
        .env_remove("JFP_PREMIUM_URL")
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
    for secret in [
        "private-access",
        "private-refresh",
        "private-device",
        "rotated-access",
        "rotated-refresh",
    ] {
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
    http_server(count, move |i, base, method, path, _, body| {
        assert_eq!(method, "POST");
        handle(i, base, path, body)
    })
}

fn http_server(
    count: usize,
    handle: impl Fn(usize, &str, &str, &str, Option<&str>, Value) -> (u16, Value) + Send + 'static,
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
                    Err(e) => panic!("Missing account request {i}: {e}"),
                }
            };
            socket
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&socket);
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            let mut size = 0;
            let mut authorization = None;
            loop {
                let mut row = String::new();
                reader.read_line(&mut row).unwrap();
                if row == "\r\n" {
                    break;
                }
                if let Some((key, val)) = row.split_once(':') {
                    if key.eq_ignore_ascii_case("content-length") {
                        size = val.trim().parse::<usize>().unwrap();
                    }
                    if key.eq_ignore_ascii_case("authorization") {
                        authorization = Some(val.trim().to_owned());
                    }
                }
            }
            assert!(size <= 65536);
            let mut body = vec![0; size];
            reader.read_exact(&mut body).unwrap();
            let mut first = request.split_whitespace();
            let (status, data) = handle(
                i,
                &endpoint,
                first.next().unwrap(),
                first.next().unwrap(),
                authorization.as_deref(),
                if size == 0 {
                    Value::Null
                } else {
                    serde_json::from_slice(&body).unwrap()
                },
            );
            let location = data
                .get("location")
                .and_then(Value::as_str)
                .map(|url| format!("Location: {url}\r\n"))
                .unwrap_or_default();
            let body = data.to_string();
            let _ = write!(
                socket,
                "HTTP/1.1 {status} Status\r\n{location}Content-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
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

fn write_account(root: &Path, value: &Value) {
    let disk = path(root);
    fs::create_dir_all(disk.parent().unwrap()).unwrap();
    fs::write(disk, value.to_string()).unwrap();
}

fn profile(user_id: &str) -> Value {
    json!({"ok":true, "data":{"userId":user_id, "email":"verified@example.org", "tier":"free"}})
}

#[test]
fn verification_reads_the_live_environment_identity_without_changing_stored_credentials() {
    let dir = tempdir().unwrap();
    let original = account("stored@example.org");
    write_account(dir.path(), &original);
    let (base, worker) = http_server(1, |_, _, method, route, auth, body| {
        assert_eq!(method, "GET");
        assert_eq!(route, "/custom-api/cli/user");
        assert_eq!(auth, Some("Bearer private-access"));
        assert_eq!(body, Value::Null);
        (200, profile("environment-account"))
    });
    let out = cli(dir.path())
        .env("JFP_TOKEN", "private-access")
        .env("JFP_PREMIUM_API_URL", format!("{base}/custom-api/"))
        .args(["whoami", "--verify"])
        .output()
        .unwrap();
    worker.join().unwrap();
    assert!(out.status.success());
    assert_eq!(
        events(&out),
        vec![json!({
            "authenticated":true, "verified":true, "source":"environment",
            "user_id":"environment-account", "email":"verified@example.org", "tier":"free",
        })]
    );
    assert_eq!(
        fs::read_to_string(path(dir.path())).unwrap(),
        original.to_string()
    );
}

#[test]
fn verification_distinguishes_rejection_from_outages_and_invalid_profiles_without_following_redirects()
 {
    let dir = tempdir().unwrap();
    let sink = TcpListener::bind("127.0.0.1:0").unwrap();
    sink.set_nonblocking(true).unwrap();
    let redirect = format!("http://{}/other", sink.local_addr().unwrap());
    for (status, body, code, authenticated) in [
        (
            401,
            json!({"error":"private-access"}),
            "session_rejected",
            json!(false),
        ),
        (
            503,
            json!({"error":"private-access"}),
            "verification_unavailable",
            Value::Null,
        ),
        (
            302,
            json!({"location":redirect}),
            "verification_unavailable",
            Value::Null,
        ),
        (
            200,
            json!({"ok":true,"data":{"email":"missing@example.org"}}),
            "invalid_response",
            Value::Null,
        ),
        (
            200,
            json!({"userId":"env","email":"invalid","tier":"free"}),
            "invalid_response",
            Value::Null,
        ),
        (
            200,
            json!({"userId":"env","email":"valid@example.org","tier":"invalid"}),
            "invalid_response",
            Value::Null,
        ),
        (
            200,
            json!({"ok":false,"data":profile("env")["data"]}),
            "invalid_response",
            Value::Null,
        ),
        (
            200,
            json!({"oversized":"x".repeat(65537)}),
            "invalid_response",
            Value::Null,
        ),
    ] {
        let (base, worker) = http_server(1, move |_, _, method, route, auth, _| {
            assert_eq!(
                (method, route, auth),
                ("GET", "/api/cli/user", Some("Bearer private-access"))
            );
            (status, body.clone())
        });
        let out = cli(dir.path())
            .env("JFP_TOKEN", "private-access")
            .env("JFP_PREMIUM_URL", base)
            .args(["whoami", "--verify"])
            .output()
            .unwrap();
        worker.join().unwrap();
        assert!(!out.status.success(), "HTTP {status}");
        let data = &events(&out)[0];
        assert_eq!(data["code"], code, "{data}");
        assert_eq!(data["authenticated"], authenticated);
        assert_eq!(data["verified"], false);
        assert!(data.get("email").is_none());
    }
    assert!(sink.accept().is_err(), "verification followed a redirect");
    assert!(!path(dir.path()).exists());
}

#[test]
fn verification_refreshes_expired_or_rejected_sessions_once_and_uses_the_rotated_token() {
    for expired in [false, true] {
        let dir = tempdir().unwrap();
        let mut original = account("stored@example.org");
        if expired {
            original["expires_at"] = json!("2000-01-01T00:00:00Z");
        }
        write_account(dir.path(), &original);
        let (base, worker) = http_server(
            if expired { 2 } else { 3 },
            move |i, _, method, route, auth, body| {
                let refresh_at = if expired { 0 } else { 1 };
                if i < refresh_at {
                    assert_eq!(
                        (method, route, auth),
                        ("GET", "/api/cli/user", Some("Bearer private-access"))
                    );
                    return (401, json!({"error":"rejected"}));
                }
                if i == refresh_at {
                    assert_eq!(
                        (method, route, auth),
                        ("POST", "/api/cli/token/refresh", None)
                    );
                    assert_eq!(
                        body,
                        json!({"client_id":"jfp-cli","refresh_token":"private-refresh"})
                    );
                    let mut rotated = account("stored@example.org");
                    rotated["access_token"] = json!("rotated-access");
                    rotated["refresh_token"] = json!("rotated-refresh");
                    return (200, rotated);
                }
                assert_eq!(
                    (method, route, auth),
                    ("GET", "/api/cli/user", Some("Bearer rotated-access"))
                );
                (200, profile("account-1"))
            },
        );
        let out = cli(dir.path())
            .env("JFP_PREMIUM_URL", base)
            .args(["whoami", "--verify"])
            .output()
            .unwrap();
        worker.join().unwrap();
        assert!(out.status.success(), "{:?}", events(&out));
        assert_eq!(events(&out)[0]["email"], "verified@example.org");
        assert_eq!(events(&out)[0]["source"], "credentials_file");
        assert_eq!(events(&out)[0]["verified"], true);
        let stored: Value = serde_json::from_slice(&fs::read(path(dir.path())).unwrap()).unwrap();
        assert_eq!(stored["access_token"], "rotated-access");
        assert_eq!(stored["refresh_token"], "rotated-refresh");
        assert_eq!(stored["user_id"], "account-1");
    }
}

#[test]
fn verification_survives_an_early_refresh_outage_only_while_access_remains_valid() {
    for expired in [false, true] {
        let dir = tempdir().unwrap();
        let mut original = account("stored@example.org");
        original["expires_at"] = json!(if expired {
            "2000-01-01T00:00:00Z".to_owned()
        } else {
            (chrono::Utc::now() + chrono::Duration::minutes(2)).to_rfc3339()
        });
        write_account(dir.path(), &original);
        let (base, worker) = http_server(
            if expired { 1 } else { 2 },
            |i, _, method, route, auth, _| {
                if i == 0 {
                    assert_eq!(
                        (method, route, auth),
                        ("POST", "/api/cli/token/refresh", None)
                    );
                    return (503, json!({"error":"temporarily unavailable"}));
                }
                assert_eq!(
                    (method, route, auth),
                    ("GET", "/api/cli/user", Some("Bearer private-access"))
                );
                // Both the current API envelope and older direct profiles work.
                (200, profile("account-1")["data"].clone())
            },
        );
        let out = cli(dir.path())
            .env("JFP_PREMIUM_URL", base)
            .args(["whoami", "--verify"])
            .output()
            .unwrap();
        worker.join().unwrap();
        assert_eq!(out.status.success(), !expired);
        let data = &events(&out)[0];
        assert_eq!(data["verified"], !expired);
        if expired {
            assert_eq!(data["code"], "verification_unavailable");
            assert_eq!(data["authenticated"], Value::Null);
        }
        assert_eq!(
            fs::read_to_string(path(dir.path())).unwrap(),
            original.to_string()
        );
    }
}

#[test]
fn verification_does_not_loop_when_the_refreshed_token_is_also_rejected() {
    let dir = tempdir().unwrap();
    write_account(dir.path(), &account("stored@example.org"));
    let (base, worker) = http_server(3, |i, _, method, route, auth, _| {
        if i == 1 {
            assert_eq!(
                (method, route, auth),
                ("POST", "/api/cli/token/refresh", None)
            );
            let mut rotated = account("stored@example.org");
            rotated["access_token"] = json!("rotated-access");
            return (200, rotated);
        }
        assert_eq!((method, route), ("GET", "/api/cli/user"));
        assert_eq!(
            auth,
            Some(if i == 0 {
                "Bearer private-access"
            } else {
                "Bearer rotated-access"
            })
        );
        (401, json!({"error":"rejected"}))
    });
    let out = cli(dir.path())
        .env("JFP_PREMIUM_URL", base)
        .args(["whoami", "--verify"])
        .output()
        .unwrap();
    worker.join().unwrap();
    assert!(!out.status.success());
    assert_eq!(events(&out)[0]["code"], "session_rejected");
    assert_eq!(events(&out)[0]["authenticated"], false);
    assert_eq!(events(&out)[0]["verified"], false);
}

#[test]
fn verification_never_publishes_or_overwrites_a_session_replaced_during_http() {
    for during_refresh in [false, true] {
        let dir = tempdir().unwrap();
        let mut original = account("old@example.org");
        if during_refresh {
            original["expires_at"] = json!("2000-01-01T00:00:00Z");
        }
        write_account(dir.path(), &original);
        let disk = path(dir.path());
        let mut replacement = account("replacement@example.org");
        replacement["user_id"] = json!("account-2");
        replacement["access_token"] = json!("replacement-access");
        let expected = replacement.to_string();
        let (base, worker) = http_server(1, move |_, _, method, route, _, _| {
            assert_eq!(
                (method, route),
                if during_refresh {
                    ("POST", "/api/cli/token/refresh")
                } else {
                    ("GET", "/api/cli/user")
                }
            );
            fs::write(&disk, replacement.to_string()).unwrap();
            (
                200,
                if during_refresh {
                    account("old@example.org")
                } else {
                    profile("account-1")
                },
            )
        });
        let out = cli(dir.path())
            .env("JFP_PREMIUM_URL", base)
            .args(["whoami", "--verify"])
            .output()
            .unwrap();
        worker.join().unwrap();
        assert!(!out.status.success());
        assert_eq!(events(&out)[0]["code"], "session_changed");
        assert_eq!(events(&out)[0]["verified"], false);
        assert!(events(&out)[0].get("email").is_none());
        assert_eq!(fs::read_to_string(path(dir.path())).unwrap(), expected);
    }
}

#[test]
fn verification_rejects_a_profile_for_another_stored_account() {
    let dir = tempdir().unwrap();
    let original = account("stored@example.org");
    write_account(dir.path(), &original);
    let (base, worker) = http_server(1, |_, _, _, _, _, _| (200, profile("other-account")));
    let out = cli(dir.path())
        .env("JFP_PREMIUM_URL", base)
        .args(["whoami", "--verify"])
        .output()
        .unwrap();
    worker.join().unwrap();
    assert!(!out.status.success());
    assert_eq!(events(&out)[0]["code"], "invalid_response");
    assert_eq!(
        fs::read_to_string(path(dir.path())).unwrap(),
        original.to_string()
    );
}

#[test]
fn revocation_uses_the_removed_expired_session_and_preserves_a_new_login() {
    let dir = tempdir().unwrap();
    let mut original = account("old@example.org");
    original["expires_at"] = json!("2000-01-01T00:00:00Z");
    write_account(dir.path(), &original);
    let disk = path(dir.path());
    let mut replacement = account("replacement@example.org");
    replacement["user_id"] = json!("account-2");
    let expected = replacement.to_string();
    let (base, worker) = http_server(1, move |_, _, method, route, auth, body| {
        assert_eq!(
            (method, route, auth),
            ("POST", "/custom/cli/token/revoke", None)
        );
        assert_eq!(
            body,
            json!({"token":"private-refresh","token_type_hint":"refresh_token"})
        );
        assert!(!disk.exists(), "revocation started before local logout");
        fs::write(&disk, replacement.to_string()).unwrap();
        (200, json!({"success":true}))
    });
    let out = cli(dir.path())
        .env("JFP_PREMIUM_API_URL", format!("{base}/custom"))
        .args(["logout", "--revoke"])
        .output()
        .unwrap();
    worker.join().unwrap();
    assert!(out.status.success());
    assert_eq!(
        events(&out),
        vec![json!({"logged_out":true,"email":"old@example.org","revoked":true})]
    );
    assert_eq!(fs::read_to_string(path(dir.path())).unwrap(), expected);
}

#[test]
fn failed_revocation_still_signs_out_and_never_claims_a_server_acknowledgment() {
    for (status, receipt) in [
        (503, json!({"error":"private-refresh"})),
        (200, json!({"ok":true})),
        (200, json!({"success":false})),
    ] {
        let dir = tempdir().unwrap();
        write_account(dir.path(), &account("old@example.org"));
        let (base, worker) = http_server(1, move |_, _, method, route, auth, _| {
            assert_eq!(
                (method, route, auth),
                ("POST", "/api/cli/token/revoke", None)
            );
            (status, receipt.clone())
        });
        let out = cli(dir.path())
            .env("JFP_PREMIUM_URL", base)
            .args(["logout", "--revoke"])
            .output()
            .unwrap();
        worker.join().unwrap();
        assert!(!out.status.success());
        let data = &events(&out)[0];
        assert_eq!(data["logged_out"], true);
        assert_eq!(data["revoked"], false);
        assert!(data["revoke_error"].is_string());
        assert!(!path(dir.path()).exists());
    }
}

#[test]
fn revocation_never_substitutes_environment_or_missing_refresh_tokens() {
    let dir = tempdir().unwrap();
    let mut original = account("stored@example.org");
    write_account(dir.path(), &original);
    let out = cli(dir.path())
        .env("JFP_TOKEN", "private-access")
        .args(["logout", "--revoke"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert_eq!(events(&out)[0]["code"], "env_token");
    assert_eq!(
        fs::read_to_string(path(dir.path())).unwrap(),
        original.to_string()
    );

    original.as_object_mut().unwrap().remove("refresh_token");
    write_account(dir.path(), &original);
    let out = cli(dir.path())
        .args(["logout", "--revoke"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let data = &events(&out)[0];
    assert_eq!(data["logged_out"], true);
    assert_eq!(data["revoked"], false);
    assert!(
        data["revoke_error"]
            .as_str()
            .unwrap()
            .contains("2099-12-31")
    );
    assert!(!path(dir.path()).exists());
    let out = cli(dir.path())
        .args(["logout", "--revoke"])
        .output()
        .unwrap();
    assert!(out.status.success());
    assert_eq!(events(&out)[0], json!({"logged_out":true, "revoked":false}));
}

#[test]
fn logout_recovers_invalid_credentials_even_with_a_broken_config_or_revocation_endpoint() {
    let dir = tempdir().unwrap();
    write_account(dir.path(), &account("stored@example.org"));
    fs::write(path(dir.path()), "broken json").unwrap();
    fs::write(path(dir.path()).with_file_name("config.toml"), "[invalid").unwrap();
    let out = cli(dir.path()).arg("logout").output().unwrap();
    assert!(out.status.success());
    assert_eq!(events(&out)[0]["logged_out"], true);
    assert!(!path(dir.path()).exists());

    write_account(dir.path(), &account("stored@example.org"));
    let out = cli(dir.path())
        .env("JFP_PREMIUM_API_URL", "invalid-url")
        .args(["logout", "--revoke"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert_eq!(events(&out)[0]["logged_out"], true);
    assert_eq!(events(&out)[0]["revoked"], false);
    assert!(!path(dir.path()).exists());
}
