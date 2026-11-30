use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::tempdir;

const DEFAULT_URL: &str = "https://jeffreysprompts.com/api/prompts";

fn command(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .current_dir(root)
        .env("JFP_HOME", root.join("home"))
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .env_remove("JFP_NO_COLOR")
        .env_remove("NO_COLOR")
        .args(args);
    command
}

fn run(root: &Path, args: &[&str]) -> Output {
    command(root, args).output().expect("run jfp")
}

fn value(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!("invalid JSON: {error}; stdout={}; stderr={}",
            String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
    })
}

fn successful(output: Output) -> Value {
    assert!(output.status.success(), "stdout={}; stderr={}",
        String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    value(&output)
}

fn config_path(root: &Path) -> PathBuf {
    root.join("home/.config/jfp/config.toml")
}

fn write_config(root: &Path, content: &str) {
    let path = config_path(root);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn set(root: &Path, key: &str, value: &str) -> Value {
    successful(run(root, &["config", "set", key, value, "--json"]))
}

fn get(root: &Path, key: &str) -> Value {
    successful(run(root, &["config", "get", key, "--json"]))["value"].clone()
}

/// Real local HTTP endpoints, with a bounded wait so a routing regression
/// produces a test failure rather than leaving a server thread blocked.
fn server(body_delays: Vec<Duration>) -> (String, JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}/catalog", listener.local_addr().unwrap());
    let worker = thread::spawn(move || {
        let mut requests = Vec::new();
        for delay in body_delays {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(Instant::now() < deadline, "configured registry was never requested");
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("accept request: {error}"),
                }
            };
            stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
            let request = BufReader::new(&stream).lines()
                .map_while(Result::ok)
                .take_while(|line| !line.is_empty())
                .collect::<Vec<_>>();
            requests.push(request.join("\n"));
            let body = json!({
                "prompts": [{
                    "id": "from-mirror",
                    "title": "Mirror prompt",
                    "content": "Fetched from the configured endpoint"
                }],
                "bundles": [],
                "workflows": [{
                    "id": "mirror-review", "title": "Mirror review",
                    "description": "Two passes", "whenToUse": ["After changes"],
                    "steps": [
                        {"id": "first", "promptId": "from-mirror", "note": "Identify changes"},
                        {"id": "again", "promptId": "from-mirror", "note": "Review findings"}
                    ]
                }]
            }).to_string();
            write!(stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/json\r\nETag: \"mirror\"\r\nConnection: close\r\n\r\n",
                body.len()
            ).unwrap();
            stream.flush().unwrap();
            thread::sleep(delay);
            // Timeout tests deliberately close the client while the body stalls.
            let _ = stream.write_all(body.as_bytes());
        }
        requests
    });
    (url, worker)
}

#[test]
fn defaults_typed_values_and_paths_are_shared_with_runtime() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let output = successful(run(root, &["config", "list", "--json"]));
    assert_eq!(output["config"]["registry"]["remote"], DEFAULT_URL);
    assert_eq!(output["config"]["registry"]["timeoutMs"], 2000);
    assert_eq!(output["config"]["registry"]["cacheTtl"], 3600);
    assert_eq!(output["config"]["output"]["json"], false);
    assert_eq!(PathBuf::from(output["path"].as_str().unwrap()), config_path(root));
    assert_eq!(get(root, "registry.timeoutMs"), 2000);
    assert!(!config_path(root).exists(), "read-only configuration must not create a file");

    assert_eq!(set(root, "output.color", "false")["value"], false);
    assert_eq!(get(root, "output.color"), false);
    let help = run(root, &[]);
    assert!(help.status.success());
    assert!(!String::from_utf8_lossy(&help.stdout).contains("\u{1b}["));

    let xdg = root.join("custom-config");
    let output = successful(command(root, &["config", "set", "registry.cacheTtl", "90", "--json"])
        .env("XDG_CONFIG_HOME", &xdg).output().unwrap());
    assert_eq!(PathBuf::from(output["path"].as_str().unwrap()), xdg.join("jfp/config.toml"));
    assert!(xdg.join("jfp/config.toml").is_file());
    assert_eq!(get(root, "registry.cacheTtl"), 3600);
}

