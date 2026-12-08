//! Database operations
//!
//! From rust-cli-with-sqlite skill:
//! - WAL mode for concurrent access
//! - Busy timeout for lock handling
//! - Transactions for multi-step writes

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension};

use super::schema::{CREATE_SCHEMA, SCHEMA_VERSION};
use crate::types::{Prompt, PromptMetadata, PromptVariable, VariableType};
use crate::types::{CatalogBundle, Workflow};

/// The metadata stamp belongs to a complete public registry snapshot. Older
/// binaries update prompt bodies without knowing newer metadata columns, so
/// suppress that stale projection until a full refresh by this binary. Saved,
/// local, seeded and JSONL-restored prompts retain their own authored metadata.
const PROMPT_COLUMNS: &str = r#"
    p.id, p.title, p.content, p.description, p.category, p.featured, p.version,
    p.author, p.saved_at, p.is_local,
    CASE WHEN p.is_local != 0 OR p.saved_at IS NOT NULL
         OR NOT EXISTS(SELECT 1 FROM registry_meta WHERE key IN (
             'registry_http_version', 'registry_prompt_metadata_version'
         ))
         OR (SELECT value FROM registry_meta WHERE key = 'registry_prompt_metadata_version') =
            (SELECT value FROM registry_meta WHERE key = 'registry_http_version')
         THEN p.metadata_json ELSE '{}' END
"#;

/// Identity of the installed catalog when an HTTP refresh starts.
#[derive(Debug, PartialEq, Eq)]
pub struct RegistryState {
    data_version: Option<String>,
    restore_generation: Option<String>,
    pub etag: Option<String>,
}

#[derive(serde::Serialize)]
pub struct CatalogItem {
    pub id: String,
    pub title: String,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub struct CatalogDefinitions {
    pub bundles: Vec<CatalogBundle>,
    pub workflows: Vec<Workflow>,
}

pub struct DependencyCatalog {
    pub titles: HashMap<String, String>,
    pub bundles: Vec<CatalogBundle>,
    pub workflows: Vec<Workflow>,
    pub categories: Vec<(String, String)>,
    pub tags: Vec<(String, String)>,
}

pub struct PromptImpact {
    pub prompt: CatalogItem,
    pub bundles: Vec<CatalogItem>,
    pub workflows: Vec<CatalogItem>,
}

/// Database wrapper with connection management
pub struct Database {
    conn: Connection,
    local_workflows: Vec<Workflow>,
}

/// Get the default database path
pub fn db_path() -> PathBuf {
    crate::config::cache_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("jfp.db")
}

impl Database {
    /// Open or create the database at the default location
    pub fn open() -> Result<Self> {
        let path = db_path();
        Self::open_at(&path)
    }

    /// Open the catalog used by discovery, rendering and export commands.
    /// Recovery and refresh open the underlying store without seeding it.
    pub fn open_catalog() -> Result<Self> {
        let mut installed = Self::open_installed_catalog()?;
        let locals = crate::registry::local::read_catalog(false)?;
        if locals.prompts.is_empty() {
            installed.local_workflows = locals.workflows;
            return Ok(installed);
        }
        // Overlay only this reader's snapshot. Refresh, restore and JSONL
        // backup keep using the installed rows, including any saved overrides.
        let mut view = Self {
            conn: Connection::open_in_memory()?,
            local_workflows: locals.workflows,
        };
        let page_size: u32 = installed.conn.pragma_query_value(None, "page_size", |row| row.get(0))?;
        view.conn.pragma_update(None, "page_size", page_size)?;
        view.conn.pragma_update(None, "foreign_keys", "ON")?;
        {
            use rusqlite::backup::{Backup, StepResult};
            let backup = Backup::new(&installed.conn, &mut view.conn)?;
            ensure!(matches!(backup.step(-1)?, StepResult::Done), "Installed catalog is busy; retry");
        }
        view.bulk_upsert_prompts(&locals.prompts)?;
        Ok(view)
    }

    pub fn open_installed_catalog() -> Result<Self> {
        let mut db = Self::open()?;
        db.ensure_catalog()?;
        Ok(db)
    }

