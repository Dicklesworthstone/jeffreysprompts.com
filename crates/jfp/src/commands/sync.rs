//! Complete, account-isolated native snapshots for explicit offline reads.
//!
//! A writer holds the account's SQLite transaction before downloading any
//! library pages. Readers see the previous complete snapshot until the new
//! records and their scope certificate commit together.

use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use serde::Serialize;

use super::auth::{self, Access, Failure, Result};
use super::library::{self, Record, Records, Source};
use crate::types::VariableType;

const SCHEMA_VERSION: i64 = 1;
const MAX_SNAPSHOT_BYTES: usize = 128 * 1024 * 1024;
const MAX_DATABASE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_RECORDS: usize = 200_000;
const STORAGE: Failure = Failure(
    "cache_error",
    "Could not read or write the private native library cache.",
);
const UNAVAILABLE: Failure = Failure(
    "offline_scope_unavailable",
    "No complete native snapshot is available for this account and API. Run jfp sync --force while online.",
);
const TOO_LARGE: Failure = Failure(
    "library_too_large",
    "The account library exceeds the supported snapshot size.",
);

struct Snapshot {
    records: Vec<Record>,
    synced_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Summary {
    synced: bool,
    last_sync: Option<String>,
    prompt_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    added: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    changed: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    removed: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hint: Option<&'static str>,
}

fn cache_path(key: &str) -> Result<PathBuf> {
    Ok(crate::config::config_dir()
        .ok_or(STORAGE)?
        .join("library")
        .join("native")
        .join(format!("{key}.sqlite3")))
}

fn private_directory(path: &Path) -> Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).map_err(|_| STORAGE)?;
    let metadata = fs::symlink_metadata(path).map_err(|_| STORAGE)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(STORAGE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|_| STORAGE)?;
    }
    Ok(())
}

fn database_error(error: rusqlite::Error) -> Failure {
    match error.sqlite_error_code() {
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => Failure(
            "sync_busy",
            "Another sync is updating this account's native snapshot. Retry shortly.",
        ),
        _ => STORAGE,
    }
}

fn snapshot_read_error(error: rusqlite::Error) -> Failure {
    if error.sqlite_error_code().is_some() {
        // A broken database/schema is different from an invalid snapshot row:
        // --force must never recreate or replace a structurally unreadable DB.
        database_error(error)
    } else {
        UNAVAILABLE
    }
}

fn open_writer(path: &Path) -> Result<Connection> {
    private_directory(path.parent().ok_or(STORAGE)?)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(_) => (),
        Err(error) if error.kind() == ErrorKind::AlreadyExists => (),
        Err(_) => return Err(STORAGE),
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| STORAGE)?;
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > MAX_DATABASE_BYTES
    {
        return Err(STORAGE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|_| STORAGE)?;
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(database_error)?;
    db.busy_timeout(Duration::from_secs(2))
        .map_err(database_error)?;
    // Keep the rollback journal: read-only status does not need a WAL sidecar.
    db.execute_batch(
        "PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;",
    )
    .map_err(database_error)?;
    let page_size: u64 = db
        .query_row("PRAGMA page_size", [], |row| row.get(0))
        .map_err(database_error)?;
    if page_size == 0 {
        return Err(STORAGE);
    }
    db.pragma_update(None, "max_page_count", MAX_DATABASE_BYTES / page_size)
        .map_err(database_error)?;
    Ok(db)
}

fn create_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS account_snapshot (
            singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
            schema_version INTEGER NOT NULL,
            account_key TEXT NOT NULL,
            synced_at TEXT NOT NULL,
            mine_complete INTEGER NOT NULL,
            saved_complete INTEGER NOT NULL,
            pack_complete INTEGER NOT NULL,
            prompt_count INTEGER NOT NULL,
            records BLOB NOT NULL
        );",
    )
    .map_err(database_error)
}

