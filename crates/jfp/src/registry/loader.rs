//! Fetch the public catalog. SQLite owns the installed snapshot and its HTTP validator.

use std::time::Duration;

use anyhow::{Context, Result, ensure};
use reqwest::blocking::Client;
use reqwest::header::{ACCEPT, ETAG, IF_NONE_MATCH, USER_AGENT};
use reqwest::StatusCode;
use serde::Deserialize;

use crate::types::Prompt;

pub const DEFAULT_REGISTRY_URL: &str = "https://jeffreysprompts.com/api/prompts";

#[derive(Deserialize)]
struct RegistryPayload {
    prompts: Vec<Prompt>,
}

pub enum RegistryResponse {
    Snapshot { prompts: Vec<Prompt>, etag: Option<String> },
    NotModified,
}

pub fn fetch_registry(url: &str, etag: Option<&str>) -> Result<RegistryResponse> {
    let client = Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .context("Failed to build registry HTTP client")?;
    let mut request = client.get(url)
        .header(ACCEPT, "application/json")
        .header(USER_AGENT, concat!("jfp/", env!("CARGO_PKG_VERSION")));
    if let Some(etag) = etag {
        request = request.header(IF_NONE_MATCH, etag);
    }
    let response = request.send().context("Failed to fetch registry")?;
    if response.status() == StatusCode::NOT_MODIFIED {
        ensure!(etag.is_some(), "Registry returned 304 without a matching local snapshot");
        return Ok(RegistryResponse::NotModified);
    }
    ensure!(response.status() == StatusCode::OK, "Registry request failed with status {}", response.status());
    let etag = response.headers().get(ETAG)
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let payload: RegistryPayload = response.json().context("Failed to parse registry JSON")?;
    Ok(RegistryResponse::Snapshot { prompts: payload.prompts, etag })
}
