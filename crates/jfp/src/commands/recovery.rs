//! Prompt database backup, restore, and integrity commands.

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use anyhow::{Context, Result, bail};
use serde::Serialize;

use crate::storage::{Database, db_path, export_jsonl, import_jsonl};

pub enum RecoveryAction {
    Export(PathBuf),
    Import(PathBuf),
    Check,
}

#[derive(Serialize)]
struct RecoveryOutput {
    action: &'static str,
    database: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<String>,
    prompt_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    integrity: Option<&'static str>,
}

/// Default backup location from the recovery runbook.
pub fn default_backup_path() -> PathBuf {
    crate::config::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("library")
        .join("library.jsonl")
}

/// Resolve existing ancestors so symlink aliases cannot target the live database.
fn resolve_path(path: &Path) -> Result<PathBuf> {
    if path.try_exists()? {
        return path.canonicalize().context("Failed to resolve path");
    }
    let name = path.file_name().context("Expected a file path")?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    Ok(resolve_path(parent)?.join(name))
}

fn validate_backup_path(database_path: &Path, backup_path: &Path) -> Result<()> {
    let database = resolve_path(database_path)?;
    let backup = resolve_path(backup_path)?;

    for suffix in ["", "-wal", "-shm", "-journal"] {
        let mut reserved = database.as_os_str().to_os_string();
        reserved.push(suffix);
        let reserved = PathBuf::from(reserved);
        if backup == reserved {
            bail!("Backup path must not overwrite the database or its SQLite sidecars");
        }
    }
    Ok(())
}

fn execute(action: &RecoveryAction, database_path: &Path) -> Result<RecoveryOutput> {
    if !matches!(action, RecoveryAction::Import(_)) && !database_path.try_exists()? {
        bail!(
            "No prompt database exists at {}; run jfp list or restore a backup first",
            database_path.display()
        );
    }

    if let RecoveryAction::Export(path) | RecoveryAction::Import(path) = action {
        validate_backup_path(database_path, path)?;
    }

    let mut db = Database::open_at(database_path)?;
    match action {
        RecoveryAction::Export(path) => {
            // Back up readable prompt data even if its derived FTS index is
            // damaged. Restoring the snapshot rebuilds that index atomically.
            let count = export_jsonl(&db, path)?;
            Ok(RecoveryOutput {
                action: "export",
                database: database_path.display().to_string(),
                path: Some(path.display().to_string()),
                prompt_count: count,
                integrity: None,
            })
        }
        RecoveryAction::Import(path) => {
            let count = import_jsonl(&mut db, path)?;
            Ok(RecoveryOutput {
                action: "import",
                database: database_path.display().to_string(),
                path: Some(path.display().to_string()),
                prompt_count: count,
                integrity: None,
            })
        }
        RecoveryAction::Check => {
            if !db.integrity_check()? {
                bail!("Database integrity check failed");
            }
            Ok(RecoveryOutput {
                action: "check",
                database: database_path.display().to_string(),
                path: None,
                prompt_count: db.prompt_count()?,
                integrity: Some("ok"),
            })
        }
    }
}