fn validate_records(records: &[Record]) -> Result<()> {
    if records.len() > MAX_RECORDS {
        return Err(UNAVAILABLE);
    }
    let mut ids = HashSet::new();
    for record in records {
        let prompt = &record.prompt;
        let mut variables = HashSet::new();
        if prompt.id.len() > 200
            || !prompt
                .id
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
            || !prompt
                .id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
            || library::canonical_id(&prompt.id) != prompt.id
            || !ids.insert(&prompt.id)
            || prompt.title.trim().is_empty()
            || prompt.content.trim().is_empty()
            || prompt.is_local
            || record.sources.is_empty()
            || record.sources.iter().collect::<HashSet<_>>().len() != record.sources.len()
            || (record.public && record.sources != [Source::Saved])
            || (record.bookmark.is_some() && !record.sources.contains(&Source::Saved))
            || prompt.variables.iter().any(|variable| {
                !super::render::valid_variable_name(&variable.name)
                    || !variables.insert(&variable.name)
                    || (!record.public
                        && variable.var_type == VariableType::File
                        && variable.default.is_some())
                    || (variable.var_type == VariableType::Select
                        && !variable.options.is_empty()
                        && variable.default.as_ref().is_some_and(|value| {
                            !value.is_empty() && !variable.options.contains(value)
                        }))
            })
        {
            return Err(UNAVAILABLE);
        }
        if let Some(bookmark) = &record.bookmark {
            let fields = bookmark.as_object().ok_or(UNAVAILABLE)?;
            if fields.get("tags").is_some_and(|tags| {
                !tags.as_array().is_some_and(|tags| {
                    tags.len() <= 10 && tags.iter().all(serde_json::Value::is_string)
                })
            }) || fields.get("personalRating").is_some_and(|rating| {
                !rating.is_null()
                    && !rating.as_f64().is_some_and(|rating| {
                        (0.0..=5.0).contains(&rating) && (rating * 2.0).fract() == 0.0
                    })
            }) {
                return Err(UNAVAILABLE);
            }
        }
    }
    Ok(())
}

fn read_snapshot(db: &Connection, key: &str) -> Result<Option<Snapshot>> {
    let exists: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_snapshot')",
        [], |row| row.get(0),
    ).map_err(snapshot_read_error)?;
    if !exists {
        return Ok(None);
    }
    let header = db
        .query_row(
            "SELECT schema_version,
                CASE WHEN length(account_key)<=64 THEN account_key END,
                CASE WHEN length(synced_at)<=64 THEN synced_at END,
                mine_complete, saved_complete,
                pack_complete, prompt_count, length(records), typeof(records)
         FROM account_snapshot WHERE singleton=1",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, String>(8)?,
                ))
            },
        )
        .optional()
        .map_err(snapshot_read_error)?;
    let Some((version, account, synced_at, mine, saved, pack, count, bytes, storage_type)) = header
    else {
        return Ok(None);
    };
    if version != SCHEMA_VERSION
        || account != key
        || mine != 1
        || saved != 1
        || pack != 1
        || DateTime::parse_from_rfc3339(&synced_at).is_err()
        || !(0..=MAX_RECORDS as i64).contains(&count)
        || !(2..=MAX_SNAPSHOT_BYTES as i64).contains(&bytes)
        || storage_type != "blob"
    {
        return Err(UNAVAILABLE);
    }
    // Both selects use the caller's transaction, so a writer cannot exchange
    // the bounded blob after its length and scope checks.
    let bytes: Vec<u8> = db
        .query_row(
            "SELECT records FROM account_snapshot WHERE singleton=1",
            [],
            |row| row.get(0),
        )
        .map_err(snapshot_read_error)?;
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(UNAVAILABLE);
    }
    let mut decoder = serde_json::Deserializer::from_slice(&bytes);
    let records = serde::Deserializer::deserialize_seq(&mut decoder, RecordArray(count as usize))
        .map_err(|_| UNAVAILABLE)?;
    decoder.end().map_err(|_| UNAVAILABLE)?;
    validate_records(&records)?;
    Ok(Some(Snapshot { records, synced_at }))
}

struct RecordArray(usize);

