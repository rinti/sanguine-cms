# Security model and audit record

Sanguine is a local-first, loopback-bound headless CMS written in Blood with a
SQLite store, a private media library with native image variant generation, a
stdio MCP server under `mcp/`, and a static browser admin under `admin/`.

This guide documents the threat model, verified security invariants across
transport, identity, authorization, storage, media, MCP, and browser admin, the
findings remediated during the adversarial security audit, permanent regression
test commands, and known deployment limitations.

## Threat model and trust boundaries

| Boundary | Exposure | Trust assumption |
| --- | --- | --- |
| Blood HTTP API (`sanguine serve`) | Loopback TCP (`127.0.0.1` / `[::1]`) only | Untrusted HTTP framing, headers, JSON, query strings, bearer tokens, and uploaded media payloads. Must sit behind a trusted TLS-terminating reverse proxy for non-local access. |
| SQLite database (`SANGUINE_DB_PATH`) | Local filesystem | Single-node store with parameterized queries, foreign keys enabled per connection, and immutable revision/audit triggers. Local OS user controls CLI administration (`sanguine identity`, `sanguine jobs`, `sanguine migrate`). |
| Media store (`SANGUINE_MEDIA_DIR`) | Local filesystem (`blobs/`, `.tmp/`, `variants/`) | Never mounted directly on a public static server. All reads and derivative reads pass through Blood authorization and `O_NOFOLLOW` bounded regular-file reads. |
| MCP server (`mcp/`) | Local stdio JSON-RPC 2.0 | Unauthenticated/untrusted tool arguments and stdio input lines; defaults to loopback `http://127.0.0.1:8080`, requires `https://` for remote hosts unless explicitly opted in, and never leaks credentials to stdout or stderr. |
| Browser admin (`admin/`) | Static SPA at `/admin/` + same-origin `/v1/` proxy | Untrusted CMS data (principal, group, folder, and asset metadata) rendered strictly as text. Credentials live in JS memory only and never enter browser storage, cookies, or URLs. |

## Verified security invariants

### HTTP transport and framing

