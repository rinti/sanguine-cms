# Short-lived preview grants

Sanguine stays JSON-only and never renders HTML previews. To preview an exact
saved revision on an external frontend without exposing editor credentials, an
authorized editor issues a short-lived, single-use **preview grant** bound to
one Space, Entry, revision, and allowlisted frontend `audience`, and can
idempotently revoke it before consumption.

| Route | Permission | Result |
| --- | --- | --- |
| `POST /v1/manage/entries/{id}/previews` | Scoped `view_draft` and `preview` on `{id}` | `201` with `grant_id`, one-time `secret`, `audience`, and `expires_at_ms`. |
| `DELETE /v1/manage/entries/{id}/previews/{grant_id}` | Scoped `preview` or `admin` on `{id}` | `200` with idempotent revocation metadata (`revoked_at_ms`). |

Every preview response (success or error) carries
`Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff`.

## Migration and storage

Stop older processes and run `./sanguine migrate` against `SANGUINE_DB_PATH`
before restarting. Migration 19 adds the Space-scoped `preview_grants` table
and indexes:

- Columns: `id`, `space_id`, `entry_id`, `revision_id`, `audience`,
  `secret_digest`, `issued_by`, `issued_at_ms`, `expires_at_ms`,
  `consumed_at_ms`, and `revoked_at_ms`.
- Primary key: `(space_id, id)`.
- Foreign keys enforce that `(space_id, entry_id, revision_id)` exists in
  `revisions` and `(space_id, issued_by)` exists in `principals`.
- `secret_digest` is a globally unique 64-character lowercase hex SHA-256
  digest computed via Sanguine's audited native platform digest binding
  (CommonCrypto on macOS, OpenSSL on Linux). The raw secret is never persisted
  in SQLite, `audit_events`, `outbox`, or server logs.

## Configure allowed preview audiences

Configure allowlisted external frontend destinations with the
`SANGUINE_PREVIEW_AUDIENCES` environment variable (default `[]`). The value
must be a single UTF-8 JSON array (at most 64 entries) of objects:

```json
[
  {
    "audience": "web",
    "space_id": "<space-id>",
    "principal_id": "<service-principal-id>",
    "handoff_url": "https://preview.example.com/api/preview"
  }
]
```

Each entry is validated strictly at startup by `./sanguine config` and
`./sanguine serve` (invalid configuration exits `2` before binding a socket):

| Field | Rules |
| --- | --- |
| `audience` | Required string, 1–128 characters from `[A-Za-z0-9._-]`, not `.` or `..`. Unique per `space_id`. |
| `space_id` | Required Space identifier (no slashes, control characters, or dot segments). |
| `principal_id` | Required service principal ID provisioned in `space_id` via `./sanguine identity provision --kind service`. Verified active (`kind='service'`, `disabled=0`) inside every issuance transaction. |
| `handoff_url` | Required lowercase `http://` or `https://` URL with a valid host or bracketed IPv6 address and optional port (`1`–`65535`). Credentials (`user:pass@`), query strings (`?`), fragments (`#`), backslashes, whitespace, and control characters are rejected. |
| `origin` | Optional. When omitted, derived canonically from `handoff_url` (`scheme://host[:port]`, lowercased host). When supplied, must be a bare `http://` or `https://` origin matching `handoff_url` exactly. |

Two different Spaces may each define an audience with the same name (`"web"`)
bound to their own `principal_id` and `handoff_url`; grants are always resolved
within the authenticated Space.

## Issue a preview grant

Send `POST /v1/manage/entries/{id}/previews` with a `manage` bearer token,
`Content-Type: application/json`, and no query parameters:

```json
{
  "revision_id": "<revision-id>",
  "audience": "web",
  "ttl_seconds": 120
}
```

- `revision_id` (required): must belong to `{id}` in the authenticated Space.
- `audience` (required): must match an entry in `SANGUINE_PREVIEW_AUDIENCES`
  for the authenticated Space whose `principal_id` is an active `service`
  principal in that Space.
- `ttl_seconds` (optional, default `300`): integer from `1` to `300` seconds
  (strict 5-minute maximum). Values `<= 0`, `> 300`, booleans, floats, strings,
  or `null` return `400`.
- Unknown JSON keys are rejected with `400` (`path: ""`) without reflecting
  key names into error payloads.

On success, Sanguine generates 32 cryptographically random bytes from the OS
random source (64 lowercase hex characters), persists only its SHA-256 digest
and binding metadata, appends a secret-free `preview.issue` audit event
(`target_kind: "preview_grant"`, `target_id: grant_id`, `scope_kind: "entry"`,
`scope_id: entry_id`), and returns `201 Created` with
`Cache-Control: private, no-store`:

```json
{
  "grant_id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  "secret": "<64-char-hex-one-time-secret>",
  "audience": "web",
  "expires_at_ms": 1735520120000
}
```

## Revoke a preview grant

Send `DELETE /v1/manage/entries/{id}/previews/{grant_id}` with a `manage`
bearer token, no query string, and no request body.

- Requires scoped `preview` or `admin` authority on `{id}` (inherited from an
  ancestor Entry or the Space, or granted directly on `{id}`).
