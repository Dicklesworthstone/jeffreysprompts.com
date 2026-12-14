//! Private prompt notes through the authenticated CLI API.
use std::collections::HashSet;
use std::process::ExitCode;

use chrono::DateTime;
use reqwest::Method;
use serde_json::{Value, json};

use super::auth::Failure;
use super::library::{Reader, Reply};

const INVALID: Failure = Failure(
    "invalid_response",
    "The server returned invalid notes or confirmed a different prompt or note.",
);

pub struct Options {
    pub add: Option<String>,
    pub delete: Option<String>,
}

enum Action<'a> {
    List,
    Add(&'a str),
    Delete(&'a str),
}

struct Error {
    failure: Failure,
    status: Option<u16>,
}

impl From<Failure> for Error {
    fn from(failure: Failure) -> Self {
        Self {
            failure,
            status: None,
        }
    }
}

type Result<T> = std::result::Result<T, Error>;

/// Match JavaScript trim(), including BOM and excluding the NEXT LINE control.
fn trimmed(value: &str) -> &str {
    value.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{85}') || ch == '\u{feff}')
}

fn action<'a>(prompt_id: &str, options: &'a Options) -> Result<Action<'a>> {
    if options.add.is_some() && options.delete.is_some() {
        return Err(Failure("invalid_options", "Use either --add or --delete, not both.").into());
    }
    if let Some(content) = options.add.as_deref() {
        let content = trimmed(content);
        if content.is_empty() {
            return Err(Failure("empty_note", "Note content cannot be empty").into());
        }
        if content.encode_utf16().count() > 10_000 {
            return Err(Failure(
                "invalid_note",
                "Note content cannot exceed 10000 characters",
            )
            .into());
        }
    }
    if options
        .delete
        .as_deref()
        .is_some_and(|id| trimmed(id).is_empty())
    {
        return Err(Failure("invalid_note_id", "A note ID is required for --delete").into());
    }
    if trimmed(prompt_id).is_empty() || matches!(prompt_id, "." | "..") {
        return Err(Failure("invalid_prompt_id", "A prompt ID is required").into());
    }
    Ok(match (&options.add, &options.delete) {
        (Some(content), _) => Action::Add(trimmed(content)),
        (_, Some(id)) => Action::Delete(id),
        _ => Action::List,
    })
}

/// Treat the complete supplied ID as one component, including literal percent signs.
fn route(prompt_id: &str) -> String {
    let mut route = String::from("notes/");
    for byte in prompt_id.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.~".contains(&byte) {
            route.push(char::from(byte));
        } else {
            route.push_str(&format!("%{byte:02X}"));
        }
    }
    route
}

fn request_error(failure: Failure) -> Error {
    match failure {
        Failure("not_authenticated" | "session_expired", _) => Failure(
            "authentication_required",
            "Session expired. Please run 'jfp login' to sign in again.",
        )
        .into(),
        Failure("premium_required", _) => {
            Failure("premium_required", "Notes require a Premium subscription").into()
        }
        other => other.into(),
    }
}

fn response(reply: Reply) -> Result<Value> {
    match reply.status {
        200..=299 => reply.data().map_err(Into::into),
        404 => Err(Failure("not_found", "Prompt or note not found").into()),
        status => Err(Error {
            failure: Failure("api_error", "Could not read or update notes. Please retry."),
            status: Some(status),
        }),
    }
}

fn note(value: &Value, prompt_id: &str) -> Result<Value> {
    let id = value
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !trimmed(id).is_empty())
        .ok_or(INVALID)?;
    let content = value
        .get("content")
        .and_then(Value::as_str)
        .ok_or(INVALID)?;
    let timestamp = |field: &str| {
        value
            .get(field)
            .and_then(Value::as_str)
            .filter(|text| DateTime::parse_from_rfc3339(text).is_ok())
            .ok_or(INVALID)
    };
    let created = timestamp("createdAt")?;
    let updated = timestamp("updatedAt")?;
    Ok(json!({
        "id": id, "prompt_id": prompt_id, "content": content,
        "created_at": created, "updated_at": updated,
    }))
}

