//! Exercise the actual native executable and SQLite catalog over MCP stdio.

use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::{TempDir, tempdir};

fn command(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_jfp"));
    command
        .args(args)
        .env("JFP_HOME", root.join("home"))
        .env_remove("XDG_CONFIG_HOME")
        .env_remove("JFP_REGISTRY_URL")
        .env_remove("JFP_CACHE_TTL")
        .current_dir(root);
    command
}

fn import(root: &Path, prompts: &[Value]) {
    let mut contents = format!(
        "{}\n",
        json!({ "_meta": {
            "version": "mcp-test", "count": prompts.len(), "exported_at": "2026-01-01", "schema_version": 3
        }})
    );
    for prompt in prompts {
        contents.push_str(&format!("{prompt}\n"));
    }
    fs::write(root.join("prompts.jsonl"), contents).unwrap();
    let output = command(root, &["import-jsonl", "prompts.jsonl", "--json"])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
}

fn fixture() -> TempDir {
    let root = tempdir().unwrap();
    fs::write(
        root.path().join("private.txt"),
        "HOST_SECRET_MUST_NOT_APPEAR",
    )
    .unwrap();
    import(
        root.path(),
        &[
            json!({
                "id": "template", "title": "Nebula review", "description": "A templated review",
                "content": "Review {{NAME}} in {{STYLE}} style.\n{{FILE}}\n{{PATH}}\n{{CWD}}\n{{GIT_BRANCH}}",
                "category": "testing", "tags": ["mcp", "review"], "is_local": true,
                "variables": [
                    {"name": "NAME", "required": true},
                    {"name": "STYLE", "type": "select", "default": "brief", "options": ["brief", "full"]},
                    {"name": "FILE", "type": "file", "default": "private.txt"},
                    {"name": "PATH", "type": "path", "default": "some/path"}
                ]
            }),
            json!({"id": "other", "title": "Nebula design", "content": "Design nebula software", "category": "ideation", "tags": ["design"]}),
            json!({"id": "other-test", "title": "Nebula tests", "content": "Test nebula software", "category": "testing", "tags": ["tests"]}),
        ],
    );
    root
}

struct Session {
    child: Child,
    stdin: Option<ChildStdin>,
    responses: Receiver<String>,
    id: u64,
    stopped: bool,
}