- **Loopback binding**: `SANGUINE_LISTEN` accepts only `127.0.0.1:<port>` or `[::1]:<port>` with port in `1..65535`.
- **Bounded parsing**: Request heads are bounded by `http.MAX_HEAD` (`431 headers_too_large`), request targets by `414 target_too_long`, JSON bodies by `SANGUINE_MAX_BODY_BYTES` (`413 body_too_large`), streaming media uploads by `SANGUINE_MAX_UPLOAD_BYTES` (`413 body_too_large`), and request lifetimes by `SANGUINE_REQUEST_TIMEOUT_MS` (`408 request_timeout`).
- **Framing and header ambiguity**: Conflicting `Transfer-Encoding` + `Content-Length` requests return `400 bad_request`. Duplicate `Content-Type` headers return `400 bad_request`. Duplicate `Authorization` headers are rejected with `401 unauthorized` even if the first header is valid. Any `Content-Encoding` header returns `415 unsupported_media_type`.
- **Cross-origin denial**: Any request carrying an `Origin` header returns `403 origin_denied` across all routes (including health, policy, streaming upload, downloads, and image variants), with no `Access-Control-*` headers emitted.
- **Strict JSON and UTF-8**: JSON bodies require `Content-Type: application/json` (optional `charset=utf-8`), valid UTF-8 (`400 invalid_utf8`), and exactly one JSON document with no trailing tokens (`400 malformed_json`). Read routes reject non-empty bodies (`400 unexpected_body`).
- **Accept-loop resilience**: Transient `accept()` errors (including client-side TCP `RST`s surfacing as `EINVAL` on macOS when applying `TCP_NODELAY`) do not terminate the listener loop; only a closed listener (`EBADF`) exits `listen()`.
- **Defensive headers and minimal logging**: Every HTTP response sets `X-Content-Type-Options: nosniff`, `X-Request-ID` (UUIDv4), `Connection: close`, and a cache policy. Errors, previews and media bytes use `private, no-store`. [Delivery](delivery.md#revalidate-cached-responses) uses `public, no-cache` with credential variation and revalidation. `stderr` logs only `request_id=<uuid> status=<code>` — never headers, query strings, paths, or bodies.

### Identity and credential handling

- **Audited native hashing and constant-time verification**: Bearer tokens are 256-bit OS CSPRNG values (`std.sys.Random.bytes(32)`), hex-encoded to 64 lowercase hex characters. Only their SHA-256 digest is stored in SQLite (`src/identity/digest.c` via Apple `CommonCrypto` on macOS and OpenSSL `libcrypto` on Linux). `authenticate()` verifies the stored digest against the computed digest using `sanguine_ct_equal` (`timingsafe_bcmp` on macOS, `CRYPTO_memcmp` on Linux) and scrubs SHA-256 context buffers after finalization (`memset_s` / `OPENSSL_cleanse`).
- **Centralized auth headers and shared rate limiting**: `problem(.Unauthorized)` centrally attaches `WWW-Authenticate: Bearer`, and `problem(.Limited)` centrally attaches `Retry-After: 5`. A single `ratelimit.AtomicLimiter` (`12/min`, burst `8`) is shared across all worker threads, across distinct bad tokens, and across both JSON routes and streaming media uploads.
- **Lifecycle enforcement on every route**: Revoked credentials, expired credentials (monotonic/wall clock checks at `issued_ms <= now < expires_ms`), and disabled principals are rejected with `401 unauthorized` on every management route, rechecked inside the request transaction or read snapshot via `sanguine.identity.active()`.
- **Zero token leakage**: Raw bearer tokens never appear in server stderr logs, HTTP error bodies, response headers, SQLite tables (`credentials`, `audit_events`, `outbox`), browser storage, browser URLs, or MCP stdout/stderr.

### Authorization, Space isolation, and storage

- **Space-bound credentials**: The credential digest uniquely selects one `space_id`; caller-supplied Space headers are never trusted. All domain, policy, media, audit, and outbox queries scope by `space_id`.
- **Delegation and privilege escalation defenses**: Delegates may only grant actions they hold at that scope, cannot grant permissions to themselves, cannot add themselves to a group, cannot grant to a group they belong to, cannot modify membership of a group holding any action they lack, and cannot add disabled or foreign-Space principals.
- **Last-admin invariant**: Removing the last enabled human Space administrator is blocked with `409 last_admin` across direct revokes, group/membership removals, and local `sanguine identity disable`.
- **Missing-vs-forbidden enumeration consistency**: Unauthorized, missing, and cross-Space folder and asset IDs return identical `404 not_found` responses across asset metadata, folder listings, downloads, and variants.
- **SQLite concurrency and integrity**: Every SQLite call binds exact parameter counts to single prepared statements with foreign keys enabled. Read-only connections open with `PRAGMA query_only = ON` over `SQLITE_OPEN_READWRITE` (falling back to `SQLITE_OPEN_READONLY` on read-only database files) to avoid macOS POSIX `fcntl` mixed-descriptor `SQLITE_IOERR_LOCK` failures under concurrent load, while still rejecting any write attempt (`SQLITE_READONLY`). Read-only policy and media routes run inside `Connection.snapshot` (`BEGIN DEFERRED`) rather than acquiring exclusive `BEGIN IMMEDIATE` write locks.

### Private media and bounded image variants

- **Magic-byte sniffing and active content rejection**: Only `image/png`, `image/jpeg`, `image/webp`, and `application/pdf` are permitted. Uploads verify both declared `Content-Type` and file magic bytes/headers; active types (`image/svg+xml`, `text/html`, scripts) and polyglot/mismatched MIME uploads return `415 unsupported_media_type` with no blobs written.
- **Traversal and header-injection defenses**: Filenames strip directory components, `..`, control bytes, quotes, and semicolons; `Content-Disposition` emits RFC 6266 `attachment` values. Storage keys are UUIDv4-validated (`valid_storage_key`) and read with `read_regular_bounded_nofollow` (`O_NOFOLLOW`) to block symlink traversal.
- **Atomic staging and orphan cleanup**: Streaming uploads write to `.tmp/*.part`, fsync, atomically rename into `blobs/`, and commit inside a SQLite transaction. Any error during streaming, sniffing, or commit — including credential revocation mid-upload — unwinds via `errdefer` and removes the staged temp file or renamed blob, leaving zero orphans on disk.
- **Decompression, memory, and CPU bomb caps**: Native decoders (`libpng`, `libjpeg`, `libwebp`/`libwebpdemux` in `src/media/image_native.c`) enforce pre-allocation caps (`MAX_SOURCE_WIDTH = 8192`, `MAX_SOURCE_HEIGHT = 8192`, `MAX_SOURCE_PIXELS = 32,000,000`, `MAX_OUTPUT_WIDTH = 4096`, `MAX_OUTPUT_HEIGHT = 4096`, `MAX_VARIANT_BYTES = 32 MiB`):
  - Animated WebP validates both canvas dimensions and `ANMF` first-frame fragment dimensions (`WebPGetInfo` + `check_source_limits`) before bounded `WebPDecodeRGBAInto`.
  - PNG caps `png_set_chunk_cache_max(32)`, `png_set_chunk_malloc_max(1 MiB)`, and ignores unknown ancillary chunks (`PNG_HANDLE_CHUNK_NEVER`).
  - JPEG caps progressive scan counts via `jpeg_progress_mgr` (`JPEG_MAX_PROGRESSIVE_SCANS = 64`) and decoder memory (`128 MiB`).
  - All encoded derivatives strip EXIF, XMP, ICC, IPTC, and comment chunks and apply EXIF orientation before cropping.

### Browser admin and MCP server

- **Browser admin (`admin/`)**:
  - React renders principal, group, folder, and asset metadata strictly as text nodes with zero `dangerouslySetInnerHTML`.
  - Credentials stay in React refs (`credentials: "omit"`, `cache: "no-store"`, zero cookies, `localStorage`, `sessionStorage`, IndexedDB, or Cache API).
  - Session teardown on Space switch, sign-out, `401` revocation, or timer expiry aborts in-flight requests, revokes all `Blob` object URLs, and scrubs Space-scoped URL query parameters (`?folder=...`) and hashes from the browser address bar.
  - Local Vite dev/preview static responses set `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer`, and strip `Origin` on `/v1/` proxy requests only when `Host` and `Origin` match the exact `127.0.0.1:<port>` listener.
- **MCP server (`mcp/`)**:
  - Defaults to `http://127.0.0.1:8080`, blocks non-loopback `http://` unless `SANGUINE_ALLOW_INSECURE_HTTP=true`, forbids embedded URL credentials, and sends no `Origin` header.
  - Rejects `.`, `..`, `/`, `\`, and ASCII control characters in all `pathParams` before URL construction (preventing `fetch()` dot-segment normalization traversal), and rejects ASCII control characters in `content_type`.
  - Caps stdio JSON-RPC line buffers at 32 MiB (`DEFAULT_MAX_LINE_BYTES`), discarding oversized lines and returning JSON-RPC `-32600` while staying alive for subsequent requests.
  - Redacts configured tokens, URL-encoded tokens, `Authorization: Bearer ...` headers, and URL credentials across all tool/resource responses and stderr diagnostics.

## Authoring boundary

The browser and [MCP tools](mcp.md) use the same management API. The service
decides access using the credential's Space and the caller's current grants.
Treat schema descriptions, enabled buttons and review inbox entries as
guidance for the next request. Each action still needs its own permission.

### Draft content and history

- [Field permissions](schemas.md) apply inside records and Parts. Omit hidden
  fields when saving. An explicit hidden value returns `403 field_forbidden`
  even when unchanged. Keep existing Part IDs and kinds when reordering.
  Protected notes follow their Part across positions. Read-only notes may
  appear in an editor's response while remaining absent from public output.
- [Composition](composition.md) validation limits a revision to 500 Parts,
  eight levels of nested records and Parts, and 1 MiB of JSON. Part IDs
  must be unique across the revision. [Rich text](rich-text.md) has separate
  per-field depth, character, mark and link constraints. Render text as text,
  including markup in titles, diffs, Part values and discussion comments.
- [Entry references](references.md) require a visible target in the same
  Space. [Reusable Entry expansion](reusable-entries.md) checks visibility
  at each hop and bounds traversal by depth and node count. A cycle stops
  expansion. Moving an Entry beneath its descendant is a tree conflict.
- [Restore](entries.md#revision-history-and-restore) runs registered
  [schema transforms](schema-evolution.md), merges writable content with
  current protected values and validates references. It creates a new draft.
  History and the live revision stay intact. If removing a Part or record
  would erase protected values, restore returns `403 field_forbidden`.

### Concurrent edits and publication

- An [edit lease](entries.md#edit-leases) belongs to one credential.
  Tabs sharing it still need the current `expected_version`. After a
  `409 version_conflict`, compare local edits with the latest draft before
  saving again. Switching Space closes the conflict view and clears local
  input. Save any work you need before switching.
- [Review](workflows.md) and `view_draft` are separate grants. A reviewer
  can have a pending request while revision detail and draft review status
  return `404`. Each decision needs the current request version and stage.
  Restoring previously approved content starts review from stage zero on
  resubmission. Publication remains a separate action.
- A [scheduled release](workflows.md#run-due-schedules) checks the creator's
  current principal and grants, the target draft and the effective review
  policy at execution. Rotating the credential leaves the schedule in place.
  Cancel unwanted schedules explicitly.
- [Audit history](events.md#read-audit-history) uses current scope before
  pagination. An auditor can see an archived Entry's events if still
  authorized. Move events require visibility of both parents. Draft bodies
  and discussion text stay out of audit records and outbox jobs. The ledger
  stores optional review reasons, which the audit API omits. Keep sensitive
  content out of decision reasons.

### Regression coverage and limits

| Contract | Permanent checks |
| --- | --- |
| Protected fields follow reordered Parts and stay out of public projections | `src/domain/schema_policy_tests.blood` |
| A restore invalidates pending decisions and preserves the published revision | `tests/test_reviews.py` |
| Audit-only readers see event IDs without draft or discussion text | `tests/test_discussions.py` |
| Review arguments follow the tool schema and inbox membership grants no draft access | `mcp/tests/stdio.test.mjs` |
| Switching Space during a stale save releases the lease and clears the conflict view | `admin/tests/leases.test.mjs` |

The integration tests use disposable stores. The listed checks passed
without runtime changes. A separate adversarial assessment of authoring
remains outstanding. Browser checks cover the Sanguine admin only.
External renderers must enforce their own output handling.

## External-facing boundary

This section records the verified cross-feature invariants across public
[delivery](delivery.md), [search](delivery.md#search-published-entries),
[locales](locales.md), [media delivery and crop variants](media.md),
[previews](preview.md), [webhooks](delivery.md#send-public-webhooks),
[backup and offline restore](recovery.md), and their matching
[MCP tools](mcp.md).

### Public delivery, search, locales, media and caches

- **Identical `404` and omission**: Unpublished drafts, restricted Entries,
  Entries beneath restricted ancestors, withdrawn or archived Entries, disabled
  Space locales, unreleased or unreferenced media assets, and cross-Space IDs
  return identical `404 {"error":{"code":"not_found","path":""}}` responses on
  detail, path resolution, media bytes, and variant endpoints, and are omitted
  from browse listings, expanded references, `available_locales`, and search
  results/cursors.
- **Publicly redacted search indexing**: Both incremental index updates
  (`publish`, `withdraw`, `set_restricted`, locale toggling) and
  `./sanguine search rebuild` pass revisions through public field, reference,
  and asset redaction before extracting plain text, and exclude disabled Space
  locales. Text inside a Composition Part dropped due to an invisible required
  reference never appears in search results or snippets.
- **Conditional revalidation (`ETag` / `304`)**: `If-None-Match` is evaluated
  only after authentication, active-credential verification, Space scoping,
  visibility/ancestor/locale/public-release checks, and full projection.
  Delivery JSON ETags bind `space_id`, `policy_version`, `LocaleSelection`, and
  the rendered body (including expanded targets); delivery media ETags bind
  `space_id`, `asset_id`, `version`, transform preset, and encoded bytes. Stale
  validators (including `*` and `W/"..."`) return `404` after withdrawal,
  restriction, locale disable, or un-release, `401` after revocation, and never
  produce cross-Space `304` hits.
- **Scope disjointness and transport preservation**: `/v1/delivery/*` accepts
  only `delivery`-scoped service credentials; `/v1/preview/exchange` accepts
  only `preview`-scoped service credentials; `/v1/manage/*` (including locales,
  translations, previews, asset usage, and streaming uploads) accepts only
  `manage` credentials. Every route denies `Origin` (`403 origin_denied`),
  rejects `Content-Encoding` (`415`), rejects bodies on `GET` (`400`/`415`),
  emits `X-Content-Type-Options: nosniff`, sets `Vary: Authorization` and
  `Cache-Control: public, no-cache` on `200`/`304` delivery responses, and sets
  `Cache-Control: private, no-store` on errors, previews, locales, and
  translations.

### Preview grants and unsaved candidate previews

- **Atomic single-use lifecycle**: `POST /v1/preview/exchange` consumes grants
  atomically inside `BEGIN IMMEDIATE`, returning uniform `404 not_found` for
  unknown, expired, revoked, already-consumed, wrong-audience, wrong-Space,
  disabled-issuer, issuer-permission-revoked, or post-issuance-archived
  candidate grants without consuming valid grants on mismatch.
- **Snapshot erasure and clock resilience**: Unsaved candidate snapshots (capped
  at 256 KiB and validated against field-write permissions and reference
  visibility) are deleted atomically on exchange, revocation, and expiry cleanup
  (`jobs clean-previews` and opportunistic purge). Expiry cleanup also marks
  expired unconsumed grants revoked so a backward wall-clock jump cannot cause a
  purged candidate grant to fall back to `base_revision_id`.
- **Allowlist and zero secret exposure**: `SANGUINE_PREVIEW_AUDIENCES` validates
  handoff URLs at startup, rejecting active schemes (`javascript:`, `data:`,
  `file:`), embedded credentials, queries, fragments, and invalid ports. The
  browser admin re-validates destination URLs (blocking C1/bidi/percent-encoded
  controls and same-origin targets) and posts only the one-time `secret` in a
  detached `<form method="POST" target="_blank" rel="noopener noreferrer">` with
  zero admin bearer token, URL secret, browser storage, or `Referer`.

### Webhooks and outbound delivery

- **Destination validation and SSRF defenses**: Destinations are registered only
  via the local CLI (`./sanguine webhooks enable`). URL validation requires
  `https://` for remote targets (or explicit-port `http://127.0.0.1:<port>/...`
  with `--allow-loopback`), rejects embedded credentials, `?`, `#`, `\`, control
  bytes, IPv6/IPv4-mapped IPv6 literals, private/loopback/CGNAT/link-local/
  metadata/multicast/reserved IPv4 space, bare `localhost`, and trailing-dot
  hostnames/IPs. At delivery time, each fresh libcurl handle pins
  `CURLOPT_PROTOCOLS_STR`,
  `CURLOPT_FOLLOWLOCATION=0L`, TLS `>= 1.2` certificate/host verification,
  `CURLOPT_IPRESOLVE=CURL_IPRESOLVE_V4`, `CURLOPT_PROXY=""`, a socket-open hook
  (`open_checked`) validating `AF_INET`/`SOCK_STREAM` and destination IPv4 on
  every connect, and a 64 KiB response body byte cap.
- **Signing-secret hygiene and event isolation**: SQLite stores only the
  validated `SANGUINE_WEBHOOK_*` environment variable name; secrets (32–4096
  bytes) are read only at dispatch and signed with native CommonCrypto/OpenSSL
  HMAC-SHA256. Neither secrets nor receiver bodies/headers enter diagnostics,
  logs, or SQLite. Draft saves, review/discussion actions, restricted
  publications, disabled locales, and cross-Space events never emit public
  webhooks.

### Backup and offline restore safety

- **Archive, path, and symlink hardening**: Backup, `verify`, and `restore`
  strip trailing slashes before `lstat`, reject symlinks at source DB,
  `SANGUINE_MEDIA_DIR`, `SANGUINE_MEDIA_DIR/blobs`, `--from`, and restore
  targets, enforce strict relative archive paths (rejecting `..`, leading `/`,
  `\`, control bytes, non-regular/non-directory tar types, duplicate entries,
  and trailing garbage), verify SHA-256 checksums via native crypto, and require
  an exact 1:1 match between database `assets` rows and manifest `media/blobs/*`
  entries (rejecting both missing and unreferenced orphan blobs).
- **Target protection and atomic placement**: Restore refuses non-empty target
  databases, non-empty media directories, overlapping paths, and existing
  `-wal`, `-shm`, or `-journal` sidecars. Verification and hardening happen in
  private `0700` temporary staging; failed restores leave existing targets
  untouched. `sanguine_chmod_nofollow` uses `O_NOFOLLOW | O_NONBLOCK` and checks
  `S_ISREG || S_ISDIR` before `fchmod`.
- **Post-restore hardening**: Restore enables `PRAGMA secure_delete = ON`,
  revokes all credentials across every scope and Space, revokes active preview
  grants, deletes `entry_leases` and `preview_snapshots`, runs `VACUUM` to
  physically scrub deleted candidate plaintext from SQLite freelist pages,
  concludes interrupted final-attempt (`attempts >= 3`) leased outbox/schedule
  and webhook rows as `failed` (`lease_expired`) so they cannot become zombies
  after resume, pauses remaining outbound jobs/webhooks until explicit
  `jobs resume` / `webhooks resume`, and permits cancelling paused pending
  schedules prior to resume.

## Audit findings and remediations

| ID | Area | Finding | Fix & permanent regression test |
| --- | --- | --- | --- |
| F1 | Media upload & HTTP errors | `stream_asset_upload` returned normally on `Fault.Unauthorized` during DB commit, bypassing `errdefer remove_quiet(staged.blob_path)` and leaking orphan blobs on disk; `problem(.Unauthorized)` / `problem(.Limited)` did not centrally attach `WWW-Authenticate` / `Retry-After`. | Centralized `WWW-Authenticate: Bearer` and `Retry-After: 5` in `problem()` (`src/transport/api.blood`) and propagated `fail .Unauthorized` in `stream_asset_upload`, `media_api`, and `policy_api`. Verified in `src/transport/api_tests.blood` and `tests/test_security.py` (mid-upload revocation test). |
| F2 | Identity verification | `authenticate()` relied solely on SQLite's `WHERE c.digest = ?` equality without an audited constant-time digest comparison or digest context zeroization. | Added `sanguine_ct_equal` (`timingsafe_bcmp` on macOS, `CRYPTO_memcmp` on Linux) and `sanguine_zeroize` (`memset_s` / `OPENSSL_cleanse`) in `src/identity/digest.c`, wired into `authenticate()` in `src/identity/credentials.blood`. Verified in `src/identity/credentials_tests.blood`. |
| F3 | Image variants | Animated WebP decoded `ANMF` fragments with unbounded `WebPDecodeRGBA` without validating frame dimensions (allowing >1 GiB allocation from a 16×16 canvas); PNG allowed 128 × 8 MiB ancillary chunks; JPEG lacked a progressive scan limit. | Validated `ANMF` frame dimensions via `WebPGetInfo` + `check_source_limits` before bounded `WebPDecodeRGBAInto`; lowered PNG chunk caps to 32 × 1 MiB and dropped unknown chunks; added `JpegProgressMgr` (`max_scans = 64`) and 128 MiB JPEG memory cap in `src/media/image_native.c`. Verified in `src/media/variants_tests.blood` and `tests/test_security.py`. |
| F4 | HTTP transport | Duplicate `Content-Type` headers were accepted silently; transient `accept()` errors (including client TCP `RST`s causing `EINVAL` in `setsockopt(TCP_NODELAY)` on macOS) terminated the server process. | Rejected duplicate `Content-Type` headers with `400 bad_request` in `read_head` and `Api.handle`; continued the `accept()` loop on all non-`EBADF` transient errors in `src/transport/server.blood`. Verified in `src/transport/api_tests.blood` and `tests/test_security.py`. |
| F5 | SQLite concurrency | Mixing `SQLITE_OPEN_READONLY` and `SQLITE_OPEN_READWRITE` descriptors in-process on macOS triggered `SQLITE_IOERR_LOCK` (`rc=10`, HTTP `500`) under parallel requests; read-only policy routes unnecessarily took `BEGIN IMMEDIATE` write locks. | Opened `.ReadOnly` connections with `SQLITE_OPEN_READWRITE` + `PRAGMA query_only = ON` (falling back to `SQLITE_OPEN_READONLY` for read-only files) in `src/storage/sqlite.c`; added `Connection.snapshot` (`BEGIN DEFERRED`) for read-only policy and media routes. Verified in `src/storage/sqlite_tests.blood`, `tests/test_security.py`, and `admin/tests/media.test.mjs`. |
| F6 | MCP input validation | `.` and `..` in `pathParams` survived `encodeURIComponent` and normalized via `fetch()` (e.g. `sanguine_get_asset({ id: "." })` hit `/v1/manage/assets`); `content_type` permitted control chars; stdio line buffer had no size cap. | Rejected `.`, `..`, `/`, `\`, and control chars in `pathParams` and control chars in `content_type` in `mcp/src/server.ts`; added bounded 32 MiB line buffering in `mcp/src/stdio.ts`. Verified in `mcp/tests/unit.test.mjs` and `mcp/tests/stdio.test.mjs`. |
| F7 | Browser admin teardown & headers | Session expiry and `401` revocation cleared React session state without scrubbing Space-scoped URL query parameters (`/admin/media?folder=<id>`), leaking Space A folder IDs into Space B sign-ins; static admin responses lacked defensive headers. | Added session teardown URL query/hash scrubbing in `admin/src/session.ts` and `admin/src/main.tsx`, and added `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy: no-referrer` to `admin/vite.config.ts`. Verified in `admin/tests/security.test.mjs`. |
| F8 | Search & locale redaction | `sync_search_entry` and `rebuild_search_index` extracted plain text from unredacted revision JSON (leaking text from Composition Parts dropped by invisible required references) and did not filter or re-sync disabled Space locales. | Passed search indexing through public field/reference/asset redaction (`redact_search_content`), re-synced referencing entries on publish/withdraw/restrict/locale toggle, and filtered search indexing by `space_locales.enabled = 1` in `src/domain/search.blood`, `src/domain/entries.blood`, `src/domain/publication.blood`, and `src/domain/locales.blood`. Verified in `src/domain/search_tests.blood` and `tests/test_security.py`. |
| F9 | Preview snapshot lifecycle | `purge_expired_preview_snapshots` deleted expired `preview_snapshots` rows without revoking expired `preview_grants` (allowing a backward wall-clock jump to fall back to `base_revision_id`), and candidate exchange did not recheck `archived_at`. | Revoked expired unconsumed grants during `purge_expired_preview_snapshots` and denied archived candidate grants on exchange in `src/domain/preview.blood`; tightened client destination URL validation and added `rel="noopener noreferrer"` in `admin/src/preview.tsx`. Verified in `src/domain/preview_tests.blood`, `tests/test_security.py`, and `admin/tests/security.test.mjs`. |
| F10 | Webhook validation & response cap | `sanguine_hook_valid` accepted trailing-dot IPv4/hostnames (`127.0.0.1.`, `localhost.`, `.`) and empty loopback ports (`http://127.0.0.1:/`); `sanguine_hook_post` had no response body byte cap or explicit TLS/protocol pinning. | Hardened `src/jobs/webhook_http.c` (strict hostname/port/hex-signature validation, `SOCK_STREAM` check, pinned protocols/TLS >= 1.2, 64 KiB response byte cap) and added a 4096-byte secret upper bound in `src/jobs/webhooks.blood`. Verified in `src/jobs/webhooks_tests.blood` and `tests/test_security.py`. |
| F11 | Backup & restore safety | Restore omitted `-journal` sidecar checks, did not strip trailing slashes before `lstat`, accepted orphan manifest blobs, left deleted `preview_snapshots` bytes in SQLite freelist pages, blocked cancelling paused schedules, and wedged interrupted `attempts=3` leased jobs/webhooks after resume; `backup` did not `lstat` `media_dir`/`blobs`; `sanguine_chmod_nofollow` lacked `O_NONBLOCK` and file-type checks. | Hardened `src/recovery/recovery.blood`, `src/recovery/fs_native.c`, and `src/domain/schedules.blood` (strict sidecar/symlink/orphan checks, `PRAGMA secure_delete = ON` + `VACUUM`, concluding final-attempt leased jobs as `failed`/`lease_expired`, allowing cancel on paused schedules, non-blocking regular/dir `fchmod`). Verified in `src/recovery/recovery_tests.blood` and `tests/test_security.py`. |
| F12 | MCP resource URI control bytes | `resources/read` matched delivery query strings with `[^#\s]*`, permitting non-whitespace C0/DEL control bytes prior to HTTP dispatch. | Rejected ASCII control characters on all `resources/read` URIs in `mcp/src/server.ts`. Verified in `mcp/tests/unit.test.mjs` and `mcp/tests/stdio.test.mjs`. |

## Running the security test suites

Build the binary and run all verification suites from the repository root:

```sh
blood test
blood check
blood lint
blood build -o ./sanguine
python3 -B -m unittest discover -s tests -v
(cd mcp && npm test)
(cd admin && PLAYWRIGHT_CHANNEL=chrome npm test)
python3 -B tests/acceptance.py
```

To run only the dedicated adversarial security suites:

```sh
python3 -B -m unittest discover -s tests -p test_security.py -v
(cd mcp && npm test)
(cd admin && PLAYWRIGHT_CHANNEL=chrome node --test tests/security.test.mjs)
```

## Known deployment limits

- **Pre-alpha Blood toolchain and unaudited crypto/TLS**: Blood is pre-alpha (`0.0.25`). Blood's standard-library cryptography (`std.crypto`, `std.hash` BLAKE3) and TLS packages (`pkg/tls`, `pkg/http/tls`) are unaudited and **must not** be used for production security. Sanguine uses native platform libraries (CommonCrypto on macOS, OpenSSL `libcrypto` on Linux) for SHA-256 and constant-time comparison, and binds cleartext HTTP strictly to loopback.
- **Mandatory TLS-terminating reverse proxy for remote access**: Deploy Sanguine behind a trusted reverse proxy (e.g. nginx, Caddy, Envoy) that terminates TLS, verifies the public `Host` and `Origin` before stripping same-origin `Origin` headers for `/v1/` API requests, enforces connection/IP-level rate limits, sets security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Content-Security-Policy`) on static `/admin/` assets, and excludes `Authorization` headers from proxy access logs.
- **Single-process rate limiter**: The authentication failure limiter (`12/min`, burst `8`) is global in-memory per `sanguine serve` process. A persistent attacker sharing network access to the loopback proxy can trip the global failure budget for other callers; enforce per-IP rate limiting at the reverse proxy in multi-user deployments.
- **Opaque bearer token lookup**: Because opaque bearer tokens carry no public key ID prefix, SQLite locates candidate rows via the unique index on the SHA-256 digest before `sanguine_ct_equal` verifies the stored digest. Because tokens are 256-bit random secrets hashed with SHA-256 prior to lookup, B-tree traversal timing reflects uniformly random digest prefixes rather than raw token bytes.
- **Single-node SQLite and local filesystem**: Sanguine targets single-node local SQLite + local disk (`SANGUINE_MEDIA_DIR`). Do not share `SANGUINE_DB_PATH` over network filesystems (NFS/SMB) where POSIX advisory locking semantics are unreliable.
- **Restored staging clones and enabled webhooks**: Offline restore pauses all queued `outbox` and `webhook_deliveries` rows, while leaving registered `webhook_destinations.enabled = 1` for production disaster recovery. When restoring a production backup into a staging environment, run `./sanguine webhooks disable` for each destination before publishing new content or resuming jobs.
- **External preview frontends and delivery proxies**: Sanguine enforces credential separation, single-use grant exchange, and `Cache-Control: private, no-store` on its own endpoints. External preview frontends and public CDNs/proxies remain responsible for safe HTML/rich-text rendering, honoring `Vary: Authorization` / `Cache-Control` headers, and keeping preview and delivery tokens out of browser code and access logs.
- **Webhook delivery network boundary**: Webhook URL validation and `open_checked` block IPv6 and non-global IPv4 ranges at connect time for remote destinations, and require explicit `--allow-loopback` for `127.0.0.1:<port>`. Deploy outbound workers with egress firewall policies appropriate to your hosting environment if additional host/ASN allowlisting is required.
