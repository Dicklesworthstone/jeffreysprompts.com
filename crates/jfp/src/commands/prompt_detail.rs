//! Resolve one prompt without writing account documents to the public catalog.
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use clap::ValueEnum;
use serde::Deserialize;

use super::auth::{Access, Failure};
use super::library::{Reader, Record, canonical_id, cloud_id, normalize_prompt};
use super::render::RenderError;
use crate::storage::Database;
use crate::types::Prompt;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PromptSource {
    Local,
    Registry,
    Cache,
    User,
    Premium,
}

impl PromptSource {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Registry => "registry",
            Self::Cache => "cache",
            Self::User => "user",
            Self::Premium => "premium",
        }
    }
}

pub(super) struct Resolved {
    pub prompt: Prompt,
    account: Option<Rc<RefCell<Reader>>>,
    cached_account: Option<Rc<Access>>,
    pub cloud_source: Option<PromptSource>,
}

/// One account session for a complete operation. Refreshing a token through
/// this reader updates every attached guard without accepting a separate login.
#[derive(Default)]
pub(super) struct Resolver {
    account: Option<Rc<RefCell<Reader>>>,
    cached: Option<CachedLibrary>,
}

struct CachedLibrary {
    account: Rc<Access>,
    records: HashMap<String, Record>,
}

impl Resolved {
    // Rendering can wait for terminal input or a context stream after download.
    pub(super) fn check_session(&self) -> Result<(), RenderError> {
        if let Some(reader) = &self.account {
            reader.borrow().check().map_err(account_error)?;
        }
        if let Some(account) = &self.cached_account {
            account.check().map_err(account_error)?;
        }
        Ok(())
    }
}

fn account_error(Failure(code, message): Failure) -> RenderError {
    RenderError::new(code, message)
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
        if source == Some(PromptSource::Cache) {
            if self.cached.is_none() {
                let snapshot = super::sync::load().map_err(account_error)?;
                self.cached = Some(CachedLibrary {
                    account: Rc::new(snapshot.access),
                    records: snapshot.records.into_iter()
                        .map(|record| (record.prompt.id.clone(), record)).collect(),
                });
            }
            let cached = self.cached.as_ref().expect("snapshot was loaded");
            cached.account.check().map_err(account_error)?;
            let record = cached.records.get(&canonical_id(id)).ok_or_else(missing)?;
            let resolved = Resolved {
                prompt: record.prompt.clone(),
                account: None,
                cached_account: Some(Rc::clone(&cached.account)),
                cloud_source: (!record.public).then_some(PromptSource::Cache),
            };
            resolved.check_session()?;
            return Ok(resolved);
        }
        if source.is_none() || matches!(source, Some(PromptSource::Local | PromptSource::Registry)) {
            if let Some(prompt) = local()?.filter(|prompt| {
                source != Some(PromptSource::Registry) || (!prompt.is_local && prompt.saved_at.is_none())
            }) {
                return Ok(Resolved {
                    prompt,
                    account: None,
                    cached_account: None,
                    cloud_source: None,
                });
            }
            if source.is_some() || !cloud_id(id) {
                return Err(missing());
            }
        } else if !cloud_id(id) {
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
        let canonical = canonical_id(id);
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
        if data.get("id").and_then(serde_json::Value::as_str).map(canonical_id).as_deref() != Some(canonical.as_str())
            || data.get("source").and_then(serde_json::Value::as_str) != Some(source.name())
        {
            return Err(invalid());
        }
        if data.get("content").and_then(serde_json::Value::as_str).is_some_and(|content| content.trim().is_empty()) {
            return Err(RenderError::new(
                "prompt_content_missing",
                "Prompt content is unavailable.",
            ));
        }
        let prompt = normalize_prompt(data).map_err(account_error)?;
        let result = Resolved {
            prompt,
            account: Some(account),
            cached_account: None,
            cloud_source: Some(source),
        };
        result.check_session()?;
        Ok(result)
    }
}