fn execute(prompt_id: &str, options: &Options) -> Result<(Value, String)> {
    let action = action(prompt_id, options)?;
    // Notes remain usable for unsynced or removed prompts. The server owns access;
    // no public registry, local prompt, or offline account snapshot is consulted.
    let mut reader = Reader::new()?;
    let (method, body) = match action {
        Action::List => (Method::GET, None),
        Action::Add(content) => (Method::POST, Some(json!({ "content": content }))),
        Action::Delete(id) => (Method::DELETE, Some(json!({ "noteId": id }))),
    };
    let data = response(
        reader
            .request(method, &route(prompt_id), body.as_ref())
            .map_err(request_error)?,
    )?;
    let result = match action {
        Action::List => {
            if data.get("promptId").and_then(Value::as_str) != Some(prompt_id) {
                return Err(INVALID.into());
            }
            let rows = data.get("notes").and_then(Value::as_array).ok_or(INVALID)?;
            let mut notes = Vec::with_capacity(rows.len());
            let mut ids = HashSet::new();
            let mut display = if rows.is_empty() {
                format!(
                    "No notes for prompt: {prompt_id}\n\nAdd a note with: jfp notes {prompt_id} --add 'Your note here'"
                )
            } else {
                format!("Notes for {prompt_id} ({})\n", rows.len())
            };
            for row in rows {
                let entry = note(row, prompt_id)?;
                let id = entry["id"].as_str().expect("validated note ID");
                if !ids.insert(id.to_owned()) {
                    return Err(INVALID.into());
                }
                let created = entry["created_at"].as_str().expect("validated timestamp");
                let content = entry["content"].as_str().expect("validated content");
                display.push_str(&format!("\n[{id}] {created}\n  {content}\n"));
                notes.push(entry);
            }
            if !rows.is_empty() {
                display.push_str(&format!(
                    "\nDelete a note with: jfp notes {prompt_id} --delete <note-id>"
                ));
            }
            (
                json!({"prompt_id": prompt_id, "notes": notes, "count": rows.len()}),
                display,
            )
        }
        Action::Add(content) => {
            if data.get("promptId").and_then(Value::as_str) != Some(prompt_id)
                || data.get("content").and_then(Value::as_str) != Some(content)
            {
                return Err(INVALID.into());
            }
            let note = note(&data, prompt_id)?;
            let id = note["id"].as_str().expect("validated note ID");
            let preview: String = content.chars().take(50).collect();
            let suffix = if content.chars().count() > 50 {
                "..."
            } else {
                ""
            };
            let display =
                format!("✓ Note added to {prompt_id}\n  ID: {id}\n  Content: {preview}{suffix}");
            (
                json!({"added": true, "prompt_id": prompt_id, "note": note}),
                display,
            )
        }
        Action::Delete(note_id) => {
            if data.get("deleted").and_then(Value::as_bool) != Some(true)
                || data.get("noteId").and_then(Value::as_str) != Some(note_id)
            {
                return Err(INVALID.into());
            }
            (
                json!({"deleted": true, "prompt_id": prompt_id, "note_id": note_id}),
                format!("✓ Note deleted: {note_id}"),
            )
        }
    };
    // Validation and human-output preparation can take time for large note lists.
    // Do not publish data after a separate login/logout replaced the pinned session.
    reader.check()?;
    Ok(result)
}

pub fn run(prompt_id: &str, options: Options, use_json: bool) -> ExitCode {
    match execute(prompt_id, &options) {
        Ok((data, message)) => {
            if use_json {
                println!("{data}");
            } else {
                println!("{message}");
            }
            ExitCode::SUCCESS
        }
        Err(Error {
            failure: Failure(code, message),
            status,
        }) => {
            if use_json {
                let mut error = json!({"error": true, "code": code, "message": message});
                if let Some(status) = status {
                    error["status"] = json!(status);
                }
                println!("{error}");
            } else {
                eprintln!("{message}");
            }
            ExitCode::FAILURE
        }
    }
}
