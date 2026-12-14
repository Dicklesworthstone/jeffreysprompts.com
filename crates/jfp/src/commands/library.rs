//! Account library discovery. Search keeps complete records in memory; list
//! retains only summaries. Private results never enter the public catalog.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::time::{Duration, Instant};

use chrono::{DateTime, NaiveDate};
use reqwest::{Method, blocking::{Client, Response}, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::auth::{Access, Failure, Result, secure_web_url};
use super::render::prompt_variables;
use crate::storage::Database;
use crate::types::{Prompt, VariableType};

const INVALID: Failure = Failure(
    "invalid_response",
    "The library returned incomplete or inconsistent records. Retry the request.",
);
const NETWORK: Failure = Failure(
    "api_error",
    "Could not complete the account request. Check your connection and retry.",
);
const MAX_PAGES: usize = 1000;
const PAGE_SIZE: usize = 100;
const MAX_PAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Source {
    Mine,
    Saved,
    Pack,
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub(super) struct Record {
    pub prompt: Prompt,
    pub sources: Vec<Source>,
    /// A public bookmark has a local document; cloud records are resolved
    /// through the account detail endpoint, even if a local ID shadows them.
    pub public: bool,
    /// Personal bookmark labels and rating are independent of authored tags.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bookmark: Option<Value>,
}

pub(super) struct Records {
    pub records: Vec<Record>,
    pub(super) access: Access,
    pub(super) base: String,
    pub(super) last_sync: Option<String>,
}

impl Records {
    pub(super) fn check(&self) -> Result<()> {
        self.access.check()
    }
}

pub(super) struct Reader {
    base: String,
    client: Client,
    access: Access,
    deadline: Instant,
    bytes: u64,
    retried: bool,
    // Only transport failures and HTTP 5xx may use an existing discovery
    // snapshot. Authorization, redirects and invalid data remain hard errors.
    unavailable: bool,
}

/// Keep status and the full response together so a mutation can validate its
/// exact receipt, including the few documented idempotent error responses.
pub(super) struct Reply {
    pub status: u16,
    pub body: Value,
}

impl Reply {
    pub(super) fn data(mut self) -> Result<Value> {
        if !(200..300).contains(&self.status) {
            return Err(NETWORK);
        }
        if let Some(ok) = self.body.get("ok") {
            if ok.as_bool() != Some(true) {
                return Err(INVALID);
            }
            return self.body.get_mut("data").map(Value::take).ok_or(INVALID);
        }
        Ok(self.body)
    }
}

/// Resolve the account endpoint without constructing a client or refreshing a session.
pub(super) fn base_url() -> Result<String> {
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
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

impl Reader {
    pub(super) fn new() -> Result<Self> {
        let deadline = Instant::now() + Duration::from_secs(120);
        let base = base_url()?;
        let client = Client::builder()
            .redirect(Policy::none())
            .user_agent(concat!(
                "jeffreysprompts.com/jfp-native/",
                env!("CARGO_PKG_VERSION")
            ))
            .build()
            .map_err(|_| NETWORK)?;
        let access = Access::start(&client, &base, deadline)?;
        Ok(Self {
            base,
            client,
            access,
            deadline,
            retried: false,
            bytes: 0,
            unavailable: false,
        })
    }

    pub(super) fn base(&self) -> &str {
        &self.base
    }

    pub(super) fn access(&self) -> &Access {
        &self.access
    }

    pub(super) fn check(&self) -> Result<()> {
        self.access.check()
    }

    /// Account operations share this reader's identity, deadline, response
    /// budget, and single guarded refresh. Failed mutations are never retried
    /// for transport errors or ambiguous server responses.
    pub(super) fn request(&mut self, method: Method, route: &str, body: Option<&Value>) -> Result<Reply> {
        let response = self.send(method, route, &[], body)?;
        let status = response.status().as_u16();
        let body = self.read_json(response)?;
        self.check()?;
        Ok(Reply { status, body })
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
        let response = self.send(Method::GET, route, query, None)?;
        let status = response.status().as_u16();
        if status == 404 && allow_missing {
            self.check()?;
            return Ok(None);
        }
        if status != 200 {
            self.unavailable = (500..600).contains(&status);
            return Err(NETWORK);
        }
        let body = self.read_json(response)?;
        self.check()?;
        Reply { status, body }.data().map(Some)
    }

    fn send(&mut self, method: Method, route: &str, query: &[(&str, &str)], body: Option<&Value>) -> Result<Response> {
        self.unavailable = false;
        let response = loop {
            self.access.check()?;
            let remaining = self.deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                self.unavailable = true;
                return Err(NETWORK);
            }
            let mut request = self
                .client
                .request(method.clone(), format!("{}/cli/{route}", self.base))
                .query(query)
                .bearer_auth(&self.access.token)
                .timeout(remaining.min(Duration::from_secs(30)));
            if let Some(body) = body {
                request = request.json(body);
            }
            let response = request.send().map_err(|_| {
                self.unavailable = true;
                NETWORK
            })?;
            // A rejected request must not adopt a separate login that completed
            // while its response headers were in flight.
            self.access.check()?;
            if response.status().as_u16() != 401 || self.retried {
                break response;
            }
            self.retried = true;
            self.access = self
                .access
                .refresh(&self.client, &self.base, self.deadline, true)?;
        };
        self.check()?;
        match response.status().as_u16() {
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
            _ => Ok(response),
        }
    }

    fn read_json(&mut self, response: Response) -> Result<Value> {
        let cap = MAX_PAGE_BYTES.min(MAX_TOTAL_BYTES - self.bytes);
        let mut bytes = Vec::new();
        response
            .take(cap + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| {
                self.unavailable = true;
                NETWORK
            })?;
        if bytes.len() as u64 > cap {
            return Err(Failure(
                "library_too_large",
                "The library exceeds the supported download size.",
            ));
        }
        self.bytes += bytes.len() as u64;
        serde_json::from_slice(&bytes).map_err(|_| INVALID)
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
struct Membership {
    #[serde(default)]
    sources: Vec<Source>,
    source: Option<Source>,
}

pub(super) fn safe_id(id: &str) -> bool {
    id.len() <= 200
        && id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

pub(super) fn cloud_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

pub(super) fn canonical_id(id: &str) -> String {
    if cloud_id(id) { id.to_ascii_lowercase() } else { id.to_owned() }
}

fn valid_date(value: &str) -> bool {
    (value.len() == 10 && NaiveDate::parse_from_str(value, "%Y-%m-%d").is_ok())
        || DateTime::parse_from_rfc3339(value).is_ok()
}

const PROMPT_FIELDS: &[(&str, &[&str])] = &[
    ("id", &["id"]), ("title", &["title"]), ("content", &["content"]),
    ("description", &["description"]), ("category", &["category"]), ("tags", &["tags"]),
    ("variables", &["variables"]), ("featured", &["featured"]),
    ("version", &["version"]), ("author", &["author"]), ("twitter", &["twitter"]),
    ("difficulty", &["difficulty"]), ("estimatedTokens", &["estimatedTokens", "estimated_tokens"]),
    ("created", &["created", "created_at", "createdAt"]), ("updatedAt", &["updatedAt", "updated_at"]),
    ("whenToUse", &["whenToUse", "when_to_use"]), ("tips", &["tips"]),
    ("examples", &["examples"]), ("changelog", &["changelog"]), ("saved_at", &["saved_at", "savedAt"]),
];

/// Remember which fields a pack actually supplied before normalization adds
/// defaults. Sparse previews may omit guidance, but declared constraints must
/// survive the authoritative account download unchanged.
pub(super) fn declared_prompt_fields(data: &Value) -> Vec<&'static str> {
    PROMPT_FIELDS.iter().filter_map(|(name, aliases)| {
        if *name == "saved_at" { return None; }
        let supplied = aliases.iter().any(|alias| data.get(*alias).is_some_and(|value| !value.is_null()))
            || (!matches!(*name, "id" | "title" | "content")
                && aliases.iter().any(|alias| data.get("metadata").and_then(|metadata| metadata.get(*alias))
                    .is_some_and(|value| !value.is_null())));
        supplied.then_some(*name)
    }).collect()
}

/// Library and detail endpoints publish the same authored fields, either
/// top-level or inside metadata. Validate before defaults or inference can
/// turn an invalid constrained template into an unconstrained prompt.
pub(super) fn normalize_prompt(data: Value) -> Result<Prompt> {
    let Value::Object(mut fields) = data else { return Err(INVALID) };
    let metadata = match fields.remove("metadata") {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(metadata)) => metadata,
        _ => return Err(INVALID),
    };
    let mut normalized = Map::new();
    for (name, aliases) in PROMPT_FIELDS {
        let value = aliases.iter().find_map(|key| fields.get(*key).filter(|v| !v.is_null()))
            .or_else(|| {
                if matches!(*name, "id" | "title" | "content") { None }
                else { aliases.iter().find_map(|key| metadata.get(*key).filter(|v| !v.is_null())) }
            });
        if let Some(value) = value {
            normalized.insert((*name).to_owned(), value.clone());
        }
    }
    if let Some(version) = normalized.get_mut("version") {
        if version.is_number() {
            let number = version.as_f64().filter(|n| n.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(n))
                .ok_or(INVALID)?;
            *version = Value::String(format!("{number:.0}"));
        }
    }
    if let Some(variables) = normalized.get("variables") {
        let mut names = HashSet::new();
        for variable in variables.as_array().ok_or(INVALID)? {
            let variable = variable.as_object().ok_or(INVALID)?;
            let name = variable.get("name").and_then(Value::as_str).ok_or(INVALID)?;
            if name.is_empty() || !name.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_')
                || !names.insert(name)
                || !variable.get("label").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
                || !matches!(variable.get("type").and_then(Value::as_str), Some("text" | "multiline" | "select" | "file" | "path"))
                || variable.get("required").is_some_and(|value| !value.is_boolean())
                || ["default", "description"].iter().any(|key| variable.get(*key).is_some_and(|value| !value.is_string()))
                || variable.get("options").is_some_and(|value| !value.as_array().is_some_and(|values| values.iter().all(Value::is_string)))
            {
                return Err(INVALID);
            }
        }
    }
    let mut prompt: Prompt = serde_json::from_value(Value::Object(normalized)).map_err(|_| INVALID)?;
    if !safe_id(&prompt.id) || prompt.title.trim().is_empty() || prompt.content.trim().is_empty()
        || prompt.metadata.estimated_tokens.as_ref().is_some_and(|value| !value.as_f64().is_some_and(|n| n > 0.0))
        || [&prompt.metadata.created, &prompt.metadata.updated_at, &prompt.saved_at].iter()
            .any(|value| value.as_deref().is_some_and(|value| !valid_date(value)))
        || prompt.metadata.changelog.iter().any(|change| {
            change.version.split('.').count() != 3
                || change.version.split('.').any(|part| part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()))
                || change.date.len() != 10 || !valid_date(&change.date) || change.summary.trim().is_empty()
        })
    {
        return Err(INVALID);
    }
    for variable in &mut prompt.variables {
        if variable.var_type == VariableType::Select && !variable.options.is_empty()
            && variable.default.as_ref().is_some_and(|default| !default.is_empty() && !variable.options.contains(default))
        {
            return Err(INVALID);
        }
        // A server-authored path is not permission to read a local file.
        // Keep its type/required constraint; the caller can supply --NAME=path.
        if variable.var_type == VariableType::File {
            if matches!(variable.name.as_str(), "CWD" | "PROJECT_NAME" | "GIT_BRANCH") {
                return Err(INVALID);
            }
            variable.default = None;
        }
    }
    prompt.id = canonical_id(&prompt.id);
    let category = prompt.category.unwrap_or_default().to_lowercase();
    prompt.category = Some(match category.as_str() {
        "ideation" | "documentation" | "automation" | "refactoring" | "testing"
        | "debugging" | "communication" => category,
        _ => "workflow".to_owned(),
    });
    prompt.variables = prompt_variables(&prompt);
    Ok(prompt)
}

pub(super) fn bookmark_metadata(row: &Value) -> Result<Value> {
    let mut bookmark = Map::new();
    if let Some(tags) = row.get("tags") {
        if !tags.as_array().is_some_and(|tags| tags.len() <= 10 && tags.iter().all(Value::is_string)) {
            return Err(INVALID);
        }
        bookmark.insert("tags".into(), tags.clone());
    }
    if let Some(rating) = row.get("personalRating") {
        if !rating.is_null() && !rating.as_f64().is_some_and(|n| (0.0..=5.0).contains(&n) && (n * 2.0).fract() == 0.0) {
            return Err(INVALID);
        }
        bookmark.insert("personalRating".into(), rating.clone());
    }
    Ok(Value::Object(bookmark))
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

pub(super) fn records_with_reader(
    mut reader: Reader,
    mine: bool,
    saved: bool,
    pack: bool,
) -> Result<Records> {
    let records = read_records(&mut reader, mine, saved, pack, true)?;
    Ok(Records {
        records,
        access: reader.access,
        base: reader.base,
        last_sync: None,
    })
}

/// Discovery may recover from an outage using the same account/API's complete
/// snapshot. Details, mutations and synchronization never take this fallback.
pub(super) fn discover(
    mine: bool,
    saved: bool,
    pack: bool,
    include_body: bool,
) -> Result<(Records, Option<&'static str>)> {
    let mut reader = Reader::new()?;
    match read_records(&mut reader, mine, saved, pack, include_body) {
        Ok(records) => Ok((
            Records {
                records,
                access: reader.access,
                base: reader.base,
                last_sync: None,
            },
            None,
        )),
        Err(_) if reader.unavailable => {
            // Keep the identity selected before HTTP. Re-reading a new session
            // here could disclose a replacement account after an outage.
            let cached = super::sync::load_for(&reader.access, &reader.base)?;
            Ok((
                cached,
                Some(
                    "The account service is unavailable. Showing the last complete synced library; changes since that sync may be missing.",
                ),
            ))
        }
        Err(error) => Err(error),
    }
}

/// Download all scopes while retaining the same session and request budget.
pub(super) fn complete_records(reader: &mut Reader) -> Result<Vec<Record>> {
    read_records(reader, true, true, true, true)
}

fn read_records(reader: &mut Reader, mine: bool, saved: bool, pack: bool, include_body: bool) -> Result<Vec<Record>> {
    let mut entries: Vec<Record> = Vec::new();
    let mut index = HashMap::new();
    if mine || pack {
        reader.read("prompts", |row| {
            let membership = Membership::deserialize(&row).map_err(|_| INVALID)?;
            if membership.sources.is_empty()
                || membership.sources.iter().collect::<HashSet<_>>().len() != membership.sources.len()
                || membership.source.is_some_and(|s| !membership.sources.contains(&s))
            {
                return Err(INVALID);
            }
            let mut prompt = normalize_prompt(row)?;
            if !include_body {
                prompt.content.clear();
            }
            let mut entry = Record { prompt, sources: membership.sources, public: false, bookmark: None };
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
            let id = canonical_id(&id);
            let saved_at = row["savedAt"].as_str()
                .filter(|s| DateTime::parse_from_rfc3339(s).is_ok()).ok_or(INVALID)?.to_owned();
            if !seen.insert(id.clone()) {
                return Err(INVALID);
            }
            let bookmark = bookmark_metadata(&row)?;
            let pos = index.get(&id).copied();
            let details = row.get_mut("prompt").ok_or(INVALID)?.take();
            if !details.is_null() {
                let mut prompt = normalize_prompt(details)?;
                if prompt.id != id {
                    return Err(INVALID);
                }
                if !include_body {
                    prompt.content.clear();
                }
                prompt.saved_at = Some(saved_at.clone());
                if let Some(i) = pos {
                    entries[i].prompt = prompt;
                } else {
                    entries.push(Record {
                        prompt,
                        sources: vec![Source::Saved],
                        public: false,
                        bookmark: Some(bookmark.clone()),
                    });
                }
            } else if pos.is_none() {
                let mut prompt = public_bookmark(&id, &mut db)?;
                prompt.saved_at = Some(saved_at.clone());
                if !include_body {
                    prompt.content.clear();
                }
                entries.push(Record {
                    prompt,
                    sources: vec![Source::Saved],
                    public: true,
                    bookmark: Some(bookmark.clone()),
                });
            }
            if let Some(i) = pos {
                entries[i].sources.push(Source::Saved);
                entries[i].prompt.saved_at = Some(saved_at);
                entries[i].bookmark = Some(bookmark);
            }
            Ok(())
        })?;
    }
    reader.access.check()?;
    entries.retain(|e| {
        (mine && e.sources.contains(&Source::Mine)) || (saved && e.sources.contains(&Source::Saved))
            || (pack && e.sources.contains(&Source::Pack))
    });
    Ok(entries)
}