impl<'de> serde::de::Visitor<'de> for RecordArray {
    type Value = Vec<Record>;

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("the snapshot's declared number of complete prompt records")
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(
        self,
        mut sequence: A,
    ) -> std::result::Result<Self::Value, A::Error> {
        let mut records = Vec::with_capacity(self.0.min(1024));
        for _ in 0..self.0 {
            let row: serde_json::Value = sequence.next_element()?.ok_or_else(|| {
                serde::de::Error::custom("Snapshot record count does not match its certificate")
            })?;
            // Native snapshots always serialize the complete variable schema.
            // Check before Prompt's backward-compatible defaults can turn a
            // damaged required/select/file input into an optional text input.
            let variables = row
                .get("prompt")
                .and_then(|prompt| prompt.get("variables"))
                .and_then(serde_json::Value::as_array)
                .ok_or_else(|| serde::de::Error::custom("Snapshot omits variable definitions"))?;
            if variables.iter().any(|variable| {
                variable
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .is_none()
                    || variable
                        .get("type")
                        .and_then(serde_json::Value::as_str)
                        .is_none()
                    || variable
                        .get("required")
                        .and_then(serde_json::Value::as_bool)
                        .is_none()
            }) {
                return Err(serde::de::Error::custom(
                    "Snapshot omits variable constraints",
                ));
            }
            records.push(serde_json::from_value(row).map_err(serde::de::Error::custom)?);
        }
        // Reject surplus rows without allocating/deserializing their bodies.
        if sequence.next_element::<serde::de::IgnoredAny>()?.is_some() {
            return Err(serde::de::Error::custom(
                "Snapshot contains undeclared records",
            ));
        }
        Ok(records)
    }
}

fn read_path(path: &Path, key: &str) -> Result<Option<Snapshot>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(UNAVAILABLE),
    };
    if !metadata.is_file()
        || metadata.file_type().is_symlink()
        || metadata.len() > MAX_DATABASE_BYTES
    {
        return Err(UNAVAILABLE);
    }
    let parent =
        fs::symlink_metadata(path.parent().ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
    if !parent.is_dir() || parent.file_type().is_symlink() {
        return Err(UNAVAILABLE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 || parent.permissions().mode() & 0o077 != 0 {
            return Err(UNAVAILABLE);
        }
    }
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| UNAVAILABLE)?;
    db.busy_timeout(Duration::from_secs(2))
        .map_err(|_| UNAVAILABLE)?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;")
        .map_err(|_| UNAVAILABLE)?;
    let tx = db.transaction().map_err(|_| UNAVAILABLE)?;
    read_snapshot(&tx, key).map_err(|_| UNAVAILABLE)
}

/// Read this account's complete native snapshot without HTTP, session refresh,
/// local overlays, or any interaction with the public catalog.
pub(super) fn load() -> Result<Records> {
    let access = Access::offline()?;
    let base = library::base_url()?;
    let key = access.cache_key(&base);
    let snapshot = read_path(&cache_path(&key)?, &key)?.ok_or(UNAVAILABLE)?;
    access.check()?;
    Ok(Records {
        records: snapshot.records,
        access,
        base,
        last_sync: Some(snapshot.synced_at),
    })
}

fn status() -> Result<Summary> {
    let access = match Access::offline() {
        Ok(access) => access,
        Err(Failure("not_authenticated", _)) => {
            return Ok(Summary {
                synced: false,
                last_sync: None,
                prompt_count: 0,
                added: None,
                changed: None,
                removed: None,
                hint: Some("Run jfp login, then jfp sync to save an offline library."),
            });
        }
        Err(error) => return Err(error),
    };
    let base = library::base_url()?;
    let key = access.cache_key(&base);
    let snapshot = read_path(&cache_path(&key)?, &key)?;
    access.check()?;
    Ok(Summary {
        synced: snapshot.is_some(),
        prompt_count: snapshot
            .as_ref()
            .map_or(0, |snapshot| snapshot.records.len()),
        last_sync: snapshot.map(|snapshot| snapshot.synced_at),
        added: None,
        changed: None,
        removed: None,
        hint: None,
    })
}

