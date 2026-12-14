//! Account bookmark mutations with confirmed receipts and coherent snapshots.

use std::process::ExitCode;

use chrono::DateTime;
use reqwest::Method;
use serde_json::{Map, Value, json};

use super::auth::{self, Failure, Result};
use super::library::{self, Reader, Record, Source};
use super::sync::{self, BookmarkChange};
use crate::storage::Database;

const INVALID_ID: Failure = Failure(
    "invalid_id",
    "A prompt ID must be a valid catalog ID or account UUID.",
);
const NOT_FOUND: Failure = Failure(
    "not_found",
    "The requested prompt is not available in the published catalog or your account.",
);
const INVALID_OPTIONS: Failure = Failure(
    "invalid_bookmark",
    "Use up to 10 comma-separated labels and a rating from 0 to 5 in half-star steps, or 'none'. Choose either --labels or --clear-labels.",
);
const INVALID_RECEIPT: Failure = Failure(
    "invalid_response",
    "The server did not confirm the requested bookmark change.",
);

#[derive(Default)]
pub struct Options {
    pub labels: Option<String>,
    pub clear_labels: bool,
    pub rating: Option<String>,
}

fn requested_details(options: Options) -> Result<Value> {
    if options.clear_labels && options.labels.is_some() {
        return Err(INVALID_OPTIONS);
    }
    let mut details = Map::new();
    if let Some(labels) = options.labels {
        let labels: Vec<_> = labels
            .split(',')
            .map(str::trim)
            .filter(|label| !label.is_empty())
            .collect();
        if labels.len() > 10 {
            return Err(INVALID_OPTIONS);
        }
        details.insert("tags".into(), json!(labels));
    } else if options.clear_labels {
        details.insert("tags".into(), json!([]));
    }
    if let Some(rating) = options.rating {
        let value = if rating == "none" {
            Value::Null
        } else {
            let rating: f64 = rating.trim().parse().map_err(|_| INVALID_OPTIONS)?;
            if !rating.is_finite()
                || !(0.0..=5.0).contains(&rating)
                || (rating * 2.0).fract() != 0.0
            {
                return Err(INVALID_OPTIONS);
            }
            json!(rating)
        };
        details.insert("personalRating".into(), value);
    }
    Ok(Value::Object(details))
}

fn canonical_id(id: &str) -> Result<String> {
    if !library::safe_id(id) {
        return Err(INVALID_ID);
    }
    Ok(library::canonical_id(id))
}

fn prompt_to_save(reader: &mut Reader, id: &str) -> Result<Record> {
    if library::cloud_id(id) {
        for source in ["user", "premium"] {
            if let Some(data) = reader.detail(id, source)? {
                if data
                    .get("id")
                    .and_then(Value::as_str)
                    .map(library::canonical_id)
                    .as_deref()
                    != Some(id)
                    || data.get("source").and_then(Value::as_str) != Some(source)
                {
                    return Err(INVALID_RECEIPT);
                }
                return Ok(Record {
                    prompt: library::normalize_prompt(data)?,
                    sources: vec![Source::Saved],
                    public: false,
                    bookmark: None,
                });
            }
        }
        return Err(NOT_FOUND);
    }
    // A bookmark refers to the published document, not a local scratchpad with
    // the same ID. Never put an unvalidated local body into the account cache.
    let prompt = Database::open_installed_catalog()
        .and_then(|db| db.get_prompt(id))
        .map_err(|_| {
            Failure(
                "registry_error",
                "Could not read the installed public catalog. Run jfp refresh and retry.",
            )
        })?
        .filter(|prompt| !prompt.is_local && prompt.saved_at.is_none())
        .ok_or(NOT_FOUND)?;
    Ok(Record {
        prompt,
        sources: vec![Source::Saved],
        public: true,
        bookmark: None,
    })
}

fn matches_rating(actual: Option<&Value>, requested: &Value) -> bool {
    if requested.is_null() {
        actual.is_some_and(Value::is_null)
    } else {
        actual.and_then(Value::as_f64) == requested.as_f64()
    }
}