#[test]
fn both_url_commands_select_the_endpoint_that_refresh_actually_uses() {
    let dir = tempdir().unwrap();
    for key in ["registry.url", "registry.remote"] {
        let (url, worker) = server(vec![Duration::ZERO]);
        set(dir.path(), key, &url);
        assert_eq!(get(dir.path(), "registry.url"), url);
        assert_eq!(get(dir.path(), "registry.remote"), url);
        let refreshed = successful(run(dir.path(), &["refresh", "--json"]));
        assert_eq!(refreshed["source"], "remote");
        assert_eq!(refreshed["prompt_count"], 1);
        let prompt = successful(run(dir.path(), &["show", "from-mirror", "--json"]));
        assert_eq!(prompt["content"], "Fetched from the configured endpoint");
        let requests = worker.join().unwrap();
        assert!(requests[0].starts_with("GET /catalog HTTP/1.1"));
    }
}

#[test]
fn environment_overrides_affect_requests_and_reads_but_not_persistent_edits() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let stored = "https://stored.example/catalog";
    set(root, "registry.url", stored);
    let (url, worker) = server(vec![Duration::ZERO]);
    let output = successful(command(root, &["config", "get", "registry.remote", "--json"])
        .env("JFP_REGISTRY_URL", &url).output().unwrap());
    assert_eq!(output["value"], url);

    successful(command(root, &["config", "set", "output.color", "false", "--json"])
        .env("JFP_REGISTRY_URL", &url)
        .env("JFP_CACHE_TTL", "0")
        .output().unwrap());
    assert_eq!(get(root, "registry.url"), stored);
    assert_eq!(get(root, "registry.remote"), stored);
    assert_eq!(get(root, "registry.cacheTtl"), 3600);
    successful(command(root, &["refresh", "--json"])
        .env("JFP_REGISTRY_URL", &url).output().unwrap());
    assert_eq!(worker.join().unwrap().len(), 1);
    assert_eq!(get(root, "registry.remote"), stored);
    let stored_file = fs::read_to_string(config_path(root)).unwrap();
    assert!(!stored_file.contains(&url));
}

#[test]
fn old_flat_keys_and_url_aliases_survive_unrelated_edits() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let custom = "https://custom.example/catalog";
    let other = "https://other.example/catalog";
    for (source, expected) in [
        (format!("\"registry.url\" = \"{custom}\"\n"), custom),
        (format!("[registry]\nurl = \"{custom}\"\n"), custom),
        (format!("[registry]\nremote = \"{custom}\"\n"), custom),
        (format!("[registry]\nurl = \"{custom}\"\nremote = \"{DEFAULT_URL}\"\n"), custom),
        (format!("[registry]\nurl = \"{DEFAULT_URL}\"\nremote = \"{custom}\"\n"), custom),
        (format!("[registry]\nurl = \"{custom}\"\nremote = \"{other}\"\n"), other),
    ] {
        write_config(root, &format!("{source}\n[extension]\nvalue = \"preserved\"\n"));
        assert_eq!(get(root, "registry.url"), expected);
        assert_eq!(get(root, "registry.remote"), expected);
        set(root, "output.color", "false");
        let stored: toml::Value = fs::read_to_string(config_path(root)).unwrap().parse().unwrap();
        assert_eq!(stored["registry"]["url"].as_str(), Some(expected));
        assert_eq!(stored["registry"]["remote"].as_str(), Some(expected));
        assert_eq!(stored["extension"]["value"].as_str(), Some("preserved"));
        assert!(stored.get("registry.url").is_none());
    }
}