- Revocation is idempotent: the first call sets `revoked_at_ms` to the current
  clock time and appends one secret-free `preview.revoke` audit event; repeated
  calls return the exact same `200 OK` payload without updating `revoked_at_ms`
  or duplicating audit rows.
- Returns `Cache-Control: private, no-store` with:

```json
{
  "grant_id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  "entry_id": "<entry-id>",
  "revision_id": "<revision-id>",
  "audience": "web",
  "expires_at_ms": 1735520120000,
  "revoked_at_ms": 1735520025000
}
```

## Permissions and errors

| Status | Code | When |
| --- | --- | --- |
| `400` | `bad_request` / `malformed_json` / `unexpected_body` | Invalid JSON, missing/wrong-type field, unknown key, query string on preview route, or non-empty body on `DELETE`. |
| `400` | `unknown_audience` (`path: "/audience"`) | Audience not configured for this Space, or its configured `principal_id` is missing, disabled, or not a `service` principal. |
| `400` | `invalid_ttl` (`path: "/ttl_seconds"`) | `ttl_seconds < 1` or `ttl_seconds > 300`. |
| `401` | `unauthorized` | Missing, malformed, expired, revoked, or disabled credential (`WWW-Authenticate: Bearer`). |
| `403` | `forbidden` | Non-`manage` token scope (`identity` or `delivery`), or caller holds `view_draft` on `{id}` without `preview` (on `POST`) or without `preview`/`admin` (on `DELETE`). |
| `404` | `not_found` | Entry missing, in another Space, or not visible to caller (anti-enumeration); `revision_id` belongs to another Entry/Space or does not exist; `grant_id` belongs to another Entry/Space or does not exist. |
| `415` | `unsupported_media_type` | Non-JSON `Content-Type` on `POST`. |
| `429` | `rate_limited` | Authentication failure budget exhausted. |

## Security invariants and limitations

- **No raw secrets stored or logged**: Only the 64-character SHA-256 digest is
  persisted in `preview_grants.secret_digest`. Neither `secret` nor
  `secret_digest` is written to `audit_events`, `outbox`, error payloads, or
  `stderr` request logs.
- **No secret reflection in errors**: Error payloads contain only canonical
  error codes and known field pointers. The [MCP server](mcp.md) redacts
  configured tokens, `Authorization: Bearer` headers, URL credentials, and
  inline `secret`/`token` values from all error responses and `stderr`
  diagnostics.
- **Loopback and TLS**: Keep `./sanguine serve` on loopback behind a trusted
  TLS terminator. Blood is pre-alpha and platform cryptography is bound through
  audited OS libraries (`CommonCrypto` / `OpenSSL`) and the OS CSPRNG.

## Disposable example

Run against a temporary database with no side effects:

```sh
set -eu
TMP=$(mktemp -d)
trap 'kill "${PID:-}" 2>/dev/null || true; rm -rf "$TMP"' EXIT
export SANGUINE_DB_PATH="$TMP/preview.sqlite3"
export SANGUINE_MEDIA_DIR="$TMP/media"
export SANGUINE_LISTEN="127.0.0.1:18084"

./sanguine migrate >/dev/null
SPACE=$(./sanguine identity create-space --locale en)
ADMIN=$(./sanguine identity provision --space "$SPACE" --kind user --name Admin)
./sanguine identity first-admin --space "$SPACE" --principal "$ADMIN" >/dev/null
SVC=$(./sanguine identity provision --space "$SPACE" --kind service --name preview-web)
TOKEN=$(./sanguine identity issue --space "$SPACE" --principal "$ADMIN" --scope manage --ttl 300 \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')

export SANGUINE_PREVIEW_AUDIENCES="[{\"audience\":\"web\",\"space_id\":\"$SPACE\",\"principal_id\":\"$SVC\",\"handoff_url\":\"https://preview.example.com/handoff\"}]"
./sanguine config | grep -q "SANGUINE_PREVIEW_AUDIENCES="

./sanguine serve >"$TMP/out" 2>"$TMP/err" &
PID=$!
until grep -q "listening http://$SANGUINE_LISTEN" "$TMP/err"; do sleep 0.05; done

ENTRY_JSON=$(curl -fsS -X POST "http://$SANGUINE_LISTEN/v1/manage/entries" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"type_key":"article","slug":"draft","title":"Draft","content":{"title":"Draft","reading_minutes":2,"featured":false,"category":"guide","author":{"name":"Admin"}}}')
ENTRY_ID=$(printf '%s' "$ENTRY_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')
REV_ID=$(printf '%s' "$ENTRY_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["draft_revision_id"])')

GRANT_JSON=$(curl -fsS -D "$TMP/headers" -X POST "http://$SANGUINE_LISTEN/v1/manage/entries/$ENTRY_ID/previews" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d "{\"revision_id\":\"$REV_ID\",\"audience\":\"web\",\"ttl_seconds\":120}")
grep -qi "^Cache-Control: private, no-store" "$TMP/headers"
GRANT_ID=$(printf '%s' "$GRANT_JSON" | python3 -c 'import json,sys; print(json.load(sys.stdin)["grant_id"])')

curl -fsS -X DELETE "http://$SANGUINE_LISTEN/v1/manage/entries/$ENTRY_ID/previews/$GRANT_ID" \
  -H "Authorization: Bearer $TOKEN" | grep -q "\"grant_id\":\"$GRANT_ID\""
```
