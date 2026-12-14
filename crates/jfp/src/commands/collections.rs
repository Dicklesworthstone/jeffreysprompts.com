//! Online account collections, with complete ordered exports and pinned sessions.

use std::collections::HashSet;
use std::process::ExitCode;

use chrono::DateTime;
use reqwest::Method;
use serde_json::{Value, json};

use super::auth::{self, Failure, Result};
use super::library::{Reader, Reply, canonical_id, cloud_id, normalize_prompt, safe_id};
use crate::storage::Database;
use crate::types::Prompt;

const INVALID: Failure = Failure(
    "invalid_response",
    "The server returned invalid or incomplete collection data. Retry the request.",
);
const API_ERROR: Failure = Failure(
    "api_error",
    "Could not read or update the collection. Check your connection and retry.",
);
const NOT_FOUND: Failure = Failure(
    "not_found",
    "The requested collection or prompt was not found. Run jfp collections to list your collections.",
);

pub struct Options {
    pub add: Option<String>,
    pub export: bool,
    pub format: String,
    pub stdout: bool,
    pub description: Option<String>,
}

#[derive(Clone, Copy)]
enum Action<'a> {
    List,
    Show(&'a str),
    Create(&'a str),
    Add(&'a str, &'a str),
    Export(&'a str),
}

struct Member {
    summary: Value,
    prompt: Option<Prompt>,
}

struct Collection {
    metadata: Value,
    members: Vec<Member>,
}

fn action<'a>(arguments: &'a [String], options: &'a Options) -> Result<Action<'a>> {
    let missing = Failure(
        "missing_argument",
        "Use collections, collections <name>, collections create <name>, collections add <name> <prompt-id>, or collections export <name>.",
    );
    let invalid = Failure(
        "invalid_options",
        "Use --add or --export with a collection name; --stdout and --format belong to export, and --description belongs to create.",
    );
    if options.add.is_some() && options.export {
        return Err(invalid);
    }
    let action = match arguments {
        [] => Action::List,
        [operation, name] if operation == "create" => Action::Create(name.trim()),
        [operation, name, id] if operation == "add" => Action::Add(name, id),
        [operation, name] if operation == "export" => Action::Export(name),
        [name] if matches!(name.as_str(), "create" | "add" | "export") => return Err(missing),
        [name] => {
            if let Some(id) = &options.add {
                Action::Add(name, id)
            } else if options.export {
                Action::Export(name)
            } else {
                Action::Show(name)
            }
        }
        _ => return Err(missing),
    };
    if (arguments.len() != 1 && (options.add.is_some() || options.export))
        || (options.description.is_some() && !matches!(action, Action::Create(_)))
        || ((options.stdout || options.format != "md") && !matches!(action, Action::Export(_)))
    {
        return Err(invalid);
    }
    match &action {
        Action::Show(name) | Action::Create(name) | Action::Add(name, _) | Action::Export(name)
            if name.trim().is_empty() || matches!(*name, "." | "..") =>
        {
            return Err(Failure(
                "invalid_name",
                "Choose a nonempty collection name or ID.",
            ));
        }
        Action::Add(_, id) if !safe_id(id) => {
            return Err(Failure(
                "invalid_id",
                "Use a published prompt ID or an account prompt UUID.",
            ));
        }
        _ => (),
    }
    if matches!(action, Action::Export(_)) {
        if options.format == "skill" {
            return Err(Failure(
                "deprecated_command",
                "Skill export moved to jsm. Run: jsm --help",
            ));
        }
        if options.format != "md" {
            return Err(Failure(
                "invalid_format",
                "Collection exports support --format md.",
            ));
        }
    }
    Ok(action)
}

/// A collection name is one path component, including names containing slashes.
fn segment(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn collection_route(name: &str) -> String {
    format!("collections/{}", segment(name))
}

fn response(reply: Reply, missing: bool) -> Result<Value> {
    match reply.status {
        200..=299 => reply.data(),
        404 if missing => Err(NOT_FOUND),
        _ => Err(API_ERROR),
    }
}

fn text_field<'a>(value: &'a Value, field: &str) -> Result<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty())
        .ok_or(INVALID)
}

