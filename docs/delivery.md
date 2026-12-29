# Deliver published Entries

Send one `Authorization: Bearer TOKEN` header from a frontend server.
These routes accept `GET` without a body. `HEAD` applies the same checks
and returns the same status and headers without a body.

| Route | Result |
| --- | --- |
| `/v1/delivery/entries/{id}` | One published Entry by ID. No query parameters. |
| [`/v1/delivery/entries`](#browse-published-entries) | A page of published Entries. |
| [`/v1/delivery/resolve?path=/guide`](#resolve-a-path) | One published Entry by path. |

The service returns JSON and leaves rendering to the client.

## Credentials and migration

Stop older processes and run `./sanguine migrate` against the intended
`SANGUINE_DB_PATH` before restarting. Migration 17 adds the `delivery`
scope and preserves existing credentials, revocations and edit leases.
It grants no new access to existing tokens.

Use [local administration](identity.md#local-administration) to provision
a dedicated principal with `--kind service` and issue a credential with
`--scope delivery`. A user principal is ineligible and issuance exits 1.
The credential selects exactly one Space. Request headers cannot override
it. A service needs no editorial grants. A delivery token cannot read
`/v1/manage/me` or any other management route. A `manage` or `identity`
token cannot read delivery, even for an administrator or service in the
same Space.

Keep the credential on the server. Store the credential ID for rotation or
revocation. Use [MCP](mcp.md) with `SANGUINE_DELIVERY_TOKEN` or pass the
token in the HTTP header from a trusted process. Never put it in a URL,
browser bundle or log. The [loopback service](transport.md) rejects Origin
headers and requires a trusted TLS terminator for remote use. Blood is
pre-alpha.

## Published JSON

A successful read returns `200 application/json` with `Cache-Control: no-store`.
The [complete example](delivery-example.json) shows a `linked_article` v2
with two levels of Composition, deliberately unsorted Part IDs and a
rich-text link. The example uses short IDs for readability. The HTTP and
MCP tests substitute generated IDs and the actual publication time.

- `id` and `space_id` identify the Entry. `revision_id`, `type`,
  `schema_version`, `slug` and `title` describe the published revision.
  Saving a later draft leaves this response unchanged.
- `path` is the published reservation, or `null` for a reusable Entry.
  `published_at_ms` is the publication time in UTC Unix milliseconds.
  Older migrated publications with no recorded time use zero.
- `content` is a JSON object. The published schema version's
  [public field policy](schemas.md#per-field-visibility-writeability-and-delivery-policy)
  applies inside records and Parts. Public bylines are content. The actor,
  draft pointers, lease, review, schedule and discussion metadata stay private.
  Composition arrays retain order, Part IDs and kinds. Rich text stays
  structured JSON. [Invisible references](reusable-entries.md) lose their
  target IDs. A Part requiring a hidden target is omitted, and an invisible
  rich-text link retains its inline children.

The handler rechecks the credential inside a read-only SQLite snapshot.
The [delivery module](../src/domain/delivery.blood) uses
`sanguine.entries.read_published` and the public resolver in that same
snapshot for the published pointer, revision, ancestors and references.
Nested snapshot calls reuse the outer transaction. The Space root may
remain unpublished as a container. Every other ancestor must be published.
Restrictions and archival apply at every level, including the root.
A request already reading its snapshot can finish after a concurrent
change. The next request sees the committed change.

## Browse published Entries

`GET /v1/delivery/entries?type=index&limit=1` returns the newest visible
index. Each item uses the exact detail projection. For a Space with one
published index the response looks like this, with IDs shortened.

```json
{
  "items": [
    {
      "id": "article", "space_id": "site", "type": "index", "schema_version": 1,
      "slug": "guide", "path": "/guide", "title": "Field guide",
      "published_at_ms": 1000, "revision_id": "first", "content": {}
    }
  ],
  "next_cursor": null
}
```

All parameters are optional and may appear once.

| Parameter | Meaning |
| --- | --- |
| `type` | Exact schema key, 1–64 lowercase ASCII letters, digits, underscores or hyphens. |
| `parent_id` | Only direct children of this Entry. Accepts 1–128 printable ASCII characters without spaces. Omit to browse the whole Space. |
| `limit` | Page size from 1 to 100. Defaults to 20. |
| `cursor` | Opaque continuation from the preceding response, up to 512 characters. |

Sort by `published_at_ms` descending, then `id` ascending in binary order.
Reusable Entries participate with `path: null`. A valid filter with no
visible matches returns `{"items":[],"next_cursor":null}`. There is no
total count. Hidden results never consume page slots or generate a cursor.

Pass a non-null `next_cursor` back as `cursor` with the same Space, `type`
and `parent_id`. You may change `limit`. Each page reads a fresh snapshot.
If the content changes, a new publication ahead of your cursor requires
a new traversal. The cursor continues after the last returned sort key,
even if that Entry has since been withdrawn.

All workers in one service process share a random key for platform
HMAC-SHA256 verification (CommonCrypto on macOS, OpenSSL on Linux).
A service restart invalidates cursors. Keep a traversal on one process.
A malformed, altered or mismatched cursor returns `400`. Retry
from the first page without a cursor. No additional migration or key
configuration is required.

## Resolve a path

`GET /v1/delivery/resolve?path=guide%2F%2F` resolves to `/guide` and
returns the Entry object shown inside `items` above. The lookup uses
the published path reservation in the Space root's locale with no fallback.
Saving a draft rename keeps the old public URL. Publishing the rename
switches the reservation atomically. For a move between parents, withdraw,
[move and republish](entries.md). Reusable Entries have no reservation.

Send exactly one `path`. Encode it as a UTF-8 query value once. Both the
decoded input and normalized path must occupy 1–2048 UTF-8 bytes.
Add a leading slash if missing, collapse runs of slashes and remove
trailing slashes except at the root. Preserve case and internal spaces.
Reject `.` and `..` segments, surrounding segment whitespace, C0 and C1
controls, DEL, backslash, percent, question mark and hash.

| Query | Outcome |
| --- | --- |
| `path=guide//map/` or `path=%2Fguide%2Fmap` | Look up `/guide/map`. |
| `path=///` | Look up `/`. An unpublished root returns `404`. |
| `path=caf%C3%A9%20%2B%20tea` | Look up `/café + tea`. |
| `path=guide/%2E%2E/map`, `path=%00` or `path=` | Return `400` with `{"error":{"code":"bad_request","path":""}}`. |

## Errors

An eligible caller gets exactly `404` and
`{"error":{"code":"not_found","path":""}}` for missing, foreign, draft-only,
withdrawn, archived or restricted Entries and hidden branches. The same
response covers an unusable publication, such as a missing schema, invalid
persisted content or a routable Entry without a reserved path.

| Status | Meaning |
| --- | --- |
| 400 | Invalid, duplicate or unknown query parameter, or unexpected JSON body |
| 401 | Missing, invalid, expired or revoked credential, or a disabled service |
| 403 | Wrong scope, wrong principal kind or an Origin header |
| 405 | Unsupported method on a delivery route |
| 429 | Shared authentication failure budget exhausted |
| 500 | Internal failure, including unavailable storage |

See [transport limits](transport.md#limits-and-access) for framing errors
and the [OpenAPI contract](openapi.json) for the response schema.

## Try it locally

Run from the repository root after building `./sanguine`. This example
creates a disposable Space, publishes an Entry and reads it through a
separate service credential. Only the public response is printed.

```sh
PYTHONPATH=tests python3 -B - <<'PY'
import json, os, subprocess
from local_http import BINARY, local_server

with local_server() as server:
    def cli(*args):
        env = dict(os.environ, SANGUINE_DB_PATH=str(server.db))
        return subprocess.check_output([BINARY, *args], env=env, text=True).strip()

    cli("migrate")
    space = cli("identity", "create-space", "--locale", "en")
    def identity(action, *args):
        return cli("identity", action, "--space", space, *args)

    owner = identity("provision", "--kind", "user", "--name", "Owner")
    identity("first-admin", "--principal", owner)
    service = identity("provision", "--kind", "service", "--name", "Website")
    def auth(principal, scope):
        issued = identity("issue", "--principal", principal, "--scope", scope, "--ttl", "300")
        return {"Authorization": "Bearer " + json.loads(issued)["token"]}

    editor = auth(owner, "manage")
    editor["Content-Type"] = "application/json"
    reader = auth(service, "delivery")
    draft = server.request("POST", "/v1/manage/entries", json.dumps({
        "type_key": "index", "slug": "guide", "title": "Field guide", "content": {}
    }).encode(), editor).json()
    path = "/v1/delivery/entries/" + draft["id"]
    assert server.request("GET", path, headers=reader).status == 404
    live = server.request("POST", f"/v1/manage/entries/{draft['id']}/publish", json.dumps({
        "expected_version": draft["version"], "revision_id": draft["draft_revision_id"]
    }).encode(), editor)
    assert live.status == 200
    reply = server.request("GET", path, headers=reader)
    assert reply.status == 200 and reply.json()["revision_id"] == draft["draft_revision_id"]
    assert server.request("HEAD", path, headers=reader).body == b""
    page = server.request("GET", "/v1/delivery/entries?type=index&limit=1", headers=reader)
    assert page.json() == {"items": [reply.json()], "next_cursor": None}
    resolved = server.request("GET", "/v1/delivery/resolve?path=guide%2F%2F", headers=reader)
    assert resolved.body == reply.body
    print(json.dumps(page.json()))
PY
```

Run `blood test`, `python3 -B tests/test_delivery.py`,
`python3 -B tests/test_delivery_browse.py` and
`(cd mcp && npm test)` for the regression suite.
