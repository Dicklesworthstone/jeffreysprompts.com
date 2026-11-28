# Recovery Runbook

## Symptoms
- SQLite integrity check fails
- JSONL parse failure or missing JSONL
- Version markers mismatch (DB newer than JSONL or vice‑versa)

## Steps
1. **Acquire lock**
   - `~/.config/jfp/locks/sync.lock` (exclusive)
2. **Validate source of truth**
   - If DB passes `PRAGMA integrity_check` and has newer marker → DB is authoritative.
   - If DB corrupted but JSONL valid and newer → JSONL is authoritative.
3. **Rebuild target store**
   - From JSONL → rebuild SQLite.
   - From SQLite → re‑export JSONL.
4. **Update version markers**
   - Write `sync_meta` in DB and `library.meta.json` for JSONL.
5. **Verify counts/hashes**
   - Compare `record_count` + stable hash across stores.
6. **Release lock**

## Rust CLI commands

- `jfp export-jsonl [PATH]` writes a consistent prompt snapshot to a JSONL backup.
- `jfp import-jsonl [PATH]` validates and replaces the current prompt snapshot from that backup.
- `jfp db check` checks SQLite integrity, foreign keys, and the full-text search index.
- Add `--json` to receive structured results and errors.

When PATH is omitted, the backup is `library/library.jsonl` under the JFP configuration directory. The commands respect `JFP_HOME`.

Import replaces prompt records, including local and saved prompts; use a backup containing the full snapshot you want to restore. Invalid records, duplicate IDs, unsupported schema versions, and mismatched metadata counts are rejected before prompt data is changed. A headerless empty file is rejected; an explicit metadata header declaring zero records can restore an empty snapshot.

Prompt tags, template variables, search entries, and the data-version marker are committed together. Export preserves the snapshot's data-version marker and atomically replaces the backup using a unique temporary file in the same directory. Backup destinations cannot overwrite the active database or its SQLite sidecars.

These commands back up the current prompt schema. Credentials, configuration, and unrelated files are not included.
