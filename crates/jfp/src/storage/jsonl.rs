//! JSONL export/import for backup and recovery
//!
//! From rust-cli-with-sqlite skill:
//! - Atomic JSONL write (temp + fsync + rename)
//! - Version markers in both stores
//! - One-way sync only

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, BufWriter, Write};
use std::path::Path;

use anyhow::{ensure, Context, Result};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{CatalogDefinitions, Database};
use crate::types::Prompt;

// Versions 1–4 were tied to the database schema and contained prompts only.
// Older importers reject version 5 before replacing their installed catalog.
const CATALOG_BACKUP_VERSION: i32 = 5;

/// JSONL metadata header (first line)
#[derive(Debug, Serialize, Deserialize)]
pub struct JsonlMeta {
    #[serde(rename = "_meta")]
    pub meta: MetaInfo,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct MetaInfo {
    pub version: String,
    pub count: usize,
    pub exported_at: String,
    pub schema_version: i32,
    pub catalog: Option<CatalogDefinitions>,
}

/// Export prompts to JSONL file
///
/// Uses atomic write pattern from rust-cli-with-sqlite skill:
/// 1. Write to temp file
/// 2. fsync
/// 3. Atomic rename
pub fn export_jsonl(db: &Database, path: &Path) -> Result<usize> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;

    // Capture prompts and their ordered definitions under one read transaction.
    let (prompts, version, catalog) = db.backup_catalog()?;
    let count = prompts.len();
    let meta = JsonlMeta {
        meta: MetaInfo {
            version,
            count,
            exported_at: Utc::now().to_rfc3339(),
            schema_version: CATALOG_BACKUP_VERSION,
            catalog: Some(catalog),
        },
    };

    // Unique, exclusive creation prevents concurrent exports from sharing a
    // partial file and refuses an existing file or symlink at the temp path.
    let mut temp_name = path
        .file_name()
        .context("JSONL export path must name a file")?
        .to_os_string();
    temp_name.push(format!(
        ".{}.{}.tmp",
        std::process::id(),
        rand::random::<u64>()
    ));
    let temp_path = path.with_file_name(temp_name);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    {
        let file = options
            .open(&temp_path)
            .with_context(|| format!("Failed to create temp file: {:?}", temp_path))?;
        let mut writer = BufWriter::new(file);
        serde_json::to_writer(&mut writer, &meta)?;
        writeln!(writer)?;
        for prompt in &prompts {
            serde_json::to_writer(&mut writer, prompt)?;
            writeln!(writer)?;
        }
        writer.flush()?;
        writer.into_inner()?.sync_all()?;
    }

    // std::fs::rename replaces an existing destination file on both Unix and
    // Windows. Never remove the previous backup before the replacement succeeds.
    fs::rename(&temp_path, path)
        .with_context(|| format!("Failed to rename {:?} to {:?}", temp_path, path))?;
    #[cfg(unix)]
    File::open(parent)?.sync_all()?;

    Ok(count)
}

