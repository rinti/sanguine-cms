# Short-lived preview grants and exchange

Sanguine stays strictly headless and JSON-only and never renders HTML previews.
To preview an exact saved revision **or** an unsaved candidate edit on an
external frontend without exposing editor credentials or creating a revision:

1. An authorized editor issues a short-lived, single-use **preview grant** bound
   to one Space, Entry, allowlisted frontend `audience`, and either a saved
   `revision_id` or a validated ephemeral `candidate` snapshot
   (`POST /v1/manage/entries/{id}/previews`).
2. The browser hands the opaque `secret` to the configured external frontend
   via a cross-document **POST** (never in query strings or URL fragments).
3. The external frontend server exchanges the grant server-to-server using its
   dedicated `preview`-scoped service bearer token
   (`POST /v1/preview/exchange`), atomically consuming the grant, deleting any
   bound unsaved snapshot, and receiving the pinned revision or candidate in the
   shared [delivery JSON](delivery.md) shape.

| Route | Auth & Permission | Result |
| --- | --- | --- |
| `GET /v1/manage/entries/{id}/preview-destinations` | `manage` with `view_draft` and `preview` on the Entry | `200` with active destinations in configuration order. |
| `POST /v1/manage/entries/{id}/previews` | `manage` token with `view_draft` + `preview` (`revision_id`) or `edit_own`/`edit_any` + `preview` (`candidate`) on `{id}` | `201` with `grant_id`, one-time `secret`, `audience`, and `expires_at_ms`. |
| `DELETE /v1/manage/entries/{id}/previews/{grant_id}` | `manage` token with scoped `preview` or `admin` on `{id}` | `200` with idempotent revocation metadata (`revoked_at_ms`) and immediate erasure of any bound candidate snapshot. |
| `POST /v1/preview/exchange` | Service token (`--scope preview`) matching grant Space & audience | `200` with the bound unsaved snapshot (when present) or pinned revision in shared delivery JSON shape. |

Every preview response (success or error, including early transport errors)
carries `Cache-Control: private, no-store` and
`X-Content-Type-Options: nosniff`.