fn changes(previous: &[Record], incoming: &[Record]) -> (usize, usize, usize) {
    let previous: HashMap<_, _> = previous
        .iter()
        .map(|record| (&record.prompt.id, record))
        .collect();
    let incoming_ids: HashSet<_> = incoming.iter().map(|record| &record.prompt.id).collect();
    let mut added = 0;
    let mut changed = 0;
    for record in incoming {
        match previous.get(&record.prompt.id) {
            None => added += 1,
            Some(old) if **old != *record => changed += 1,
            _ => (),
        }
    }
    let removed = previous
        .keys()
        .filter(|id| !incoming_ids.contains(*id))
        .count();
    (added, changed, removed)
}

fn publish(db: &Connection, key: &str, records: &[Record], synced_at: &str) -> Result<()> {
    validate_records(records)?;
    let bytes = serde_json::to_vec(records).map_err(|_| STORAGE)?;
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(TOO_LARGE);
    }
    db.execute(
        "INSERT INTO account_snapshot (singleton, schema_version, account_key, synced_at,
            mine_complete, saved_complete, pack_complete, prompt_count, records)
         VALUES (1, ?1, ?2, ?3, 1, 1, 1, ?4, ?5)
         ON CONFLICT(singleton) DO UPDATE SET schema_version=excluded.schema_version,
            account_key=excluded.account_key, synced_at=excluded.synced_at,
            mine_complete=1, saved_complete=1, pack_complete=1,
            prompt_count=excluded.prompt_count, records=excluded.records",
        params![SCHEMA_VERSION, key, synced_at, records.len() as i64, bytes],
    )
    .map_err(database_error)?;
    Ok(())
}

fn synchronize(force: bool) -> Result<Summary> {
    let reader = library::Reader::new()?;
    let key = reader.access().cache_key(reader.base());
    let mut db = open_writer(&cache_path(&key)?)?;
    // An older download must never wait for a newer sync and overwrite it.
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)?;
    reader.check()?;
    create_schema(&tx)?;
    let (previous, comparable) = match read_snapshot(&tx, &key) {
        Ok(snapshot) => (snapshot, true),
        // --force repairs an invalid row, but only after the entire incoming
        // library passes validation. The old row remains inside this
        // transaction until the final session check permits publication.
        Err(Failure("offline_scope_unavailable", _)) if force => (None, false),
        Err(error) => return Err(error),
    };
    let incoming = library::records_with_reader(reader, true, true, true)?;
    let (added, changed, removed) = changes(
        previous
            .as_ref()
            .map_or(&[], |snapshot| snapshot.records.as_slice()),
        &incoming.records,
    );
    let synced_at = Utc::now().to_rfc3339();
    if force || previous.is_none() || added + changed + removed > 0 {
        publish(&tx, &key, &incoming.records, &synced_at)?;
    } else {
        // All scopes were still downloaded. --force also rewrites identical
        // body bytes; otherwise only the successful sync timestamp changes.
        tx.execute(
            "UPDATE account_snapshot SET synced_at=?1 WHERE singleton=1",
            [&synced_at],
        )
        .map_err(database_error)?;
    }
    incoming.check()?;
    tx.commit().map_err(database_error)?;
    Ok(Summary {
        synced: true,
        last_sync: Some(synced_at),
        prompt_count: incoming.records.len(),
        added: comparable.then_some(added),
        changed: comparable.then_some(changed),
        removed: comparable.then_some(removed),
        hint: None,
    })
}