impl Session {
    fn spawn(root: &Path) -> Self {
        let mut child = command(root, &["serve", "--json", "--no-color"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().unwrap();
        let (send, responses) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if send.send(line.expect("read MCP stdout")).is_err() {
                    break;
                }
            }
        });
        Self {
            child,
            stdin,
            responses,
            id: 0,
            stopped: false,
        }
    }

    fn start(root: &Path) -> Self {
        let mut session = Self::spawn(root);
        let initialization = session.request(
            "initialize",
            json!({
                "protocolVersion": "2025-11-25", "capabilities": {},
                "clientInfo": { "name": "rust-mcp-regression", "version": "1" }
            }),
        );
        assert_eq!(initialization["result"]["protocolVersion"], "2025-11-25");
        assert_eq!(
            initialization["result"]["serverInfo"]["name"],
            "jeffreysprompts"
        );
        for capability in ["tools", "prompts", "resources"] {
            assert!(initialization["result"]["capabilities"][capability].is_object());
        }
        session.send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
        session
    }

    fn send(&mut self, value: Value) {
        self.raw(&format!("{value}\n"));
    }

    fn raw(&mut self, text: &str) {
        let stdin = self.stdin.as_mut().expect("open stdin");
        stdin.write_all(text.as_bytes()).unwrap();
        stdin.flush().unwrap();
    }

    fn read(&self) -> Value {
        let line = self
            .responses
            .recv_timeout(Duration::from_secs(8))
            .expect("timely MCP response");
        let value: Value = serde_json::from_str(&line)
            .unwrap_or_else(|error| panic!("Nonprotocol stdout: {error}: {line}"));
        assert_eq!(value["jsonrpc"], "2.0");
        value
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.id += 1;
        self.send(json!({ "jsonrpc": "2.0", "id": self.id, "method": method, "params": params }));
        let value = self.read();
        assert_eq!(value["id"], self.id);
        value
    }

    fn result(&mut self, method: &str, params: Value) -> Value {
        let value = self.request(method, params);
        assert!(value.get("error").is_none(), "{value}");
        value["result"].clone()
    }

    fn tool(&mut self, name: &str, arguments: Value) -> Value {
        self.result(
            "tools/call",
            json!({ "name": name, "arguments": arguments }),
        )
    }

    fn close(mut self) {
        drop(self.stdin.take());
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                self.stopped = true;
                assert!(status.success(), "MCP exit status: {status}");
                return;
            }
            assert!(
                Instant::now() < deadline,
                "MCP did not exit after stdin EOF"
            );
            thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if !self.stopped {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

fn error_payload(result: &Value) -> Value {
    assert_eq!(result["isError"], true, "{result}");
    let payload: Value =
        serde_json::from_str(result["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(result["structuredContent"], payload);
    payload
}

#[test]
fn mcp_search_recovers_aliases_typos_and_filtered_prefixes_without_reordering_exact_hits() {
    let root = tempdir().unwrap();
    import(root.path(), &[
        json!({"id":"z-exact", "title":"Review", "content":"Inspect changes", "category":"testing"}),
        json!({"id":"a-prefix", "title":"Reviewer", "content":"Inspect proposals", "category":"documentation", "tags":["manuals"]}),
        json!({"id":"docs", "title":"Documentation", "content":"Write a README", "category":"documentation"}),
    ]);
    let mut session = Session::start(root.path());
    let exact = session.tool("search_prompts", json!({"query":"review", "limit":2}));
    assert_eq!(exact["structuredContent"]["results"][0]["id"], "z-exact");
    assert_eq!(exact["structuredContent"]["results"][1]["id"], "a-prefix");
    let filtered = session.tool("search_prompts", json!({"query":"review", "category":"documentation", "tags":["manuals"], "limit":1}));
    assert_eq!(filtered["structuredContent"]["results"][0]["id"], "a-prefix");
    for (query, expected) in [("reviwe", "z-exact"), ("guide", "docs"), ("documntation", "docs")] {
        let result = session.tool("search_prompts", json!({"query":query, "limit":1}));
        assert_eq!(result["isError"], false, "{query}: {result}");
        assert_eq!(result["structuredContent"]["results"][0]["id"], expected, "{query}");
    }
    session.close();
}

#[test]
fn discovers_one_catalog_through_tools_prompts_and_resources() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let tools = session.result("tools/list", json!({}));
    assert_eq!(
        tools["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["name"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["search_prompts", "render_prompt", "render_workflow"]
    );
    let prompts = session.result("prompts/list", json!({}));
    let template = prompts["prompts"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == "template")
        .unwrap();
    assert_eq!(template["title"], "Nebula review");
    let arguments = template["arguments"].as_array().unwrap();
    assert_eq!(
        arguments
            .iter()
            .find(|argument| argument["name"] == "NAME")
            .unwrap()["required"],
        true
    );
    assert_eq!(
        arguments
            .iter()
            .find(|argument| argument["name"] == "STYLE")
            .unwrap()["required"],
        false
    );
    let resources = session.result("resources/list", json!({}));
    assert_eq!(resources["resources"].as_array().unwrap().len(), 3);
    let content = session.result("resources/read", json!({ "uri": "prompt://template" }));
    assert!(
        content["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("{{NAME}}")
    );
    assert_eq!(content["contents"][0]["mimeType"], "text/plain");
    let file = session.request("resources/read", json!({ "uri": "file://private.txt" }));
    assert_eq!(file["error"]["code"], -32602);
    let missing = session.request("resources/read", json!({ "uri": "prompt://missing" }));
    assert_eq!(missing["error"]["code"], -32002);
    assert_eq!(session.result("ping", json!({})), json!({}));
    session.close();
}

#[test]
fn rendering_uses_authored_defaults_and_never_interprets_host_paths_or_substitutions() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let result = session.tool(
        "render_prompt",
        json!({
            "id": "template", "variables": { "NAME": "{{STYLE}}", "STYLE": "" },
            "context": "private.txt"
        }),
    );
    assert_eq!(result["isError"], false);
    let rendered = result["content"][0]["text"].as_str().unwrap();
    assert_eq!(
        rendered,
        "Review {{STYLE}} in brief style.\nprivate.txt\nsome/path\n{{CWD}}\n{{GIT_BRANCH}}\n\n---\n\n**Context:**\nprivate.txt"
    );
    assert!(!rendered.contains("HOST_SECRET"));
    assert_eq!(result["structuredContent"]["rendered"], rendered);
    let prompt = session.result("prompts/get", json!({
        "name": "template", "arguments": { "NAME": "Atlas", "FILE": "Inline {{STYLE}} contents", "PATH": "../../missing" }
    }));
    assert_eq!(
        prompt["messages"],
        json!([{
            "role": "user", "content": { "type": "text", "text": "Review Atlas in brief style.\nInline {{STYLE}} contents\n../../missing\n{{CWD}}\n{{GIT_BRANCH}}" }
        }])
    );
    session.close();
}

#[test]
fn reports_actionable_validation_errors_and_continues_serving() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let missing = session.tool("render_prompt", json!({ "id": "template" }));
    assert_eq!(error_payload(&missing)["missing"], json!(["NAME"]));
    for variables in [
        json!({ "NAME": "  " }),
        json!({ "NAME": "Atlas", "STYLE": "unknown" }),
    ] {
        let result = session.tool(
            "render_prompt",
            json!({ "id": "template", "variables": variables }),
        );
        assert_eq!(result["isError"], true);
    }
    let prompt_error = session.request("prompts/get", json!({ "name": "template" }));
    assert_eq!(prompt_error["error"]["code"], -32602);
    assert!(
        prompt_error["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Missing required variables")
    );
    for arguments in [
        json!({ "id": 7 }),
        json!({ "id": "" }),
        json!({ "id": "template", "variables": { "NAME": 7 } }),
        json!({ "id": "template", "variables": ["NAME"] }),
        json!({ "id": "template", "context": false }),
        json!({ "id": "template", "context": null }),
        json!({ "id": "template", "unexpected": "value" }),
    ] {
        assert_eq!(
            error_payload(&session.tool("render_prompt", arguments))["error"],
            "invalid_arguments"
        );
    }
    for arguments in [
        json!({ "limit": 0 }),
        json!({ "limit": 101 }),
        json!({ "limit": 1.5 }),
        json!({ "tags": "mcp" }),
        json!({ "query": "x".repeat(4097) }),
    ] {
        assert_eq!(
            error_payload(&session.tool("search_prompts", arguments))["error"],
            "invalid_arguments"
        );
    }
    let unknown = session.request(
        "tools/call",
        json!({ "name": "read_file", "arguments": {} }),
    );
    assert_eq!(unknown["error"]["code"], -32601);
    assert_eq!(session.result("ping", json!({})), json!({}));
    session.close();
}

#[test]
fn context_limit_preserves_utf8_and_reports_truncation() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let result = session.tool("render_prompt", json!({
        "id": "template", "variables": { "NAME": "Atlas" }, "context": "a".to_string() + &"🚀".repeat(52_000)
    }));
    assert_eq!(
        result["structuredContent"]["context"],
        json!({ "bytes": 204797, "truncated": true })
    );
    let rendered = result["structuredContent"]["rendered"].as_str().unwrap();
    assert!(!rendered.contains('\u{fffd}'));
    assert!(rendered.ends_with("[Context truncated to 204800 bytes]"));
    session.close();
}

#[test]
fn search_filters_before_limiting_and_treats_queries_as_text() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let result = session.tool(
        "search_prompts",
        json!({ "query": "nebula", "category": "TESTING", "limit": 1 }),
    );
    let data = &result["structuredContent"];
    assert_eq!(data["total"], 2);
    assert_eq!(data["results"].as_array().unwrap().len(), 1);
    assert_eq!(data["results"][0]["category"], "testing");
    let result = session.tool("search_prompts", json!({ "tags": ["MCP", "design"] }));
    assert_eq!(result["structuredContent"]["total"], 2);
    let result = session.tool(
        "search_prompts",
        json!({ "query": "nebula OR (((unclosed:" }),
    );
    assert_eq!(result["isError"], false);
    assert_eq!(result["structuredContent"]["total"], 3);
    session.close();
}

