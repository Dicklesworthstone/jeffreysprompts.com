//! Refresh the authoritative SQLite catalog without touching the Bun CLI's JSON cache.

use std::process::ExitCode;

use anyhow::Result;
use chrono::Utc;
use serde::Serialize;

use crate::config::RegistryConfig;
use crate::registry::fetch_registry;
use crate::types::RegistryResponse;
use crate::storage::Database;

#[derive(Serialize)]
struct RefreshOutput {
    refreshed: bool,
    prompt_count: usize,
    source: &'static str,
}

fn refresh(db: &mut Database, settings: &RegistryConfig) -> Result<RefreshOutput> {
    // A URL with credentials or query parameters can still serve a snapshot,
    // but keep that URL out of on-disk metadata and re-fetch it unconditionally.
    let endpoint = reqwest::Url::parse(&settings.remote)?;
    let source_key = if endpoint.username().is_empty() && endpoint.password().is_none()
        && endpoint.query().is_none() && endpoint.fragment().is_none() {
        endpoint.as_str()
    } else {
        ""
    };
    let state = db.registry_state(source_key)?;
    let response = fetch_registry(endpoint.as_str(), state.etag.as_deref(), settings.timeout_ms)?;
    let source = match &response {
        RegistryResponse::NotModified => "cache",
        RegistryResponse::Snapshot { .. } => "remote",
    };
    let prompt_count = db.apply_registry_response(source_key, &state, response, &Utc::now().to_rfc3339())?;
    Ok(RefreshOutput { refreshed: true, prompt_count, source })
}

fn report_error(code: &str, message: &str, use_json: bool) -> ExitCode {
    if use_json {
        println!(
            "{}",
            serde_json::json!({
                "refreshed": false,
                "error": code,
                "message": message,
            })
        );
    } else {
        eprintln!("Error refreshing registry: {message}");
    }
    ExitCode::FAILURE
}

pub fn run(use_json: bool) -> ExitCode {
    let settings = match crate::config::load() {
        Ok(settings) => settings,
        Err(error) => return report_error("config_error", &error.to_string(), use_json),
    };
    let mut db = match Database::open() {
        Ok(db) => db,
        Err(error) => return report_error("database_error", &error.to_string(), use_json),
    };

    let result = refresh(&mut db, &settings.registry);
    let output = match result {
        Ok(output) => output,
        Err(error) => return report_error("refresh_failed", &error.to_string(), use_json),
    };

    if use_json {
        match serde_json::to_string_pretty(&output) {
            Ok(json) => println!("{json}"),
            Err(error) => {
                return report_error("serialization_error", &error.to_string(), use_json);
            }
        }
    } else {
        println!("Refreshed registry with {} prompts", output.prompt_count);
        println!("Source: {}", output.source);
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Prompt;
    use crate::registry::DEFAULT_REGISTRY_URL;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn refresh_revalidates_full_and_empty_snapshots_and_keeps_them_on_failure() -> Result<()> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let url = format!("http://{}/registry", listener.local_addr()?);
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, body, etag) in [
                ("200 OK", r#"{"prompts":[{"id":"new","title":"New","content":"newword"}],"bundles":[{"id":"release","title":"Release","promptIds":["new"]}]}"#, "\"v1\""),
                ("304 Not Modified", "", "\"v1\""),
                ("200 OK", r#"{"prompts":[{"id":"partial","title":"Partial","content":"incomplete"}],"meta":{"totalPromptCount":2}}"#, "\"partial\""),
                ("200 OK", r#"{"prompts":[],"bundles":[],"workflows":[],"meta":{"promptCount":0,"bundleCount":0,"workflowCount":0}}"#, "\"empty\""),
                ("304 Not Modified", "", "\"empty\""),
                ("503 Service Unavailable", "", "\"ignored\""),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let lines = BufReader::new(&stream).lines().map_while(std::result::Result::ok)
                    .take_while(|line| !line.is_empty()).collect::<Vec<_>>();
                requests.push(lines.iter().find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("if-none-match").then(|| value.trim().to_owned())
                }));
                write!(stream, "HTTP/1.1 {status}\r\nETag: {etag}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
            requests
        });

        let settings = RegistryConfig { remote: url, ..RegistryConfig::default() };
        let mut db = Database::in_memory()?;
        db.upsert_prompt(&Prompt::new("retired", "Retired", "retiredword"))?;
        assert_eq!(refresh(&mut db, &settings)?.source, "remote");
        let (bundles, titles) = db.catalog_bundles()?;
        assert_eq!(bundles[0].id, "release");
        assert_eq!(titles[&bundles[0].prompt_ids[0]], "New");
        assert!(db.search("retiredword", 10)?.is_empty());
        let version = db.get_meta("data_version")?;
        assert_eq!(refresh(&mut db, &settings)?.source, "cache");
        assert_eq!(db.get_meta("data_version")?, version);
        let incomplete = refresh(&mut db, &settings).err().expect("reject incomplete snapshot");
        assert!(incomplete.to_string().contains("totalPromptCount"));
        assert!(db.get_prompt("partial")?.is_none());
        assert_eq!(db.get_meta("data_version")?, version);

        let empty = refresh(&mut db, &settings)?;
        assert_eq!(empty.source, "remote");
        assert_eq!(empty.prompt_count, 0);
        assert!(db.list_prompts()?.is_empty());
        assert!(db.catalog_bundles()?.0.is_empty());
        assert!(db.workflow_summaries()?.0.is_empty());
        let empty_version = db.get_meta("data_version")?;
        assert_eq!(refresh(&mut db, &settings)?.source, "cache");
        assert_eq!(db.get_meta("data_version")?, empty_version);
        let last_sync = db.get_meta("last_sync")?;
        assert!(refresh(&mut db, &settings).is_err());
        assert_eq!(db.get_meta("last_sync")?, last_sync);
        assert!(db.search("newword", 10)?.is_empty());
        assert_eq!(server.join().unwrap(), [
            None, Some("\"v1\"".into()), Some("\"v1\"".into()), Some("\"v1\"".into()),
            Some("\"empty\"".into()), Some("\"empty\"".into()),
        ]);
        Ok(())
    }

    #[test]
    fn restored_or_concurrently_changed_catalog_cannot_accept_old_validator() -> Result<()> {
        let mut db = Database::in_memory()?;
        let url = DEFAULT_REGISTRY_URL;
        let prompt = Prompt::new("keep", "Keep", "keepword");
        let state = db.registry_state(url)?;
        let snapshot = RegistryResponse::Snapshot { prompts: vec![prompt.clone()], bundles: vec![], workflows: vec![], etag: Some("v1".into()) };
        db.apply_registry_response(url, &state, snapshot, "v1-data")?;
        let installed = db.registry_state(url)?;
        assert!(db.registry_state("https://other.example/registry")?.etag.is_none());
        assert!(db.apply_registry_response(url, &state, RegistryResponse::NotModified, "stale").is_err());
        db.replace_prompts(&[prompt], "v1-data")?;
        assert!(db.registry_state(url)?.etag.is_none());
        assert!(db.apply_registry_response(url, &installed, RegistryResponse::NotModified, "stale").is_err());
        assert_eq!(db.get_meta("last_sync")?, "v1-data");
        Ok(())
    }
}