#[test]
fn malformed_settings_fail_without_network_or_overwriting_the_file() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    for source in [
        "registry = [\n",
        "[registry]\ntimeoutMs = \"fast\"\n",
        "[registry]\nurl = \"file:///private/catalog.json\"\n",
        "[registry]\ncacheTtl = -1\n",
        "\"registry.url\" = \"https://one.example/catalog\"\n[registry]\nurl = \"https://two.example/catalog\"\n",
    ] {
        write_config(root, source);
        for args in [
            vec!["config", "list", "--json"],
            vec!["config", "set", "output.color", "false", "--json"],
            vec!["refresh", "--json"],
        ] {
            let output = run(root, &args);
            assert!(!output.status.success());
            assert_eq!(value(&output)["error"], "config_error");
            assert_eq!(fs::read_to_string(config_path(root)).unwrap(), source);
        }
        assert!(!root.join("home/.cache/jfp/jfp.db").exists());
        successful(run(root, &["config", "path", "--json"]));
        successful(run(root, &["config", "reset", "--json"]));
        assert!(config_path(root).is_file(), "reset publishes defaults instead of deleting the file");
        assert_eq!(get(root, "registry.remote"), DEFAULT_URL);
    }
}

#[test]
fn invalid_keys_and_values_return_single_json_errors_and_leave_settings_unchanged() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    set(root, "registry.cacheTtl", "123");
    let before = fs::read(config_path(root)).unwrap();
    for (key, supplied) in [
        ("registry.url", "not a URL"),
        ("registry.remote", "ftp://example.com/catalog"),
        ("registry.timeoutMs", "99"),
        ("registry.timeoutMs", "60001"),
        ("registry.cacheTtl", "-1"),
        ("registry.cacheTtl", "2592001"),
        ("registry.cacheTtl", "2.5"),
        ("output.color", "perhaps"),
    ] {
        let output = run(root, &["config", "set", key, "--json", "--", supplied]);
        assert!(!output.status.success());
        assert_eq!(value(&output)["error"], "invalid_value");
        assert_eq!(fs::read(config_path(root)).unwrap(), before);
    }
    let output = run(root, &["config", "set", "registry.typo", "anything", "--json"]);
    assert!(!output.status.success());
    assert_eq!(value(&output)["error"], "invalid_key");
    let output = run(root, &["config", "get", "does-not-exist", "--json"]);
    assert!(!output.status.success());
    assert_eq!(value(&output)["error"], "not_found");
    let output = run(root, &["config", "invalid\"\naction", "--json"]);
    assert!(!output.status.success());
    assert_eq!(value(&output)["error"], "invalid_action");
    assert_eq!(fs::read(config_path(root)).unwrap(), before);

    for (name, supplied) in [("JFP_REGISTRY_URL", ""), ("JFP_CACHE_TTL", "invalid")] {
        let output = command(root, &["refresh", "--json"]).env(name, supplied).output().unwrap();
        assert!(!output.status.success());
        assert_eq!(value(&output)["error"], "config_error");
        assert_eq!(fs::read(config_path(root)).unwrap(), before);
    }
}

#[test]
fn status_uses_configured_and_transient_cache_ttl() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let (url, worker) = server(vec![Duration::ZERO]);
    set(root, "registry.remote", &url);
    successful(run(root, &["refresh", "--json"]));
    worker.join().unwrap();
    assert_eq!(successful(run(root, &["status", "--json"]))["cache"]["stale"], false);
    set(root, "registry.cacheTtl", "0");
    assert_eq!(successful(run(root, &["status", "--json"]))["cache"]["stale"], true);
    set(root, "registry.cacheTtl", "3600");
    let output = successful(command(root, &["status", "--json"])
        .env("JFP_CACHE_TTL", "0").output().unwrap());
    assert_eq!(output["cache"]["stale"], true);
    assert_eq!(successful(run(root, &["status", "--json"]))["cache"]["stale"], false);
}