#[test]
fn catalog_reloads_imports_and_explicit_empty_snapshots_without_reseeding() {
    let root = fixture();
    let mut session = Session::start(root.path());
    import(
        root.path(),
        &[
            json!({ "id": "replacement", "title": "Replacement", "content": "currentword", "is_local": true }),
        ],
    );
    let prompts = session.result("prompts/list", json!({}));
    assert_eq!(prompts["prompts"].as_array().unwrap().len(), 1);
    assert_eq!(prompts["prompts"][0]["name"], "replacement");
    assert_eq!(
        error_payload(&session.tool(
            "render_prompt",
            json!({ "id": "template", "variables": { "NAME": "Atlas" } })
        ))["error"],
        "not_found"
    );
    let found = session.tool("search_prompts", json!({ "query": "currentword" }));
    assert_eq!(
        found["structuredContent"]["results"][0]["id"],
        "replacement"
    );
    import(root.path(), &[]);
    assert_eq!(
        session.result("prompts/list", json!({}))["prompts"],
        json!([])
    );
    assert_eq!(
        session.result("resources/list", json!({}))["resources"],
        json!([])
    );
    assert_eq!(
        session.tool("search_prompts", json!({}))["structuredContent"],
        json!({ "results": [], "total": 0 })
    );
    session.close();
}