fn summary(value: &mut Value) -> Result<()> {
    let id = canonical_id(text_field(value, "id")?);
    if !safe_id(&id)
        || text_field(value, "name").is_err()
        || value.get("promptCount").and_then(Value::as_u64).is_none()
        || ["createdAt", "updatedAt"].iter().any(|field| {
            !value
                .get(*field)
                .and_then(Value::as_str)
                .is_some_and(|date| DateTime::parse_from_rfc3339(date).is_ok())
        })
        || value
            .get("description")
            .is_some_and(|description| !description.is_null() && !description.is_string())
    {
        return Err(INVALID);
    }
    value["id"] = json!(id);
    Ok(())
}

fn identifies(value: &Value, identifier: &str) -> bool {
    value.get("name").and_then(Value::as_str) == Some(identifier)
        || value
            .get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| canonical_id(id) == canonical_id(identifier))
}

fn prompt_summary(mut value: Value) -> Result<Value> {
    let id = canonical_id(text_field(&value, "id")?);
    if !safe_id(&id)
        || text_field(&value, "title").is_err()
        || ["description", "category", "content"].iter().any(|field| {
            value
                .get(*field)
                .is_some_and(|value| !value.is_null() && !value.is_string())
        })
        || value
            .get("metadata")
            .is_some_and(|metadata| !metadata.is_null() && !metadata.is_object())
        || value.get("version").is_some_and(|version| {
            !version.is_null() && !version.is_string() && !version.is_number()
        })
    {
        return Err(INVALID);
    }
    value["id"] = json!(id);
    Ok(value)
}

/// Null summary placeholders do not erase the hydrated item's authored fields.
fn merge_prompt(item: Value, summary: Value) -> Value {
    let Value::Object(mut merged) = item else {
        return summary;
    };
    let Value::Object(summary) = summary else {
        unreachable!("summary was validated")
    };
    for (key, value) in summary {
        if value.is_null() && merged.get(&key).is_some_and(|value| !value.is_null()) {
            continue;
        }
        if key == "metadata" {
            if let (Some(Value::Object(previous)), Value::Object(current)) =
                (merged.get_mut(&key), &value)
            {
                for (field, value) in current {
                    if !value.is_null() || !previous.contains_key(field) {
                        previous.insert(field.clone(), value.clone());
                    }
                }
                continue;
            }
        }
        merged.insert(key, value);
    }
    Value::Object(merged)
}

fn detail(mut data: Value, identifier: &str) -> Result<Collection> {
    summary(&mut data)?;
    if !identifies(&data, identifier) {
        return Err(INVALID);
    }
    let Value::Object(mut metadata) = data else {
        return Err(INVALID);
    };
    let Some(Value::Array(prompts)) = metadata.remove("prompts") else {
        return Err(INVALID);
    };
    if metadata.get("promptCount").and_then(Value::as_u64) != Some(prompts.len() as u64) {
        return Err(INVALID);
    }
    let mut items = match metadata.remove("items") {
        None => None,
        Some(Value::Array(items)) if items.len() == prompts.len() => Some(items),
        _ => return Err(INVALID),
    };
    let mut ids = HashSet::new();
    let mut members = Vec::with_capacity(prompts.len());
    for (index, row) in prompts.into_iter().enumerate() {
        let row = prompt_summary(row)?;
        let id = text_field(&row, "id")?.to_owned();
        if !ids.insert(id.clone()) {
            return Err(INVALID);
        }
        let nested = if let Some(items) = &mut items {
            let item = items[index].as_object_mut().ok_or(INVALID)?;
            let item_id = item
                .get("promptId")
                .and_then(Value::as_str)
                .ok_or(INVALID)?;
            if canonical_id(item_id) != id {
                return Err(INVALID);
            }
            item.insert("promptId".into(), json!(id));
            let nested = item.get("prompt").ok_or(INVALID)?.clone();
            if nested.is_null() {
                Value::Null
            } else {
                let nested = prompt_summary(nested)?;
                if text_field(&nested, "id")? != id {
                    return Err(INVALID);
                }
                nested
            }
        } else {
            Value::Null
        };
        let mut merged = merge_prompt(nested, row);
        let prompt = if merged.get("content").is_some_and(Value::is_string) {
            let prompt = normalize_prompt(merged.clone())?;
            // Show the same sanitized template definitions used by rendering.
            let Value::Object(normalized) = serde_json::to_value(&prompt).map_err(|_| INVALID)?
            else {
                return Err(INVALID);
            };
            let fields = merged.as_object_mut().ok_or(INVALID)?;
            fields.remove("metadata");
            fields.extend(normalized);
            Some(prompt)
        } else {
            None
        };
        if let Some(items) = &mut items {
            if !items[index]["prompt"].is_null() {
                items[index]["prompt"] = merged.clone();
            }
        }
        members.push(Member {
            summary: merged,
            prompt,
        });
    }
    if let Some(items) = items {
        metadata.insert("items".into(), Value::Array(items));
    }
    Ok(Collection {
        metadata: Value::Object(metadata),
        members,
    })
}