    fn ensure_catalog(&mut self) -> Result<()> {
        if !Self::needs_catalog(&self.conn)? {
            return Ok(());
        }
        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        // Another reader, refresh or restore may have initialized the store.
        if Self::needs_catalog(&tx)? {
            for prompt in crate::registry::bundled_prompts() {
                let exists: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM prompts WHERE id = ?)",
                    params![&prompt.id],
                    |row| row.get(0),
                )?;
                if !exists {
                    Self::upsert_prompt_in(&tx, &prompt)?;
                }
            }
            Self::set_meta_in(&tx, "registry_workflows",
                &serde_json::to_string(crate::registry::bundled_workflows())?)?;
            Self::set_meta_in(&tx, "catalog_initialized", "1")?;
            Self::set_meta_in(&tx, "data_version", &Utc::now().to_rfc3339())?;
        }
        tx.commit()?;
        Ok(())
    }

    fn needs_catalog(conn: &Connection) -> Result<bool> {
        // Only extend a populated legacy store when its public rows all
        // belong to the former example catalog. Preserve saved/local rows.
        Ok(conn.query_row(
            "WITH public AS (
                SELECT id, author FROM prompts WHERE is_local = 0 AND saved_at IS NULL
             )
             SELECT NOT EXISTS (
                 SELECT 1 FROM registry_meta WHERE key IN ('last_sync', 'catalog_initialized')
             ) AND (
                (NOT EXISTS (SELECT 1 FROM prompts) AND
                 NOT EXISTS (SELECT 1 FROM registry_meta WHERE key = 'data_version'))
                OR
                (EXISTS (SELECT 1 FROM public) AND NOT EXISTS (
                    SELECT 1 FROM public WHERE author IS NOT 'JeffreysPrompts'
                    OR id NOT IN ('code-review', 'explain-code', 'write-tests', 'refactor',
                                  'debug', 'documentation', 'optimize', 'api-design')
                ))
             )",
            [],
            |row| row.get(0),
        )?)
    }

    /// Open or create the database at a specific path
    pub fn open_at(path: &Path) -> Result<Self> {
        // Ensure parent directory exists
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("Cannot create database directory {}", parent.display()))?;
        }

        let conn = Connection::open(path)
            .with_context(|| format!("Cannot open database {}", path.display()))?;

        // Configure for performance and durability
        // From rust-cli-with-sqlite skill:
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "wal_autocheckpoint", 1000)?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.busy_timeout(Duration::from_secs(5))?;

        let db = Self {
            conn,
            local_workflows: Vec::new(),
        };

        // Initialize schema if needed
        db.init_schema()?;

        Ok(db)
    }

    /// Open an in-memory database (for testing)
    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        conn.pragma_update(None, "foreign_keys", "ON")?;

        let db = Self {
            conn,
            local_workflows: Vec::new(),
        };

        db.init_schema()?;
        Ok(db)
    }

    /// Initialize the database schema
    fn init_schema(&self) -> Result<()> {
        let schema_version = |conn: &Connection| -> i32 {
            conn.query_row(
                "SELECT value FROM registry_meta WHERE key = 'schema_version'",
                [],
                |row| row.get::<_, String>(0).map(|s| s.parse().unwrap_or(0)),
            ).unwrap_or(0)
        };
        if schema_version(&self.conn) >= SCHEMA_VERSION {
            return Ok(());
        }
        // Serialize migration and version publication so concurrent first opens
        // cannot both attempt to add a column to an existing catalog.
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        // A different process may have migrated while this one acquired the lock.
        let version = schema_version(&tx);

        if version < SCHEMA_VERSION {
            tx.execute_batch(CREATE_SCHEMA)?;
            for (table, column, definition) in [
                ("prompt_variables", "options_json", "TEXT NOT NULL DEFAULT '[]'"),
                ("prompt_variables", "label", "TEXT"),
                ("prompts", "metadata_json", "TEXT NOT NULL DEFAULT '{}'"),
            ] {
                let present: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
                    params![table, column],
                    |row| row.get(0),
                )?;
                if !present {
                    tx.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {column} {definition}"))?;
                }
            }
            // Older projections discarded authored metadata. Fetch a full
            // snapshot next time, retaining the version which binds existing
            // bundle instructions and workflows to their installed prompts.
            tx.execute("DELETE FROM registry_meta WHERE key = 'registry_http_etag'", [])?;
            tx.execute(
                "INSERT OR REPLACE INTO registry_meta (key, value) VALUES ('schema_version', ?)",
                params![SCHEMA_VERSION.to_string()],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Insert or update a complete prompt atomically, including its search index.
    pub fn upsert_prompt(&self, prompt: &Prompt) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        Self::upsert_prompt_in(&tx, prompt)?;
        Self::set_meta_in(&tx, "data_version", &Utc::now().to_rfc3339())?;
        tx.commit()?;
        Ok(())
    }

    /// Keep single writes, bulk imports, and registry refreshes on one write path.
    /// The caller owns the transaction so a failed tag, variable, or FTS write
    /// cannot leave a partially updated prompt.
    fn upsert_prompt_in(conn: &Connection, prompt: &Prompt) -> Result<()> {
        let tags_text = prompt.tags.join(" ");

        conn.execute(
            r#"
            INSERT INTO prompts (id, title, content, description, category, tags_text, featured, version, author, saved_at, is_local, metadata_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                content = excluded.content,
                description = excluded.description,
                category = excluded.category,
                tags_text = excluded.tags_text,
                featured = excluded.featured,
                version = excluded.version,
                author = excluded.author,
                saved_at = excluded.saved_at,
                is_local = excluded.is_local,
                metadata_json = excluded.metadata_json,
                updated_at = datetime('now')
            "#,
            params![
                &prompt.id,
                &prompt.title,
                &prompt.content,
                &prompt.description,
                &prompt.category,
                &tags_text,
                prompt.featured as i32,
                &prompt.version,
                &prompt.author,
                &prompt.saved_at,
                prompt.is_local as i32,
                serde_json::to_string(&prompt.metadata)?,
            ],
        )?;

        // Update tags (normalized)
        conn.execute(
            "DELETE FROM prompt_tags WHERE prompt_id = ?",
            params![&prompt.id],
        )?;

        for tag in &prompt.tags {
            conn.execute(
                "INSERT INTO prompt_tags (prompt_id, tag) VALUES (?, ?)",
                params![&prompt.id, tag],
            )?;
        }

        // Update variables
        conn.execute(
            "DELETE FROM prompt_variables WHERE prompt_id = ?",
            params![&prompt.id],
        )?;

        for var in &prompt.variables {
            conn.execute(
                r#"
                INSERT INTO prompt_variables (prompt_id, name, var_type, required, description, default_value, options_json, label)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                "#,
                params![
                    &prompt.id,
                    &var.name,
                    var_type_to_str(&var.var_type),
                    var.required as i32,
                    &var.description,
                    &var.default,
                    serde_json::to_string(&var.options)?,
                    &var.label,
                ],
            )?;
        }

        // Update FTS index
        conn.execute(
            "DELETE FROM prompts_fts WHERE id = ?",
            params![&prompt.id],
        )?;

        conn.execute(
            r#"
            INSERT INTO prompts_fts (id, title, description, content, tags_text)
            VALUES (?, ?, ?, ?, ?)
            "#,
            params![
                &prompt.id,
                &prompt.title,
                &prompt.description,
                &prompt.content,
                &tags_text,
            ],
        )?;

        Ok(())
    }

    /// Bulk insert complete prompts in one transaction.
    pub fn bulk_upsert_prompts(&mut self, prompts: &[Prompt]) -> Result<()> {
        let tx = self.conn.transaction()?;
        for prompt in prompts {
            Self::upsert_prompt_in(&tx, prompt)?;
        }
        Self::set_meta_in(&tx, "data_version", &Utc::now().to_rfc3339())?;
        tx.commit()?;
        Ok(())
    }

    pub fn registry_state(&self, url: &str) -> Result<RegistryState> {
        Self::read_registry_state(&self.conn, url)
    }

    fn read_registry_state(conn: &Connection, url: &str) -> Result<RegistryState> {
        // Read the validator and data version from the same SQLite snapshot.
        Ok(conn.query_row(
            "SELECT version, CASE WHEN version = snapshot_version AND source = ?1 AND ?1 != ''
                 AND EXISTS (SELECT 1 FROM registry_meta WHERE key = 'registry_bundle_ids')
                 AND EXISTS (SELECT 1 FROM registry_meta WHERE key = 'registry_bundle_definitions')
                 AND (SELECT value FROM registry_meta WHERE key = 'registry_bundle_version') = version
                 AND (SELECT value FROM registry_meta WHERE key = 'registry_workflow_version') = version
                 AND (SELECT value FROM registry_meta WHERE key = 'registry_prompt_metadata_version') = version
                 THEN etag END,
                 (SELECT value FROM registry_meta WHERE key = 'restore_generation')
             FROM (SELECT
                 (SELECT value FROM registry_meta WHERE key = 'data_version') AS version,
                 (SELECT value FROM registry_meta WHERE key = 'registry_http_version') AS snapshot_version,
                 (SELECT value FROM registry_meta WHERE key = 'registry_http_source') AS source,
                 NULLIF((SELECT value FROM registry_meta WHERE key = 'registry_http_etag'), '') AS etag)",
            [url],
            |row| Ok(RegistryState { data_version: row.get(0)?, etag: row.get(1)?, restore_generation: row.get(2)? }),
        )?)
    }

    pub fn apply_registry_response(
        &mut self,
        url: &str,
        expected: &RegistryState,
        response: crate::types::RegistryResponse,
        synced_at: &str,
    ) -> Result<usize> {
        use crate::types::RegistryResponse;

        let tx = self.conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        ensure!(Self::read_registry_state(&tx, url)? == *expected,
            "The catalog changed during refresh; retry to fetch the current snapshot");
        match response {
            RegistryResponse::NotModified => {
                ensure!(expected.etag.is_some(), "Cannot revalidate an unknown registry snapshot");
            }
            RegistryResponse::Snapshot { prompts, bundles, workflows, etag } => {
                Self::replace_registry_rows(&tx, &prompts)?;
                Self::replace_registry_bundles(&tx, &prompts, &bundles, synced_at)?;
                Self::store_workflows(&tx, &prompts, &workflows, synced_at)?;
                Self::set_meta_in(&tx, "data_version", synced_at)?;
                Self::set_meta_in(&tx, "registry_http_version", synced_at)?;
                Self::set_meta_in(&tx, "registry_prompt_metadata_version", synced_at)?;
                Self::set_meta_in(&tx, "registry_http_source", url)?;
                Self::set_meta_in(&tx, "registry_http_etag", etag.as_deref().unwrap_or(""))?;
            }
        }
        Self::set_meta_in(&tx, "last_sync", synced_at)?;
        let count = tx.query_row("SELECT COUNT(*) FROM prompts", [], |row| row.get(0))?;
        tx.commit()?;
        Ok(count)
    }

    #[cfg(test)]
    fn replace_registry_prompts(&mut self, prompts: &[Prompt], synced_at: &str) -> Result<()> {
        let url = crate::registry::DEFAULT_REGISTRY_URL;
        let state = self.registry_state(url)?;
        self.apply_registry_response(url, &state, crate::types::RegistryResponse::Snapshot {
            prompts: prompts.to_vec(), bundles: Vec::new(), workflows: Vec::new(), etag: None,
        }, synced_at)?;
        Ok(())
    }

    /// Reconcile public rows while preserving saved and local prompt overrides.
    fn replace_registry_rows(tx: &Connection, prompts: &[Prompt]) -> Result<()> {
        let incoming_ids = validate_snapshot_ids(prompts)?;
        ensure!(
            prompts.iter().all(|prompt| !prompt.is_local && prompt.saved_at.is_none()),
            "Public registry snapshot contains local or saved prompt metadata"
        );

        let existing = {
            let mut stmt = tx.prepare(
                "SELECT id, (is_local != 0 OR saved_at IS NOT NULL) FROM prompts",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?))
            })?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };
        let protected_ids: HashSet<&str> = existing
            .iter()
            .filter(|(_, protected)| *protected)
            .map(|(id, _)| id.as_str())
            .collect();

        for prompt in prompts {
            if !protected_ids.contains(prompt.id.as_str()) {
                Self::upsert_prompt_in(tx, prompt)?;
            }
        }
        for (id, protected) in &existing {
            if !*protected && !incoming_ids.contains(id.as_str()) {
                tx.execute("DELETE FROM prompts_fts WHERE id = ?", params![id])?;
                tx.execute("DELETE FROM prompts WHERE id = ?", params![id])?;
            }
        }

        Ok(())
    }

    // Keep the publisher's order, and replace only groups owned by the previous
    // public snapshot. Foreign keys enforce the same membership in SQLite.
    fn replace_registry_bundles(conn: &Connection, prompts: &[Prompt], bundles: &[CatalogBundle], version: &str) -> Result<()> {
        let prompt_ids: HashSet<&str> = prompts.iter().map(|p| p.id.as_str()).collect();
        Self::clear_registry_bundles(conn)?;
        let mut ids = Vec::with_capacity(bundles.len());
        for bundle in bundles {
            ensure!(!bundle.id.trim().is_empty() && !bundle.title.trim().is_empty(),
                "Registry contains a bundle without an ID or title");
            conn.execute("INSERT INTO bundles (id, title, description) VALUES (?, ?, ?)",
                params![bundle.id, bundle.title, bundle.description])?;
            for (position, id) in bundle.prompt_ids.iter().enumerate() {
                ensure!(prompt_ids.contains(id.as_str()), "Bundle {} references unknown prompt {}", bundle.id, id);
                // The relational table indexes membership once per prompt; the
                // versioned definition below retains every authored occurrence.
                conn.execute("INSERT INTO bundle_prompts (bundle_id, prompt_id, position) VALUES (?, ?, ?)
                              ON CONFLICT(bundle_id, prompt_id) DO NOTHING",
                    params![bundle.id, id, position])?;
            }
            ids.push(&bundle.id);
        }
        Self::set_meta_in(conn, "registry_bundle_ids", &serde_json::to_string(&ids)?)?;
        // Retain authored instructions and full ordered membership independently
        // of relational rows, which can change when a prompt is removed.
        Self::set_meta_in(conn, "registry_bundle_definitions", &serde_json::to_string(bundles)?)?;
        Self::set_meta_in(conn, "registry_bundle_version", version)
    }

    fn clear_registry_bundles(conn: &Connection) -> Result<()> {
        conn.execute("DELETE FROM bundles WHERE id IN (
            SELECT j.value FROM registry_meta m, json_each(m.value) j WHERE m.key = 'registry_bundle_ids'
        )", [])?;
        conn.execute("DELETE FROM registry_meta WHERE key IN (
            'registry_bundle_ids', 'registry_bundle_definitions', 'registry_bundle_version'
        )", [])?;
        Ok(())
    }

    pub fn catalog_bundles(&self) -> Result<(Vec<CatalogBundle>, HashMap<String, String>)> {
        let tx = self.conn.unchecked_transaction()?;
        let bundles = self.catalog_bundle_definitions()?;
        let titles = self.prompt_titles()?;
        tx.commit()?;
        Ok((bundles, titles))
    }

    /// Export membership, prompt bodies and variables from one SQLite snapshot,
    /// so a concurrent refresh cannot combine different catalog revisions.
    pub fn catalog_snapshot(&self) -> Result<(Vec<Prompt>, Vec<CatalogBundle>)> {
        let tx = self.conn.unchecked_transaction()?;
        let bundles = self.catalog_bundle_definitions()?;
        let prompts = self.list_prompts()?;
        tx.commit()?;
        Ok((prompts, bundles))
    }

    /// Read the prompt identity and downstream references from the same revision.
    pub fn prompt_impact(&self, id: &str) -> Result<Option<PromptImpact>> {
        let tx = self.conn.unchecked_transaction()?;
        let prompt = tx.query_row(
            "SELECT id, title FROM prompts WHERE id = ?", [id],
            |row| Ok(CatalogItem { id: row.get(0)?, title: row.get(1)? }),
        ).optional()?;
        let Some(prompt) = prompt else { return Ok(None) };
        let bundles = self.catalog_bundle_definitions()?.into_iter()
            .filter(|bundle| bundle.prompt_ids.iter().any(|member| member == id))
            .map(|b| CatalogItem { id: b.id, title: b.title }).collect();
        let workflows = self.read_workflows(&tx)?.into_iter()
            .filter(|workflow| workflow.steps.iter().any(|step| step.prompt_id == id))
            .map(|w| CatalogItem { id: w.id, title: w.title }).collect();
        tx.commit()?;
        Ok(Some(PromptImpact { prompt, bundles, workflows }))
    }

    /// Graph exports read only identities and relationships from one SQLite snapshot.
    pub fn dependency_catalog(&self, include_meta: bool) -> Result<DependencyCatalog> {
        let tx = self.conn.unchecked_transaction()?;
        let pairs = |sql: &str| -> Result<Vec<(String, String)>> {
            let mut stmt = tx.prepare(sql)?;
            let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        };
        let (categories, tags) = if include_meta {
            (pairs("SELECT id, category FROM prompts WHERE category != ''")?,
             pairs("SELECT prompt_id, tag FROM prompt_tags WHERE tag != ''")?)
        } else {
            (Vec::new(), Vec::new())
        };
        let snapshot = DependencyCatalog {
            titles: self.prompt_titles()?,
            bundles: self.catalog_bundle_definitions()?,
            workflows: self.read_workflows(&tx)?,
            categories,
            tags,
        };
        tx.commit()?;
        Ok(snapshot)
    }

    fn catalog_bundle_definitions(&self) -> Result<Vec<CatalogBundle>> {
        // A previous binary may refresh normalized rows while leaving newer
        // metadata behind. Only read instructions from the matching snapshot.
        let snapshot: Option<String> = self.conn.query_row(
            "SELECT definitions.value FROM registry_meta definitions
             JOIN registry_meta version ON version.key = 'registry_bundle_version'
             JOIN registry_meta http ON http.key = 'registry_http_version'
             WHERE definitions.key = 'registry_bundle_definitions' AND version.value = http.value",
            [], |row| row.get(0),
        ).optional()?;
        if let Some(snapshot) = snapshot {
            return Ok(serde_json::from_str(&snapshot)?);
        }
        let ids: Option<String> = self.conn.query_row("SELECT value FROM registry_meta WHERE key = 'registry_bundle_ids'",
            [], |row| row.get(0)).optional()?;
        let bundles = if let Some(ids) = ids {
            let mut stmt = self.conn.prepare("SELECT b.id, b.title, b.description, p.prompt_id
                FROM json_each(?1) j JOIN bundles b ON b.id = j.value
                LEFT JOIN bundle_prompts p ON p.bundle_id = b.id
                ORDER BY j.key, p.position")?;
            let mut rows = stmt.query([ids])?;
            let mut bundles = Vec::<CatalogBundle>::new();
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                if bundles.last().is_none_or(|b| b.id != id) {
                    bundles.push(CatalogBundle {
                        id, title: row.get(1)?, description: row.get(2)?, prompt_ids: vec![],
                        workflow: None, when_to_use: Vec::new(),
                    });
                }
                if let Some(member) = row.get::<_, Option<String>>(3)? {
                    bundles.last_mut().expect("bundle for current row").prompt_ids.push(member);
                }
            }
            bundles
        } else {
            // Recover old seeded catalogs only when all embedded prompts remain
            // and no remote snapshot has claimed this store.
            let bundled_ids: Vec<_> = crate::registry::bundled_prompts().into_iter().map(|p| p.id).collect();
            let embedded: bool = self.conn.query_row(
                "SELECT NOT EXISTS(SELECT 1 FROM registry_meta WHERE key IN ('last_sync', 'registry_http_version'))
                 AND NOT EXISTS(SELECT 1 FROM json_each(?1) j
                     WHERE NOT EXISTS(SELECT 1 FROM prompts p WHERE p.id = j.value))",
                [serde_json::to_string(&bundled_ids)?], |row| row.get(0),
            )?;
            if embedded { crate::registry::bundled_bundles().to_vec() } else { Vec::new() }
        };
        Ok(bundles)
    }

    // Workflows are replaced as one ordered collection by the publisher. Store
    // their small definitions as JSON; prompt bodies stay in their own rows.
    fn store_workflows(conn: &Connection, prompts: &[Prompt], workflows: &[Workflow], version: &str) -> Result<()> {
        let available: HashSet<_> = prompts.iter().map(|p| p.id.as_str()).collect();
        let mut ids = HashSet::new();
        for workflow in workflows {
            ensure!(!workflow.id.trim().is_empty() && !workflow.title.trim().is_empty() && !workflow.steps.is_empty(),
                "Registry contains a workflow without an ID, title or steps");
            ensure!(ids.insert(&workflow.id), "Duplicate workflow ID: {}", workflow.id);
            let mut step_ids = HashSet::new();
            for step in &workflow.steps {
                ensure!(!step.id.trim().is_empty(), "Workflow {} contains an unnamed step", workflow.id);
                ensure!(step_ids.insert(&step.id), "Workflow {} has duplicate step ID {}", workflow.id, step.id);
                ensure!(available.contains(step.prompt_id.as_str()),
                    "Workflow {} references unknown prompt {}", workflow.id, step.prompt_id);
            }
        }
        Self::set_meta_in(conn, "registry_workflows", &serde_json::to_string(workflows)?)?;
        Self::set_meta_in(conn, "registry_workflow_version", version)
    }

    fn read_workflows(&self, conn: &Connection) -> Result<Vec<Workflow>> {
        let installed = Self::read_installed_workflows(conn)?;
        if self.local_workflows.is_empty() {
            return Ok(installed);
        }
        Ok(crate::registry::local::merge_workflows(installed, &self.local_workflows))
    }

    fn read_installed_workflows(conn: &Connection) -> Result<Vec<Workflow>> {
        // Older binaries can write a new remote snapshot without writing its
        // workflows. Such a snapshot must fetch its definitions unconditionally.
        let stored: Option<String> = conn.query_row(
            "SELECT CASE
                WHEN (SELECT value FROM registry_meta WHERE key = 'registry_http_version') =
                     (SELECT value FROM registry_meta WHERE key = 'registry_workflow_version')
                THEN (SELECT value FROM registry_meta WHERE key = 'registry_workflows')
                WHEN EXISTS(SELECT 1 FROM registry_meta WHERE key IN ('last_sync', 'registry_workflow_version'))
                THEN '[]'
                ELSE (SELECT value FROM registry_meta WHERE key = 'registry_workflows') END",
            [], |row| row.get(0),
        )?;
        if let Some(json) = stored {
            return Ok(serde_json::from_str(&json)?);
        }

        // Before workflows had their own metadata, seeded catalogs and
        // prompt-only restores shared the same initialization marker. Only
        // recover the bundled definitions for a complete embedded catalog.
        let bundled_ids: Vec<_> = crate::registry::bundled_prompts().into_iter().map(|p| p.id).collect();
        let has_embedded_catalog: bool = conn.query_row(
            "SELECT NOT EXISTS(SELECT 1 FROM json_each(?1) j
                 WHERE NOT EXISTS(SELECT 1 FROM prompts p WHERE p.id = j.value))",
            [serde_json::to_string(&bundled_ids)?], |row| row.get(0),
        )?;
        Ok(if has_embedded_catalog { crate::registry::bundled_workflows().to_vec() } else { Vec::new() })
    }

    /// Used by MCP to publish definitions and prompt bodies from the same read transaction.
    pub fn snapshot_catalog(&self) -> Result<(Vec<Prompt>, Vec<CatalogBundle>, Vec<Workflow>)> {
        let tx = self.conn.unchecked_transaction()?;
        let bundles = self.catalog_bundle_definitions()?;
        let workflows = self.read_workflows(&tx)?;
        let prompts = self.list_prompts()?;
        tx.commit()?;
        Ok((prompts, bundles, workflows))
    }

    pub fn workflow_summaries(&self) -> Result<(Vec<Workflow>, HashMap<String, String>)> {
        let tx = self.conn.unchecked_transaction()?;
        let workflows = self.read_workflows(&tx)?;
        let titles = self.prompt_titles()?;
        tx.commit()?;
        Ok((workflows, titles))
    }

    /// Read a portable definition without fetching the prompt bodies it references.
    pub fn workflow_definition(&self, id: &str) -> Result<Option<Workflow>> {
        let tx = self.conn.unchecked_transaction()?;
        let workflow = self.read_workflows(&tx)?.into_iter().find(|item| item.id == id);
        tx.commit()?;
        Ok(workflow)
    }

    pub fn workflow_details(&self, id: &str) -> Result<Option<(Workflow, HashMap<String, Prompt>)>> {
        let tx = self.conn.unchecked_transaction()?;
        let workflow = self.read_workflows(&tx)?.into_iter().find(|w| w.id == id);
        let Some(workflow) = workflow else { return Ok(None) };
        let mut prompts = HashMap::new();
        for step in &workflow.steps {
            if !prompts.contains_key(&step.prompt_id) {
                if let Some(prompt) = self.get_prompt(&step.prompt_id)? {
                    prompts.insert(step.prompt_id.clone(), prompt);
                }
            }
        }
        tx.commit()?;
        Ok(Some((workflow, prompts)))
    }

    /// Restore a complete prompt snapshot and its version in one transaction.
    ///
    /// Unlike bulk upsert, recovery removes obsolete prompts and rebuilds FTS.
    /// Kept prompt rows are updated in place to retain their bundle references.
    #[cfg(test)]
    pub fn replace_prompts(&mut self, prompts: &[Prompt], version: &str) -> Result<()> {
        self.restore_catalog(prompts, version, None)
    }

    pub fn restore_catalog(&mut self, prompts: &[Prompt], version: &str, definitions: Option<&CatalogDefinitions>) -> Result<()> {
        let incoming_ids = validate_snapshot_ids(prompts)?;
        ensure!(!version.trim().is_empty(), "Snapshot version is empty");

        let tx = self.conn.transaction()?;
        let existing_ids = {
            let mut stmt = tx.prepare("SELECT id FROM prompts")?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };

        tx.execute("DELETE FROM prompts_fts", [])?;
        for prompt in prompts {
            Self::upsert_prompt_in(&tx, prompt)?;
        }
        for id in &existing_ids {
            if !incoming_ids.contains(id.as_str()) {
                tx.execute("DELETE FROM prompts WHERE id = ?", params![id])?;
            }
        }
        Self::set_meta_in(&tx, "catalog_initialized", "1")?;
        // A restore may replay the same backup version while a refresh is in flight.
        tx.execute("INSERT OR REPLACE INTO registry_meta (key, value)
            VALUES ('restore_generation', lower(hex(randomblob(16))))", [])?;
        // A backup belongs to no HTTP endpoint, even when restoring an
        // identical data version. The next refresh must fetch a full snapshot.
        tx.execute("DELETE FROM registry_meta WHERE key IN (
            'registry_http_source', 'registry_http_etag', 'registry_http_version',
            'registry_workflow_version', 'registry_prompt_metadata_version'
        )", [])?;
        if let Some(definitions) = definitions {
            tx.execute("DELETE FROM registry_meta WHERE key = 'last_sync'", [])?;
            Self::replace_registry_bundles(&tx, prompts, &definitions.bundles, version)?;
            Self::store_workflows(&tx, prompts, &definitions.workflows, version)?;
            // Readers use this version to match the three catalog projections.
            // Conditional HTTP requests additionally require a source and ETag.
            Self::set_meta_in(&tx, "registry_http_version", version)?;
            Self::set_meta_in(&tx, "registry_prompt_metadata_version", version)?;
        } else {
            // Older, prompt-only backups must never inherit definitions.
            Self::clear_registry_bundles(&tx)?;
            Self::set_meta_in(&tx, "registry_bundle_ids", "[]")?;
            Self::set_meta_in(&tx, "registry_workflows", "[]")?;
        }
        Self::set_meta_in(&tx, "data_version", version)?;
        tx.commit()?;
        Ok(())
    }

    /// Resolve bundle members against the same store used by show and copy.
    pub fn prompt_titles(&self) -> Result<HashMap<String, String>> {
        let mut stmt = self.conn.prepare("SELECT id, title FROM prompts")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Get a prompt by ID
    pub fn get_prompt(&self, id: &str) -> Result<Option<Prompt>> {
        let prompt = self
            .conn
            .query_row(
                &format!("SELECT {PROMPT_COLUMNS} FROM prompts p WHERE p.id = ?"),
                params![id],
                prompt_from_row,
            )
            .optional()?;

        let Some(mut prompt) = prompt else {
            return Ok(None);
        };

        // Load tags
        prompt.tags = self.get_prompt_tags(&prompt.id)?;

        // Load variables
        prompt.variables = self.get_prompt_variables(&prompt.id)?;

        Ok(Some(prompt))
    }

    /// Get tags for a prompt
    fn get_prompt_tags(&self, prompt_id: &str) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT tag FROM prompt_tags WHERE prompt_id = ?")?;
        let tags = stmt
            .query_map(params![prompt_id], |row| row.get(0))?
            .collect::<std::result::Result<Vec<String>, _>>()?;
        Ok(tags)
    }

    /// Get variables for a prompt
    fn get_prompt_variables(&self, prompt_id: &str) -> Result<Vec<PromptVariable>> {
        let mut stmt = self.conn.prepare(
            r#"
            SELECT name, var_type, required, description, default_value, options_json, label
            FROM prompt_variables WHERE prompt_id = ? ORDER BY id
            "#,
        )?;

        let vars = stmt
            .query_map(params![prompt_id], |row| {
                Ok(PromptVariable {
                    name: row.get(0)?,
                    label: row.get(6)?,
                    var_type: str_to_var_type(&row.get::<_, String>(1)?),
                    required: row.get::<_, i32>(2)? != 0,
                    description: row.get(3)?,
                    default: row.get(4)?,
                    options: serde_json::from_str(&row.get::<_, String>(5)?).map_err(|error| {
                        rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Text, Box::new(error))
                    })?,
                })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        Ok(vars)
    }

    /// List all prompts
    pub fn list_prompts(&self) -> Result<Vec<Prompt>> {
        let mut stmt = self.conn.prepare(
            &format!("SELECT {PROMPT_COLUMNS} FROM prompts p ORDER BY p.title"),
        )?;

        let prompts = stmt
            .query_map([], prompt_from_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        // Load tags for each prompt
        let mut result = Vec::with_capacity(prompts.len());
        for mut prompt in prompts {
            prompt.tags = self.get_prompt_tags(&prompt.id)?;
            prompt.variables = self.get_prompt_variables(&prompt.id)?;
            result.push(prompt);
        }

        Ok(result)
    }

    /// Capture prompt data and its version from the same SQLite snapshot.
    /// Exporting does not advance the version of an existing store.
    pub fn backup_catalog(&self) -> Result<(Vec<Prompt>, String, CatalogDefinitions)> {
        let tx = self.conn.unchecked_transaction()?;
        let definitions = CatalogDefinitions {
            bundles: self.catalog_bundle_definitions()?,
            workflows: Self::read_installed_workflows(&tx)?,
        };
        let prompts = self.list_prompts()?;
        // A damaged catalog must not replace a good backup with a file that
        // cannot be restored. The FTS index is derived and is not required.
        let ids = validate_snapshot_ids(&prompts)?;
        let members = definitions.bundles.iter().flat_map(|bundle| &bundle.prompt_ids);
        let steps = definitions.workflows.iter()
            .flat_map(|workflow| workflow.steps.iter().map(|step| &step.prompt_id));
        for id in members.chain(steps) {
            ensure!(ids.contains(id.as_str()), "Cannot back up catalog with missing prompt {id}");
        }
        let version: Option<String> = tx
            .query_row(
                "SELECT value FROM registry_meta WHERE key = 'data_version'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let version = match version {
            Some(version) => version,
            None => {
                let version = Utc::now().to_rfc3339();
                Self::set_meta_in(&tx, "data_version", &version)?;
                version
            }
        };
        tx.commit()?;
        Ok((prompts, version, definitions))
    }

    /// List prompts with optional filters
    pub fn list_prompts_filtered(
        &self,
        category: Option<&str>,
        tag: Option<&str>,
        featured_only: bool,
    ) -> Result<Vec<Prompt>> {
        let mut conditions = Vec::new();
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();

        if let Some(cat) = category {
            conditions.push("category = ?");
            params_vec.push(Box::new(cat.to_string()));
        }

        if let Some(t) = tag {
            conditions.push("id IN (SELECT prompt_id FROM prompt_tags WHERE tag = ?)");
            params_vec.push(Box::new(t.to_string()));
        }

        if featured_only {
            conditions.push("featured = 1");
        }

        let where_clause = if conditions.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", conditions.join(" AND "))
        };

        let sql = format!(
            "SELECT {PROMPT_COLUMNS} FROM prompts p {where_clause} ORDER BY p.title"
        );

        let mut stmt = self.conn.prepare(&sql)?;
        let params: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|p| p.as_ref()).collect();

        let prompts = stmt
            .query_map(params.as_slice(), prompt_from_row)?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        // Load tags for each prompt
        let mut result = Vec::with_capacity(prompts.len());
        for mut prompt in prompts {
            prompt.tags = self.get_prompt_tags(&prompt.id)?;
            prompt.variables = self.get_prompt_variables(&prompt.id)?;
            result.push(prompt);
        }

        Ok(result)
    }

    /// Get category counts
    pub fn category_counts(&self) -> Result<Vec<(String, usize)>> {
        let mut stmt = self.conn.prepare(
            r#"
            SELECT category, COUNT(*) as count
            FROM prompts
            WHERE category IS NOT NULL
            GROUP BY category
            ORDER BY category
            "#,
        )?;

        let counts = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, usize>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        Ok(counts)
    }

    /// Get tag counts
    pub fn tag_counts(&self) -> Result<Vec<(String, usize)>> {
        let mut stmt = self.conn.prepare(
            r#"
            SELECT tag, COUNT(*) as count
            FROM prompt_tags
            GROUP BY tag
            ORDER BY count DESC, tag
            "#,
        )?;

        let counts = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, usize>(1)?))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        Ok(counts)
    }

    /// Get prompt count
    pub fn prompt_count(&self) -> Result<usize> {
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM prompts", [], |row| row.get(0))?;
        Ok(count as usize)
    }

    /// Search literal prose with prefix, synonym and bounded typo recovery.
    /// Exact FTS matches retain their scores and rank above every fallback.
    pub fn search_text(&self, text: &str, limit: usize) -> Result<Vec<(Prompt, f64)>> {
        self.search_text_filtered(text, limit, None, &[])
    }

    /// Apply category AND any-tag selection to every discovery tier before
    /// limiting results. Excluded exact hits must not crowd out eligible
    /// prefix, synonym or typo matches, or a semantic reranker's candidate pool.
    pub fn search_text_filtered(
        &self,
        text: &str,
        limit: usize,
        category: Option<&str>,
        tags: &[String],
    ) -> Result<Vec<(Prompt, f64)>> {
        let mut tags: Vec<_> = tags.iter().map(|tag| tag.trim())
            .filter(|tag| !tag.is_empty()).collect();
        tags.sort_unstable();
        tags.dedup();
        super::search::search_text(&self.conn, text, limit, |query, limit| {
            self.search_filtered(query, limit, category, &tags)
        })
    }

    /// Full-text search using FTS5
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<(Prompt, f64)>> {
        self.search_filtered(query, limit, None, &[])
    }

    fn search_filtered(
        &self,
        query: &str,
        limit: usize,
        category: Option<&str>,
        tags: &[&str],
    ) -> Result<Vec<(Prompt, f64)>> {
        let mut filters = String::new();
        let mut values: Vec<rusqlite::types::Value> = vec![query.to_owned().into()];
        if let Some(category) = category {
            filters.push_str(" AND p.category = ? COLLATE NOCASE");
            values.push(category.to_owned().into());
        }
        if !tags.is_empty() {
            // A single bound JSON array keeps large selections within SQLite's
            // parameter limit. Membership selection cannot duplicate a prompt
            // matching multiple tags, and tag text never becomes SQL syntax.
            filters.push_str(" AND p.id IN (SELECT prompt_id FROM prompt_tags
                WHERE tag COLLATE NOCASE IN (SELECT value FROM json_each(?)))");
            values.push(serde_json::to_string(tags)?.into());
        }
        values.push(i64::try_from(limit).unwrap_or(i64::MAX).into());

        // BM25 weights: id=5, title=3, description=2, content=1, tags=2
        let mut stmt = self.conn.prepare(
            &format!(r#"
            SELECT {PROMPT_COLUMNS},
                   bm25(prompts_fts, 5.0, 3.0, 2.0, 1.0, 2.0) as score
            FROM prompts_fts f
            JOIN prompts p ON f.id = p.id
            WHERE prompts_fts MATCH ? {filters}
            ORDER BY score, p.id
            LIMIT ?
            "#),
        )?;

        let results = stmt
            .query_map(rusqlite::params_from_iter(values), |row| {
                Ok((
                    prompt_from_row(row)?,
                    row.get::<_, f64>(11)?,
                ))
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;

        // Load tags for each result
        let mut final_results = Vec::with_capacity(results.len());
        for (mut prompt, score) in results {
            prompt.tags = self.get_prompt_tags(&prompt.id)?;
            prompt.variables = self.get_prompt_variables(&prompt.id)?;
            final_results.push((prompt, -score)); // Negate because BM25 returns negative scores
        }

        Ok(final_results)
    }

    /// Check SQLite storage, foreign keys, and the independently managed FTS index.
    pub fn integrity_check(&self) -> Result<bool> {
        let tx = self.conn.unchecked_transaction()?;
        let result: String =
            tx.query_row("PRAGMA integrity_check", [], |row| row.get(0))?;
        if result != "ok" {
            return Ok(false);
        }
        let foreign_key_violation = tx
            .query_row("PRAGMA foreign_key_check", [], |_| Ok(()))
            .optional()?
            .is_some();
        if foreign_key_violation {
            return Ok(false);
        }

        // FTS checks its index against its own content. The following queries
        // also check that its content matches the authoritative prompt table.
        tx.execute(
            "INSERT INTO prompts_fts(prompts_fts) VALUES('integrity-check')",
            [],
        )?;
        let search_consistent: bool = tx.query_row(
            r#"
            SELECT
                (SELECT COUNT(*) FROM prompts) = (SELECT COUNT(*) FROM prompts_fts)
                AND NOT EXISTS (
                    SELECT id, title, description, content, tags_text FROM prompts
                    EXCEPT
                    SELECT id, title, description, content, tags_text FROM prompts_fts
                )
                AND NOT EXISTS (
                    SELECT id, title, description, content, tags_text FROM prompts_fts
                    EXCEPT
                    SELECT id, title, description, content, tags_text FROM prompts
                )
            "#,
            [],
            |row| row.get(0),
        )?;
        tx.commit()?;
        Ok(search_consistent)
    }

    /// Checkpoint WAL
    #[allow(dead_code)]
    pub fn checkpoint(&self) -> Result<()> {
        self.conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        Ok(())
    }

    /// Get metadata value
    pub fn get_meta(&self, key: &str) -> Result<String> {
        let value: String = self.conn.query_row(
            "SELECT value FROM registry_meta WHERE key = ?",
            rusqlite::params![key],
            |row| row.get(0),
        )?;
        Ok(value)
    }

    /// Set metadata value
    pub fn set_meta(&self, key: &str, value: &str) -> Result<()> {
        Self::set_meta_in(&self.conn, key, value)
    }

    fn set_meta_in(conn: &Connection, key: &str, value: &str) -> Result<()> {
        conn.execute(
            "INSERT OR REPLACE INTO registry_meta (key, value) VALUES (?, ?)",
            params![key, value],
        )?;
        Ok(())
    }
}

fn validate_snapshot_ids(prompts: &[Prompt]) -> Result<HashSet<&str>> {
    let mut ids = HashSet::with_capacity(prompts.len());
    for prompt in prompts {
        ensure!(!prompt.id.trim().is_empty(), "Snapshot contains an empty prompt ID");
        ensure!(
            ids.insert(prompt.id.as_str()),
            "Snapshot contains duplicate prompt ID: {}",
            prompt.id
        );
    }
    Ok(ids)
}

/// Every prompt reader uses the same ordered projection. Relational tags and
/// variables are filled by the caller after reading the complete prompt row.
fn prompt_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Prompt> {
    Ok(Prompt {
        id: row.get(0)?,
        title: row.get(1)?,
        content: row.get(2)?,
        description: row.get(3)?,
        category: row.get(4)?,
        tags: Vec::new(),
        variables: Vec::new(),
        featured: row.get::<_, i32>(5)? != 0,
        version: row.get(6)?,
        author: row.get(7)?,
        saved_at: row.get(8)?,
        is_local: row.get::<_, i32>(9)? != 0,
        metadata: serde_json::from_str::<PromptMetadata>(&row.get::<_, String>(10)?)
            .map_err(|error| rusqlite::Error::FromSqlConversionFailure(
                10, rusqlite::types::Type::Text, Box::new(error),
            ))?,
    })
}

fn var_type_to_str(vt: &VariableType) -> &'static str {
    match vt {
        VariableType::Text => "text",
        VariableType::Multiline => "multiline",
        VariableType::File => "file",
        VariableType::Path => "path",
        VariableType::Select => "select",
    }
}

fn str_to_var_type(s: &str) -> VariableType {
    match s {
        "multiline" => VariableType::Multiline,
        "file" => VariableType::File,
        "path" => VariableType::Path,
        "select" => VariableType::Select,
        _ => VariableType::Text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workflows_refresh_atomically_and_revalidate_legacy_snapshots() -> Result<()> {
        use crate::types::RegistryResponse;
        let url = crate::registry::DEFAULT_REGISTRY_URL;
        let mut db = Database::in_memory()?;
        db.ensure_catalog()?;
        assert_eq!(db.snapshot_catalog()?.2, crate::registry::bundled_workflows());
        db.conn.execute("DELETE FROM registry_meta WHERE key = 'registry_workflows'", [])?;
        assert_eq!(db.workflow_summaries()?.0, crate::registry::bundled_workflows());
        let workflow: Workflow = serde_json::from_value(serde_json::json!({
            "id": "review", "title": "Review", "description": "Two passes", "whenToUse": ["Review"],
            "steps": [
                {"id":"inspect","promptId":"check","note":"Gather notes"},
                {"id":"recheck","promptId":"check","note":"Verify fixes"}
            ]
        }))?;
        let snapshot = |text: &str, workflows| RegistryResponse::Snapshot {
            prompts: vec![Prompt::new("check", "Check", text)], bundles: vec![], workflows,
            etag: Some(text.into()),
        };
        db.apply_registry_response(url, &db.registry_state(url)?, snapshot("before", vec![workflow.clone()]), "v1")?;
        let state = db.registry_state(url)?;
        let mut broken = workflow.clone();
        broken.steps[1].prompt_id = "missing".into();
        let mut duplicate_steps = workflow.clone();
        duplicate_steps.steps[1].id = duplicate_steps.steps[0].id.clone();
        for invalid in [vec![broken], vec![duplicate_steps], vec![workflow.clone(), workflow.clone()]] {
            assert!(db.apply_registry_response(url, &state, snapshot("after", invalid), "v2").is_err());
            let (installed, prompts) = db.workflow_details("review")?.unwrap();
            assert_eq!(installed, workflow);
            assert_eq!(prompts["check"].content, "before");
            assert_eq!(db.registry_state(url)?, state);
        }
        db.conn.execute("DELETE FROM registry_meta WHERE key = 'registry_workflow_version'", [])?;
        // A validator from an earlier CLI cannot attest to a workflow snapshot.
        let legacy = db.registry_state(url)?;
        assert!(legacy.etag.is_none());
        assert!(db.workflow_summaries()?.0.is_empty());
        db.apply_registry_response(url, &legacy, snapshot("empty-workflows", vec![]), "v3")?;
        assert!(db.workflow_summaries()?.0.is_empty());
        assert!(db.registry_state(url)?.etag.is_some());
        db.replace_prompts(&crate::registry::bundled_prompts(), "backup")?;
        assert!(db.workflow_summaries()?.0.is_empty());
        let mut old_restore = Database::in_memory()?;
        old_restore.replace_prompts(&[], "old-backup")?;
        old_restore.conn.execute("DELETE FROM registry_meta WHERE key = 'registry_workflows'", [])?;
        assert!(old_restore.workflow_summaries()?.0.is_empty());
        Ok(())
    }

    #[test]
    fn bundle_refresh_preserves_published_order_and_rolls_back_invalid_members() -> Result<()> {
        use crate::registry::DEFAULT_REGISTRY_URL;
        use crate::types::{CatalogBundle, RegistryResponse};

        let mut db = Database::in_memory()?;
        let make_group = |id: &str, members: &[&str]| CatalogBundle {
            id: id.into(), title: id.to_uppercase(), description: None,
            prompt_ids: members.iter().map(|id| id.to_string()).collect(),
            workflow: None, when_to_use: Vec::new(),
        };
        let snapshot = |title: &str, bundles| RegistryResponse::Snapshot {
            prompts: vec![Prompt::new("one", title, "first body"), Prompt::new("two", "Second", "second body")],
            bundles, workflows: vec![], etag: Some(title.into()),
        };
        let url = DEFAULT_REGISTRY_URL;
        let state = db.registry_state(url)?;
        db.apply_registry_response(url, &state, snapshot("First", vec![
            make_group("z", &["two", "one", "two"]), make_group("a", &["one"]),
        ]), "initial")?;
        let state = db.registry_state(url)?;
        for invalid in [
            vec![make_group("bad", &["missing"])],
            vec![make_group("bad", &["one"]), make_group("bad", &["two"])],
        ] {
            assert!(db.apply_registry_response(url, &state, snapshot("Changed", invalid), "broken").is_err());
            let (groups, titles) = db.catalog_bundles()?;
            assert_eq!(groups.iter().map(|g| g.id.as_str()).collect::<Vec<_>>(), ["z", "a"]);
            assert_eq!(groups[0].prompt_ids, ["two", "one", "two"]);
            assert_eq!(titles["one"], "First");
            assert_eq!(db.registry_state(url)?, state);
        }
        db.apply_registry_response(url, &state, snapshot("Changed", vec![]), "empty-groups")?;
        assert!(db.catalog_bundles()?.0.is_empty());
        Ok(())
    }

    #[test]
    fn catalog_seed_is_complete_searchable_and_repeatable() -> Result<()> {
        let mut db = Database::in_memory()?;
        db.ensure_catalog()?;
        let count = crate::registry::bundled_prompts().len();
        assert_eq!(db.prompt_count()?, count);
        assert!(db.search("wizard", 10)?.iter().any(|(p, _)| p.id == "idea-wizard"));
        db.set_meta("data_version", "unchanged")?;
        db.ensure_catalog()?;
        assert_eq!(db.prompt_count()?, count);
        assert_eq!(db.get_meta("data_version")?, "unchanged");
        Ok(())
    }

    #[test]
    fn legacy_seed_upgrade_preserves_overrides_and_recovered_snapshots() -> Result<()> {
        let mut db = Database::in_memory()?;
        let mut demo = Prompt::new("debug", "Debug Helper", "old demo");
        demo.author = Some("JeffreysPrompts".into());
        db.upsert_prompt(&demo)?;
        let mut local = Prompt::new("idea-wizard", "My version", "personal notes");
        local.is_local = true;
        db.upsert_prompt(&local)?;
        db.ensure_catalog()?;
        assert_eq!(db.get_prompt("idea-wizard")?.unwrap().content, "personal notes");
        assert!(db.get_prompt("readme-reviser")?.is_some());
        assert!(db.get_prompt("debug")?.is_some());

        db.replace_prompts(&[demo], "restored")?;
        db.ensure_catalog()?;
        assert_eq!(db.prompt_count()?, 1);
        db.replace_prompts(&[], "empty")?;
        db.ensure_catalog()?;
        assert_eq!(db.prompt_count()?, 0);
        Ok(())
    }

    #[test]
    fn catalog_seed_does_not_extend_an_authoritative_registry() -> Result<()> {
        let mut db = Database::in_memory()?;
        let remote = Prompt::new("remote-only", "Remote only", "remote data");
        db.replace_registry_prompts(&[remote], "synced")?;
        db.ensure_catalog()?;
        assert_eq!(db.prompt_count()?, 1);
        assert!(db.get_prompt("idea-wizard")?.is_none());
        Ok(())
    }

    #[test]
    fn test_open_in_memory() -> Result<()> {
        let db = Database::in_memory()?;
        assert!(db.integrity_check()?);
        Ok(())
    }

    #[test]
    fn test_upsert_and_get_prompt() -> Result<()> {
        let db = Database::in_memory()?;

        let prompt = Prompt {
            id: "test-1".to_string(),
            title: "Test Prompt".to_string(),
            content: "Test content".to_string(),
            description: Some("A test prompt".to_string()),
            category: Some("testing".to_string()),
            tags: vec!["rust".to_string(), "test".to_string()],
            variables: vec![],
            featured: true,
            version: Some("1.0.0".to_string()),
            author: Some("Test Author".to_string()),
            metadata: PromptMetadata::default(),
            saved_at: None,
            is_local: false,
        };

        db.upsert_prompt(&prompt)?;

        let loaded = db.get_prompt("test-1")?.ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "expected prompt test-1 to exist after upsert",
            )
        })?;
        assert_eq!(loaded.id, "test-1");
        assert_eq!(loaded.title, "Test Prompt");
        assert_eq!(loaded.tags, vec!["rust", "test"]);
        assert!(loaded.featured);
        Ok(())
    }

    #[test]
    fn test_list_prompts_filtered() -> Result<()> {
        let db = Database::in_memory()?;

        let prompts = vec![
            Prompt {
                id: "p1".to_string(),
                title: "Prompt 1".to_string(),
                content: "Content 1".to_string(),
                description: None,
                category: Some("cat1".to_string()),
                tags: vec!["tag1".to_string()],
                variables: vec![],
                featured: true,
                version: None,
                author: None,
                metadata: PromptMetadata::default(),
                saved_at: None,
                is_local: false,
            },
            Prompt {
                id: "p2".to_string(),
                title: "Prompt 2".to_string(),
                content: "Content 2".to_string(),
                description: None,
                category: Some("cat2".to_string()),
                tags: vec!["tag1".to_string(), "tag2".to_string()],
                variables: vec![],
                featured: false,
                version: None,
                author: None,
                metadata: PromptMetadata::default(),
                saved_at: None,
                is_local: false,
            },
        ];

        for p in &prompts {
            db.upsert_prompt(p)?;
        }

        // Filter by category
        let cat1 = db.list_prompts_filtered(Some("cat1"), None, false)?;
        assert_eq!(cat1.len(), 1);
        assert_eq!(cat1[0].id, "p1");

        // Filter by tag
        let tag2 = db.list_prompts_filtered(None, Some("tag2"), false)?;
        assert_eq!(tag2.len(), 1);
        assert_eq!(tag2[0].id, "p2");

        // Filter featured
        let featured = db.list_prompts_filtered(None, None, true)?;
        assert_eq!(featured.len(), 1);
        assert_eq!(featured[0].id, "p1");
        Ok(())
    }

    #[test]
    fn test_category_and_tag_counts() -> Result<()> {
        let db = Database::in_memory()?;

        let prompts = vec![
            Prompt::new("p1", "P1", "C1"),
            Prompt::new("p2", "P2", "C2"),
        ];

        let mut p1 = prompts[0].clone();
        p1.category = Some("cat1".to_string());
        p1.tags = vec!["tag1".to_string(), "tag2".to_string()];

        let mut p2 = prompts[1].clone();
        p2.category = Some("cat1".to_string());
        p2.tags = vec!["tag1".to_string()];

        db.upsert_prompt(&p1)?;
        db.upsert_prompt(&p2)?;

        let cats = db.category_counts()?;
        assert_eq!(cats.len(), 1);
        assert_eq!(cats[0], ("cat1".to_string(), 2));

        let tags = db.tag_counts()?;
        assert_eq!(tags.len(), 2);
        // tag1 should have count 2, tag2 should have count 1
        assert!(tags.iter().any(|(t, c)| t == "tag1" && *c == 2));
        assert!(tags.iter().any(|(t, c)| t == "tag2" && *c == 1));
        Ok(())
    }

    fn template_prompt(id: &str, content: &str, tag: &str) -> Prompt {
        let mut prompt = Prompt::new(id, "Template prompt", content);
        prompt.tags = vec![tag.to_string()];
        prompt.variables = vec![PromptVariable {
            name: "SOURCE".to_string(),
            label: Some("Source file".to_string()),
            var_type: VariableType::File,
            required: true,
            description: Some("Source to review".to_string()),
            default: Some("src/main.rs".to_string()),
            options: Vec::new(),
        }];
        prompt
    }

    #[test]
    fn version_two_catalog_migrates_and_preserves_select_options() -> Result<()> {
        let conn = Connection::open_in_memory()?;
        // The version-two variable table predates select-option persistence.
        conn.execute_batch(
            "CREATE TABLE registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO registry_meta VALUES ('schema_version', '2');
             INSERT INTO registry_meta VALUES ('registry_http_version', 'old-snapshot');
             CREATE TABLE prompts (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                content TEXT NOT NULL,
                description TEXT,
                category TEXT,
                tags_text TEXT,
                featured INTEGER NOT NULL DEFAULT 0,
                version TEXT,
                author TEXT,
                saved_at TEXT,
                is_local INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
             );
             INSERT INTO prompts (id, title, content) VALUES ('legacy', 'Legacy', '{{NAME}}');
             CREATE TABLE prompt_variables (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                prompt_id TEXT NOT NULL,
                name TEXT NOT NULL,
                var_type TEXT NOT NULL DEFAULT 'text',
                required INTEGER NOT NULL DEFAULT 0,
                description TEXT,
                default_value TEXT,
                FOREIGN KEY (prompt_id) REFERENCES prompts(id) ON DELETE CASCADE
             );
             INSERT INTO prompt_variables (prompt_id, name, default_value)
             VALUES ('legacy', 'NAME', 'Existing value');"
        )?;
        let db = Database { conn, local_workflows: Vec::new() };
        db.init_schema()?;
        let variables = db.get_prompt_variables("legacy")?;
        assert_eq!(variables[0].default.as_deref(), Some("Existing value"));
        assert!(variables[0].options.is_empty());
        assert_eq!(db.get_meta("schema_version")?, SCHEMA_VERSION.to_string());
        assert_eq!(db.get_meta("registry_http_version")?, "old-snapshot");
        assert!(db.registry_state(crate::registry::DEFAULT_REGISTRY_URL)?.etag.is_none());
        let mut prompt = Prompt::new("select", "Select", "{{STYLE}}");
        prompt.variables = serde_json::from_value(serde_json::json!([
            { "name": "STYLE", "type": "select", "default": "brief", "options": ["brief", "detailed"] }
        ]))?;
        db.upsert_prompt(&prompt)?;
        assert_eq!(db.get_prompt("select")?.expect("stored prompt").variables, prompt.variables);
        // Reopening an already migrated store is safe and retains the choices.
        db.init_schema()?;
        assert_eq!(db.get_prompt("select")?.expect("stored prompt").variables, prompt.variables);
        Ok(())
    }

    #[test]
    fn authored_metadata_survives_every_catalog_projection_and_update() -> Result<()> {
        let mut db = Database::in_memory()?;
        let mut prompt: Prompt = serde_json::from_value(serde_json::json!({
            "id":"full-prompt", "title":"Full prompt", "description":"Review guide", "content":"metadataword {{STYLE}}",
            "category":"testing", "tags":["review"], "author":"Author", "version":"1.1.0",
            "twitter":"@author", "difficulty":"intermediate", "estimatedTokens":100,
            "created":"2026-01-01", "updatedAt":"2026-02-01",
            "whenToUse":["Before a release"], "tips":["Check results"], "examples":["Review this change"],
            "changelog":[{"version":"1.1.0","date":"2026-02-01","type":"improvement","summary":"Clearer steps"}],
            "variables":[{"name":"STYLE","label":"Review style","type":"select","required":true,
                "default":"brief","options":["brief","detailed"]}]
        }))?;
        db.upsert_prompt(&prompt)?;
        assert_eq!(db.get_prompt(&prompt.id)?.unwrap(), prompt);
        assert_eq!(db.list_prompts()?, vec![prompt.clone()]);
        assert_eq!(db.list_prompts_filtered(Some("testing"), Some("review"), false)?, vec![prompt.clone()]);
        assert_eq!(db.search("metadataword", 10)?[0].0, prompt);
        assert_eq!(db.backup_catalog()?.0, vec![prompt.clone()]);
        assert_eq!(db.snapshot_catalog()?.0, vec![prompt.clone()]);

        prompt.metadata.tips = vec!["New guidance".into()];
        prompt.variables[0].label = Some("Updated label".into());
        db.bulk_upsert_prompts(&[prompt.clone()])?;
        assert_eq!(db.get_prompt(&prompt.id)?.unwrap(), prompt);
        // Clearing authored fields must replace the previous metadata, too.
        prompt.metadata = PromptMetadata::default();
        prompt.variables[0].label = None;
        db.upsert_prompt(&prompt)?;
        assert_eq!(db.get_prompt(&prompt.id)?.unwrap(), prompt);
        Ok(())
    }

    #[test]
    fn metadata_migration_preserves_installed_definitions_and_requires_full_refresh() -> Result<()> {
        use crate::types::RegistryResponse;
        let url = crate::registry::DEFAULT_REGISTRY_URL;
        let mut db = Database::in_memory()?;
        let prompt: Prompt = serde_json::from_value(serde_json::json!({
            "id":"check", "title":"Check", "content":"Check the release carefully.",
            "whenToUse":["Before publishing"], "created":"2026-01-01",
            "variables":[{"name":"NAME","label":"Your name"}]
        }))?;
        let bundle = CatalogBundle {
            id:"release".into(), title:"Release".into(), description:None,
            prompt_ids:vec!["check".into()], workflow:Some("Read every result.".into()),
            when_to_use:vec!["Before release".into()],
        };
        let workflow: Workflow = serde_json::from_value(serde_json::json!({
            "id":"release", "title":"Release", "description":"Review",
            "whenToUse":["Before release"], "steps":[{"id":"check","promptId":"check","note":"Read the findings"}]
        }))?;
        let snapshot = || RegistryResponse::Snapshot {
            prompts:vec![prompt.clone()], bundles:vec![bundle.clone()], workflows:vec![workflow.clone()],
            etag:Some("metadata-etag".into()),
        };
        db.apply_registry_response(url, &db.registry_state(url)?, snapshot(), "original")?;
        // Recreate the actual version-three projection in an isolated database.
        db.conn.execute_batch(
            "ALTER TABLE prompts DROP COLUMN metadata_json;
             ALTER TABLE prompt_variables DROP COLUMN label;
             DELETE FROM registry_meta WHERE key='registry_prompt_metadata_version';
             UPDATE registry_meta SET value='3' WHERE key='schema_version';"
        )?;
        db.init_schema()?;
        assert_eq!(db.get_meta("schema_version")?, SCHEMA_VERSION.to_string());
        assert_eq!(db.get_meta("registry_http_version")?, "original");
        assert_eq!(db.get_prompt("check")?.unwrap().metadata, PromptMetadata::default());
        assert_eq!(db.get_prompt("check")?.unwrap().variables[0].label, None);
        let (_, bundles, workflows) = db.snapshot_catalog()?;
        assert_eq!(bundles, vec![bundle.clone()]);
        assert_eq!(workflows, vec![workflow.clone()]);
        let state = db.registry_state(url)?;
        assert!(state.etag.is_none());
        assert!(db.apply_registry_response(url, &state, RegistryResponse::NotModified, "revalidated").is_err());
        db.apply_registry_response(url, &state, snapshot(), "refreshed")?;
        assert_eq!(db.get_prompt("check")?.unwrap(), prompt);
        assert_eq!(db.registry_state(url)?.etag.as_deref(), Some("metadata-etag"));
        db.init_schema()?;
        assert_eq!(db.registry_state(url)?.etag.as_deref(), Some("metadata-etag"));
        Ok(())
    }

    #[test]
    fn older_binary_refresh_cannot_attach_stale_public_metadata_to_new_content() -> Result<()> {
        use crate::types::RegistryResponse;
        let url = crate::registry::DEFAULT_REGISTRY_URL;
        let mut db = Database::in_memory()?;
        let mut public = Prompt::new("public", "Public prompt", "Original instructions");
        public.category = Some("testing".into());
        public.metadata.when_to_use = vec!["Original guidance".into()];
        let mut saved = Prompt::new("saved", "Saved prompt", "Saved private instructions");
        saved.saved_at = Some("2026-01-01T12:00:00Z".into());
        saved.metadata.tips = vec!["Saved private tip".into()];
        let mut local = Prompt::new("local", "Local prompt", "Local private instructions");
        local.is_local = true;
        local.metadata.tips = vec!["Local private tip".into()];
        db.upsert_prompt(&saved)?;
        db.upsert_prompt(&local)?;
        let snapshot = |prompt: &Prompt| RegistryResponse::Snapshot {
            prompts: vec![prompt.clone()], bundles: vec![], workflows: vec![],
            etag: Some("current-etag".into()),
        };
        db.apply_registry_response(url, &db.registry_state(url)?, snapshot(&public), "first")?;
        assert_eq!(db.get_prompt("public")?.unwrap().metadata, public.metadata);

        // An older executable knows the v3 columns and snapshot markers, but
        // leaves the new metadata column and its stamp behind on conflict.
        db.conn.execute_batch(
            "UPDATE prompts SET content='legacyrefreshword new body' WHERE id='public';
             UPDATE prompts_fts SET content='legacyrefreshword new body' WHERE id='public';
             UPDATE registry_meta SET value='older-refresh' WHERE key IN (
                'data_version', 'registry_http_version', 'registry_bundle_version', 'registry_workflow_version'
             );
             UPDATE registry_meta SET value='old-binary-etag' WHERE key='registry_http_etag';"
        )?;
        db.init_schema()?;
        let state = db.registry_state(url)?;
        assert!(state.etag.is_none());
        assert_eq!(db.get_prompt("public")?.unwrap().content, "legacyrefreshword new body");
        assert_eq!(db.get_prompt("public")?.unwrap().metadata, PromptMetadata::default());
        assert_eq!(db.list_prompts()?.into_iter().find(|p| p.id == "public").unwrap().metadata, PromptMetadata::default());
        assert_eq!(db.list_prompts_filtered(Some("testing"), None, false)?[0].metadata, PromptMetadata::default());
        assert_eq!(db.search("legacyrefreshword", 10)?[0].0.metadata, PromptMetadata::default());
        assert_eq!(db.snapshot_catalog()?.0.into_iter().find(|p| p.id == "public").unwrap().metadata, PromptMetadata::default());
        assert_eq!(db.get_prompt("saved")?.unwrap(), saved);
        assert_eq!(db.get_prompt("local")?.unwrap(), local);
        assert!(db.apply_registry_response(url, &state, RegistryResponse::NotModified, "invalid-304").is_err());

        public.content = "Current body with matching guidance".into();
        public.metadata.when_to_use = vec!["Current guidance".into()];
        db.apply_registry_response(url, &state, snapshot(&public), "current")?;
        assert_eq!(db.get_meta("registry_prompt_metadata_version")?, "current");
        assert_eq!(db.registry_state(url)?.etag.as_deref(), Some("current-etag"));
        assert_eq!(db.get_prompt("public")?.unwrap(), public);
        assert_eq!(db.get_prompt("saved")?.unwrap(), saved);
        assert_eq!(db.get_prompt("local")?.unwrap(), local);

        // A missing stamp also requires enrichment. JSONL restoration owns
        // the supplied prompt metadata independently of any previous registry.
        db.conn.execute("DELETE FROM registry_meta WHERE key='registry_prompt_metadata_version'", [])?;
        assert!(db.registry_state(url)?.etag.is_none());
        assert_eq!(db.get_prompt("public")?.unwrap().metadata, PromptMetadata::default());
        // An old JSONL importer clears HTTP identity but cannot clear the
        // newer metadata stamp or column. Do not revive that stale guidance.
        db.set_meta("registry_prompt_metadata_version", "current")?;
        db.conn.execute_batch(
            "DELETE FROM registry_meta WHERE key='registry_http_version';
             UPDATE prompts SET content='Restored by an older binary' WHERE id='public';
             UPDATE prompts_fts SET content='Restored by an older binary' WHERE id='public';"
        )?;
        assert_eq!(db.get_prompt("public")?.unwrap().metadata, PromptMetadata::default());
        db.replace_prompts(&[public.clone()], "restored")?;
        assert_eq!(db.get_prompt("public")?.unwrap(), public);
        assert!(db.get_meta("registry_http_version").is_err());
        assert!(db.get_meta("registry_prompt_metadata_version").is_err());
        Ok(())
    }

    #[test]
    fn bulk_upsert_keeps_search_tags_and_variables_in_sync() -> Result<()> {
        let mut db = Database::in_memory()?;
        let original = template_prompt("template", "obsoleteword {{SOURCE}}", "oldtag");
        db.bulk_upsert_prompts(&[original])?;

        let updated = template_prompt("template", "replacementword {{SOURCE}}", "newtag");
        db.bulk_upsert_prompts(&[updated.clone()])?;

        let loaded = db.get_prompt("template")?.expect("updated prompt");
        assert_eq!(loaded.content, updated.content);
        assert_eq!(loaded.tags, updated.tags);
        assert_eq!(loaded.variables, updated.variables);
        assert_eq!(db.list_prompts()?[0].variables, updated.variables);
        assert_eq!(
            db.list_prompts_filtered(None, Some("newtag"), false)?[0].variables,
            updated.variables
        );
        assert!(db.search("obsoleteword", 10)?.is_empty());
        assert!(db.search("oldtag", 10)?.is_empty());
        let matches = db.search("newtag", 10)?;
        assert_eq!(matches.len(), 1);
        assert_eq!(matches[0].0.variables, updated.variables);
        let tags_text: String = db.conn.query_row(
            "SELECT tags_text FROM prompts WHERE id = 'template'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(tags_text, "newtag");
        Ok(())
    }

    #[test]
    fn failed_single_upsert_rolls_back_prompt_relations_and_version() -> Result<()> {
        let db = Database::in_memory()?;
        let original = template_prompt("existing", "originalword {{SOURCE}}", "originaltag");
        db.upsert_prompt(&original)?;
        db.set_meta("data_version", "before-failure")?;

        let mut invalid = template_prompt("existing", "changedword", "duplicate");
        invalid.tags.push("duplicate".to_string());
        assert!(db.upsert_prompt(&invalid).is_err());

        let loaded = db.get_prompt("existing")?.expect("original prompt");
        assert_eq!(loaded.content, original.content);
        assert_eq!(loaded.tags, original.tags);
        assert_eq!(loaded.variables, original.variables);
        assert_eq!(db.search("originalword", 10)?.len(), 1);
        assert!(db.search("changedword", 10)?.is_empty());
        assert_eq!(db.get_meta("data_version")?, "before-failure");
        Ok(())
    }

    #[test]
    fn failed_bulk_upsert_rolls_back_earlier_prompts_and_search() -> Result<()> {
        let mut db = Database::in_memory()?;
        let original = template_prompt("existing", "originalword", "originaltag");
        db.upsert_prompt(&original)?;
        db.set_meta("data_version", "before-batch")?;

        let changed = template_prompt("existing", "changedword", "changedtag");
        let mut invalid = template_prompt("new", "newword", "duplicate");
        invalid.tags.push("duplicate".to_string());
        assert!(db.bulk_upsert_prompts(&[changed, invalid]).is_err());

        assert_eq!(db.prompt_count()?, 1);
        assert!(db.get_prompt("new")?.is_none());
        assert_eq!(db.get_prompt("existing")?.expect("original").content, original.content);
        assert_eq!(db.search("originalword", 10)?.len(), 1);
        assert!(db.search("changedword", 10)?.is_empty());
        assert_eq!(db.get_meta("data_version")?, "before-batch");
        Ok(())
    }

    #[test]
    fn registry_snapshot_removes_retired_prompts_but_preserves_overrides_and_bundles() -> Result<()> {
        let mut db = Database::in_memory()?;
        let keep = template_prompt("keep", "originalword", "originaltag");
        let retired = template_prompt("retired", "retiredword", "retiredtag");
        let mut local = template_prompt("local", "localword", "localtag");
        local.is_local = true;
        let mut saved = template_prompt("saved", "savedword", "savedtag");
        saved.saved_at = Some("2026-01-01T00:00:00Z".to_string());
        let mut local_only = local.clone();
        local_only.id = "local-only".to_string();
        let mut saved_only = saved.clone();
        saved_only.id = "saved-only".to_string();
        db.bulk_upsert_prompts(&[keep, retired, local, saved, local_only, saved_only])?;
        db.conn.execute(
            "INSERT INTO bundles (id, title) VALUES ('bundle', 'Bundle')",
            [],
        )?;
        db.conn.execute(
            "INSERT INTO bundle_prompts (bundle_id, prompt_id) VALUES ('bundle', 'keep'), ('bundle', 'retired')",
            [],
        )?;

        let updated = template_prompt("keep", "updatedword {{SOURCE}}", "updatedtag");
        let fresh = template_prompt("new", "newword", "newtag");
        let remote_local = Prompt::new("local", "Remote", "clobberedword");
        let remote_saved = Prompt::new("saved", "Remote", "clobberedword");
        db.replace_registry_prompts(
            &[updated.clone(), fresh, remote_local, remote_saved],
            "2026-02-01T00:00:00Z",
        )?;

        assert_eq!(db.prompt_count()?, 6);
        assert!(db.get_prompt("retired")?.is_none());
        assert!(db.search("retiredword", 10)?.is_empty());
        assert!(db.search("originalword", 10)?.is_empty());
        assert_eq!(db.get_prompt("keep")?.expect("kept").variables, updated.variables);
        assert_eq!(db.get_prompt("local")?.expect("local").content, "localword");
        assert_eq!(db.get_prompt("saved")?.expect("saved").content, "savedword");
        assert!(db.get_prompt("local-only")?.is_some());
        assert!(db.get_prompt("saved-only")?.is_some());
        assert!(db.search("clobberedword", 10)?.is_empty());
        let membership: String = db.conn.query_row(
            "SELECT prompt_id FROM bundle_prompts WHERE bundle_id = 'bundle'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(membership, "keep");
        assert_eq!(db.get_meta("last_sync")?, "2026-02-01T00:00:00Z");
        assert_eq!(db.get_meta("data_version")?, "2026-02-01T00:00:00Z");
        Ok(())
    }

    #[test]
    fn invalid_registry_snapshots_leave_data_and_markers_unchanged() -> Result<()> {
        let mut db = Database::in_memory()?;
        db.upsert_prompt(&template_prompt("existing", "originalword", "originaltag"))?;
        db.set_meta("last_sync", "previous-sync")?;
        db.set_meta("data_version", "previous-version")?;

        let valid = Prompt::new("new", "New", "newword");
        let blank = Prompt::new(" ", "Blank", "content");
        let mut invalid_tags = valid.clone();
        invalid_tags.id = "invalid".to_string();
        invalid_tags.tags = vec!["duplicate".to_string(), "duplicate".to_string()];
        let mut invalid_source = valid.clone();
        invalid_source.is_local = true;
        let cases = [
            vec![valid.clone(), valid.clone()],
            vec![blank],
            vec![invalid_source],
            vec![valid.clone(), template_prompt("another", "anotherword", "tag"), invalid_tags],
        ];

        for prompts in cases {
            assert!(db.replace_registry_prompts(&prompts, "failed-sync").is_err());
            assert_eq!(db.prompt_count()?, 1);
            assert_eq!(db.search("originalword", 10)?.len(), 1);
            assert!(db.search("newword", 10)?.is_empty());
            assert_eq!(db.get_meta("last_sync")?, "previous-sync");
            assert_eq!(db.get_meta("data_version")?, "previous-version");
        }
        Ok(())
    }

    #[test]
    fn successful_prompt_mutations_advance_data_version() -> Result<()> {
        let mut db = Database::in_memory()?;
        db.set_meta("data_version", "before-single")?;
        db.upsert_prompt(&Prompt::new("one", "One", "oneword"))?;
        assert_ne!(db.get_meta("data_version")?, "before-single");

        db.set_meta("data_version", "before-bulk")?;
        db.bulk_upsert_prompts(&[Prompt::new("two", "Two", "twoword")])?;
        assert_ne!(db.get_meta("data_version")?, "before-bulk");
        Ok(())
    }


    #[test]
    fn integrity_check_detects_missing_stale_duplicate_and_orphaned_search_rows() -> Result<()> {
        let db = Database::in_memory()?;
        let prompt = template_prompt("existing", "originalword", "originaltag");
        db.upsert_prompt(&prompt)?;
        assert!(db.integrity_check()?);

        db.conn.execute("DELETE FROM prompts_fts WHERE id = 'existing'", [])?;
        assert!(!db.integrity_check()?);
        db.upsert_prompt(&prompt)?;

        db.conn.execute("UPDATE prompts_fts SET content = 'staleword' WHERE id = 'existing'", [])?;
        assert!(!db.integrity_check()?);
        db.upsert_prompt(&prompt)?;

        db.conn.execute(
            "INSERT INTO prompts_fts (id, title, description, content, tags_text) SELECT id, title, description, content, tags_text FROM prompts",
            [],
        )?;
        assert!(!db.integrity_check()?);
        db.upsert_prompt(&prompt)?;

        db.conn.execute(
            "INSERT INTO prompts_fts (id, title, content) VALUES ('orphan', 'Orphan', 'orphanword')",
            [],
        )?;
        assert!(!db.integrity_check()?);
        Ok(())
    }

    #[test]
    fn integrity_check_detects_broken_foreign_keys() -> Result<()> {
        let db = Database::in_memory()?;
        db.conn.pragma_update(None, "foreign_keys", "OFF")?;
        db.conn.execute(
            "INSERT INTO prompt_tags (prompt_id, tag) VALUES ('missing', 'orphan')",
            [],
        )?;
        db.conn.pragma_update(None, "foreign_keys", "ON")?;
        assert!(!db.integrity_check()?);
        Ok(())
    }

    #[test]
    fn bundle_instructions_are_versioned_and_keep_required_membership() -> Result<()> {
        let mut db = Database::in_memory()?;
        let url = crate::registry::DEFAULT_REGISTRY_URL;
        let bundle = CatalogBundle {
            id: "release".into(), title: "Release".into(), description: Some("Two checks".into()),
            prompt_ids: vec!["first".into(), "second".into()],
            workflow: Some("Run the checks in order.".into()),
            when_to_use: vec!["Before release".into()],
        };
        let expected = db.registry_state(url)?;
        db.apply_registry_response(url, &expected, crate::types::RegistryResponse::Snapshot {
            prompts: vec![Prompt::new("first", "First", "First body"), Prompt::new("second", "Second", "Second body")],
            bundles: vec![bundle.clone()], workflows: Vec::new(), etag: Some("etag-one".into()),
        }, "version-one")?;
        assert_eq!(db.catalog_bundles()?.0, vec![bundle.clone()]);
        assert_eq!(db.registry_state(url)?.etag.as_deref(), Some("etag-one"));

        // Legacy readers can still use normalized rows, but a full refresh is
        // required before a cache lacking authored instructions can revalidate.
        db.conn.execute("DELETE FROM registry_meta WHERE key='registry_bundle_version'", [])?;
        assert!(db.registry_state(url)?.etag.is_none());
        assert!(db.catalog_bundles()?.0[0].workflow.is_none());
        db.set_meta("registry_bundle_version", "version-one")?;
        db.set_meta("registry_http_version", "older-binary-refresh")?;
        assert!(db.catalog_bundles()?.0[0].workflow.is_none());
        db.set_meta("registry_http_version", "version-one")?;
        assert_eq!(db.catalog_bundles()?.0, vec![bundle.clone()]);
        db.conn.execute("DELETE FROM registry_meta WHERE key='registry_bundle_definitions'", [])?;
        assert!(db.registry_state(url)?.etag.is_none());
        db.set_meta("registry_bundle_definitions", &serde_json::to_string(&vec![bundle.clone()])?)?;

        // Cascading row removal must not silently turn a two-prompt bundle
        // into a complete one-prompt document.
        db.conn.execute("DELETE FROM prompts WHERE id='first'", [])?;
        let (prompts, bundles, _) = db.snapshot_catalog()?;
        assert!(!prompts.iter().any(|prompt| prompt.id == "first"));
        assert_eq!(bundles, vec![bundle]);
        assert!(db.backup_catalog().is_err());

        db.replace_prompts(&[Prompt::new("restored", "Restored", "Personal backup")], "restored")?;
        assert!(!db.catalog_bundles()?.0.iter().any(|bundle| bundle.id == "release"));
        Ok(())
    }

    #[test]
    fn authoritative_empty_registry_withdraws_public_rows_and_preserves_personal_prompts() -> Result<()> {
        let mut db = Database::in_memory()?;
        db.ensure_catalog()?;
        let mut local = Prompt::new("private-local", "Local", "privateword");
        local.is_local = true;
        let mut saved = Prompt::new("private-saved", "Saved", "savedword");
        saved.saved_at = Some("2026-01-01".into());
        db.bulk_upsert_prompts(&[local.clone(), saved.clone()])?;
        let url = crate::registry::DEFAULT_REGISTRY_URL;
        let expected = db.registry_state(url)?;
        let count = db.apply_registry_response(url, &expected, crate::types::RegistryResponse::Snapshot {
            prompts: Vec::new(), bundles: Vec::new(), workflows: Vec::new(),
            etag: Some("empty-catalog".into()),
        }, "withdrawn")?;
        assert_eq!(count, 2);
        assert_eq!(db.get_prompt("private-local")?, Some(local));
        assert_eq!(db.get_prompt("private-saved")?, Some(saved));
        assert!(db.get_prompt("idea-wizard")?.is_none());
        assert!(db.catalog_bundles()?.0.is_empty());
        assert!(db.workflow_summaries()?.0.is_empty());
        assert!(db.search("brainstorm", 10)?.is_empty());
        assert_eq!(db.search("privateword", 10)?.len(), 1);
        db.ensure_catalog()?;
        assert_eq!(db.list_prompts()?.len(), 2);
        let installed = db.registry_state(url)?;
        assert_eq!(installed.etag.as_deref(), Some("empty-catalog"));
        db.apply_registry_response(url, &installed, crate::types::RegistryResponse::NotModified, "revalidated")?;
        assert_eq!(db.get_meta("data_version")?, "withdrawn");
        assert_eq!(db.list_prompts()?.len(), 2);
        assert!(db.snapshot_catalog()?.1.is_empty());
        Ok(())
    }

}
