//! Resolve one prompt without writing account documents to the public catalog.
use std::cell::RefCell;
use std::rc::Rc;

use clap::ValueEnum;
use serde::Deserialize;

use super::auth::Failure;
use super::library::Reader;
use super::render::{RenderError, prompt_variables};
use crate::storage::Database;
use crate::types::Prompt;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PromptSource {
    Local,
    Registry,
    User,
    Premium,
}

impl PromptSource {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Registry => "registry",
            Self::User => "user",
            Self::Premium => "premium",
        }
    }
}

pub(super) struct Resolved {
    pub prompt: Prompt,
    account: Option<Rc<RefCell<Reader>>>,
    pub cloud_source: Option<PromptSource>,
}

/// One account session for a complete operation. Refreshing a token through
/// this reader updates every attached guard without accepting a separate login.
#[derive(Default)]
pub(super) struct Resolver {
    account: Option<Rc<RefCell<Reader>>>,
}

impl Resolved {
    // Rendering can wait for terminal input or a context stream after download.
    pub(super) fn check_session(&self) -> Result<(), RenderError> {
        if let Some(reader) = &self.account {
            reader.borrow().check().map_err(account_error)?;
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudDetail {
    id: String,
    title: String,
    content: String,
    source: PromptSource,
    description: Option<String>,
    created_at: Option<String>,
    updated_at: Option<String>,
}

fn account_error(Failure(code, message): Failure) -> RenderError {
    RenderError::new(code, message)
}

// The premium endpoint accepts UUIDs. A miss for a public slug stays offline.
fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

pub(super) fn resolve(id: &str, source: Option<PromptSource>) -> Result<Resolved, RenderError> {
    Resolver::default().resolve_with_local(id, source, || {
        let catalog = if source == Some(PromptSource::Registry) {
            Database::open_installed_catalog()
        } else {
            Database::open_catalog()
        };
        catalog
            .and_then(|db| db.get_prompt(id))
            .map_err(|error| RenderError::new("database_error", error.to_string()))
    })
}

impl Resolver {
    /// A bulk caller supplies one catalog snapshot for the requested source
    /// (installed rows only for registry), retaining one account session.
    pub(super) fn resolve_with_local(
        &mut self,
        id: &str,
        source: Option<PromptSource>,
        local: impl FnOnce() -> Result<Option<Prompt>, RenderError>,
    ) -> Result<Resolved, RenderError> {
        let missing = || RenderError::new("not_found", format!("Prompt '{id}' not found."));
        if source.is_none() || matches!(source, Some(PromptSource::Local | PromptSource::Registry)) {
            if let Some(prompt) = local()?.filter(|prompt| {
                source != Some(PromptSource::Registry) || (!prompt.is_local && prompt.saved_at.is_none())
            }) {
                return Ok(Resolved {
                    prompt,
                    account: None,
                    cloud_source: None,
                });
            }
            if source.is_some() || !valid_uuid(id) {
                return Err(missing());
            }
        } else if !valid_uuid(id) {
            return Err(RenderError::new(
                "invalid_id",
                "An account prompt ID must be a UUID.",
            ));
        }

        let account = if let Some(reader) = &self.account {
            Rc::clone(reader)
        } else {
            let reader = match Reader::new() {
                Err(Failure("not_authenticated", _)) if source.is_none() => return Err(missing()),
                other => other.map_err(account_error)?,
            };
            let reader = Rc::new(RefCell::new(reader));
            self.account = Some(Rc::clone(&reader));
            reader
        };
        let explicit_source = source.is_some();
        let mut source = source.unwrap_or(PromptSource::User);
        let canonical = id.to_ascii_lowercase();
        let data = {
            let mut reader = account.borrow_mut();
            let mut data = reader.detail(&canonical, source.name()).map_err(account_error)?;
            // Only a genuine miss permits default resolution to try premium.
            // Explicit sources and authorization failures remain authoritative.
            if data.is_none() && !explicit_source {
                source = PromptSource::Premium;
                data = reader.detail(&canonical, source.name()).map_err(account_error)?;
            }
            data.ok_or_else(missing)?
        };
        let invalid = || {
            RenderError::new(
                "invalid_response",
                "The server returned an invalid or different prompt.",
            )
        };
        let detail: CloudDetail = serde_json::from_value(data).map_err(|_| invalid())?;
        if detail.id != canonical || detail.source != source || detail.title.trim().is_empty() {
            return Err(invalid());
        }
        if detail.content.trim().is_empty() {
            return Err(RenderError::new(
                "prompt_content_missing",
                "Prompt content is unavailable.",
            ));
        }
        // The service publishes Markdown with template fields, without local file defaults.
        let mut prompt = Prompt::new(detail.id, detail.title, detail.content);
        prompt.description = detail.description;
        prompt.metadata.created = detail.created_at;
        prompt.metadata.updated_at = detail.updated_at;
        prompt.variables = prompt_variables(&prompt);
        let result = Resolved {
            prompt,
            account: Some(account),
            cloud_source: Some(source),
        };
        result.check_session()?;
        Ok(result)
    }
}