pub fn run(action: RecoveryAction, use_json: bool) -> ExitCode {
    match execute(&action, &db_path()) {
        Ok(output) => {
            if use_json {
                println!("{}", serde_json::json!(output));
            } else {
                match output.action {
                    "export" => println!(
                        "Exported {} prompts to {}",
                        output.prompt_count,
                        output.path.as_deref().unwrap_or("")
                    ),
                    "import" => println!(
                        "Restored {} prompts from {}",
                        output.prompt_count,
                        output.path.as_deref().unwrap_or("")
                    ),
                    _ => println!(
                        "Database integrity: OK ({} prompts)\n{}",
                        output.prompt_count,
                        output.database
                    ),
                }
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            if use_json {
                println!(
                    "{}",
                    serde_json::json!({
                        "error": "recovery_error",
                        "message": format!("{error:#}"),
                    })
                );
            } else {
                eprintln!("Recovery failed: {error:#}");
            }
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Prompt;
    use tempfile::tempdir;

    #[test]
    fn backup_restore_commands_replace_prompt_snapshot_and_keep_search_usable() -> Result<()> {
        let dir = tempdir()?;
        let source_path = dir.path().join("source.db");
        let backup_path = dir.path().join("library/prompts.jsonl");
        let target_path = dir.path().join("target.db");
        {
            let source = Database::open_at(&source_path)?;
            source.upsert_prompt(&Prompt::new("retained", "Retained", "astronomy"))?;
        }
        let exported = execute(&RecoveryAction::Export(backup_path.clone()), &source_path)?;
        assert_eq!(exported.prompt_count, 1);
        {
            let target = Database::open_at(&target_path)?;
            target.upsert_prompt(&Prompt::new("obsolete", "Obsolete", "old data"))?;
        }
        let imported = execute(&RecoveryAction::Import(backup_path), &target_path)?;
        assert_eq!(imported.prompt_count, 1);
        let target = Database::open_at(&target_path)?;
        assert!(target.get_prompt("obsolete")?.is_none());
        assert_eq!(target.search("astronomy", 10)?.len(), 1);
        let checked = execute(&RecoveryAction::Check, &target_path)?;
        assert_eq!(checked.integrity, Some("ok"));
        assert_eq!(checked.prompt_count, 1);
        Ok(())
    }

    #[test]
    fn checking_a_missing_database_does_not_create_one() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("missing.db");
        assert!(execute(&RecoveryAction::Check, &path).is_err());
        assert!(!path.exists());
        Ok(())
    }

    #[test]
    fn rejects_backup_paths_that_overwrite_sqlite_files() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("jfp.db");
        let db = Database::open_at(&path)?;
        db.upsert_prompt(&Prompt::new("keep", "Keep", "content"))?;

        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut reserved = path.as_os_str().to_os_string();
            reserved.push(suffix);
            assert!(validate_backup_path(&path, &PathBuf::from(reserved)).is_err());
        }
        assert!(db.get_prompt("keep")?.is_some());
        assert!(db.integrity_check()?);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_aliases_of_live_database() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("jfp.db");
        let alias = dir.path().join("backup.jsonl");
        let _db = Database::open_at(&path)?;
        std::os::unix::fs::symlink(&path, &alias)?;
        assert!(validate_backup_path(&path, &alias).is_err());
        Ok(())
    }

    #[test]
    fn failed_restore_keeps_existing_database() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("jfp.db");
        let backup = dir.path().join("invalid.jsonl");
        std::fs::write(&backup, "{invalid json\n")?;
        {
            let db = Database::open_at(&path)?;
            db.upsert_prompt(&Prompt::new("keep", "Keep", "unchanged"))?;
        }
        assert!(execute(&RecoveryAction::Import(backup), &path).is_err());
        let db = Database::open_at(&path)?;
        assert_eq!(db.prompt_count()?, 1);
        assert!(db.get_prompt("keep")?.is_some());
        Ok(())
    }
    #[test]
    fn backup_and_restore_repair_a_damaged_search_index() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("jfp.db");
        let backup = dir.path().join("repair.jsonl");
        {
            let db = Database::open_at(&path)?;
            db.upsert_prompt(&Prompt::new("keep", "Keep", "repairword"))?;
            let connection = rusqlite::Connection::open(&path)?;
            connection.execute("DELETE FROM prompts_fts", [])?;
        }

        assert!(execute(&RecoveryAction::Check, &path).is_err());
        execute(&RecoveryAction::Export(backup.clone()), &path)?;
        execute(&RecoveryAction::Import(backup), &path)?;
        assert_eq!(execute(&RecoveryAction::Check, &path)?.integrity, Some("ok"));
        let db = Database::open_at(&path)?;
        assert_eq!(db.search("repairword", 10)?.len(), 1);
        Ok(())
    }

}
