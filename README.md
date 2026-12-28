<img src="assets/icon.svg" width="64" height="64" alt="">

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

Run these commands from the repository root. This bootstrap uses only the
standard library and builds offline once the toolchain is installed.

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

## Configuration

`config` validates the environment and prints the effective settings. It
doesn't open the database, check filesystem permissions or bind a socket.
Only unset variables use defaults. Supply UTF-8 values.

| Variable | Default | Accepted values |
| --- | --- | --- |
| `SANGUINE_DB_PATH` | `sanguine.sqlite3` | Absolute path or path relative to the working directory. Use a nonblank filename. Directory endings, ASCII control characters, `:memory:` and `file:` URIs are rejected. |
| `SANGUINE_LISTEN` | `127.0.0.1:8080` | Loopback address `127.0.0.1` or `[::1]` with a decimal port from 1 to 65535. |
| `SANGUINE_MAX_BODY_BYTES` | `1048576` | 1 to 67108864 bytes (64 MiB), decimal digits only. |
| `SANGUINE_REQUEST_TIMEOUT_MS` | `10000` | 1 to 300000 milliseconds, decimal digits only. |

```sh
SANGUINE_DB_PATH=local.sqlite3 SANGUINE_LISTEN=127.0.0.1:9090 \
  SANGUINE_MAX_BODY_BYTES=4096 SANGUINE_REQUEST_TIMEOUT_MS=2000 ./sanguine config
```

Invalid configuration and unknown commands print a diagnostic to stderr and
exit with status 2. `help` (`-h`, `--help`) and `version` (`-V`, `--version`)
work independently of configuration.

## Module boundaries

`src/main.blood` handles commands, output and exit status. `src/config.blood`
reads and validates settings once for the calling command. As the service grows,
pass each module just the settings and capabilities it needs.

| Planned module | Responsibility |
| --- | --- |
| Storage | Own SQLite connections, migrations, space-scoped queries and transactions. Persist changes and their events atomically. |
| Domain | Enforce Space and Entry rules, permissions and revision transitions independently of HTTP and SQL. |
| Transport | Enforce request limits, map JSON to domain operations and keep authenticated authoring under `/v1/manage` separate from published reads under `/v1/delivery`. |
| Jobs | Run space-scoped background work through domain operations, with an explicit clock and durable state in storage. |

Blood is pre-alpha and its crypto and TLS are unaudited. Keep the service on
loopback behind a trusted TLS terminator and use audited platform libraries for
security operations.

Created in [T3 Code](https://t3.codes).