fn refresh(root: &Path, registry: Value) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}/registry", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut request = BufReader::new(&stream);
        let mut line = String::new();
        loop {
            line.clear();
            if request.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                break;
            }
        }
        let payload = registry.to_string();
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}", payload.len()).unwrap();
    });
    let output = command(root, &["refresh", "--json"])
        .env("JFP_REGISTRY_URL", endpoint)
        .output()
        .unwrap();
    server.join().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
}

#[test]
fn catalog_observes_remote_refresh_without_overwriting_local_prompts() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let mut registry = json!({
        "prompts": [
            {"id": "template", "title": "Remote override", "content": "remote should not replace local"},
            {"id": "new-remote", "title": "Remote addition", "content": "remoteadditionword"}
        ],
        "workflows": [{
            "id": "review / draft", "title": "Review cycle", "description": "Two passes",
            "whenToUse": ["When auditing a change"],
            "steps": [
                {"id": "review", "promptId": "template", "note": "Review the draft"},
                {"id": "check", "promptId": "new-remote", "note": "Check additions"},
                {"id": "revisit", "promptId": "template", "note": "Review again"}
            ]
        }]
    });
    refresh(root.path(), registry.clone());
    let resources = session.result("resources/list", json!({}));
    let uris: Vec<_> = resources["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["uri"].as_str().unwrap())
        .collect();
    let uri = "workflow://review%20%2F%20draft";
    assert_eq!(uris, ["prompt://new-remote", "prompt://template", uri]);
    assert_eq!(resources["resources"][2]["mimeType"], "text/markdown");
    let read = session.result("resources/read", json!({ "uri": uri }));
    assert_eq!(read["contents"][0]["mimeType"], "text/markdown");
    let text = read["contents"][0]["text"].as_str().unwrap();
    assert!(text.contains("When auditing a change"));
    assert_eq!(text.matches("Review {{NAME}}").count(), 2);
    assert!(text.find("Review the draft").unwrap() < text.find("Check additions").unwrap());
    assert!(text.find("Check additions").unwrap() < text.find("Review again").unwrap());
    let exported = command(
        root.path(),
        &["export", "--workflow", "review / draft", "--stdout"],
    )
    .output()
    .unwrap();
    assert!(exported.status.success());
    assert_eq!(String::from_utf8(exported.stdout).unwrap(), text);
    registry["workflows"][0]["steps"][0]["note"] = json!("Updated instructions");
    refresh(root.path(), registry.clone());
    assert!(
        session.result("resources/read", json!({ "uri": uri }))["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Updated instructions")
    );
    registry["workflows"] = json!([]);
    refresh(root.path(), registry);
    assert_eq!(
        session.request("resources/read", json!({ "uri": uri }))["error"]["code"],
        -32002
    );
    let template = session.result("resources/read", json!({ "uri": "prompt://template" }));
    assert!(
        template["contents"][0]["text"]
            .as_str()
            .unwrap()
            .starts_with("Review {{NAME}}")
    );
    assert_eq!(
        session.tool("search_prompts", json!({ "query": "remoteadditionword" }))["structuredContent"]
            ["results"][0]["id"],
        "new-remote"
    );
    session.close();
}

#[test]
fn discovery_paginates_and_rejects_stale_or_invalid_cursors() {
    let root = tempdir().unwrap();
    let prompts: Vec<_> = (0..105)
        .map(
            |index| json!({ "id": format!("item-{index:03}"), "title": "Item", "content": "text" }),
        )
        .collect();
    import(root.path(), &prompts);
    let mut session = Session::start(root.path());
    for (method, key) in [("prompts/list", "prompts"), ("resources/list", "resources")] {
        let first = session.result(method, json!({}));
        assert_eq!(first[key].as_array().unwrap().len(), 100);
        let second = session.result(method, json!({ "cursor": first["nextCursor"] }));
        assert_eq!(second[key].as_array().unwrap().len(), 5);
        assert!(second.get("nextCursor").is_none());
        assert_eq!(
            session.request(method, json!({ "cursor": "garbage" }))["error"]["code"],
            -32602
        );
    }
    let cursor = session.result("prompts/list", json!({}))["nextCursor"].clone();
    import(root.path(), &prompts[..1]);
    assert_eq!(
        session.request("prompts/list", json!({ "cursor": cursor }))["error"]["code"],
        -32602
    );
    session.close();
}