#[test]
fn configured_timeout_bounds_response_bodies_and_keeps_the_previous_catalog() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    successful(run(root, &["list", "--json"]));
    let before = successful(run(root, &["list", "--json"]));
    let (url, worker) = server(vec![Duration::from_millis(350), Duration::from_millis(350)]);
    set(root, "registry.remote", &url);
    set(root, "registry.timeoutMs", "100");
    let output = run(root, &["refresh", "--json"]);
    assert!(!output.status.success(), "a stalled response body must exceed the configured deadline");
    assert_eq!(value(&output)["error"], "refresh_failed");
    assert_eq!(successful(run(root, &["list", "--json"])), before);
    set(root, "registry.timeoutMs", "2000");
    let output = successful(run(root, &["refresh", "--json"]));
    assert_eq!(output["prompt_count"], 1);
    assert_eq!(worker.join().unwrap().len(), 2);
}

#[test]
fn concurrent_config_commands_preserve_each_others_changes() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let updates = [
        ("registry.timeoutMs", "5000"),
        ("registry.cacheTtl", "90"),
        ("output.color", "false"),
        ("output.json", "true"),
    ];
    let children = updates.iter().map(|(key, supplied)| {
        command(root, &["config", "set", key, supplied, "--json"])
            .stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap()
    }).collect::<Vec<_>>();
    for child in children {
        successful(child.wait_with_output().unwrap());
    }
    assert_eq!(get(root, "registry.timeoutMs"), 5000);
    assert_eq!(get(root, "registry.cacheTtl"), 90);
    assert_eq!(get(root, "output.color"), false);
    assert_eq!(get(root, "output.json"), true);
}

#[cfg(unix)]
#[test]
fn settings_writes_do_not_follow_a_stale_temporary_file_symlink() {
    use std::os::unix::fs::symlink;

    let dir = tempdir().unwrap();
    let root = dir.path();
    set(root, "output.color", "false");
    let outside = root.join("unrelated.txt");
    fs::write(&outside, "keep this data").unwrap();
    symlink(&outside, config_path(root).with_extension("toml.tmp")).unwrap();
    set(root, "registry.cacheTtl", "90");
    assert_eq!(fs::read_to_string(outside).unwrap(), "keep this data");
    assert_eq!(get(root, "registry.cacheTtl"), 90);
}

#[test]
fn workflow_commands_use_the_installed_snapshot_in_separate_processes() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    let curated = successful(run(root, &["workflow", "new-feature", "--json"]));
    assert_eq!(curated["steps"][0]["promptId"], "idea-wizard");
    assert!(curated["steps"][0]["prompt"]["content"].as_str().unwrap().contains("30 ideas"));
    assert_eq!(curated["steps"][1]["promptId"], "readme-reviser");

    let (url, worker) = server(vec![Duration::ZERO]);
    set(root, "registry.remote", &url);
    successful(run(root, &["refresh", "--json"]));
    worker.join().unwrap();

    let summaries = successful(run(root, &["workflows", "--json"]));
    assert_eq!(summaries, json!([{
        "id": "mirror-review", "title": "Mirror review", "description": "Two passes",
        "whenToUse": ["After changes"], "stepCount": 2, "missing": []
    }]));
    let workflow = successful(run(root, &["workflow", "mirror-review"]));
    let steps = workflow["steps"].as_array().unwrap();
    assert_eq!(steps.len(), 2);
    assert_eq!(steps[0]["id"], "first");
    assert_eq!(steps[1]["id"], "again");
    assert_eq!(steps[1]["note"], "Review findings");
    for step in steps {
        assert_eq!(step["prompt"]["id"], "from-mirror");
        assert_eq!(step["prompt"]["content"], "Fetched from the configured endpoint");
    }
    let old = run(root, &["workflow", "new-feature", "--json"]);
    assert!(!old.status.success());
    assert_eq!(value(&old)["code"], "not_found");
}