fn load_collection(reader: &mut Reader, name: &str) -> Result<Collection> {
    let reply = reader.request(Method::GET, &collection_route(name), None)?;
    detail(response(reply, true)?, name)
}

fn resolve_member(
    reader: &mut Reader,
    member: Member,
    catalog: &mut Option<Database>,
) -> Result<(Prompt, bool)> {
    if let Some(prompt) = member.prompt {
        return Ok((prompt, true));
    }
    let id = text_field(&member.summary, "id")?;
    if catalog.is_none() {
        *catalog = Some(Database::open_installed_catalog().map_err(|_| {
            Failure(
                "registry_error",
                "Could not read the installed catalog. Run jfp refresh and retry.",
            )
        })?);
    }
    let public = catalog
        .as_ref()
        .expect("catalog was opened")
        .get_prompt(id)
        .map_err(|_| {
            Failure(
                "registry_error",
                "Could not read a collection member from the installed catalog.",
            )
        })?
        .filter(|prompt| !prompt.is_local && prompt.saved_at.is_none());
    if let Some(prompt) = public {
        return Ok((prompt, false));
    }
    // Older details may only provide an account ID. Keep the same reader for
    // user/premium fallback, token refresh, and the final session guard.
    if cloud_id(id) {
        for source in ["user", "premium"] {
            if let Some(data) = reader.detail(id, source)? {
                if data
                    .get("id")
                    .and_then(Value::as_str)
                    .map(canonical_id)
                    .as_deref()
                    != Some(id)
                    || data.get("source").and_then(Value::as_str) != Some(source)
                {
                    return Err(INVALID);
                }
                return Ok((normalize_prompt(data)?, true));
            }
        }
    }
    Err(Failure(
        "incomplete_collection",
        "A collection member is unavailable. Refresh the registry or check its account access before exporting.",
    ))
}

fn list(reader: &mut Reader, use_json: bool) -> Result<()> {
    let reply = reader.request(Method::GET, "collections", None)?;
    let mut data = response(reply, false)?;
    let collections = data
        .get_mut("collections")
        .and_then(Value::as_array_mut)
        .ok_or(INVALID)?;
    let mut ids = HashSet::new();
    for collection in collections.iter_mut() {
        summary(collection)?;
        if !ids.insert(text_field(collection, "id")?.to_owned()) {
            return Err(INVALID);
        }
    }
    reader.check()?;
    if use_json {
        println!(
            "{}",
            json!({"collections":collections, "count":collections.len()})
        );
    } else if collections.is_empty() {
        println!(
            "You do not have any collections yet. Create one with jfp collections create <name>."
        );
    } else {
        println!("Collections ({}):\n", collections.len());
        for collection in collections.iter() {
            println!(
                "  {} - {} prompt(s)",
                collection["name"].as_str().unwrap(),
                collection["promptCount"]
            );
            if let Some(description) = collection["description"]
                .as_str()
                .filter(|value| !value.is_empty())
            {
                println!("    {description}");
            }
        }
    }
    Ok(())
}

fn show(reader: &mut Reader, name: &str, use_json: bool) -> Result<()> {
    let collection = load_collection(reader, name)?;
    reader.check()?;
    if use_json {
        let items: Vec<_> = collection
            .members
            .into_iter()
            .map(|member| member.summary)
            .collect();
        println!(
            "{}",
            json!({"collection":collection.metadata, "count":items.len(), "items":items})
        );
    } else {
        println!("{}\n", collection.metadata["name"].as_str().unwrap());
        if let Some(description) = collection.metadata["description"].as_str() {
            println!("{description}\n");
        }
        println!("Prompts ({}):", collection.members.len());
        for member in collection.members {
            println!(
                "  {} - {}",
                member.summary["id"].as_str().unwrap(),
                member.summary["title"].as_str().unwrap()
            );
        }
    }
    Ok(())
}