#[test]
fn resource_cursor_crosses_prompt_workflow_bundle_boundaries_and_detects_edits() {
    let root = tempdir().unwrap();
    let prompts: Vec<_> = (0..99)
        .map(|i| {
            json!({
                "id": format!("item-{i}"), "title": "Prompt", "content": "body"
            })
        })
        .collect();
    let workflows: Vec<_> = ["alpha", "beta"]
        .iter()
        .map(|id| {
            json!({
                "id": id, "title": id, "description": "", "whenToUse": [],
                "steps": [{"id": "read", "promptId": "item-0", "note": "Start here"}]
            })
        })
        .collect();
    let mut registry = json!({
        "prompts": prompts, "workflows": workflows,
        "bundles": [
            {"id":"zeta","title":"Zeta","promptIds":["item-0"],"workflow":"First pass"},
            {"id":"zulu","title":"Zulu","promptIds":["item-1"]}
        ]
    });
    refresh(root.path(), registry.clone());
    let mut session = Session::start(root.path());
    let prompts = session.result("prompts/list", json!({}));
    assert_eq!(prompts["prompts"].as_array().unwrap().len(), 99);
    assert!(prompts.get("nextCursor").is_none());
    let first = session.result("resources/list", json!({}));
    assert_eq!(first["resources"][99]["uri"], "workflow://alpha");
    let cursor = &first["nextCursor"];
    let second = session.result("resources/list", json!({ "cursor": cursor }));
    assert_eq!(second["resources"].as_array().unwrap().len(), 3);
    assert_eq!(second["resources"][0]["uri"], "workflow://beta");
    assert_eq!(second["resources"][1]["uri"], "bundle://zeta");
    assert_eq!(second["resources"][2]["uri"], "bundle://zulu");
    assert!(second.get("nextCursor").is_none());
    registry["workflows"][0]["description"] = json!("Changed");
    refresh(root.path(), registry.clone());
    let stale = session.request("resources/list", json!({ "cursor": cursor }));
    assert_eq!(stale["error"]["code"], -32602);
    let cursor = session.result("resources/list", json!({}))["nextCursor"].clone();
    registry["bundles"][0]["workflow"] = json!("Changed bundle instructions");
    refresh(root.path(), registry);
    let stale = session.request("resources/list", json!({ "cursor": cursor }));
    assert_eq!(stale["error"]["code"], -32602);
    session.close();
}

#[test]
fn first_run_is_offline_and_configuration_and_eof_exit_cleanly() {
    let root = tempdir().unwrap();
    fs::write(root.path().join("not-a-directory"), "sentinel").unwrap();
    let output = command(root.path(), &["serve", "--config"])
        .env("JFP_HOME", root.path().join("not-a-directory"))
        .output()
        .unwrap();
    assert!(output.status.success());
    let config: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        config["mcpServers"]["jeffreysprompts"]["args"],
        json!(["serve"])
    );
    assert!(output.stderr.is_empty());

    let mut session = Session::start(root.path());
    let prompts = session.result("prompts/list", json!({}));
    assert!(
        prompts["prompts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|prompt| prompt["name"] == "idea-wizard")
    );
    session.close();
    Session::spawn(root.path()).close();
}

#[test]
fn scratchpad_edits_and_removals_rebuild_the_live_search_index() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let local = root.path().join("home/.config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    let file = local.join("template.md");
    fs::write(&file, "My scratchpad variant has a crystalword marker.").unwrap();
    let found = session.tool("search_prompts", json!({"query":"crystalword"}));
    assert_eq!(found["structuredContent"]["results"][0]["id"], "template");
    let response = session.result("resources/read", json!({"uri":"prompt://template"}));
    assert!(response["contents"][0]["text"].as_str().unwrap().contains("crystalword"));
    fs::write(&file, "---\ntitle: Incomplete edit").unwrap();
    let failed = session.request("resources/read", json!({"uri":"prompt://template"}));
    assert_eq!(failed["error"]["code"], -32603);
    fs::write(&file, "An edited draft with a different markerword.").unwrap();
    let found = session.tool("search_prompts", json!({"query":"crystalword"}));
    assert_eq!(found["structuredContent"]["total"], 0);
    fs::remove_file(file).unwrap();
    let response = session.result("resources/read", json!({"uri":"prompt://template"}));
    assert!(response["contents"][0]["text"].as_str().unwrap().contains("Review {{NAME}}"));
    session.close();
}