Saved and candidate previews show [linked media](media.md#link-media-to-entries)
on the root revision when the issuer still holds folder `media` at exchange.
This includes unreleased assets. Variant URLs point to management routes
that require a separate authorized management credential. Exchange grants
no byte access. Expanded Entries follow public delivery rules. Candidates
validate folder access and type constraints without recording usage.

## Migration and storage

Stop older processes and run `./sanguine migrate` against `SANGUINE_DB_PATH`
before restarting:

- **Migration 19** adds the Space-scoped `preview_grants` table and indexes:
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
- **Migration 20** widens `credentials.scope` to accept `'preview'` (preserving
  all existing credentials and edit leases). Preview credentials are strictly
  service-only (`--kind service`) and cannot access `/v1/manage/*` or
  `/v1/delivery/*`.
- **Migration 21** adds the Space-scoped `preview_snapshots` table linked 1-to-1
  to `preview_grants`:
  - Columns: `grant_id`, `space_id`, `entry_id`, `base_revision_id`,
    `snapshot_json`, and `expires_at_ms`.
  - Primary key: `(space_id, grant_id)`.
  - Foreign keys link `(space_id, grant_id)` to `preview_grants(space_id, id)`
    with `ON DELETE CASCADE` and `(space_id, entry_id, base_revision_id)` to
    `revisions(space_id, entry_id, id)`.
  - A `CHECK` constraint caps `snapshot_json` at `262144` UTF-8 bytes (256 KiB),
    and a settlement trigger (`prune_preview_snapshot_on_grant_settle`) plus
    explicit transactional `DELETE` statements automatically remove snapshots
    when a grant is consumed or revoked.
  - Expiry indexes (`(expires_at_ms, space_id, grant_id)` and
    `(space_id, expires_at_ms)`) back deterministic restart-safe expiry cleanup.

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
| `principal_id` | Required service principal ID provisioned in `space_id` via `./sanguine identity provision --kind service`. Verified active (`kind='service'`, `disabled=0`) inside every issuance transaction and matched against the authenticated caller on exchange. |
| `handoff_url` | Required lowercase `http://` or `https://` URL with a valid host or bracketed IPv6 address and optional port (`1`–`65535`). Credentials (`user:pass@`), query strings (`?`), fragments (`#`), backslashes, whitespace, and control characters are rejected. |
| `origin` | Optional. When omitted, derived canonically from `handoff_url` (`scheme://host[:port]`, lowercased host). When supplied, must be a bare `http://` or `https://` origin matching `handoff_url` exactly. |

Provision a dedicated `preview` service credential for that principal with
[local administration](identity.md#local-administration):

```sh
SVC=$(./sanguine identity provision --space "$SPACE" --kind service --name preview-web)
./sanguine identity issue --space "$SPACE" --principal "$SVC" --scope preview --ttl 86400
```

Two different Spaces may each define an audience with the same name (`"web"`)
bound to their own `principal_id` and `handoff_url`; grants are always resolved
within the authenticated Space.

## Browser handoff setup

1. Configure each audience as above and restart the API. Use a separate
   origin from the admin and an exact HTTP(S) endpoint that accepts POST
   directly. Use HTTPS beyond local loopback. If the admin host sets a
   Content Security Policy, allow those endpoints in `form-action`.
2. On the external frontend, accept a form with content type
   `application/x-www-form-urlencoded` and a single `secret` field. Reject
   GET and unexpected fields. Do not redirect the POST,
   log request bodies or copy the secret to a URL. Keep the service token
   exclusively on this server. [Exchange the grant](#exchange-a-preview-grant)
   once, render escaped content and set `Cache-Control: private, no-store`.
   Show a generic unavailable page on a denied exchange, including reloads.
3. In the [Entry editor](admin.md#preview-an-entry-on-a-frontend), choose
   **Preview**. The admin reads `GET /v1/manage/entries/{id}/preview-destinations`
   without a body or query. The response includes only audience names and
   URLs for active services in the caller's Space. For the configuration
   above the response is
   `[{"audience":"web","handoff_url":"https://preview.example.com/api/preview"}]`.
   An empty list is `[]`. Missing preview rights return `403` and
   hidden or foreign Entries return `404`.

The admin checks the selected audience against the grant and fetches the
allowlist again before the initial handoff. The exact audience and URL
must match the latest list, including for a blocked-tab retry. The browser
submits a temporary POST form with `target="_blank"` and `rel="noopener"`.
Only the secret goes in the body. The editor bearer stays on same-origin
management requests. The admin retains grants in memory for retries and
revocation until expiry (default 300 seconds) or editor teardown. A countdown
shows time remaining, even if the frontend has already consumed the grant.
No additional migration is needed for discovery.

## Issue a preview grant

Send `POST /v1/manage/entries/{id}/previews` with a `manage` bearer token,
`Content-Type: application/json`, and no query parameters. Supply **either**
`revision_id` (saved preview) **or** `candidate` (unsaved preview). Requests
supplying both or neither are rejected with `400`.

### Saved revision preview

```json
{
  "revision_id": "<revision-id>",
  "audience": "web",
  "ttl_seconds": 120
}
```

- `revision_id`: must belong to `{id}` in the authenticated Space (requires
  scoped `view_draft` and `preview` on `{id}`).
- `audience` (required): must match an entry in `SANGUINE_PREVIEW_AUDIENCES`
  for the authenticated Space whose `principal_id` is an active `service`
  principal in that Space.
- `ttl_seconds` (optional, default `300`): integer from `1` to `300` seconds
  (strict 5-minute maximum). Values `<= 0`, `> 300`, booleans, floats, strings,
  or `null` return `400`.
- Unknown JSON keys are rejected with `400` (`path: ""` or `"/candidate"`)
  without reflecting key names into error payloads.

### Unsaved candidate preview

```json
{
  "candidate": {
    "base_revision_id": "<current-draft-revision-id>",
    "expected_version": 1,
    "title": "Unsaved Draft Title",
    "content": {
      "title": "Unsaved Draft Title",
      "reading_minutes": 4,
      "featured": false,
      "category": "guide",
      "author": { "name": "Editor" }
    }
  },
  "audience": "web",
  "ttl_seconds": 120
}
```

- Requires **both** `edit_own` (as an Entry owner) or `edit_any` **and**
  `preview` (plus `view_draft`) on `{id}`.
- `candidate.base_revision_id` and `candidate.expected_version` must match the
  Entry's current draft head (`409 version_conflict` on stale base; `409
  entry_archived` if the Entry is archived).
- `candidate.slug` is optional (defaults to the Entry's current slug).
- Runs full schema, Composition, nested Part, `rich_text`, Entry reference
  (with live `view_draft` on writable references), and [field-write permission](schemas.md#per-field-visibility-writeability-and-delivery-policy)
  validation:
  - Invalid candidate fields return `400` with a `/candidate/...` JSON Pointer.
  - Attempts to modify hidden or read-only fields return `403 field_forbidden`
    with a `/candidate/content/...` JSON Pointer; omitting protected fields
    preserves their server-side values from `base_revision_id`.
- Enforces a strict `262144`-byte (256 KiB) payload cap on both the raw
  `candidate` object and the normalized snapshot (`413 candidate_too_large`,
  `path: "/candidate"`).
- Persists the immutable normalized snapshot solely in `preview_snapshots`
  bound 1-to-1 to this grant (`preview_grants.revision_id = base_revision_id`).
  Multiple simultaneous independent candidate grants on the same Entry are
  supported without requiring an edit lease.
- Never appends to `revisions`, `entry_references`, `public_search_docs`,
  `review_requests`, `discussion_threads`, or publication events, and never
  writes candidate content or titles into `audit_events` or server logs.

On success (saved or candidate), Sanguine opportunistically purges expired
preview snapshots in the Space, generates 32 cryptographically random bytes from
the OS random source (64 lowercase hex characters), persists only its SHA-256
digest and binding metadata, appends a secret-free, candidate-content-free
`preview.issue` audit event (`target_kind: "preview_grant"`, `target_id:
grant_id`, `scope_kind: "entry"`, `scope_id: entry_id`), and returns `201
Created` with `Cache-Control: private, no-store`:

```json
{
  "grant_id": "a1b2c3d4e5f60718293a4b5c6d7e8f90",
  "secret": "<64-char-hex-one-time-secret>",
  "audience": "web",
  "expires_at_ms": 1735520120000
}
```

## Exchange a preview grant

From the authenticated external frontend server, send `POST /v1/preview/exchange`
with its dedicated `preview`-scoped service bearer token,
and `Content-Type: application/json`. Only [locale and fallback](locales.md#read-a-locale)
are accepted in the query. Specify the grant Entry's locale to preview its
draft if it differs from the Space default. Other locales can select only
visible publications. An invalid query or missing translation leaves the
grant usable. Always send the secret in the JSON body.

```json
{
  "secret": "<64-char-hex-one-time-secret>",
  "expand": 1
}
```

- `secret` (required): opaque one-time secret in the JSON body only.
- `expand` (optional, default `0`): integer from `0` to `3` controlling
  public-only reference expansion (same bounds and limits as
  [delivery expansion](delivery.md#expand-references)).

Inside one atomic SQLite `BEGIN IMMEDIATE` write transaction, Sanguine:

1. Computes the SHA-256 digest of `secret` and verifies it against the stored
   `secret_digest` using constant-time comparison (`timingsafe_bcmp` /
   `CRYPTO_memcmp`).
2. Verifies the grant's `space_id` matches the authenticated service credential,
   the grant's `audience` is configured in `SANGUINE_PREVIEW_AUDIENCES` for the
   authenticated service principal, the grant is unconsumed, unrevoked, and
   unexpired (`now < expires_at_ms`), the issuing principal is still active
   (`disabled = 0`) and still holds `preview` and `view_draft` permissions on
   the Entry (plus live `edit_own`/`edit_any` when a bound candidate snapshot is
   present), and the pinned `revision_id` still belongs to the Entry.
3. Marks `consumed_at_ms = now` atomically (`WHERE consumed_at_ms IS NULL AND
   revoked_at_ms IS NULL`) so concurrent exchanges of one grant can never
   double-consume, atomically deletes any bound `preview_snapshots` row, and
   purges expired snapshots in the Space (`expires_at_ms <= now`). Even if an
   authenticated service caller presents an expired or denied secret, expired
   snapshots in its Space are still purged before returning uniform `404`.
4. Appends a secret-free, candidate-content-free `preview.exchange` audit event
   (`actor_id` = frontend service principal, `target_kind: "preview_grant"`,
   `target_id: grant_id`, `revision_id`, `scope_kind: "entry"`, `scope_id:
   entry_id`).
5. Projects the bound unsaved candidate snapshot (when present, with
   `published_at_ms: null` and `revision_id` set to `base_revision_id`) or the
   exact pinned saved revision using the shared delivery JSON structure:
   - Respects [field visibility policies](schemas.md#per-field-visibility-writeability-and-delivery-policy)
     (stripping all `public: false` fields and any field unreadable by the
     issuing principal).
   - Redacts invisible, unpublished, withdrawn, archived, restricted, and
     cross-Space reference targets at every depth (including `expand: 0`).
   - When `expand > 0`, expands only **publicly visible** published references
     into `included` (never leaking unauthorized or unpublished drafts via
     expansion), enforcing the shared `50`-target and `1 MiB` response limits.
   - Leaves the pinned revision immutable even if newer drafts are saved or
     published after grant issuance.

Example `200 OK` response (`Cache-Control: private, no-store`):

```json
{
  "id": "<entry-id>",
  "space_id": "<space-id>",
  "type": "article",
  "schema_version": 1,
  "slug": "draft-story",
  "path": null,
  "title": "Draft Story v1",
  "published_at_ms": null,
  "revision_id": "<pinned-revision-id>",
  "requested_locale": "en", "resolved_locale": "en", "available_locales": [],
  "content": {
    "title": "Draft Story v1",
    "reading_minutes": 4,
    "featured": false,
    "category": "guide",
    "author": {
      "name": "Admin"
    }
  }
}
```

### Uniform anti-probing failures

To prevent callers from probing whether a grant exists, expired, was revoked,
was already consumed, belongs to another audience/Space, or lost issuer
authorization, `POST /v1/preview/exchange` returns the **exact same** HTTP `404`
response for all of those states:

```json
{"error":{"code":"not_found","path":""}}
```

Every error response carries `Cache-Control: private, no-store`.

## Revoke a preview grant

Send `DELETE /v1/manage/entries/{id}/previews/{grant_id}` with a `manage`
bearer token, no query string, and no request body.

- Requires scoped `preview` or `admin` authority on `{id}` (inherited from an
  ancestor Entry or the Space, or granted directly on `{id}`).
- Revocation is idempotent: the first call sets `revoked_at_ms` to the current
  clock time, atomically deletes any bound `preview_snapshots` row, and appends
  one secret-free `preview.revoke` audit event; repeated calls return the exact
  same `200 OK` payload without updating `revoked_at_ms` or duplicating audit
  rows.

## Restart-safe expiry cleanup

Unsaved snapshot expiration timestamps (`expires_at_ms`) are persisted in
SQLite rather than held in process memory, so cleanup survives server restarts:

- **Opportunistic cleanup**: Every preview grant issuance and preview exchange
  (including authenticated attempts against expired grants) deletes expired
  snapshots (`expires_at_ms <= now`) in the authenticated Space.
- **Local CLI cleanup**: Operators and scheduled local maintenance tasks can
  purge expired snapshots across all Spaces or one Space deterministically:

```sh
./sanguine jobs clean-previews
./sanguine jobs clean-previews --space "$SPACE"
```

Both commands print `{"purged_snapshots":<count>}` and exit `0` (or `2` if
`--space` is invalid or does not exist).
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
| `400` | `bad_request` / `malformed_json` / `unexpected_body` | Invalid JSON, missing/wrong-type field, unknown key, supplying both or neither of `revision_id`/`candidate`, out-of-range `expand`, unsupported query parameters (including `?secret=...`), or non-empty body on `DELETE`. |
| `400` | Schema/draft validation codes (`invalid_draft`, `missing_required`, `invalid_rich_text`, `invalid_entry_ref`, etc.) | Invalid unsaved `candidate` title, slug, schema constraint, Composition/nested Part, `rich_text`, or Entry reference (`path: "/candidate/..."`). |
| `400` | `unknown_audience` (`path: "/audience"`) | Audience not configured for this Space, or its configured `principal_id` is missing, disabled, or not a `service` principal (issuance only). |
| `400` | `invalid_ttl` (`path: "/ttl_seconds"`) | `ttl_seconds < 1` or `ttl_seconds > 300` (issuance only). |
| `401` | `unauthorized` | Missing, malformed, expired, revoked, or disabled bearer credential (`WWW-Authenticate: Bearer`). |
| `403` | `forbidden` / `field_forbidden` | Wrong token scope (for example `manage`/`delivery`/`identity` on `/v1/preview/exchange`, or `preview` on `/v1/manage/*` or `/v1/delivery/*`), caller lacks required `preview`/`edit`/`admin` action on management preview routes, or candidate attempts to modify a hidden or read-only field (`field_forbidden` with `path: "/candidate/content/..."`). |
| `404` | `not_found` | On management routes: Entry, `revision_id`, or `grant_id` missing, cross-Entry, cross-Space, or hidden. On `POST /v1/preview/exchange`: uniform response for unknown, expired, revoked, consumed, wrong-audience, cross-Space, disabled-issuer, or issuer-permission-revoked grants. |
| `409` | `version_conflict` / `entry_archived` | Candidate `base_revision_id` or `expected_version` does not match the Entry's current draft head, or Entry is archived. |
| `413` | `candidate_too_large` / `body_too_large` / `expansion_limit` / `response_too_large` | Unsaved `candidate` exceeds the `262144`-byte (256 KiB) cap (`path: "/candidate"`), HTTP request body exceeds `SANGUINE_MAX_BODY_BYTES`, or preview reference expansion exceeds `50` unique targets or `1 MiB` serialized response bytes. |
| `415` | `unsupported_media_type` | Non-JSON `Content-Type` on `POST`. |
| `429` | `rate_limited` | Authentication failure budget exhausted. |

## Security invariants and limitations

- **No raw secrets stored or logged**: Only the 64-character SHA-256 digest is
  persisted in `preview_grants.secret_digest`. Neither `secret` nor
  `secret_digest` is written to `audit_events`, `outbox`, error payloads, or
  `stderr` request logs.
- **No secret reflection in errors**: Error payloads contain only canonical
  error codes and known field pointers. The [MCP server](mcp.md) redacts
  configured tokens (`SANGUINE_API_TOKEN`, `SANGUINE_DELIVERY_TOKEN`,
  `SANGUINE_PREVIEW_TOKEN`), `Authorization: Bearer` headers, URL credentials,
  and inline `secret`/`token` values from all error responses and `stderr`
  diagnostics.
- **Loopback and TLS**: Keep `./sanguine serve` on loopback behind a trusted
  TLS terminator. Blood is pre-alpha and platform cryptography is bound through
  audited OS libraries (`CommonCrypto` / `OpenSSL`) and the OS CSPRNG.

## Disposable external frontend POST handoff example

This self-contained Python 3 example runs against a disposable `./sanguine serve`
process and a minimal local external frontend server (zero HTML rendering in
Blood). It demonstrates:

1. Issuing a preview grant as an editor (`manage` token).
2. A browser submitting the one-time `secret` strictly via `POST` form body
   (zero secrets in URLs) to the external frontend server.
3. The external frontend server exchanging the grant server-to-server via
   `POST /v1/preview/exchange` with its `preview`-scoped service credential and
   rendering the pinned revision.
4. Verifying replay denial on a second handoff attempt.

```sh
PYTHONPATH=tests python3 -B - <<'PY'
import html, http.server, json, os, subprocess, tempfile, threading, urllib.parse, urllib.request
from pathlib import Path
from local_http import BINARY, local_server

with tempfile.TemporaryDirectory() as tmp:
    db = Path(tmp) / "preview.sqlite3"
    media = Path(tmp) / "media"
    env = dict(os.environ, SANGUINE_DB_PATH=str(db), SANGUINE_MEDIA_DIR=str(media))
    cli = lambda *a: subprocess.check_output([BINARY, *a], env=env, text=True).strip()

    cli("migrate")
    space = cli("identity", "create-space", "--locale", "en")
    admin = cli("identity", "provision", "--space", space, "--kind", "user", "--name", "Admin")
    cli("identity", "first-admin", "--space", space, "--principal", admin)
    svc = cli("identity", "provision", "--space", space, "--kind", "service", "--name", "preview-web")
    manage_token = json.loads(cli("identity", "issue", "--space", space, "--principal", admin, "--scope", "manage", "--ttl", "300"))["token"]
    preview_token = json.loads(cli("identity", "issue", "--space", space, "--principal", svc, "--scope", "preview", "--ttl", "300"))["token"]

    # Minimal external frontend server that receives a browser POST handoff (no secrets in URLs)
    # and exchanges the grant server-to-server with Sanguine's JSON API.
    sanguine_base = {}
    class FrontendHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass
        def do_POST(self):
            if self.path != "/preview-handoff":
                self.send_error(404)
                return
            length = int(self.headers.get("Content-Length", "0"))
            form = urllib.parse.parse_qs(self.rfile.read(length).decode("utf-8"))
            secret = (form.get("secret") or [""])[0]
            req = urllib.request.Request(
                f"{sanguine_base['url']}/v1/preview/exchange",
                data=json.dumps({"secret": secret}).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {preview_token}",
                    "Content-Type": "application/json",
                },
                method="POST",
            )
            try:
                with urllib.request.urlopen(req, timeout=5) as resp:
                    doc = json.loads(resp.read().decode("utf-8"))
                    page = f"<!doctype html><h1>{html.escape(doc['title'])}</h1>"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Cache-Control", "private, no-store")
                    self.end_headers()
                    self.wfile.write(page.encode("utf-8"))
            except urllib.error.HTTPError as err:
                self.send_response(err.code)
                self.send_header("Cache-Control", "private, no-store")
                self.end_headers()
                self.wfile.write(b"Preview unavailable")

    frontend = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FrontendHandler)
    fe_port = frontend.server_address[1]
    fe_thread = threading.Thread(target=frontend.serve_forever, daemon=True)
    fe_thread.start()
    try:
        audiences = [{
            "audience": "web",
            "space_id": space,
            "principal_id": svc,
            "handoff_url": f"http://127.0.0.1:{fe_port}/preview-handoff",
        }]
        with local_server(
            database=db, media_dir=media, timeout_ms=4000,
            extra_env={"SANGUINE_PREVIEW_AUDIENCES": json.dumps(audiences)},
        ) as srv:
            sanguine_base["url"] = f"http://{srv.host}:{srv.port}"
            hdrs = {"Authorization": f"Bearer {manage_token}", "Content-Type": "application/json"}
            created = srv.request("POST", "/v1/manage/entries", json.dumps({
                "type_key": "article", "slug": "draft-preview", "title": "Draft Preview v1",
                "content": {"title": "Draft Preview v1", "reading_minutes": 3, "featured": False, "category": "guide", "author": {"name": "Admin"}},
            }).encode("utf-8"), hdrs)
            assert created.status == 201, created.body
            entry = created.json()

            destinations = srv.request("GET", f"/v1/manage/entries/{entry['id']}/preview-destinations", b"", hdrs)
            assert destinations.status == 200
            assert destinations.json() == [{"audience": "web", "handoff_url": audiences[0]["handoff_url"]}]
            endpoint = destinations.json()[0]["handoff_url"]

            grant_resp = srv.request("POST", f"/v1/manage/entries/{entry['id']}/previews", json.dumps({
                "revision_id": entry["draft_revision_id"], "audience": "web", "ttl_seconds": 120,
            }).encode("utf-8"), hdrs)
            assert grant_resp.status == 201, grant_resp.body
            secret = grant_resp.json()["secret"]

            # Browser posts the secret strictly in the form body (zero secrets in URL).
            handoff_req = urllib.request.Request(
                endpoint,
                data=urllib.parse.urlencode({"secret": secret}).encode("utf-8"),
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                method="POST",
            )
            with urllib.request.urlopen(handoff_req, timeout=5) as rendered:
                body = rendered.read().decode("utf-8")
                assert rendered.status == 200 and "<h1>Draft Preview v1</h1>" in body

            # Replay is rejected with 404.
            try:
                urllib.request.urlopen(handoff_req, timeout=5)
                raise AssertionError("expected replay failure")
            except urllib.error.HTTPError as err:
                assert err.code == 404

            # Issue and exchange an unsaved candidate preview without creating a new revision.
            cand_resp = srv.request("POST", f"/v1/manage/entries/{entry['id']}/previews", json.dumps({
                "candidate": {
                    "base_revision_id": entry["draft_revision_id"],
                    "expected_version": entry["version"],
                    "title": "Unsaved Candidate v2",
                    "content": {"title": "Unsaved Candidate v2", "reading_minutes": 6, "featured": True, "category": "release", "author": {"name": "Admin"}},
                },
                "audience": "web",
                "ttl_seconds": 120,
            }).encode("utf-8"), hdrs)
            assert cand_resp.status == 201, cand_resp.body
            cand_handoff = urllib.request.Request(
                endpoint,
                data=urllib.parse.urlencode({"secret": cand_resp.json()["secret"]}).encode("utf-8"),
                headers={"Content-Type": "application/x-www-form-urlencoded"},
                method="POST",
            )
            with urllib.request.urlopen(cand_handoff, timeout=5) as rendered:
                assert rendered.status == 200 and "<h1>Unsaved Candidate v2</h1>" in rendered.read().decode("utf-8")

            revs = srv.request("GET", f"/v1/manage/entries/{entry['id']}/revisions", b"", {"Authorization": f"Bearer {manage_token}"})
            assert len(revs.json()["items"]) == 1
            assert json.loads(cli("jobs", "clean-previews", "--space", space)) == {"purged_snapshots": 0}
            print("PREVIEW EXCHANGE EXAMPLE OK")
    finally:
        frontend.shutdown()
        frontend.server_close()
PY
```

## Headless Blood client example

For a compiled Blood server-to-server client that exercises
`POST /v1/preview/exchange` alongside published delivery discovery, typed
Composition/`rich_text`/asset traversal, `If-None-Match` (`304`) revalidation,
and `401`/`404` error handling, see
[src/examples/headless_client.blood](../src/examples/headless_client.blood) and
the [headless Blood client section in the delivery guide](delivery.md#headless-blood-client-example).

Provide `SANGUINE_API_URL`, `SANGUINE_DELIVERY_TOKEN`,
`SANGUINE_PREVIEW_TOKEN`, and the one-time `SANGUINE_PREVIEW_SECRET` via
environment variables (never command arguments or URLs):

```sh
SANGUINE_API_URL=http://127.0.0.1:8080 \
SANGUINE_DELIVERY_TOKEN="$DELIVERY_TOKEN" \
SANGUINE_PREVIEW_TOKEN="$PREVIEW_TOKEN" \
SANGUINE_PREVIEW_SECRET="$PREVIEW_SECRET" \
blood run sanguine.example.headless_client.main
```

The client submits `{"secret": "...", "expand": 1}` to
`POST /v1/preview/exchange` using `SANGUINE_PREVIEW_TOKEN`, asserts
`Cache-Control: private, no-store` and `X-Request-ID`, decodes the returned
draft JSON without rendering HTML, and redacts all credentials and secrets
from diagnostics. Run `python3 -B tests/test_contract.py -v` to verify the
example, OpenAPI schema conformance, and zero secret leakage end to end.
