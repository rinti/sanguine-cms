# Backup and offline restore

Sanguine provides deterministic local CLI commands to capture a consistent full-installation backup of SQLite state and original media blobs, verify backup archives or directories offline, and restore safely into fresh target paths without leaking production credentials or replaying outbound jobs.

## Schema upgrade (Migration 25)

Before backing up or restoring with this build, stop older writers and apply pending migrations:

```sh
./sanguine migrate
./sanguine status
```

Migration 25 adds the `paused` state to `outbox` and `webhook_deliveries` while preserving all existing audit events, schedules, webhook deliveries, triggers and foreign keys.

## Take a consistent backup

`backup` reads `SANGUINE_DB_PATH` and `SANGUINE_MEDIA_DIR` from the environment (see [configuration](../README.md#configuration)) and writes either a backup directory or a portable archive:

```sh
./sanguine backup --out /path/to/backup-dir
./sanguine backup --out /path/to/backup.tar.gz
./sanguine backup --out /path/to/backup.tar
```

Output format is selected by extension:
- `.tar.gz` or `.tgz` writes a gzip-compressed POSIX ustar archive (mode `0600`).
- `.tar` writes an uncompressed POSIX ustar archive (mode `0600`).
- Any other path writes a backup directory (mode `0700` for directories, `0600` for files).

How consistency and privacy are guaranteed:
1. **Consistent SQLite snapshot**: `backup` opens `SANGUINE_DB_PATH`, confirms the schema matches this binary, and runs SQLite `VACUUM INTO` into a private `0700` staging directory. This captures a single-file transactionally consistent snapshot without blocking concurrent readers or copying partial `-wal` / `-shm` sidecar files.
2. **Original media blobs only**: `backup` queries the `assets` table from the captured SQLite snapshot and copies each referenced blob from `SANGUINE_MEDIA_DIR/blobs/<storage_key>`, verifying its exact byte size and SHA-256 digest against the database row. Regenerable image variant caches under `variants/` and in-flight upload files under `.tmp/` are excluded.
3. **Versioned manifest**: `manifest.json` records `format_version` (`1`), `sanguine_version`, `schema_version`, `created_at_ms`, and `{ "path", "byte_size", "sha256" }` for `database.sqlite3` and every `media/blobs/<storage_key>` file.
4. **Restrictive permissions and atomic output**: All staged and published directories use mode `0700` and all files use mode `0600` (enforced without following symlinks). Existing backup files or non-empty directories are never overwritten.

## Verify a backup offline

`verify` validates a backup directory or archive in an isolated temporary staging directory without requiring `SANGUINE_*` environment variables or touching any target installation:

```sh
./sanguine verify --from /path/to/backup.tar.gz
```

Verification checks:
- Strict relative paths with zero `..`, `.`, absolute paths, backslashes, control characters, duplicate entries, unexpected files, symlinks, hardlinks, devices, or extended tar headers.
- `manifest.json` structure, `format_version == 1`, and `schema_version` compatibility with the current binary.
- Exact byte size and constant-time SHA-256 digest for `database.sqlite3` and every media blob.
- SQLite header magic, `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, `schema_migrations` consistency, and exact presence + digest match for every row in `assets`.

## Restore offline into fresh targets

Stop any service targeting the destination paths before restoring. `restore` does not require `SANGUINE_*` environment variables:

```sh
./sanguine restore \
  --from /path/to/backup.tar.gz \
  --db /path/to/restored/sanguine.sqlite3 \
  --media-dir /path/to/restored/media
```

Safety invariants:
- **Refuses to overwrite existing data**: `restore` rejects any existing non-empty `--db` file, any existing `--db`-`-wal` or `--db`-`-shm` sidecar, any existing non-empty `--media-dir`, or any symlink at either target. Explicitly empty targets (a zero-byte `--db` file or an empty `--media-dir`) and absent targets are permitted.
- **Verify-then-place atomicity**: All archive decompression, checksum verification, SQLite integrity checks, and post-restore hardening happen inside a private `0700` temporary staging directory. If any check fails (corrupt checksum, missing blob, truncated archive or SQLite file, path traversal, symlink, or schema mismatch), `restore` exits non-zero with a clear diagnostic on stderr and leaves target paths completely untouched.
- **Restrictive permissions**: Restored target database and blobs are placed atomically with mode `0600`; the restored media directory, `blobs/`, and `.tmp/` use mode `0700`.

### Post-restore operational safety

Before moving the restored database into place, `restore` applies the following hardening inside one SQLite transaction:

1. **Credentials revoked**: All active rows in `credentials` are marked `revoked = 1`, and all rows in `entry_leases` are cleared. Restored bearer tokens fail authentication (`401`).
2. **Preview grants and snapshots invalidated**: All unconsumed, unrevoked `preview_grants` are marked revoked (`revoked_at_ms` set) and all `preview_snapshots` are deleted, preventing restored copies from silently redeeming production preview secrets or serving stale unsaved preview data.
3. **Outbound jobs paused**: All `ready` or `leased` rows in `outbox` (including pending scheduled publications/expiries in `entry_schedules`) and all `ready` or `leased` rows in `webhook_deliveries` are transitioned to `paused` with leases cleared. Workers will not execute scheduled transitions or dispatch external webhooks until explicitly resumed.
4. **Restore audit event recorded**: An `installation.restore` event (actor `local`) is appended to `audit_events` for every Space in the restored database.

## Post-restore operator runbook

### 1. Re-issue credentials

After starting the restored installation (or offline before starting it), issue fresh credentials for administrators, editors, delivery clients, and preview frontends (see [identity](identity.md)):

```sh
export SANGUINE_DB_PATH=/path/to/restored/sanguine.sqlite3
export SANGUINE_MEDIA_DIR=/path/to/restored/media

# Issue fresh Space credentials as needed:
./sanguine identity issue --space "<space-id>" --principal "<admin-id>" --scope manage --ttl 3600
./sanguine identity issue --space "<space-id>" --principal "<delivery-service-id>" --scope delivery --ttl 86400
./sanguine identity issue --space "<space-id>" --principal "<preview-service-id>" --scope preview --ttl 86400
```

### 2. Inspect and verify restored content

Start `./sanguine serve` on loopback and verify Spaces, revisions, locales, media downloads, and the `installation.restore` audit entry (`GET /v1/manage/audit?action=installation.restore`) before resuming outbound workers. Image variants regenerate on demand from the restored original blobs in `SANGUINE_MEDIA_DIR/blobs/`.

### 3. Resume paused outbound jobs

Only after confirming the restored environment should execute scheduled transitions and send outbound webhooks (for example, production disaster recovery rather than a staging clone), resume paused jobs explicitly:

```sh
# Resume paused outbox and schedule jobs for one Space (or omit --space for all Spaces):
./sanguine jobs resume --space "<space-id>"
./sanguine jobs run-schedules --space "<space-id>"

# Resume paused webhook deliveries for one Space (or omit --space for all Spaces):
./sanguine webhooks resume --space "<space-id>"
./sanguine webhooks run --space "<space-id>" --remote
```

Both `jobs resume` and `webhooks resume` print `{"resumed":N}` and are idempotent (re-running when no jobs are paused prints `{"resumed":0}`).

## Error codes and diagnostics

`backup`, `verify`, and `restore` print `sanguine: <verb> failed [<code>]: <message>` to stderr and exit with status `1` on operational or verification failure (or `2` on invalid CLI arguments/configuration):

| Code | Meaning |
| --- | --- |
| `target_exists` | Output backup path or restore `--db` / `--media-dir` (or WAL/SHM sidecar) already exists and is non-empty. |
| `invalid_archive`, `corrupt_archive` | Archive is truncated, has a bad tar header checksum, failed gzip decompression, or contains disallowed entries (such as `..` traversal or symlinks). |
| `forbidden_symlink` | Backup source or an entry inside a backup directory is a symbolic link. |
| `invalid_manifest`, `unsupported_manifest`, `manifest_mismatch` | `manifest.json` is missing, malformed, has an unsupported `format_version`, or does not match the files present. |
| `schema_mismatch` | Backup `schema_version` or SQLite schema does not match the running Sanguine binary. |
| `checksum_mismatch`, `missing_file`, `missing_blob`, `corrupt_media` | File size or SHA-256 digest mismatch, or an asset referenced by SQLite is missing from `media/blobs/`. |
| `corrupt_database`, `invalid_database` | SQLite snapshot is truncated, invalid, or failed `PRAGMA integrity_check` or `PRAGMA foreign_key_check`. |

## Disposable end-to-end example

Run this self-contained example in a subshell against a temporary directory:

```sh
(
  set -eu
  scratch=$(mktemp -d)
  trap 'rm -rf "$scratch"' EXIT

  export SANGUINE_DB_PATH="$scratch/live.sqlite3"
  export SANGUINE_MEDIA_DIR="$scratch/live-media"

  ./sanguine migrate
  space=$(./sanguine identity create-space --locale en)
  admin=$(./sanguine identity provision --space "$space" --kind user --name Admin)
  ./sanguine identity first-admin --space "$space" --principal "$admin"
  ./sanguine identity issue --space "$space" --principal "$admin" --scope manage --ttl 3600 >/dev/null

  ./sanguine backup --out "$scratch/backup.tar.gz"
  ./sanguine verify --from "$scratch/backup.tar.gz"

  ./sanguine restore \
    --from "$scratch/backup.tar.gz" \
    --db "$scratch/restored/app.sqlite3" \
    --media-dir "$scratch/restored/media"

  export SANGUINE_DB_PATH="$scratch/restored/app.sqlite3"
  export SANGUINE_MEDIA_DIR="$scratch/restored/media"
  ./sanguine status
  ./sanguine jobs resume --space "$space"
  ./sanguine webhooks resume --space "$space"
)
```

## Verification suite

```sh
blood test
blood check
blood lint
blood build -o ./sanguine
python3 -B tests/test_recovery.py
```
