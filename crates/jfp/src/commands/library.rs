//! Account library discovery. Search keeps complete records in memory; list
//! retains only summaries. Private results never enter the public catalog.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::time::{Duration, Instant};

use chrono::DateTime;
use reqwest::{blocking::Client, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::auth::{Access, Failure, Result, secure_web_url};
use super::list::Entry;
use crate::storage::Database;
use crate::types::{Prompt, PromptSummary};

const INVALID: Failure = Failure(
    "invalid_response",
    "The library returned incomplete or inconsistent records. Retry the request.",
);
const NETWORK: Failure = Failure(
    "api_error",
    "Could not read the account library. Check your connection and retry.",
);
const MAX_PAGES: usize = 1000;
const PAGE_SIZE: usize = 100;
const MAX_PAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Source {
    Mine,
    Saved,
    Pack,
}

pub(super) struct Record {
    pub prompt: Prompt,
    pub sources: Vec<Source>,
    /// A public bookmark has a local document; cloud records are resolved
    /// through the account detail endpoint, even if a local ID shadows them.
    pub public: bool,
}

pub(super) struct Records {
    pub records: Vec<Record>,
    reader: Reader,
}

impl Records {
    pub(super) fn check(&self) -> Result<()> {
        self.reader.check()
    }
}

pub(super) struct Reader {
    base: String,
    client: Client,
    access: Access,
    deadline: Instant,
    bytes: u64,
    retried: bool,
}

impl Reader {
    pub(super) fn new() -> Result<Self> {
        let deadline = Instant::now() + Duration::from_secs(120);
        let raw = std::env::var("JFP_PREMIUM_API_URL")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                let base = std::env::var("JFP_PREMIUM_URL")
                    .unwrap_or_else(|_| "https://pro.jeffreysprompts.com".into());
                format!("{}/api", base.trim_end_matches('/'))
            });
        let url = secure_web_url(&raw)
            .filter(|u| u.query().is_none() && u.fragment().is_none())
            .ok_or(Failure(
                "invalid_url",
                "The premium API must be an HTTPS base URL (or loopback HTTP).",
            ))?;
        let client = Client::builder()
            .redirect(Policy::none())
            .user_agent(concat!(
                "jeffreysprompts.com/jfp-native/",
                env!("CARGO_PKG_VERSION")
            ))
            .build()
            .map_err(|_| NETWORK)?;
        let base = url.as_str().trim_end_matches('/').to_owned();
        let access = Access::start(&client, &base, deadline)?;
        Ok(Self {
            base,
            client,
            access,
            deadline,
            retried: false,
            bytes: 0,
        })
    }

    pub(super) fn check(&self) -> Result<()> {
        self.access.check()
    }

    pub(super) fn detail(&mut self, id: &str, source: &str) -> Result<Option<Value>> {
        if !safe_id(id) || !matches!(source, "user" | "premium") {
            return Err(INVALID);
        }
        self.get(&format!("prompts/{id}"), &[("source", source)], true)
    }

    fn page(&mut self, kind: &str, number: usize) -> Result<Value> {
        self.get(
            kind,
            &[
                ("page", &number.to_string()),
                ("limit", &PAGE_SIZE.to_string()),
            ],
            false,
        )?
        .ok_or(INVALID)
    }

    fn get(
        &mut self,
        route: &str,
        query: &[(&str, &str)],
        allow_missing: bool,
    ) -> Result<Option<Value>> {
        let response = loop {
            self.access.check()?;
            let remaining = self.deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(NETWORK);
            }
            let response = self
                .client
                .get(format!("{}/cli/{route}", self.base))
                .query(query)
                .bearer_auth(&self.access.token)
                .timeout(remaining.min(Duration::from_secs(30)))
                .send()
                .map_err(|_| NETWORK)?;
            if response.status().as_u16() != 401 || self.retried {
                break response;
            }
            self.retried = true;
            self.access = self
                .access
                .refresh(&self.client, &self.base, self.deadline, true)?;
        };
        match response.status().as_u16() {
            200 => (),
            404 if allow_missing => {
                self.check()?;
                return Ok(None);
            }
            401 => {
                return Err(Failure(
                    "not_authenticated",
                    "The server rejected this session. Run jfp logout, then jfp login, or replace JFP_TOKEN.",
                ));
            }
            403 => {
                return Err(Failure(
                    "premium_required",
                    "Your account does not have access to this library.",
                ));
            }
            _ => return Err(NETWORK),
        }
        let cap = MAX_PAGE_BYTES.min(MAX_TOTAL_BYTES - self.bytes);
        let mut bytes = Vec::new();
        response
            .take(cap + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| NETWORK)?;
        if bytes.len() as u64 > cap {
            return Err(Failure(
                "library_too_large",
                "The library exceeds the supported download size.",
            ));
        }
        self.bytes += bytes.len() as u64;
        let mut data: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
        if let Some(ok) = data.get("ok") {
            if ok.as_bool() != Some(true) {
                return Err(INVALID);
            }
            data = data.get_mut("data").ok_or(INVALID)?.take();
        }
        Ok(Some(data))
    }

    fn read(&mut self, kind: &str, mut accept: impl FnMut(Value) -> Result<()>) -> Result<()> {
        let mut expected = None;
        for n in 1..=MAX_PAGES {
            let mut data = self.page(kind, n)?;
            let header = data.get_mut("pagination").ok_or(INVALID)?.take();
            let pagination: Pagination = serde_json::from_value(header).map_err(|_| INVALID)?;
            let Pagination {
                page,
                limit,
                total,
                has_more,
            } = pagination;
            if page != n
                || !(1..=PAGE_SIZE).contains(&limit)
                || total > limit * MAX_PAGES
                || expected.is_some_and(|old| old != (limit, total))
            {
                return Err(INVALID);
            }
            expected = Some((limit, total));
            let rows = data
                .get_mut(kind)
                .and_then(Value::as_array_mut)
                .ok_or(INVALID)?;
            let offset = (page - 1) * limit;
            let visible_max = total.saturating_sub(offset).min(limit);
            // Saved bookmarks may be filtered for access after the raw page
            // was counted. Preserve empty intermediate pages in older feeds.
            if rows.len() > visible_max
                || (kind == "prompts" && rows.len() != visible_max)
                || (page > 1 && offset >= total)
                || has_more != (page * limit < total)
            {
                return Err(INVALID);
            }
            for row in rows.drain(..) {
                accept(row)?;
            }
            if !has_more {
                return Ok(());
            }
        }
        Err(INVALID)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pagination {
    page: usize,
    limit: usize,
    total: usize,
    has_more: bool,
}

#[derive(Deserialize)]
struct LibraryPrompt {
    id: String,
    title: String,
    content: String,
    description: Option<String>,
    category: Option<String>,
    #[serde(default)]
    tags: Vec<String>,
    featured: Option<bool>,
    metadata: Option<Metadata>,
    #[serde(default)]
    sources: Vec<Source>,
    source: Option<Source>,
}

#[derive(Deserialize)]
struct Metadata {
    featured: Option<bool>,
}

fn safe_id(id: &str) -> bool {
    id.len() <= 200
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

impl LibraryPrompt {
    fn into_record(self, include_body: bool) -> Result<Record> {
        if !safe_id(&self.id) || self.title.trim().is_empty() || self.content.trim().is_empty() {
            return Err(INVALID);
        }
        let category = self.category.unwrap_or_default().to_lowercase();
        let category = match category.as_str() {
            "ideation" | "documentation" | "automation" | "refactoring" | "testing"
            | "debugging" | "communication" => category,
            _ => "workflow".to_owned(),
        };
        let content = if include_body { self.content } else { String::new() };
        let mut prompt = Prompt::new(self.id, self.title, content);
        prompt.description = self.description;
        prompt.category = Some(category);
        prompt.tags = self.tags;
        prompt.featured = self.featured
            .or_else(|| self.metadata.and_then(|m| m.featured))
            .unwrap_or(false);
        Ok(Record {
            prompt,
            sources: self.sources,
            public: false,
        })
    }
}

fn public_bookmark(id: &str, db: &mut Option<Database>) -> Result<Prompt> {
    let error = || {
        Failure(
            "registry_error",
            "Could not resolve a public bookmark in the installed catalog. Run jfp refresh and retry.",
        )
    };
    if db.is_none() {
        *db = Some(Database::open_installed_catalog().map_err(|_| error())?);
    }
    db.as_ref()
        .and_then(|db| db.get_prompt(id).ok().flatten())
        .filter(|p| !p.is_local && p.saved_at.is_none())
        .ok_or_else(error)
}

pub(super) fn records(mine: bool, saved: bool, pack: bool) -> Result<Records> {
    load_records(mine, saved, pack, true)
}

fn load_records(mine: bool, saved: bool, pack: bool, include_body: bool) -> Result<Records> {
    let mut reader = Reader::new()?;
    let mut entries: Vec<Record> = Vec::new();
    let mut index = HashMap::new();
    if mine || pack {
        reader.read("prompts", |row| {
            let prompt: LibraryPrompt = serde_json::from_value(row).map_err(|_| INVALID)?;
            if prompt.sources.is_empty()
                || prompt.sources.iter().collect::<HashSet<_>>().len() != prompt.sources.len()
                || prompt.source.is_some_and(|s| !prompt.sources.contains(&s))
            {
                return Err(INVALID);
            }
            let mut entry = prompt.into_record(include_body)?;
            if index
                .insert(entry.prompt.id.clone(), entries.len())
                .is_some()
            {
                return Err(INVALID);
            }
            if saved {
                entry.sources.retain(|s| *s != Source::Saved);
            }
            entries.push(entry);
            Ok(())
        })?;
    }
    if saved {
        let mut seen = HashSet::new();
        let mut db = None;
        reader.read("saved", |mut row| {
            let id = row["promptId"]
                .as_str()
                .filter(|id| safe_id(id))
                .ok_or(INVALID)?
                .to_owned();
            if !seen.insert(id.clone())
                || !row["savedAt"]
                    .as_str()
                    .is_some_and(|s| DateTime::parse_from_rfc3339(s).is_ok())
            {
                return Err(INVALID);
            }
            let pos = index.get(&id).copied();
            let details = row.get_mut("prompt").ok_or(INVALID)?.take();
            if !details.is_null() {
                let prompt: LibraryPrompt = serde_json::from_value(details).map_err(|_| INVALID)?;
                if prompt.id != id {
                    return Err(INVALID);
                }
                let prompt = prompt.into_record(include_body)?.prompt;
                if let Some(i) = pos {
                    entries[i].prompt = prompt;
                } else {
                    entries.push(Record {
                        prompt,
                        sources: vec![Source::Saved],
                        public: false,
                    });
                }
            } else if pos.is_none() {
                let mut prompt = public_bookmark(&id, &mut db)?;
                if !include_body {
                    prompt.content.clear();
                }
                entries.push(Record {
                    prompt,
                    sources: vec![Source::Saved],
                    public: true,
                });
            }
            if let Some(i) = pos {
                entries[i].sources.push(Source::Saved);
            }
            Ok(())
        })?;
    }
    reader.access.check()?;
    entries.retain(|e| {
        (mine && e.sources.contains(&Source::Mine)) || (saved && e.sources.contains(&Source::Saved))
            || (pack && e.sources.contains(&Source::Pack))
    });
    Ok(Records { records: entries, reader })
}

pub(super) fn entries(mine: bool, saved: bool) -> Result<Vec<Entry>> {
    Ok(load_records(mine, saved, false, false)?.records.into_iter().map(|record| Entry {
        summary: PromptSummary::from(&record.prompt),
        sources: record.sources,
    }).collect())
}