/// Import prompts from JSONL file
///
/// Replaces all prompts in database with contents of JSONL file.
/// Uses transaction for atomicity.
pub fn import_jsonl(db: &mut Database, path: &Path) -> Result<usize> {
    let file =
        File::open(path).with_context(|| format!("Failed to open JSONL file: {:?}", path))?;
    let reader = BufReader::new(file);

    let mut prompts = Vec::new();
    let mut metadata: Option<MetaInfo> = None;
    let mut saw_first_non_empty = false;

    for (index, line) in reader.lines().enumerate() {
        let line_num = index + 1;
        let line = line.with_context(|| format!("Failed to read line {}", line_num))?;
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        // Only a top-level _meta key on the first record is a header.
        if !saw_first_non_empty {
            saw_first_non_empty = true;
            let value = serde_json::from_str::<Value>(trimmed)
                .with_context(|| format!("Failed to parse JSON at line {}", line_num))?;
            if value.get("_meta").is_some() {
                let header: JsonlMeta = serde_json::from_value(value)
                    .with_context(|| format!("Failed to parse JSONL metadata at line {}", line_num))?;
                ensure!(
                    header.meta.schema_version > 0
                        && header.meta.schema_version <= CATALOG_BACKUP_VERSION,
                    "Unsupported JSONL schema version: {}",
                    header.meta.schema_version
                );
                ensure!(
                    !header.meta.version.trim().is_empty(),
                    "JSONL metadata version is empty"
                );
                ensure!(
                    (header.meta.schema_version == CATALOG_BACKUP_VERSION) == header.meta.catalog.is_some(),
                    "JSONL catalog definitions do not match the declared backup format"
                );
                metadata = Some(header.meta);
                continue;
            }
        }

        let prompt: Prompt = serde_json::from_str(trimmed)
            .with_context(|| format!("Failed to parse prompt at line {}", line_num))?;
        prompts.push(prompt);
    }

    // An empty file can be a truncated backup. Empty restoration must be
    // explicit: a valid metadata header declaring zero records.
    ensure!(
        saw_first_non_empty,
        "JSONL file contains no records or metadata"
    );
    if let Some(meta) = &metadata {
        ensure!(
            meta.count == prompts.len(),
            "JSONL record count mismatch: expected {}, found {}",
            meta.count,
            prompts.len()
        );
    }
    let (version, catalog) = match metadata {
        Some(meta) => (meta.version, meta.catalog),
        None => (Utc::now().to_rfc3339(), None),
    };

    // Snapshot validation, records, FTS rebuild, deletions, and version marker
    // all succeed together, or the existing database remains unchanged.
    db.restore_catalog(&prompts, &version, catalog.as_ref())?;
    Ok(prompts.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn test_export_import_roundtrip() -> Result<()> {
        let dir = tempdir()?;
        let jsonl_path = dir.path().join("prompts.jsonl");

        // Create DB and add prompts
        let mut db = Database::in_memory()?;
        let prompts = vec![
            Prompt::new("test-1", "Test One", "Content one"),
            Prompt::new("test-2", "Test Two", "Content two"),
        ];
        db.bulk_upsert_prompts(&prompts)?;

        // Export
        let exported = export_jsonl(&db, &jsonl_path)?;
        assert_eq!(exported, 2);
        assert!(jsonl_path.exists());

        // Create new DB and import
        let mut db2 = Database::in_memory()?;
        let imported = import_jsonl(&mut db2, &jsonl_path)?;
        assert_eq!(imported, 2);

        // Verify
        let loaded = db2.list_prompts()?;
        assert_eq!(loaded.len(), 2);
        assert!(loaded.iter().any(|p| p.id == "test-1"));
        assert!(loaded.iter().any(|p| p.id == "test-2"));
        Ok(())
    }

    #[test]
    fn test_export_creates_metadata_header() -> Result<()> {
        let dir = tempdir()?;
        let jsonl_path = dir.path().join("prompts.jsonl");

        let db = Database::in_memory()?;
        export_jsonl(&db, &jsonl_path)?;

        // Read first line
        let content = fs::read_to_string(&jsonl_path)?;
        let first_line = content.lines().next().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "missing JSONL metadata header",
            )
        })?;
        assert!(first_line.contains("\"_meta\""));
        assert!(first_line.contains("\"exported_at\""));
        Ok(())
    }

    #[test]
    fn test_import_does_not_skip_first_prompt_with_meta_in_content() -> Result<()> {
        let dir = tempdir()?;
        let jsonl_path = dir.path().join("prompts.jsonl");
        let first_prompt = Prompt::new(
            "first",
            "First",
            r#"content mentioning "_meta" should still import"#,
        );
        let second_prompt = Prompt::new("second", "Second", "second content");
        let first_line = serde_json::to_string(&first_prompt)?;
        let second_line = serde_json::to_string(&second_prompt)?;
        fs::write(&jsonl_path, format!("{}\n{}\n", first_line, second_line))?;

        let mut db = Database::in_memory()?;
        let imported = import_jsonl(&mut db, &jsonl_path)?;
        assert_eq!(imported, 2);

        let loaded = db.list_prompts()?;
        assert!(loaded.iter().any(|p| p.id == "first"));
        assert!(loaded.iter().any(|p| p.id == "second"));
        Ok(())
    }

    #[test]
    fn test_export_can_replace_existing_jsonl_file() -> Result<()> {
        let dir = tempdir()?;
        let jsonl_path = dir.path().join("prompts.jsonl");

        let mut db = Database::in_memory()?;
        db.bulk_upsert_prompts(&[Prompt::new("first", "First", "first content")])?;
        export_jsonl(&db, &jsonl_path)?;

        db.bulk_upsert_prompts(&[Prompt::new("second", "Second", "second content")])?;
        let exported = export_jsonl(&db, &jsonl_path)?;
        assert_eq!(exported, 2);

        let mut imported_db = Database::in_memory()?;
        let imported = import_jsonl(&mut imported_db, &jsonl_path)?;
        assert_eq!(imported, 2);
        Ok(())
    }

    fn metadata_line(count: usize, schema_version: i32, version: &str) -> String {
        serde_json::json!({
            "_meta": {
                "count": count,
                "schema_version": schema_version,
                "version": version,
                "exported_at": "2026-01-01T00:00:00Z"
            }
        })
        .to_string()
    }

    #[test]
    fn recovery_roundtrip_preserves_templates_search_and_snapshot_version() -> Result<()> {
        use crate::types::{PromptVariable, VariableType};

        let dir = tempdir()?;
        let path = dir.path().join("library.jsonl");
        let mut prompt = Prompt::new("template", "Template", "reviewword {{SOURCE}}");
        prompt.tags = vec!["templatetag".to_string()];
        prompt.is_local = true;
        prompt.saved_at = Some("2026-02-01T12:00:00Z".into());
        prompt.metadata = serde_json::from_value(serde_json::json!({
            "twitter":"@author", "difficulty":"advanced", "estimatedTokens":42.5,
            "created":"2026-01-01", "updatedAt":"2026-02-01",
            "whenToUse":["During review"], "tips":["Read results"], "examples":["Review a release"],
            "changelog":[{"version":"1.1.0","date":"2026-02-01","type":"fix","summary":"Clearer wording"}]
        }))?;
        prompt.variables = vec![PromptVariable {
            name: "SOURCE".to_string(),
            label: Some("Source file".to_string()),
            var_type: VariableType::File,
            required: true,
            description: Some("Code to review".to_string()),
            default: Some("src/main.rs".to_string()),
            options: Vec::new(),
        }];
        prompt.variables.push(PromptVariable {
            name: "STYLE".into(),
            label: Some("Output style".into()),
            var_type: VariableType::Select,
            required: false,
            description: None,
            default: Some("brief".into()),
            options: vec!["brief".into(), "detailed".into()],
        });
        let db = Database::in_memory()?;
        db.upsert_prompt(&prompt)?;
        db.set_meta("data_version", "snapshot-v1")?;

        export_jsonl(&db, &path)?;
        export_jsonl(&db, &path)?;
        assert_eq!(db.get_meta("data_version")?, "snapshot-v1");
        let content = fs::read_to_string(&path)?;
        let header: JsonlMeta = serde_json::from_str(content.lines().next().expect("header"))?;
        assert_eq!(header.meta.version, "snapshot-v1");
        assert_eq!(header.meta.count, 1);

        let mut restored = Database::in_memory()?;
        restored.upsert_prompt(&Prompt::new("obsolete", "Obsolete", "obsoleteword"))?;
        assert_eq!(import_jsonl(&mut restored, &path)?, 1);
        assert_eq!(restored.prompt_count()?, 1);
        assert!(restored.get_prompt("obsolete")?.is_none());
        assert!(restored.search("obsoleteword", 10)?.is_empty());
        let loaded = restored.get_prompt("template")?.expect("restored template");
        assert_eq!(serde_json::to_value(&loaded)?, serde_json::to_value(&prompt)?);
        assert_eq!(restored.search("templatetag", 10)?[0].0.variables, prompt.variables);
        assert_eq!(restored.get_meta("data_version")?, "snapshot-v1");
        Ok(())
    }

    #[test]
    fn catalog_backup_restores_ordered_definitions_and_rejects_broken_references() -> Result<()> {
        use crate::types::{CatalogBundle, RegistryResponse, Workflow};

        let dir = tempdir()?;
        let path = dir.path().join("catalog.jsonl");
        let prompt = Prompt::new("inspect", "Inspect", "offline review");
        let bundle: CatalogBundle = serde_json::from_value(serde_json::json!({
            "id":"checks", "title":"Checks", "promptIds":["inspect"],
            "workflow":"Review before approval", "whenToUse":["Before shipping"]
        }))?;
        let workflow: Workflow = serde_json::from_value(serde_json::json!({
            "id":"review", "title":"Review", "description":"Check twice", "whenToUse":[],
            "steps":[{"id":"draft","promptId":"inspect","note":"First pass"},
                     {"id":"final","promptId":"inspect","note":"Verify changes"}]
        }))?;
        let mut source = Database::in_memory()?;
        let url = crate::registry::DEFAULT_REGISTRY_URL;
        source.apply_registry_response(url, &source.registry_state(url)?, RegistryResponse::Snapshot {
            prompts: vec![prompt], bundles: vec![bundle.clone()], workflows: vec![workflow.clone()],
            etag: Some("source-etag".into()),
        }, "backup-version")?;
        export_jsonl(&source, &path)?;

        let mut restored = Database::in_memory()?;
        // Also exercise restoring over the source version and its valid ETag.
        import_jsonl(&mut source, &path)?;
        let restored_state = source.registry_state(url)?;
        assert!(restored_state.etag.is_none());
        import_jsonl(&mut source, &path)?;
        assert_ne!(source.registry_state(url)?, restored_state);
        assert_eq!(import_jsonl(&mut restored, &path)?, 1);
        assert_eq!(restored.catalog_bundles()?.0, [bundle.clone()]);
        assert_eq!(restored.workflow_details("review")?.unwrap().0, workflow);
        assert_eq!(restored.search("offline", 10)?[0].0.id, "inspect");

        let original = fs::read_to_string(&path)?;
        let (header, rows) = original.split_once('\n').unwrap();
        let mut bad: Value = serde_json::from_str(header)?;
        bad["_meta"]["catalog"]["workflows"][0]["steps"][0]["promptId"] = "absent".into();
        fs::write(&path, format!("{bad}\n{rows}"))?;
        assert!(import_jsonl(&mut restored, &path).is_err());
        assert_eq!(restored.workflow_details("review")?.unwrap().0, workflow);
        assert_eq!(restored.catalog_bundles()?.0, [bundle]);

        // A legacy prompt-only file intentionally withdraws prior definitions.
        fs::write(&path, format!("{}\n{rows}", metadata_line(1, 4, "legacy")))?;
        import_jsonl(&mut restored, &path)?;
        assert!(restored.workflow_summaries()?.0.is_empty());
        assert!(restored.catalog_bundles()?.0.is_empty());
        Ok(())
    }

    #[test]
    fn malformed_or_truncated_backups_leave_database_unchanged() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("library.jsonl");
        let prompt = serde_json::to_string(&Prompt::new("new", "New", "newword"))?;
        let blank = serde_json::to_string(&Prompt::new(" ", "Blank", "blankword"))?;
        let mut legacy_with_definitions: Value = serde_json::from_str(&metadata_line(1, 4, "v1"))?;
        legacy_with_definitions["_meta"]["catalog"] = serde_json::json!({"bundles":[], "workflows":[]});
        let mut incomplete_definitions: Value = serde_json::from_str(&metadata_line(1, 5, "v1"))?;
        incomplete_definitions["_meta"]["catalog"] = serde_json::json!({"bundles":[]});
        let invalid_backups = [
            String::new(),
            " \n\n".to_string(),
            format!("{}\n{}\n", metadata_line(2, 2, "v1"), prompt),
            format!("{}\n{}\n", metadata_line(1, CATALOG_BACKUP_VERSION + 1, "v1"), prompt),
            format!("{}\n{}\n", metadata_line(1, CATALOG_BACKUP_VERSION, "v1"), prompt),
            format!("{legacy_with_definitions}\n{prompt}\n"),
            format!("{incomplete_definitions}\n{prompt}\n"),
            format!("{}\n{}\n", metadata_line(1, 0, "v1"), prompt),
            format!("{}\n{}\n", metadata_line(1, 2, ""), prompt),
            format!("{}\n{}\n", prompt, prompt),
            format!("{}\n", blank),
            format!("{}\n{{broken", prompt),
        ];

        let mut db = Database::in_memory()?;
        db.upsert_prompt(&Prompt::new("existing", "Existing", "originalword"))?;
        db.set_meta("data_version", "original-version")?;
        for contents in invalid_backups {
            fs::write(&path, contents)?;
            assert!(import_jsonl(&mut db, &path).is_err());
            assert_eq!(db.prompt_count()?, 1);
            assert!(db.get_prompt("existing")?.is_some());
            assert_eq!(db.search("originalword", 10)?.len(), 1);
            assert!(db.search("newword", 10)?.is_empty());
            assert_eq!(db.get_meta("data_version")?, "original-version");
        }
        Ok(())
    }

    #[test]
    fn failed_restore_rolls_back_records_search_and_version() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("library.jsonl");
        let changed = Prompt::new("existing", "Changed", "changedword");
        let mut invalid = Prompt::new("new", "New", "newword");
        invalid.tags = vec!["duplicate".to_string(), "duplicate".to_string()];
        fs::write(
            &path,
            format!(
                "{}\n{}\n",
                serde_json::to_string(&changed)?,
                serde_json::to_string(&invalid)?
            ),
        )?;

        let mut db = Database::in_memory()?;
        db.upsert_prompt(&Prompt::new("existing", "Existing", "originalword"))?;
        db.set_meta("data_version", "original-version")?;
        assert!(import_jsonl(&mut db, &path).is_err());
        assert_eq!(db.prompt_count()?, 1);
        assert_eq!(db.get_prompt("existing")?.expect("original").title, "Existing");
        assert_eq!(db.search("originalword", 10)?.len(), 1);
        assert!(db.search("changedword", 10)?.is_empty());
        assert!(db.search("newword", 10)?.is_empty());
        assert_eq!(db.get_meta("data_version")?, "original-version");
        Ok(())
    }

    #[test]
    fn explicit_empty_snapshot_clears_data_and_search_atomically() -> Result<()> {
        let dir = tempdir()?;
        let path = dir.path().join("empty.jsonl");
        fs::write(&path, metadata_line(0, 2, "empty-snapshot"))?;
        let mut db = Database::in_memory()?;
        db.upsert_prompt(&Prompt::new("existing", "Existing", "originalword"))?;

        assert_eq!(import_jsonl(&mut db, &path)?, 0);
        assert_eq!(db.prompt_count()?, 0);
        assert!(db.search("originalword", 10)?.is_empty());
        assert_eq!(db.get_meta("data_version")?, "empty-snapshot");
        Ok(())
    }

}
