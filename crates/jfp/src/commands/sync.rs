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
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::auth::{self, Access, Failure, Result};
use super::library::{self, Record, Records, Source};
use crate::types::{Prompt, VariableType};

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

pub(super) struct PackPrompt {
    pub prompt: Prompt,
    pub declared_fields: Vec<&'static str>,
}

pub(super) enum PackChange {
    Cache {
        version: Option<String>,
        prompts: Vec<PackPrompt>,
    },
    Remove,
}

pub(super) struct PackCacheInfo {
    pub version: Option<String>,
    pub cached_at: String,
    pub healthy: bool,
}

pub(super) struct PackCacheOutcome {
    pub version: Option<String>,
    pub previous_version: Option<String>,
    pub error: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PackMember {
    id: String,
    hash: String,
}

struct CachedPack {
    version: Option<String>,
    cached_at: String,
    members: Vec<PackMember>,
}

const MAX_PACK_MEMBERS_BYTES: usize = 8 * 1024 * 1024;
const PACK_MISMATCH: Failure = Failure(
    "incomplete_pack",
    "The complete account download did not contain the current pack contents. Retry jfp packs update while online.",
);

/// A confirmed server mutation and the complete document needed to keep an
/// existing offline snapshot consistent with the account's saved library.
pub(super) enum BookmarkChange {
    Save(Record),
    Remove(String),
}

const BOOKMARK_CACHE_WARNING: &str = "The bookmark change succeeded on the server, but the native offline cache was not updated. Run jfp sync --force to refresh it.";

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

fn open_reader(path: &Path) -> Result<Option<Connection>> {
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
    let db = Connection::open_with_flags(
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
    Ok(Some(db))
}

fn read_path(path: &Path, key: &str) -> Result<Option<Snapshot>> {
    let Some(mut db) = open_reader(path)? else {
        return Ok(None);
    };
    let tx = db.transaction().map_err(|_| UNAVAILABLE)?;
    read_snapshot(&tx, key).map_err(|_| UNAVAILABLE)
}

/// Read this account's complete native snapshot without HTTP, session refresh,
/// local overlays, or any interaction with the public catalog.
pub(super) fn load() -> Result<Records> {
    let access = Access::offline()?;
    let base = library::base_url()?;
    load_for(&access, &base)
}

/// Read a snapshot for the exact session that attempted an online operation.
/// A new login must never be substituted when discovery falls back to cache.
pub(super) fn load_for(access: &Access, base: &str) -> Result<Records> {
    access.check()?;
    let key = access.cache_key(base);
    let snapshot = read_path(&cache_path(&key)?, &key)?.ok_or(UNAVAILABLE)?;
    access.check()?;
    Ok(Records {
        records: snapshot.records,
        access: access.clone(),
        base: base.to_owned(),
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

fn reconcile_bookmark(records: &mut Vec<Record>, change: BookmarkChange) -> Result<()> {
    match change {
        BookmarkChange::Save(mut incoming) => {
            incoming.prompt.id = library::canonical_id(&incoming.prompt.id);
            if let Some(previous) = records
                .iter_mut()
                .find(|record| record.prompt.id == incoming.prompt.id)
            {
                // Detail responses supply the current document, but they do
                // not enumerate its other account memberships or unchanged
                // personal bookmark fields.
                incoming.sources = previous.sources.clone();
                if !incoming.sources.contains(&Source::Saved) {
                    incoming.sources.push(Source::Saved);
                }
                if incoming.prompt.saved_at.is_none() {
                    incoming.prompt.saved_at = previous.prompt.saved_at.clone();
                }
                incoming.bookmark = match (&previous.bookmark, incoming.bookmark) {
                    (Some(old), Some(new)) => {
                        let mut merged = old.as_object().ok_or(UNAVAILABLE)?.clone();
                        merged.extend(new.as_object().ok_or(UNAVAILABLE)?.clone());
                        Some(serde_json::Value::Object(merged))
                    }
                    (Some(old), None) => Some(old.clone()),
                    (None, new) => new,
                };
                *previous = incoming;
            } else {
                // One successful save cannot prove Mine or Pack membership.
                incoming.sources = vec![Source::Saved];
                records.push(incoming);
            }
        }
        BookmarkChange::Remove(id) => {
            let id = library::canonical_id(&id);
            if let Some(index) = records.iter().position(|record| record.prompt.id == id) {
                let record = &mut records[index];
                record.sources.retain(|source| *source != Source::Saved);
                record.prompt.saved_at = None;
                record.bookmark = None;
                if record.sources.is_empty() {
                    records.remove(index);
                }
            }
        }
    }
    validate_records(records)
}

fn check_bookmark_session(reader: &library::Reader, key: &str) -> Result<()> {
    reader.check()?;
    if reader.access().cache_key(reader.base()) != key {
        return Err(Failure(
            "session_changed",
            "The account session changed during the bookmark operation. Retry with the current account.",
        ));
    }
    Ok(())
}

/// Serialize bookmark changes with full syncs before issuing any account
/// requests. A server success remains a success if local cache publication
/// fails, while a changed session always suppresses the private result.
pub(super) fn mutate_bookmark<T>(
    reader: &mut library::Reader,
    perform: impl FnOnce(&mut library::Reader) -> Result<(T, BookmarkChange)>,
) -> Result<(T, Option<String>)> {
    reader.check()?;
    let key = reader.access().cache_key(reader.base());
    let mut db = open_writer(&cache_path(&key)?)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)?;
    check_bookmark_session(reader, &key)?;
    let previous = read_snapshot(&tx, &key);
    // Certain SQLite read failures roll back a transaction automatically. Do
    // not perform a server mutation if that has released the account lock.
    if tx.is_autocommit() {
        return Err(STORAGE);
    }
    let (result, change) = perform(reader)?;
    check_bookmark_session(reader, &key)?;
    let updated = match previous {
        Ok(Some(mut snapshot)) => {
            let publication = reconcile_bookmark(&mut snapshot.records, change)
                .and_then(|()| publish(&tx, &key, &snapshot.records, &snapshot.synced_at));
            match publication {
                Ok(()) => {
                    check_bookmark_session(reader, &key)?;
                    tx.commit().map_err(database_error)
                }
                Err(error) => {
                    drop(tx);
                    Err(error)
                }
            }
        }
        Ok(None) if matches!(change, BookmarkChange::Remove(_)) => {
            // There is no cached saved item to invalidate, and an unsave
            // must not invent a complete snapshot for an uncached account.
            drop(tx);
            Ok(())
        }
        Ok(None) | Err(_) => {
            // Never certify all three scopes from a single bookmark. An
            // invalid old row also remains untouched for an explicit sync.
            drop(tx);
            Err(UNAVAILABLE)
        }
    };
    check_bookmark_session(reader, &key)?;
    Ok((
        result,
        updated.err().map(|_| BOOKMARK_CACHE_WARNING.to_owned()),
    ))
}

fn create_pack_schema(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS pack_cache (
            pack_id TEXT PRIMARY KEY,
            account_key TEXT NOT NULL,
            version TEXT,
            cached_at TEXT NOT NULL,
            members BLOB NOT NULL
        );",
    )
    .map_err(database_error)
}

fn read_pack_entries(db: &Connection, key: &str) -> Result<HashMap<String, CachedPack>> {
    let exists: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='pack_cache')",
            [],
            |row| row.get(0),
        )
        .map_err(database_error)?;
    if !exists {
        return Ok(HashMap::new());
    }
    let mut statement = db
        .prepare(
            "SELECT pack_id, version, cached_at,
            CASE WHEN typeof(members)='blob' AND length(members)<=?2 THEN members ELSE NULL END
         FROM pack_cache WHERE account_key=?1 LIMIT 10001",
        )
        .map_err(database_error)?;
    let mut rows = statement
        .query(params![key, MAX_PACK_MEMBERS_BYTES as i64])
        .map_err(database_error)?;
    let mut entries = HashMap::new();
    while let Some(row) = rows.next().map_err(database_error)? {
        if entries.len() >= 10_000 {
            return Err(UNAVAILABLE);
        }
        let id: String = row.get(0).map_err(|_| UNAVAILABLE)?;
        let version: Option<String> = row.get(1).map_err(|_| UNAVAILABLE)?;
        let cached_at: String = row.get(2).map_err(|_| UNAVAILABLE)?;
        let bytes: Option<Vec<u8>> = row.get(3).map_err(|_| UNAVAILABLE)?;
        if !library::safe_id(&id)
            || library::canonical_id(&id) != id
            || version
                .as_ref()
                .is_some_and(|v| v.trim().is_empty() || v.len() > 200)
            || DateTime::parse_from_rfc3339(&cached_at).is_err()
        {
            return Err(UNAVAILABLE);
        }
        let members: Vec<PackMember> =
            serde_json::from_slice(&bytes.ok_or(UNAVAILABLE)?).map_err(|_| UNAVAILABLE)?;
        let mut ids = HashSet::new();
        if members.len() > MAX_RECORDS
            || members.iter().any(|member| {
                !library::safe_id(&member.id)
                    || library::canonical_id(&member.id) != member.id
                    || !ids.insert(&member.id)
                    || member.hash.len() != 64
                    || !member.hash.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
        {
            return Err(UNAVAILABLE);
        }
        if entries
            .insert(
                id,
                CachedPack {
                    version,
                    cached_at,
                    members,
                },
            )
            .is_some()
        {
            return Err(UNAVAILABLE);
        }
    }
    Ok(entries)
}

fn pack_fingerprint(prompt: &Prompt) -> Result<String> {
    let mut prompt = prompt.clone();
    // Saving or removing a bookmark does not change the downloaded template.
    prompt.saved_at = None;
    let bytes = serde_json::to_vec(&prompt).map_err(|_| STORAGE)?;
    Ok(Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

/// Cache status is advisory: a missing/corrupt local cache must not prevent
/// browsing the account's server catalog or claim an installed pack is current.
pub(super) fn pack_cache(reader: &library::Reader) -> Result<HashMap<String, PackCacheInfo>> {
    reader.check()?;
    let key = reader.access().cache_key(reader.base());
    let cached: Result<HashMap<String, PackCacheInfo>> = (|| {
        let Some(mut db) = open_reader(&cache_path(&key)?)? else {
            return Ok(HashMap::new());
        };
        let tx = db.transaction().map_err(database_error)?;
        let Some(snapshot) = read_snapshot(&tx, &key)? else {
            return Ok(HashMap::new());
        };
        let records: HashMap<_, _> = snapshot
            .records
            .iter()
            .map(|record| (record.prompt.id.as_str(), record))
            .collect();
        read_pack_entries(&tx, &key)?
            .into_iter()
            .map(|(id, cached)| {
                let healthy = cached.members.iter().all(|member| {
                    records.get(member.id.as_str()).is_some_and(|record| {
                        !record.public
                            && record.sources.contains(&Source::Pack)
                            && pack_fingerprint(&record.prompt)
                                .is_ok_and(|hash| hash == member.hash)
                    })
                });
                Ok((
                    id,
                    PackCacheInfo {
                        version: cached.version,
                        cached_at: cached.cached_at,
                        healthy,
                    },
                ))
            })
            .collect()
    })();
    reader.check()?;
    Ok(cached.unwrap_or_default())
}

fn pack_members(records: &[Record], prompts: &[PackPrompt]) -> Result<Vec<PackMember>> {
    let records: HashMap<_, _> = records
        .iter()
        .map(|record| (record.prompt.id.as_str(), record))
        .collect();
    let mut ids = HashSet::new();
    prompts
        .iter()
        .map(|input| {
            let expected = &input.prompt;
            let record = records.get(expected.id.as_str()).ok_or(PACK_MISMATCH)?;
            // The account endpoint supplies the full authored metadata. Pack
            // previews can omit some of it, but content/version must agree.
            if !ids.insert(expected.id.as_str())
                || record.public
                || !record.sources.contains(&Source::Pack)
                || record.prompt.content != expected.content
                || expected
                    .version
                    .as_ref()
                    .is_some_and(|version| record.prompt.version.as_ref() != Some(version))
            {
                return Err(PACK_MISMATCH);
            }
            let expected_fields = serde_json::to_value(expected).map_err(|_| STORAGE)?;
            let actual_fields = serde_json::to_value(&record.prompt).map_err(|_| STORAGE)?;
            if input
                .declared_fields
                .iter()
                .any(|field| expected_fields.get(*field) != actual_fields.get(*field))
            {
                return Err(PACK_MISMATCH);
            }
            Ok(PackMember {
                id: expected.id.clone(),
                hash: pack_fingerprint(&record.prompt)?,
            })
        })
        .collect()
}

fn check_pack_session(reader: &library::Reader, key: &str) -> Result<()> {
    reader.check()?;
    if reader.access().cache_key(reader.base()) != key {
        return Err(Failure(
            "session_changed",
            "The account session changed during the pack operation.",
        ));
    }
    Ok(())
}

/// Hold the same account writer lock as sync/bookmarks before mutation. A
/// complete authoritative refresh preserves overlapping pack/Mine/Saved
/// membership; one downloaded pack never certifies the whole account.
pub(super) fn mutate_pack<T>(
    reader: &mut library::Reader,
    id: &str,
    perform: impl FnOnce(&mut library::Reader) -> Result<(T, Result<PackChange>)>,
) -> Result<(T, PackCacheOutcome)> {
    reader.check()?;
    let key = reader.access().cache_key(reader.base());
    let mut db = open_writer(&cache_path(&key)?)?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database_error)?;
    check_pack_session(reader, &key)?;
    create_schema(&tx)?;
    create_pack_schema(&tx)?;
    let previous_version = read_pack_entries(&tx, &key)
        .ok()
        .and_then(|mut entries| entries.remove(id))
        .and_then(|entry| entry.version);
    if tx.is_autocommit() {
        return Err(STORAGE);
    }
    let (result, change) = perform(reader)?;
    check_pack_session(reader, &key)?;
    let publication = (|| -> Result<Option<String>> {
        let change = change?;
        let records = library::complete_records(reader)?;
        check_pack_session(reader, &key)?;
        let synced_at = Utc::now().to_rfc3339();
        let version = match change {
            PackChange::Cache { version, prompts } => {
                let members = pack_members(&records, &prompts)?;
                let bytes = serde_json::to_vec(&members).map_err(|_| STORAGE)?;
                if bytes.len() > MAX_PACK_MEMBERS_BYTES {
                    return Err(TOO_LARGE);
                }
                tx.execute(
                    "INSERT INTO pack_cache (pack_id, account_key, version, cached_at, members)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(pack_id) DO UPDATE SET account_key=excluded.account_key,
                         version=excluded.version, cached_at=excluded.cached_at, members=excluded.members",
                    params![id, key, version.as_deref(), synced_at, bytes],
                ).map_err(database_error)?;
                version
            }
            PackChange::Remove => {
                tx.execute(
                    "DELETE FROM pack_cache WHERE pack_id=?1 AND account_key=?2",
                    params![id, key],
                )
                .map_err(database_error)?;
                None
            }
        };
        publish(&tx, &key, &records, &synced_at)?;
        check_pack_session(reader, &key)?;
        tx.commit().map_err(database_error)?;
        Ok(version)
    })();
    check_pack_session(reader, &key)?;
    let (version, error) = match publication {
        Ok(version) => (version, None),
        Err(error) => (None, Some(error.1.to_owned())),
    };
    Ok((
        result,
        PackCacheOutcome {
            version,
            previous_version,
            error,
        },
    ))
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
    fn saving_updates_document_and_partial_metadata_without_advancing_full_sync() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("native/account.sqlite3");
        let mut db = assert_ok(open_writer(&path));
        let mut original = record("owned", "Original body");
        original.sources = vec![Source::Mine, Source::Pack, Source::Saved];
        original.prompt.saved_at = Some("2026-12-01T01:00:00Z".into());
        original.bookmark = Some(serde_json::json!({
            "tags": ["favorite"], "personalRating": 4.5
        }));
        assert_ok(create_schema(&db));
        assert_ok(publish(&db, "account", &[original], "2026-12-01T00:00:00Z"));
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let mut snapshot = assert_ok(read_snapshot(&tx, "account")).unwrap();
        let mut incoming = record("owned", "Updated body");
        incoming.bookmark = Some(serde_json::json!({"tags": []}));
        assert_ok(reconcile_bookmark(
            &mut snapshot.records,
            BookmarkChange::Save(incoming),
        ));
        assert_eq!(snapshot.records[0].prompt.content, "Updated body");
        assert_eq!(
            snapshot.records[0].sources,
            [Source::Mine, Source::Pack, Source::Saved]
        );
        assert_eq!(
            snapshot.records[0].prompt.saved_at.as_deref(),
            Some("2026-12-01T01:00:00Z")
        );
        assert_eq!(
            snapshot.records[0].bookmark,
            Some(serde_json::json!({"tags": [], "personalRating": 4.5}))
        );
        // An omitted field is preserved; an explicit null clears the rating.
        let mut next = record("owned", "Updated body");
        next.bookmark = Some(serde_json::json!({"personalRating": null}));
        assert_ok(reconcile_bookmark(
            &mut snapshot.records,
            BookmarkChange::Save(next),
        ));
        assert_ok(publish(
            &tx,
            "account",
            &snapshot.records,
            &snapshot.synced_at,
        ));
        tx.commit().unwrap();
        let visible = assert_ok(read_path(&path, "account")).unwrap();
        assert_eq!(visible.synced_at, "2026-12-01T00:00:00Z");
        assert_eq!(
            visible.records[0].bookmark,
            Some(serde_json::json!({"tags": [], "personalRating": null}))
        );
    }

    #[test]
    fn unsaving_retains_other_scopes_and_removes_saved_only_documents() {
        let mut owned = record("owned", "Keep this document");
        owned.sources = vec![Source::Mine, Source::Saved, Source::Pack];
        owned.prompt.saved_at = Some("2026-12-01T00:00:00Z".into());
        owned.bookmark = Some(serde_json::json!({"tags": ["favorite"]}));
        let mut public = record("idea-wizard", "Public bookmarked document");
        public.public = true;
        public.sources = vec![Source::Saved];
        let mut private = record(
            "aaaaaaaa-1111-4111-8111-111111111111",
            "Private bookmarked document",
        );
        private.sources = vec![Source::Saved];
        let mut records = vec![owned, public, private];
        for id in [
            "owned",
            "idea-wizard",
            "AAAAAAAA-1111-4111-8111-111111111111",
            "already-absent",
        ] {
            assert_ok(reconcile_bookmark(
                &mut records,
                BookmarkChange::Remove(id.into()),
            ));
        }
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].prompt.content, "Keep this document");
        assert_eq!(records[0].sources, [Source::Mine, Source::Pack]);
        assert!(records[0].prompt.saved_at.is_none());
        assert!(records[0].bookmark.is_none());
    }

    #[test]
    fn a_new_bookmark_only_adds_confirmed_saved_membership() {
        let mut incoming = record("AAAAAAAA-1111-4111-8111-111111111111", "Saved body");
        incoming.sources = vec![Source::Mine, Source::Pack];
        incoming.bookmark = Some(serde_json::json!({"personalRating": 5}));
        let mut records = vec![];
        assert_ok(reconcile_bookmark(
            &mut records,
            BookmarkChange::Save(incoming),
        ));
        assert_eq!(records[0].sources, [Source::Saved]);
        assert_eq!(records[0].prompt.id, "aaaaaaaa-1111-4111-8111-111111111111");
        assert_eq!(records[0].prompt.content, "Saved body");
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