fn create(reader: &mut Reader, name: &str, options: &Options, use_json: bool) -> Result<()> {
    let mut body = json!({"name":name});
    if let Some(description) = &options.description {
        body["description"] = json!(description);
    }
    let reply = reader.request(Method::POST, "collections", Some(&body))?;
    if reply.status == 409 {
        return Err(Failure(
            "already_exists",
            "A collection with this name already exists.",
        ));
    }
    let mut collection = response(reply, false)?;
    summary(&mut collection)?;
    if collection["name"].as_str() != Some(name) {
        return Err(INVALID);
    }
    reader.check()?;
    if use_json {
        println!("{}", json!({"created":true, "collection":collection}));
    } else {
        println!("Created collection \"{name}\".");
    }
    Ok(())
}

fn add(reader: &mut Reader, name: &str, prompt_id: &str, use_json: bool) -> Result<()> {
    let id = canonical_id(prompt_id);
    let reply = reader.request(
        Method::POST,
        &format!("{}/items", collection_route(name)),
        Some(&json!({"promptId":id})),
    )?;
    let data = response(reply, true)?;
    let added = data.get("added").and_then(Value::as_bool).ok_or(INVALID)?;
    let already = data
        .get("alreadyExists")
        .and_then(Value::as_bool)
        .ok_or(INVALID)?;
    let collection = data.get("collection").ok_or(INVALID)?;
    text_field(collection, "id")?;
    text_field(collection, "name")?;
    if added == already || !identifies(collection, name) {
        return Err(INVALID);
    }
    let added_items = match data.get("addedItems") {
        None => None,
        Some(Value::Array(items)) => {
            if items.iter().any(|item| {
                !item
                    .get("promptId")
                    .and_then(Value::as_str)
                    .is_some_and(safe_id)
            }) {
                return Err(INVALID);
            }
            Some(items)
        }
        _ => return Err(INVALID),
    };
    let prompt_ids = match data.get("promptIds") {
        None => None,
        Some(Value::Array(ids)) => {
            if ids.iter().any(|id| !id.as_str().is_some_and(safe_id)) {
                return Err(INVALID);
            }
            Some(ids)
        }
        _ => return Err(INVALID),
    };
    let confirmed = if added {
        added_items.is_some_and(|items| {
            items.iter().any(|item| {
                item["promptId"]
                    .as_str()
                    .is_some_and(|value| canonical_id(value) == id)
            })
        })
    } else {
        added_items.is_some_and(Vec::is_empty)
            || prompt_ids.is_some_and(|ids| {
                ids.iter().any(|value| {
                    value
                        .as_str()
                        .is_some_and(|value| canonical_id(value) == id)
                })
            })
    };
    if !confirmed {
        return Err(INVALID);
    }
    reader.check()?;
    // Membership confirmation does not need a second content request for a title.
    let message = if added {
        format!("Added \"{id}\" to collection \"{name}\"")
    } else {
        format!("Prompt \"{id}\" is already in collection \"{name}\"")
    };
    if use_json {
        println!(
            "{}",
            json!({"added":added, "already_exists":already,
            "collection":name, "prompt_id":id, "prompt_title":Value::Null, "message":message})
        );
    } else {
        println!("{message}");
    }
    Ok(())
}

fn export(reader: &mut Reader, name: &str, options: &Options, use_json: bool) -> Result<ExitCode> {
    let collection = load_collection(reader, name)?;
    let mut catalog = None;
    let mut documents = Vec::with_capacity(collection.members.len());
    for member in collection.members {
        let (prompt, private) = resolve_member(reader, member, &mut catalog)?;
        let content = super::export::format_collection_markdown(&prompt, private);
        documents.push((prompt.id, content));
    }
    Ok(super::export::publish_collection(
        collection.metadata["name"].as_str().unwrap(),
        documents,
        options.stdout,
        use_json,
        || reader.check(),
    ))
}

pub fn run(arguments: &[String], options: Options, use_json: bool) -> ExitCode {
    let action = match action(arguments, &options) {
        Ok(action) => action,
        Err(error) => return auth::finish(Err(error), use_json),
    };
    let mut reader = match Reader::new() {
        Ok(reader) => reader,
        Err(error) => return auth::finish(Err(error), use_json),
    };
    let result = match action {
        Action::List => list(&mut reader, use_json),
        Action::Show(name) => show(&mut reader, name, use_json),
        Action::Create(name) => create(&mut reader, name, &options, use_json),
        Action::Add(name, id) => add(&mut reader, name, id, use_json),
        Action::Export(name) => {
            return match export(&mut reader, name, &options, use_json) {
                Ok(status) => status,
                Err(error) => auth::finish(Err(error), use_json),
            };
        }
    };
    auth::finish(result, use_json)
}