#[test]
fn editable_workflow_files_update_mcp_resources_without_restarting() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let local = root.path().join("home/.config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    let file = local.join("review.workflow.json");
    let mut workflow = json!({
        "id":"local-review", "title":"Local review", "description":"Repeated review",
        "whenToUse":["Before release"],
        "steps":[
            {"id":"first","promptId":"template","note":"Gather evidence"},
            {"id":"second","promptId":"template","note":"Recheck evidence"}
        ]
    });
    fs::write(&file, workflow.to_string()).unwrap();
    let listed = session.result("resources/list", json!({}));
    assert!(listed["resources"].as_array().unwrap().iter()
        .any(|resource| resource["uri"] == "workflow://local-review"));
    let result = session.result("resources/read", json!({"uri":"workflow://local-review"}));
    let text = result["contents"][0]["text"].as_str().unwrap();
    assert_eq!(text.matches("Review {{NAME}}").count(), 2);
    assert!(text.contains("Gather evidence") && text.contains("Recheck evidence"));

    fs::write(&file, "{").unwrap();
    let failed = session.request("resources/read", json!({"uri":"workflow://local-review"}));
    assert_eq!(failed["error"]["code"], -32603);
    workflow["steps"][1]["note"] = json!("Confirm all findings");
    fs::write(&file, workflow.to_string()).unwrap();
    let result = session.result("resources/read", json!({"uri":"workflow://local-review"}));
    assert!(result["contents"][0]["text"].as_str().unwrap().contains("Confirm all findings"));

    workflow["steps"][0]["promptId"] = json!("unavailable-local");
    fs::write(&file, workflow.to_string()).unwrap();
    let listed = session.result("resources/list", json!({}));
    assert!(!listed["resources"].as_array().unwrap().iter()
        .any(|resource| resource["uri"] == "workflow://local-review"));
    fs::write(local.join("unavailable-local.md"),
        "New local instructions make the whole workflow available.").unwrap();
    let listed = session.result("resources/list", json!({}));
    assert!(listed["resources"].as_array().unwrap().iter()
        .any(|resource| resource["uri"] == "workflow://local-review"));
    fs::remove_file(file).unwrap();
    let listed = session.result("resources/list", json!({}));
    assert!(!listed["resources"].as_array().unwrap().iter()
        .any(|resource| resource["uri"] == "workflow://local-review"));
    session.close();
}

