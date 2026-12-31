<p align="center">
  <img src="assets/logo.png" alt="Sanguine logo" width="260">
</p>

# sanguine-cms

Sanguine is a headless CMS written in Blood. A Space contains Entries. A
Composition orders typed Parts within an Entry. A separate client owns presentation.

## Build from a clean checkout

`package.blood` pins **Blood 0.0.25** (store vintage `#e480e909`). Install the
[0.0.25 release](https://github.com/anomalyco/blood/releases/tag/v0.0.25)
with its matching `std-store` and put `blood` on your PATH. With an existing
Blood installation, use `blood toolchain install 0.0.25` if that version is
missing. Native builds need Clang 16 or newer. The tested host was macOS 27.0.1
on arm64 with Apple Clang 21.0.0.

The native build uses system SQLite 3 with JSON support and requires `sqlite3.h`
(included in the tested macOS SDK, or install `libsqlite3-dev` on Debian).
The [webhook worker](docs/delivery.md#send-public-webhooks) links libcurl
with HTTPS and asynchronous DNS support (macOS SDK or `libcurl4-openssl-dev` on Debian).
The credential binding uses CommonCrypto on macOS and OpenSSL libcrypto
on Linux (install `libssl-dev` on Debian). From the repository root, run `blood pkg fetch` once with network access to
cache the HTTP and rate limiting packages pinned in `package.lock`. Keep that cache for
offline builds. If the default cache becomes read-only, set `BLOOD_PKG_CACHE`
to the populated package directory explicitly. The following commands then run
offline.

```sh
blood --version
clang --version
blood test
blood check
blood lint
blood build -o ./sanguine
./sanguine --version
./sanguine --help
./sanguine config
```

Use `./sanguine serve` to start the [loopback JSON API](docs/transport.md).
See the [browser admin guide](docs/admin.md) to sign in at `/admin/` and the
[MCP server guide](docs/mcp.md) to connect MCP clients over stdio.

To exercise the entire stack end to end from a clean temporary directory
(Blood CLI/server, SQLite, workers, MCP stdio server, production `admin/dist/`
build with same-origin proxy, mock external preview frontend, signed webhooks,
Playwright desktop + 360px phone journeys, restart recovery, and backup/restore),
run:

```sh
python3 -B tests/acceptance.py
```

See [Check a local installation](docs/local-check.md#end-to-end-local-acceptance-suite)
for build prerequisites and environment options.

## Configuration

`config` validates the environment and prints the effective settings. It
doesn't open the database, check filesystem permissions or bind a socket.
Only unset variables use defaults. Supply UTF-8 values.

| Variable | Default | Accepted values |
| --- | --- | --- |
| `SANGUINE_DB_PATH` | `sanguine.sqlite3` | Absolute path or path relative to the working directory. Use a nonblank filename. Directory endings, ASCII control characters, `:memory:` and `file:` URIs are rejected. |
| `SANGUINE_MEDIA_DIR` | `sanguine-media` (sibling of `SANGUINE_DB_PATH`) | Local directory path for private blobs. Blank paths, control characters, traversal (`..`), `:memory:` and `file:` URIs are rejected. |
| `SANGUINE_LISTEN` | `127.0.0.1:8080` | Loopback address `127.0.0.1` or `[::1]` with a decimal port from 1 to 65535. |
| `SANGUINE_MAX_BODY_BYTES` | `1048576` | 1 to 67108864 bytes (64 MiB), decimal digits only. |
| `SANGUINE_MAX_UPLOAD_BYTES` | `10485760` | 1 to 104857600 bytes (100 MiB), decimal digits only. |
| `SANGUINE_REQUEST_TIMEOUT_MS` | `10000` | 1 to 300000 milliseconds, decimal digits only. |

```sh
SANGUINE_DB_PATH=local.sqlite3 SANGUINE_LISTEN=127.0.0.1:9090 \
  SANGUINE_MAX_BODY_BYTES=4096 SANGUINE_REQUEST_TIMEOUT_MS=2000 ./sanguine config
```

Invalid configuration and unknown commands print a diagnostic to stderr and
exit with status 2. `help` (`-h`, `--help`) and `version` (`-V`, `--version`)
work independently of configuration.

## SQLite

Use an existing, writable parent directory for the database. For example,
to try the commands in a fresh temporary directory, run the following in a
subshell.

```sh
(
  set -e
  dir=$(mktemp -d)
  export SANGUINE_DB_PATH="$dir/demo.sqlite3"
  ./sanguine migrate
  ./sanguine migrate
  ./sanguine status
)
```

`migrate` creates a missing file and applies all pending migrations in one
transaction. Repeating it on a current database leaves the history unchanged.
`status` opens an existing file read-only. Both print the installed and latest
versions, for example `schema=22 latest=22 state=current`. An empty file reports
`state=pending`. A missing file on `status`, an inconsistent history, a newer
schema or a database error produces a diagnostic on stderr and exit code 1.

Append consecutive versions to `src/storage/migrations.blood`, starting from
the existing migration 1. Keep each statement separate and leave transaction
control to the runner. It updates `schema_migrations` and SQLite's
`user_version` alongside the changes. Application code uses
`storage.Connection.open(path, .ReadWrite)` or `.ReadOnly`. Both require a
current database.

Every connection enforces foreign keys and waits up to 250 ms for a busy
lock. Use `db.transaction` for related writes. It reserves the writer before
the first read and rolls back on a propagated failure, including a failed
commit. Retry a busy operation from the beginning. For edits based on earlier
reads, include the expected version in the update and check the affected row
count. Use trusted SQL with `?` parameters for data. The binding supports
signed 64-bit integers, UTF-8 text and NULL. Queries materialize all rows,
so limit result sets in SQL.

## Spaces, Entries and revisions

Migration 2 adds the Entry tree, immutable revision history and public path
reservations. See the [Entry guide](docs/entries.md) for the domain API,
transaction boundaries and a runnable in-memory example.

## Editor and service credentials

Migration 3 adds Space principals and credentials. See the [identity guide](docs/identity.md)
for local setup, rotation, revocation and authenticated requests to `/v1/manage/me`.

## Editorial permissions

Migration 4 adds Space and branch grants, groups and original Entry ownership.
Use the [policy guide](docs/policy.md) to bootstrap an administrator and delegate access.

## Audit and outbox

Migration 5 records audit events and enqueues jobs with domain writes.
See [audit events and durable jobs](docs/events.md) for local worker commands,
idempotency keys and terminal failure inspection.

## Private media library

Migration 6 adds Space-scoped media folders and private assets with bounded
streaming uploads, magic-byte sniffing, and authorized downloads. See the
[private media guide](docs/media.md).

## Versioned content schemas

Migration 8 persists `type_key` alongside `schema_version` on every revision,
and `sanguine.schema` provides an immutable versioned schema registry with
canonical JSON descriptions and structured write validation. See the
[schema guide](docs/schemas.md).

## Module boundaries

`src/main.blood` handles commands, output and exit status. `src/config.blood`
reads and validates settings once for the calling command. As the service grows,
pass each module just the settings and capabilities it needs.

| Module | Responsibility |
| --- | --- |
| Storage | Own SQLite connections, migrations, space-scoped queries and transactions. Persist changes and their events atomically. |
| Domain | Enforce Space and Entry rules, permissions and revision transitions independently of HTTP and SQL. |
| Transport | Enforce request limits, map JSON to domain operations and keep authenticated authoring under `/v1/manage` separate from published reads under `/v1/delivery`. |
| Jobs | Run space-scoped background work through domain operations, with an explicit clock and durable state in storage. |

Blood is pre-alpha and its crypto and TLS are unaudited. Keep the service on
loopback behind a trusted TLS terminator and use audited platform libraries for
security operations.
