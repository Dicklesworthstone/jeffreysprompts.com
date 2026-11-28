//! Refresh the public registry as a validated, atomic SQLite snapshot.
//!
//! Failed or stale remote responses keep the existing offline store intact.

use std::process::ExitCode;

use anyhow::{ensure, Result};
use chrono::Utc;
use serde::Serialize;

use crate::registry::RegistryLoader;
use crate::storage::Database;
use crate::types::{RegistryLoadResult, RegistrySource};

#[derive(Serialize)]
struct RefreshOutput {
    refreshed: bool,
    prompt_count: usize,
    source: String,
}

fn apply_refresh(db: &mut Database, result: RegistryLoadResult) -> Result<RefreshOutput> {
    ensure!(
        !result.stale,
        "Remote refresh failed; existing database and sync timestamp were preserved"
    );
    let source = match result.source {
        RegistrySource::Remote => "remote",
        RegistrySource::Cache => "cache",
        _ => anyhow::bail!(
            "No authoritative registry snapshot was received; existing database was preserved"
        ),
    };

    db.replace_registry_prompts(&result.registry.prompts, &Utc::now().to_rfc3339())?;
    Ok(RefreshOutput {
        refreshed: true,
        prompt_count: db.prompt_count()?,
        source: source.to_string(),
    })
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
    let mut db = match Database::open() {
        Ok(db) => db,
        Err(error) => return report_error("database_error", &error.to_string(), use_json),
    };

    let result = RegistryLoader::new()
        .refresh()
        .and_then(|result| apply_refresh(&mut db, result));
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
    use crate::types::{Prompt, Registry};

    fn result(prompts: Vec<Prompt>, source: RegistrySource, stale: bool) -> RegistryLoadResult {
        RegistryLoadResult {
            registry: Registry::new(prompts),
            source,
            stale,
        }
    }

    #[test]
    fn fresh_remote_refresh_reconciles_data_and_search() -> Result<()> {
        let mut db = Database::in_memory()?;
        db.upsert_prompt(&Prompt::new("retired", "Retired", "retiredword"))?;

        let output = apply_refresh(
            &mut db,
            result(
                vec![Prompt::new("new", "New", "newword")],
                RegistrySource::Remote,
                false,
            ),
        )?;

        assert!(output.refreshed);
        assert_eq!(output.prompt_count, 1);
        assert_eq!(output.source, "remote");
        assert!(db.get_prompt("retired")?.is_none());
        assert!(db.search("retiredword", 10)?.is_empty());
        assert_eq!(db.search("newword", 10)?.len(), 1);
        assert_eq!(db.get_meta("last_sync")?, db.get_meta("data_version")?);
        Ok(())
    }

    #[test]
    fn revalidated_cache_is_an_authoritative_refresh() -> Result<()> {
        let mut db = Database::in_memory()?;
        let output = apply_refresh(
            &mut db,
            result(
                vec![Prompt::new("cached", "Cached", "cachedword")],
                RegistrySource::Cache,
                false,
            ),
        )?;
        assert!(output.refreshed);
        assert_eq!(output.source, "cache");
        assert_eq!(db.search("cachedword", 10)?.len(), 1);
        Ok(())
    }

    #[test]
    fn failed_or_fallback_refresh_preserves_working_offline_store() -> Result<()> {
        let mut db = Database::in_memory()?;
        db.upsert_prompt(&Prompt::new("existing", "Existing", "originalword"))?;
        db.set_meta("last_sync", "previous-sync")?;
        db.set_meta("data_version", "previous-version")?;

        for (source, stale) in [
            (RegistrySource::Cache, true),
            (RegistrySource::Bundled, false),
            (RegistrySource::Local, false),
        ] {
            let refresh = result(
                vec![Prompt::new("replacement", "Replacement", "replacementword")],
                source,
                stale,
            );
            assert!(apply_refresh(&mut db, refresh).is_err());
            assert_eq!(db.prompt_count()?, 1);
            assert_eq!(db.search("originalword", 10)?.len(), 1);
            assert!(db.search("replacementword", 10)?.is_empty());
            assert_eq!(db.get_meta("last_sync")?, "previous-sync");
            assert_eq!(db.get_meta("data_version")?, "previous-version");
        }
        Ok(())
    }

    #[test]
    fn empty_remote_snapshot_cannot_erase_the_registry() -> Result<()> {
        let mut db = Database::in_memory()?;
        db.upsert_prompt(&Prompt::new("existing", "Existing", "originalword"))?;
        assert!(apply_refresh(
            &mut db,
            result(vec![], RegistrySource::Remote, false),
        ).is_err());
        assert_eq!(db.prompt_count()?, 1);
        assert_eq!(db.search("originalword", 10)?.len(), 1);
        Ok(())
    }
}