#[test]
fn curated_bundle_resources_match_export_and_track_instructions_and_missing_members() {
    let root = fixture();
    let mut session = Session::start(root.path());
    let mut registry = json!({
        "prompts":[
            {"id":"template","title":"Published review","content":"The saved review takes precedence."},
            {"id":"other","title":"Second check","content":"Published second check for the release."}
        ],
        "bundles":[{
            "id":"release","title":"Release review","description":"Two ordered checks",
            "promptIds":["other","template"],
            "workflow":"Start with the second check, then review the findings.",
            "whenToUse":["Before a public release"]
        }]
    });
    refresh(root.path(), registry.clone());
    let resources = session.result("resources/list", json!({}));
    assert!(resources["resources"].as_array().unwrap().iter()
        .any(|resource| resource["uri"] == "bundle://release" && resource["mimeType"] == "text/markdown"));
    let read = session.result("resources/read", json!({"uri":"bundle://release"}));
    let text = read["contents"][0]["text"].as_str().unwrap();
    assert!(text.contains("Start with the second check, then review the findings."));
    assert!(text.contains("Before a public release"));
    assert!(text.find("Published second check for the release.").unwrap()
        < text.find("Review {{NAME}}").unwrap());
    let export = command(root.path(), &["export", "--bundle", "release", "--stdout"]).output().unwrap();
    assert!(export.status.success());
    assert_eq!(String::from_utf8(export.stdout).unwrap(), text);

    let local = root.path().join("home/.config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    let file = local.join("other.md");
    fs::write(&file, "Private second check overrides the published prompt body.").unwrap();
    registry["bundles"][0]["promptIds"] = json!(["template","other"]);
    registry["bundles"][0]["workflow"] = json!("Review the draft before the private second check.");
    refresh(root.path(), registry.clone());
    let read = session.result("resources/read", json!({"uri":"bundle://release"}));
    let text = read["contents"][0]["text"].as_str().unwrap();
    assert!(text.contains("Review the draft before the private second check."));
    assert!(text.find("Review {{NAME}}").unwrap()
        < text.find("Private second check overrides the published prompt body.").unwrap());

    // Keep the publisher's complete definition when a member row is removed.
    fs::remove_file(&file).unwrap();
    let db = rusqlite::Connection::open(root.path().join("home/.cache/jfp/jfp.db")).unwrap();
    db.pragma_update(None, "foreign_keys", "ON").unwrap();
    db.execute("DELETE FROM prompts WHERE id='other'", []).unwrap();
    let resources = session.result("resources/list", json!({}));
    assert!(!resources["resources"].as_array().unwrap().iter()
        .any(|resource| resource["uri"] == "bundle://release"));
    assert_eq!(session.request("resources/read", json!({"uri":"bundle://release"}))["error"]["code"], -32002);
    let incomplete = command(root.path(), &["export", "--bundle", "release", "--stdout", "--json"]).output().unwrap();
    assert!(!incomplete.status.success());
    assert_eq!(serde_json::from_slice::<Value>(&incomplete.stdout).unwrap()["error"], "incomplete_bundle");
    fs::write(&file, "Restored local second check makes the complete bundle available.").unwrap();
    let read = session.result("resources/read", json!({"uri":"bundle://release"}));
    assert!(read["contents"][0]["text"].as_str().unwrap()
        .contains("Restored local second check makes the complete bundle available."));

    let bundle = registry["bundles"].clone();
    registry["bundles"] = json!([]);
    refresh(root.path(), registry.clone());
    assert_eq!(session.request("resources/read", json!({"uri":"bundle://release"}))["error"]["code"], -32002);
    registry["bundles"] = bundle;
    refresh(root.path(), registry);
    let read = session.result("resources/read", json!({"uri":"bundle://release"}));
    assert!(read["contents"][0]["text"].as_str().unwrap().contains("Before a public release"));
    session.close();
}

#[test]
fn prompt_only_restores_do_not_advertise_embedded_bundle_resources() {
    let root = tempdir().unwrap();
    let prompts: Vec<_> = ["idea-wizard", "readme-reviser", "robot-mode-maker"].iter()
        .map(|id| json!({"id":id,"title":"Restored","content":"Restored personal instructions"}))
        .collect();
    import(root.path(), &prompts);
    let mut session = Session::start(root.path());
    let resources = session.result("resources/list", json!({}));
    assert_eq!(resources["resources"].as_array().unwrap().len(), 3);
    assert!(resources["resources"].as_array().unwrap().iter()
        .all(|resource| resource["uri"].as_str().unwrap().starts_with("prompt://")));
    assert_eq!(session.request("resources/read", json!({"uri":"bundle://getting-started"}))["error"]["code"], -32002);
    session.close();
}

fn write_compile_workflow(root: &Path) -> Value {
    let local = root.join("home/.config/jfp/local");
    fs::create_dir_all(&local).unwrap();
    let workflow = json!({
        "id":"two-reviews", "title":"Two reviews", "description":"Prepare then verify",
        "whenToUse":["Before release"],
        "steps":[
            {"id":"draft", "promptId":"template", "note":"Prepare a draft"},
            {"id":"verify", "promptId":"template", "note":"Verify the draft"}
        ]
    });
    fs::write(local.join("compile.workflow.json"), workflow.to_string()).unwrap();
    workflow
}

#[test]
fn workflow_tool_compiles_distinct_steps_with_literal_files_and_observes_catalog_changes() {
    let root = fixture();
    let mut workflow = write_compile_workflow(root.path());
    let mut session = Session::start(root.path());
    let resource = session.result("resources/read", json!({"uri":"workflow://two-reviews"}));
    let raw = resource["contents"][0]["text"].as_str().unwrap();
    assert!(raw.contains("**Step ID:** `draft`"));
    assert!(raw.contains("**Step ID:** `verify`"));
    assert!(raw.contains("Review {{NAME}}"));

    let arguments = json!({
        "id":"two-reviews", "variables":{"NAME":"Shared", "STYLE":"full"},
        "steps":{
            "draft":{"variables":{"NAME":"{{STYLE}}", "STYLE":""}, "context":"Earlier {{NAME}} findings."},
            "verify":{"variables":{"NAME":"Confirmed", "FILE":"Supplied {{NAME}} file contents"}}
        }
    });
    let result = session.tool("render_workflow", arguments.clone());
    assert_ne!(result["isError"], true, "{result}");
    let output = &result["structuredContent"];
    assert_eq!(output["id"], "two-reviews");
    assert_eq!(output["steps"][0]["id"], "draft");
    assert_eq!(output["steps"][1]["id"], "verify");
    assert_eq!(output["steps"][0]["prompt"]["content"],
        "Review {{STYLE}} in  style.\nprivate.txt\nsome/path\n{{CWD}}\n{{GIT_BRANCH}}\n\n---\n\n**Context:**\nEarlier {{NAME}} findings.");
    assert_eq!(output["steps"][1]["prompt"]["content"],
        "Review Confirmed in full style.\nSupplied {{NAME}} file contents\nsome/path\n{{CWD}}\n{{GIT_BRANCH}}");
    assert_eq!(result["content"][0]["text"], output["rendered"]);
    assert!(!output["rendered"].as_str().unwrap().contains("HOST_SECRET_MUST_NOT_APPEAR"));
    assert!(output["steps"][0]["variables"].get("CWD").is_none());
    assert!(output["steps"][0]["variables"].get("GIT_BRANCH").is_none());

    workflow["steps"][0]["note"] = json!("Updated handoff");
    let path = root.path().join("home/.config/jfp/local/compile.workflow.json");
    fs::write(&path, workflow.to_string()).unwrap();
    assert!(session.tool("render_workflow", arguments.clone())["structuredContent"]["rendered"]
        .as_str().unwrap().contains("Updated handoff"));
    import(root.path(), &[json!({"id":"template", "title":"New template", "content":"Updated {{NAME}}"})]);
    let updated = session.tool("render_workflow", arguments.clone());
    assert_eq!(updated["structuredContent"]["steps"][1]["prompt"]["content"], "Updated Confirmed");

    workflow["steps"][1]["promptId"] = json!("withdrawn-prompt");
    fs::write(path, workflow.to_string()).unwrap();
    assert_eq!(error_payload(&session.tool("render_workflow", arguments))["error"], "not_found");
    session.close();
}

#[test]
fn workflow_tool_rejects_incomplete_invalid_or_oversized_inputs_without_partial_content() {
    let root = fixture();
    write_compile_workflow(root.path());
    let mut session = Session::start(root.path());
    let missing = error_payload(&session.tool("render_workflow", json!({"id":"two-reviews"})));
    assert_eq!(missing["error"], "workflow_compilation_failed");
    assert_eq!(missing["issues"].as_array().unwrap().len(), 2);
    assert_eq!(missing["issues"][0]["stepId"], "draft");
    assert_eq!(missing["issues"][1]["missing"], json!(["NAME"]));
    assert!(missing.get("rendered").is_none());
    assert!(missing.get("steps").is_none());
    let unknown = error_payload(&session.tool("render_workflow", json!({
        "id":"two-reviews", "variables":{"NAME":"Ready"}, "steps":{"mistyped":{}}
    })));
    assert_eq!(unknown["issues"][0]["code"], "unknown_step");
    assert_eq!(unknown["issues"][0]["stepId"], "mistyped");

    for arguments in [
        json!({"id":"two-reviews", "variables":null}),
        json!({"id":"two-reviews", "variables":{"NAME":3}}),
        json!({"id":"two-reviews", "steps":{"draft":[]}}),
        json!({"id":"two-reviews", "steps":{"draft":{"context":null}}}),
        json!({"id":"two-reviews", "steps":{"draft":{"variables":[]}}}),
        json!({"id":"two-reviews", "steps":{"draft":{"unrecognized":true}}}),
        json!({"id":"two-reviews", "variables":{"BAD-NAME":"no"}}),
        json!({"id":"two-reviews", "extra":true}),
    ] {
        assert_eq!(error_payload(&session.tool("render_workflow", arguments))["error"], "invalid_arguments");
    }
    for arguments in [
        json!({"id":"two-reviews", "variables":{"NAME":"a".repeat(200 * 1024 + 1)}}),
        json!({"id":"two-reviews", "variables":{"NAME":"a".repeat(140 * 1024), "EXTRA":"b".repeat(140 * 1024)}}),
    ] {
        let error = error_payload(&session.tool("render_workflow", arguments));
        assert_eq!(error["error"], "workflow_compilation_failed");
        assert_eq!(error["issues"][0]["code"], "inputs_too_large");
    }
    let invalid = error_payload(&session.tool("render_workflow", json!({"id":"two-reviews", "variables":{"NAME":"Ready", "STYLE":"unsupported"}})));
    assert_eq!(invalid["issues"][0]["code"], "invalid_variables");
    // A rejected call does not poison this session or alter the catalog.
    assert_ne!(session.tool("render_workflow", json!({"id":"two-reviews", "variables":{"NAME":"Ready"}}))["isError"], true);
    session.close();
}
