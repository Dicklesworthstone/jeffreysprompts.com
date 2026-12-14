//! Premium subscriptions and complete, account-isolated offline pack contents.

use std::collections::HashSet;
use std::process::ExitCode;

use chrono::DateTime;
use reqwest::Method;
use serde_json::{Value, json};

use super::auth::{self, Failure, Result};
use super::library::{
    Reader, Reply, canonical_id, declared_prompt_fields, normalize_prompt, safe_id,
};
use super::sync::{self, PackChange, PackPrompt};

const INVALID: Failure = Failure(
    "invalid_response",
    "The server returned invalid, incomplete, or mismatched pack data. Retry the request.",
);
const API_ERROR: Failure = Failure(
    "api_error",
    "Could not read or update the premium pack. Check your connection and retry.",
);
const INCOMPLETE: Failure = Failure(
    "incomplete_pack",
    "The installed pack did not include all of its prompt contents. Retry jfp packs update while online.",
);

pub struct Options {
    pub installed: bool,
    pub tool: Option<String>,
}

enum Action {
    List,
    Show(String),
    Changelog(String),
    Install { id: String, mode: &'static str },
    Remove(String),
}

struct Detail {
    pack: Value,
    prompts: Vec<PackPrompt>,
}

fn action(arguments: &[String], options: &Options) -> Result<Action> {
    const MISSING: Failure = Failure(
        "missing_argument",
        "Use packs, packs show <id>, packs install <id>, packs update <id>, packs uninstall <id>, or packs changelog <id>.",
    );
    let operation = arguments.first().map(|value| value.to_ascii_lowercase());
    let id = || arguments.get(1).map(|id| canonical_id(id)).ok_or(MISSING);
    let action = match operation.as_deref() {
        None => Action::List,
        Some("list") if arguments.len() == 1 => Action::List,
        Some("show" | "info") => Action::Show(id()?),
        Some("changelog") => Action::Changelog(id()?),
        Some("install") => Action::Install {
            id: id()?,
            mode: "install",
        },
        Some("subscribe") => Action::Install {
            id: id()?,
            mode: "subscribe",
        },
        Some("update") => Action::Install {
            id: id()?,
            mode: "update",
        },
        Some("uninstall" | "remove" | "unsubscribe") => Action::Remove(id()?),
        Some(_) if arguments.len() == 1 => Action::Show(canonical_id(&arguments[0])),
        _ => {
            return Err(Failure(
                "unknown_action",
                "Unknown packs action. Run jfp packs --help.",
            ));
        }
    };
    if arguments.len() > 2 {
        return Err(MISSING);
    }
    if (options.installed && !matches!(action, Action::List))
        || (options.tool.is_some() && !matches!(action, Action::Install { .. }))
        || options
            .tool
            .as_ref()
            .is_some_and(|tool| tool.trim().is_empty() || tool.len() > 200)
    {
        return Err(Failure(
            "invalid_options",
            "Use --installed with the pack list, and a nonempty --tool with install, subscribe, or update.",
        ));
    }
    let identifier = match &action {
        Action::List => None,
        Action::Show(id)
        | Action::Changelog(id)
        | Action::Remove(id)
        | Action::Install { id, .. } => Some(id),
    };
    if identifier.is_some_and(|id| !safe_id(id)) {
        return Err(Failure("invalid_id", "Use a pack ID from jfp packs."));
    }
    Ok(action)
}

fn response(reply: Reply) -> Result<Value> {
    match reply.status {
        200..=299 => reply.data(),
        404 => Err(Failure(
            "not_found",
            "Pack not found. Run jfp packs to browse available packs.",
        )),
        _ => Err(API_ERROR),
    }
}

fn text<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or(INVALID)
}

fn optional_text(value: &Value, field: &str) -> bool {
    value
        .get(field)
        .is_none_or(|value| value.is_null() || value.is_string())
}

fn optional_date(value: &Value, field: &str) -> bool {
    value.get(field).is_none_or(|value| {
        value.is_null()
            || value
                .as_str()
                .is_some_and(|date| DateTime::parse_from_rfc3339(date).is_ok())
    })
}