pub fn run(show_status: bool, force: bool, use_json: bool) -> ExitCode {
    auth::finish(
        (|| {
            let output = if show_status {
                status()?
            } else {
                synchronize(force)?
            };
            if use_json {
                println!("{}", serde_json::json!(output));
            } else if let Some(last_sync) = &output.last_sync {
                println!(
                    "{} account prompts synced at {last_sync}.",
                    output.prompt_count
                );
                if let (Some(added), Some(changed), Some(removed)) =
                    (output.added, output.changed, output.removed)
                {
                    println!("Added: {added}; changed: {changed}; removed: {removed}.");
                }
            } else {
                println!(
                    "{}",
                    output.hint.unwrap_or(
                        "No native snapshot for this account and API. Run jfp sync while online."
                    )
                );
            }
            Ok(())
        })(),
        use_json,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Prompt;

    fn record(id: &str, content: &str) -> Record {
        Record {
            prompt: Prompt::new(id, "Private prompt", content),
            sources: vec![Source::Mine],
            public: false,
            bookmark: None,
        }
    }

    fn assert_ok<T>(result: Result<T>) -> T {
        match result {
            Ok(value) => value,
            Err(Failure(code, message)) => panic!("{code}: {message}"),
        }
    }

    #[test]
    fn readers_keep_the_previous_complete_snapshot_during_and_after_a_rolled_back_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("native/account.sqlite3");
        let mut db = assert_ok(open_writer(&path));
        let original = vec![record("old", "Original private content")];
        {
            let tx = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            assert_ok(create_schema(&tx));
            assert_ok(publish(&tx, "account", &original, "2026-12-01T00:00:00Z"));
            tx.commit().unwrap();
        }
        {
            let tx = db
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .unwrap();
            assert_ok(publish(
                &tx,
                "account",
                &[record("new", "Replacement content")],
                "2026-12-02T00:00:00Z",
            ));
            let visible = assert_ok(read_path(&path, "account")).unwrap();
            assert!(visible.records == original);
            // Failed downloads and final session checks drop the transaction.
        }
        let snapshot = assert_ok(read_path(&path, "account")).unwrap();
        assert!(snapshot.records == original);
        assert_eq!(snapshot.synced_at, "2026-12-01T00:00:00Z");
    }

    #[test]
    fn incomplete_or_misattributed_snapshots_are_not_an_empty_library() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("native/account.sqlite3");
        let mut db = assert_ok(open_writer(&path));
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        assert_ok(create_schema(&tx));
        assert_ok(publish(&tx, "account", &[], "2026-12-01T00:00:00Z"));
        tx.commit().unwrap();
        assert!(
            assert_ok(read_path(&path, "account"))
                .unwrap()
                .records
                .is_empty()
        );
        assert!(matches!(
            read_path(&path, "other-account"),
            Err(Failure("offline_scope_unavailable", _))
        ));
        db.execute("UPDATE account_snapshot SET pack_complete=0", [])
            .unwrap();
        assert!(matches!(
            read_path(&path, "account"),
            Err(Failure("offline_scope_unavailable", _))
        ));
        db.execute(
            "UPDATE account_snapshot SET pack_complete=1, prompt_count=1",
            [],
        )
        .unwrap();
        assert!(matches!(
            read_path(&path, "account"),
            Err(Failure("offline_scope_unavailable", _))
        ));
        db.execute(
            "UPDATE account_snapshot SET prompt_count=0, records=?1",
            [b"not-json".as_slice()],
        )
        .unwrap();
        assert!(matches!(
            read_path(&path, "account"),
            Err(Failure("offline_scope_unavailable", _))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn snapshot_paths_are_private_and_read_bounds_precede_sqlite_open() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("native/account.sqlite3");
        assert!(assert_ok(read_path(&path, "account")).is_none());
        assert!(!path.parent().unwrap().exists());
        let db = assert_ok(open_writer(&path));
        assert_eq!(
            fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let link = path.parent().unwrap().join("other.sqlite3");
        symlink(&path, &link).unwrap();
        assert!(matches!(
            read_path(&link, "account"),
            Err(Failure("offline_scope_unavailable", _))
        ));
        drop(db);
        // A sparse fixture checks the disk-size bound without allocating a
        // large payload or letting SQLite interpret an oversized database.
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(MAX_DATABASE_BYTES + 1)
            .unwrap();
        assert!(matches!(
            read_path(&path, "account"),
            Err(Failure("offline_scope_unavailable", _))
        ));
    }
}