pub fn save(id: &str, options: Options, use_json: bool) -> ExitCode {
    auth::finish(
        (|| {
            let requested = requested_details(options)?;
            let id = canonical_id(id)?;
            let mut reader = Reader::new()?;
            let changed_metadata = requested
                .as_object()
                .is_some_and(|fields| !fields.is_empty());
            let (mut output, warning) = sync::mutate_bookmark(&mut reader, |reader| {
                let mut record = prompt_to_save(reader, &id)?;
                let mut body = requested.clone();
                body["promptId"] = json!(id);
                let reply = reader.request(Method::POST, "saved", Some(&body))?;
                let already_saved = reply.status == 200 || reply.status == 409;
                let receipt = match reply.status {
                    200 | 201 => {
                        let receipt = reply.data()?;
                        if !receipt
                            .get("id")
                            .and_then(Value::as_str)
                            .is_some_and(|id| !id.trim().is_empty())
                            || receipt
                                .get("promptId")
                                .and_then(Value::as_str)
                                .map(library::canonical_id)
                                .as_deref()
                                != Some(id.as_str())
                            || !receipt
                                .get("savedAt")
                                .and_then(Value::as_str)
                                .is_some_and(|date| DateTime::parse_from_rfc3339(date).is_ok())
                            || requested
                                .get("tags")
                                .is_some_and(|tags| receipt.get("tags") != Some(tags))
                            || requested.get("personalRating").is_some_and(|rating| {
                                !matches_rating(receipt.get("personalRating"), rating)
                            })
                        {
                            return Err(INVALID_RECEIPT);
                        }
                        record.bookmark = Some(
                            library::bookmark_metadata(&receipt).map_err(|_| INVALID_RECEIPT)?,
                        );
                        record.prompt.saved_at = receipt
                            .get("savedAt")
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        Some(receipt)
                    }
                    409 if !changed_metadata
                        && reply.body.get("code").and_then(Value::as_str)
                            == Some("already_saved") =>
                    {
                        // Older services confirm existence without a timestamp or
                        // personal metadata. Reconciliation preserves known fields.
                        record.bookmark = Some(json!({}));
                        None
                    }
                    404 => return Err(NOT_FOUND),
                    _ => {
                        return Err(Failure(
                            "save_failed",
                            "The service did not confirm saving this prompt. The offline snapshot was left unchanged.",
                        ));
                    }
                };
                let mut output = json!({"saved":true,"prompt_id":id,"title":record.prompt.title});
                if let Some(receipt) = receipt {
                    output["saved_at"] = receipt["savedAt"].clone();
                    output["bookmark"] = record.bookmark.clone().unwrap_or_else(|| json!({}));
                }
                if already_saved {
                    output["already_saved"] = json!(true);
                }
                Ok((output, BookmarkChange::Save(record)))
            })?;
            reader.check()?;
            output["offline_cached"] = json!(warning.is_none());
            if let Some(warning) = &warning {
                output["warning"] = json!(warning);
            }
            if use_json {
                println!("{output}");
            } else {
                let action = if output["already_saved"] == true {
                    if changed_metadata {
                        "Updated bookmark"
                    } else {
                        "Already saved"
                    }
                } else {
                    "Saved"
                };
                println!("{action}: {}", output["title"].as_str().unwrap_or(&id));
                if let Some(warning) = warning {
                    eprintln!("{warning}");
                }
            }
            Ok(())
        })(),
        use_json,
    )
}

/// Removal does not require the original prompt to remain readable.
pub fn unsave(id: &str, use_json: bool) -> ExitCode {
    auth::finish(
        (|| {
            let id = canonical_id(id)?;
            let mut reader = Reader::new()?;
            let (mut output, warning) = sync::mutate_bookmark(&mut reader, |reader| {
                let reply =
                    reader.request(Method::DELETE, "saved", Some(&json!({"promptId":id})))?;
                let absent = match reply.status {
                    200 => {
                        let receipt = reply.data()?;
                        if receipt.get("deleted").and_then(Value::as_bool) != Some(true)
                            || receipt
                                .get("promptId")
                                .and_then(Value::as_str)
                                .map(library::canonical_id)
                                .as_deref()
                                != Some(id.as_str())
                        {
                            return Err(INVALID_RECEIPT);
                        }
                        false
                    }
                    404 if reply.body.get("ok").and_then(Value::as_bool) == Some(false)
                        && reply.body.pointer("/error/code").and_then(Value::as_str)
                            == Some("NOT_FOUND")
                        && reply.body.pointer("/error/message").and_then(Value::as_str)
                            == Some("Saved prompt not found") =>
                    {
                        true
                    }
                    404 => {
                        return Err(Failure(
                            "not_found",
                            "The service did not confirm that this bookmark is absent.",
                        ));
                    }
                    _ => {
                        return Err(Failure(
                            "unsave_failed",
                            "The service did not confirm removing this bookmark. The offline snapshot was left unchanged.",
                        ));
                    }
                };
                Ok((
                    json!({"saved":false,"prompt_id":id,"already_absent":absent}),
                    BookmarkChange::Remove(id.clone()),
                ))
            })?;
            reader.check()?;
            output["offline_reconciled"] = json!(warning.is_none());
            if let Some(warning) = &warning {
                output["warning"] = json!(warning);
            }
            if use_json {
                println!("{output}");
            } else {
                let action = if output["already_absent"] == true {
                    "Already absent from saved prompts"
                } else {
                    "Removed bookmark"
                };
                println!("{action}: {id}");
                if let Some(warning) = warning {
                    eprintln!("{warning}");
                }
            }
            Ok(())
        })(),
        use_json,
    )
}