fn summary(value: &mut Value) -> Result<()> {
    let id = canonical_id(text(value, "id")?);
    if !safe_id(&id)
        || text(value, "title").is_err()
        || value.get("promptCount").and_then(Value::as_u64).is_none()
        || value.get("isInstalled").and_then(Value::as_bool).is_none()
        || ["description", "coverImage", "changelog"]
            .iter()
            .any(|field| !optional_text(value, field))
        || ["installedAt", "publishedAt"]
            .iter()
            .any(|field| !optional_date(value, field))
        || value.get("version").is_some_and(|value| {
            !value.is_null()
                && !value
                    .as_str()
                    .is_some_and(|version| !version.trim().is_empty() && version.len() <= 200)
        })
        || value
            .get("installCount")
            .is_some_and(|value| !value.is_null() && value.as_u64().is_none())
    {
        return Err(INVALID);
    }
    if let Some(category) = value.get("category").filter(|category| !category.is_null()) {
        if !category.is_object()
            || ["id", "name", "slug"]
                .iter()
                .any(|field| text(category, field).is_err())
            || ["icon", "color"]
                .iter()
                .any(|field| !optional_text(category, field))
        {
            return Err(INVALID);
        }
    }
    value["id"] = json!(id);
    Ok(())
}

fn detail(mut pack: Value, id: &str, installed: bool) -> Result<Detail> {
    summary(&mut pack)?;
    if pack["id"].as_str() != Some(id) {
        return Err(INVALID);
    }
    if installed && pack["isInstalled"].as_bool() != Some(true) {
        return Err(INCOMPLETE);
    }
    let rows = pack
        .get_mut("prompts")
        .map(Value::take)
        .and_then(|value| value.as_array().cloned())
        .ok_or(INVALID)?;
    if pack["promptCount"].as_u64() != Some(rows.len() as u64) {
        return Err(INVALID);
    }
    let mut ids = HashSet::new();
    let mut prompts = Vec::with_capacity(rows.len());
    let mut output = Vec::with_capacity(rows.len());
    for mut row in rows {
        let content = row.get("content").filter(|value| !value.is_null());
        if content.is_some_and(|value| !value.is_string())
            || !optional_text(&row, "accessLevel")
            || row
                .get("position")
                .is_some_and(|value| value.as_u64().is_none())
        {
            return Err(INVALID);
        }
        let full = content
            .and_then(Value::as_str)
            .is_some_and(|body| !body.trim().is_empty());
        if installed && !full {
            return Err(INCOMPLETE);
        }
        // Preview-only members still validate their authored metadata. Never
        // expose the sentinel as content or retain a server-supplied file path.
        if !full {
            if !row.is_object() {
                return Err(INVALID);
            }
            row["content"] = json!("Pack preview");
        }
        let declared_fields = declared_prompt_fields(&row);
        let prompt = normalize_prompt(row.clone())?;
        if !ids.insert(prompt.id.clone()) {
            return Err(INVALID);
        }
        let mut normalized = serde_json::to_value(&prompt).map_err(|_| INVALID)?;
        if !full {
            normalized.as_object_mut().ok_or(INVALID)?.remove("content");
        }
        for field in ["accessLevel", "position"] {
            if let Some(value) = row.get(field) {
                normalized[field] = value.clone();
            }
        }
        output.push(normalized);
        if full {
            prompts.push(PackPrompt {
                prompt,
                declared_fields,
            });
        }
    }
    pack["prompts"] = json!(output);
    Ok(Detail { pack, prompts })
}

fn fetch_detail(reader: &mut Reader, id: &str, installed: bool) -> Result<Detail> {
    let mut data = response(reader.request(Method::GET, &format!("premium-packs/{id}"), None)?)?;
    let pack = data.get_mut("pack").map(Value::take).ok_or(INVALID)?;
    detail(pack, id, installed)
}

fn list(reader: &mut Reader, installed: bool) -> Result<(Value, String)> {
    let route = if installed {
        "premium-packs?installed=true"
    } else {
        "premium-packs"
    };
    let mut data = response(reader.request(Method::GET, route, None)?)?;
    if data.get("installedOnly").and_then(Value::as_bool) != Some(installed) {
        return Err(INVALID);
    }
    let packs = data
        .get_mut("packs")
        .and_then(Value::as_array_mut)
        .ok_or(INVALID)?;
    let cache = sync::pack_cache(reader)?;
    let mut ids = HashSet::new();
    let mut updates = 0;
    let mut display = String::new();
    for pack in packs.iter_mut() {
        summary(pack)?;
        let id = text(pack, "id")?.to_owned();
        let is_installed = pack["isInstalled"].as_bool() == Some(true);
        if !ids.insert(id.clone()) || (installed && !is_installed) {
            return Err(INVALID);
        }
        let cached = cache.get(&id);
        let update = is_installed
            && cached.is_none_or(|cached| {
                !cached.healthy
                    || pack["version"]
                        .as_str()
                        .is_some_and(|version| cached.version.as_deref() != Some(version))
            });
        pack["cachedVersion"] = json!(cached.and_then(|cached| cached.version.as_deref()));
        pack["cachedAt"] = json!(cached.map(|cached| cached.cached_at.as_str()));
        pack["updateAvailable"] = json!(update);
        if update {
            updates += 1;
        }
        display.push_str(&format!(
            "{id}  {}  ({} prompts, {}{})\n",
            text(pack, "title")?,
            pack["promptCount"],
            if is_installed {
                "installed"
            } else {
                "not installed"
            },
            if update { ", update available" } else { "" }
        ));
    }
    if packs.is_empty() {
        display.push_str(if installed {
            "No installed premium packs yet."
        } else {
            "No premium packs found."
        });
    } else {
        display.push_str(&format!("\nFound {} premium packs.", packs.len()));
        if updates > 0 {
            display.push_str("\nRefresh contents with: jfp packs update <pack-id>");
        }
    }
    Ok((
        json!({"packs":packs,"count":packs.len(),"installedOnly":installed,"updatesAvailable":updates}),
        display,
    ))
}

fn show(reader: &mut Reader, id: &str, changelog: bool) -> Result<(Value, String)> {
    let Detail { pack, .. } = fetch_detail(reader, id, false)?;
    let title = text(&pack, "title")?;
    let version = pack["version"].as_str().unwrap_or("1.0.0");
    if changelog {
        let changes = pack["changelog"].as_str().unwrap_or("").trim();
        let display = if changes.is_empty() {
            "No changelog available for this pack yet.".to_owned()
        } else {
            format!("{title} v{version}\n\n{changes}")
        };
        return Ok((
            json!({"packId":id,"title":title,"version":version,"changelog":changes,"hasChangelog":!changes.is_empty()}),
            display,
        ));
    }
    let mut display = format!("{title} v{version}\n");
    if let Some(description) = pack["description"].as_str() {
        display.push_str(&format!("{description}\n"));
    }
    display.push_str(&format!(
        "\nPrompts: {}\nInstalled: {}\n",
        pack["promptCount"],
        if pack["isInstalled"].as_bool() == Some(true) {
            "yes"
        } else {
            "no"
        }
    ));
    for prompt in pack["prompts"].as_array().ok_or(INVALID)? {
        display.push_str(&format!(
            "\n• {} ({})",
            text(prompt, "title")?,
            text(prompt, "id")?
        ));
        if let Some(description) = prompt["description"].as_str() {
            display.push_str(&format!("\n  {description}"));
        }
    }
    Ok((json!({"pack":pack}), display))
}

fn receipt(mut data: Value, id: &str, remove: bool) -> Result<Value> {
    let returned = canonical_id(text(&data, "packId")?);
    if returned != id
        || data
            .get(if remove { "uninstalled" } else { "installed" })
            .and_then(Value::as_bool)
            != Some(true)
        || (remove && data.get("removed").and_then(Value::as_bool).is_none())
        || (!remove
            && data
                .get("alreadyInstalled")
                .is_some_and(|value| !value.is_boolean()))
        || !optional_date(&data, "installedAt")
    {
        return Err(INVALID);
    }
    data["packId"] = json!(returned);
    Ok(data)
}

fn change(
    reader: &mut Reader,
    id: &str,
    mode: &str,
    options: &Options,
) -> Result<(Value, String, bool)> {
    let remove = mode == "uninstall";
    let body = options
        .tool
        .as_ref()
        .map(|tool| json!({"tool":tool.trim()}));
    let (mut data, cache) = sync::mutate_pack(reader, id, |reader| {
        let reply = reader.request(
            if remove { Method::DELETE } else { Method::POST },
            &format!("premium-packs/{id}/install"),
            body.as_ref(),
        )?;
        let data = receipt(response(reply)?, id, remove)?;
        let change = if remove {
            Ok(PackChange::Remove)
        } else {
            // An existing subscription does not identify the downloaded
            // version. Always fetch actual contents, including for update.
            fetch_detail(reader, id, true).map(|detail| PackChange::Cache {
                version: detail.pack["version"].as_str().map(str::to_owned),
                prompts: detail.prompts,
            })
        };
        Ok((data, change))
    })?;
    let failed = mode == "update" && cache.error.is_some();
    data["action"] = json!(mode);
    data["cache"] = match &cache.error {
        None => {
            let mut result = json!({"ok":true});
            if let Some(version) = cache.version {
                result["version"] = json!(version);
            }
            if let Some(version) = cache.previous_version {
                result["previousVersion"] = json!(version);
            }
            result
        }
        Some(error) => json!({"ok":false,"error":error}),
    };
    if failed {
        data["error"] = json!(true);
        data["code"] = json!("cache_update_failed");
        data["message"] = json!(cache.error);
    }
    let mut display = match mode {
        "update" if failed => {
            "The subscription is active, but pack contents could not be refreshed.".to_owned()
        }
        "update" => "✓ Pack contents refreshed for offline use.".to_owned(),
        "uninstall" if data["removed"].as_bool() == Some(false) => {
            "Pack was not installed.".to_owned()
        }
        "uninstall" => "✓ Pack uninstalled.".to_owned(),
        _ if data["alreadyInstalled"].as_bool() == Some(true) => {
            "Pack already installed; offline contents refreshed.".to_owned()
        }
        "subscribe" => "✓ Pack subscribed.".to_owned(),
        _ => "✓ Pack installed.".to_owned(),
    };
    if let Some(error) = cache.error {
        if !remove && mode != "update" {
            display = "The pack subscription is active.".to_owned();
        }
        display.push_str(&format!(
            "\nOffline refresh failed; any previous complete snapshot was retained: {error}"
        ));
        display.push_str(if remove {
            "\nRun jfp sync --force while online to reconcile the removal."
        } else {
            "\nRun jfp packs update <pack-id> while online to retry."
        });
    }
    Ok((data, display, failed))
}

fn execute(arguments: &[String], options: &Options) -> Result<(Value, String, bool)> {
    let action = action(arguments, options)?;
    let mut reader = Reader::new()?;
    let result = match action {
        Action::List => {
            let (data, display) = list(&mut reader, options.installed)?;
            (data, display, false)
        }
        Action::Show(id) => {
            let (data, display) = show(&mut reader, &id, false)?;
            (data, display, false)
        }
        Action::Changelog(id) => {
            let (data, display) = show(&mut reader, &id, true)?;
            (data, display, false)
        }
        Action::Install { id, mode } => change(&mut reader, &id, mode, options)?,
        Action::Remove(id) => change(&mut reader, &id, "uninstall", options)?,
    };
    reader.check()?;
    Ok(result)
}

pub fn run(arguments: &[String], options: Options, use_json: bool) -> ExitCode {
    match execute(arguments, &options) {
        Ok((data, display, failed)) => {
            if use_json {
                println!("{data}");
            } else if failed {
                eprintln!("{display}");
            } else {
                println!("{display}");
            }
            if failed {
                ExitCode::FAILURE
            } else {
                ExitCode::SUCCESS
            }
        }
        Err(error) => auth::finish(Err(error), use_json),
    }
}
