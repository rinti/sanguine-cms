# Deliver published Entries

Send one `Authorization: Bearer TOKEN` header from a frontend server.
These routes accept `GET` without a body. `HEAD` applies the same checks
and returns the same status and headers without a body.

| Route | Result |
| --- | --- |
| `/v1/delivery/entries/{id}` | One published Entry by ID. Optional `expand` (`0`–`3`). |
| [`/v1/delivery/entries`](#browse-published-entries) | A page of published Entries. Optional `type`, `parent_id`, `expand`, `limit`, `cursor`. |
| [`/v1/delivery/resolve?path=/guide`](#resolve-a-path) | One published Entry by path. Optional `expand` (`0`–`3`). |
| [`/v1/delivery/search?q=guide`](#search-published-entries) | Ranked full-text search across public searchable fields. Required `q`, optional `type`, `limit`, `cursor`. |

The service returns JSON and leaves rendering to the client.

## Credentials and migration

Stop older processes and run `./sanguine migrate` against the intended
`SANGUINE_DB_PATH` before restarting. Migration 17 adds the `delivery`
scope and preserves existing credentials, revocations and edit leases.
It grants no new access to existing tokens. Migration 18 adds the
Space-scoped `public_search_docs` and `public_search_tokens` tables and
pruning triggers for withdrawal, archival and visibility restrictions.
After upgrading an existing database that already contains published
Entries, run `./sanguine search rebuild --space <id>` for each Space to
populate the search index from current visible published revisions.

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
The [delivery module](../src/domain/delivery.blood) and
[link expander](../src/domain/delivery_links.blood) read the published
pointer, revision, ancestors and batched reference visibility in that same
snapshot. Nested snapshot calls reuse the outer transaction. The Space root
may remain unpublished as a container. Every other ancestor must be
published. Restrictions and archival apply at every level, including the
root. A request already reading its snapshot can finish after a concurrent
change. The next request sees the committed change.

## Expand references

All three delivery endpoints accept an optional `?expand=<depth>` query
parameter (`0` to `3`, default `0`). Pass ASCII digits only. Negative,
non-integer, repeated, or over-limit values return `400` with
`{"error":{"code":"bad_request","path":""}}`.

Reference redaction runs at every depth, including `expand=0`:

- Every `entry_ref` field, reusable-Entry Part (`reusable_ref`), and
  `rich_text` `entry_link` node pointing to an unpublished, withdrawn,
  archived, restricted, cross-Space, or hidden-ancestor target loses its
  target ID before serialization.
- Optional `entry_ref` fields are omitted, `entry_ref` lists drop invisible
  IDs, Parts whose required reference is invisible (including `reusable_ref`
  and `ref_card`) are omitted along with any nested links inside them, and
  invisible `rich_text` `entry_link` nodes retain only their inline children.
- Visibility is checked one hop beyond the requested `expand` depth so links
  inside the final expanded hop are redacted without over-fetching.

When `expand > 0`, the handler walks public schema fields (`entry_ref`,
nested Composition Parts, reusable-Entry Parts, and `rich_text`
`entry_link` nodes) remaining after redaction, batching SQLite visibility
and payload lookups one depth level at a time inside the same snapshot to
avoid N+1 queries.

The response adds a top-level `included` map (`{ "<entry_id>": <PublicEntry> }`):

- At `expand=0` (or when omitted), `included` is omitted to keep the default
  wire shape unchanged.
- At `expand > 0`, `included` is always present (`{}` when no additional
  visible targets are referenced).
- Every value in `included` uses strictly the shared public projection.
  Shared targets are deduplicated, roots already present in the primary
  payload (`id` on detail/resolve or `items` on browse) are excluded from
  `included`, and direct or indirect cycles (`A -> A`, `A -> B -> A`)
  terminate cleanly.

Hard limits apply to every delivery request:

| Limit | Cap | Failure |
| --- | --- | --- |
| Expansion depth | `3` hops | `400` `{"error":{"code":"bad_request","path":""}}` |
| Unique expanded targets | `50` additional Entries per request (shared across a browse page) | `413` `{"error":{"code":"expansion_limit","path":"/expand"}}` |
| Serialized response size | `1,048,576` UTF-8 bytes (1 MiB, including envelope and map keys) | `413` `{"error":{"code":"response_too_large","path":""}}` |

Default (`expand=0`) fixture for `GET /v1/delivery/entries/guide` (see
[delivery-example.json](delivery-example.json) for a multi-level Composition
fixture):

```json
{
  "id": "guide",
  "space_id": "site",
  "type": "linked_article",
  "schema_version": 2,
  "slug": "guide",
  "path": "/guide",
  "title": "Field guide",
  "published_at_ms": 1000,
  "revision_id": "rev1",
  "content": {
    "title": "Field guide",
    "featured": "atlas"
  }
}
```

Expanded (`expand=1`) fixture for `GET /v1/delivery/entries/guide?expand=1`
when `atlas` is a visible published Entry in the same Space:

```json
{
  "id": "guide",
  "space_id": "site",
  "type": "linked_article",
  "schema_version": 2,
  "slug": "guide",
  "path": "/guide",
  "title": "Field guide",
  "published_at_ms": 1000,
  "revision_id": "rev1",
  "content": {
    "title": "Field guide",
    "featured": "atlas"
  },
  "included": {
    "atlas": {
      "id": "atlas",
      "space_id": "site",
      "type": "linked_article",
      "schema_version": 2,
      "slug": "atlas",
      "path": "/atlas",
      "title": "Atlas",
      "published_at_ms": 900,
      "revision_id": "rev0",
      "content": {"title": "Atlas"}
    }
  }
}
```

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
| `expand` | Optional reference expansion depth from `0` to `3`. Defaults to `0`. |
| `limit` | Page size from 1 to 100. Defaults to 20. |
| `cursor` | Opaque continuation from the preceding response, up to 512 characters. |

Sort by `published_at_ms` descending, then `id` ascending in binary order.
Reusable Entries participate with `path: null`. A valid filter with no
visible matches returns `{"items":[],"next_cursor":null}` (or includes
`"included":{}` when `expand > 0`). There is no total count. Hidden results
never consume page slots or generate a cursor.

Pass a non-null `next_cursor` back as `cursor` with the same Space, `type`
and `parent_id`. You may change `limit` or `expand`. Each page reads a fresh
snapshot.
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

## Search published Entries

`GET /v1/delivery/search?q=field+guide&limit=10` searches the
Space-scoped public search index and returns ranked hits with plain-text
snippets and highlight offset spans:

```json
{
  "items": [
    {
      "id": "guide",
      "space_id": "site",
      "type": "article",
      "schema_version": 1,
      "slug": "guide",
      "path": "/guide",
      "title": "Field guide",
      "published_at_ms": 1000,
      "revision_id": "rev1",
      "relevance": 240,
      "snippet": "Field guide for travelers",
      "highlights": [
        {"start": 0, "end": 5},
        {"start": 6, "end": 11}
      ]
    }
  ],
  "next_cursor": null
}
```

Parameters may appear at most once; unknown, repeated or out-of-range
parameters return `400` with `{"error":{"code":"bad_request","path":""}}`.

| Parameter | Meaning |
| --- | --- |
| `q` | Required bounded plain-text query (1–256 UTF-8 bytes, at least one non-whitespace character, no C0/DEL/C1 control or Unicode line-separator characters). |
| `type` | Optional exact schema key, 1–64 lowercase ASCII letters, digits, underscores or hyphens. |
| `limit` | Optional page size from 1 to 50. Defaults to 20. |
| `cursor` | Optional opaque continuation from the preceding search response, up to 512 characters. |

### Indexed fields and atomic updates

Only public searchable fields of visible published revisions are indexed:

- Revision `title` (`revisions.title`)
- `public: true` `text` fields with `format: plain`
- `public: true` `rich_text` fields projected via the deterministic
  plain-text extractor (block nodes separated by newlines, zero HTML)
- Recursively inside `public: true` `record` fields and `public: true`
  `composition` Parts

Private (`public: false`) fields (including `internal_notes`,
`author.internal_email`, `review_note`, and `internal_note`), technical
non-plain text fields (`slug`, `url`), non-text fields (`integer`,
`boolean`, `enum`, `entry_ref`), draft-only edits, private discussions,
unpublished Entries, archived Entries, and restricted Entries (or Entries
beneath a restricted or unpublished non-root ancestor) are never indexed.

Every publication, republication, withdrawal, scheduled publish/expiry,
archival, and visibility restriction updates `public_search_docs` and
`public_search_tokens` inside the same SQLite write transaction. At query
time, `GET /v1/delivery/search` also re-verifies each candidate's current
`published_id`, registered schema validity, and full ancestor visibility
chain inside the read-only snapshot before emitting any hit or snippet.

### Tokenization, literal matching and ranking

Both indexed text and `q` pass through the same deterministic Unicode
tokenizer:

- ASCII letters, Latin-1 Supplement, Latin Extended-A, Greek, and
  Cyrillic letters are case-folded to lowercase while preserving
  diacritics (`Café` matches `café` and `CAFÉ`; `Привет` matches `привет`).
- CJK ideographs, Hiragana, and Katakana emit one token per character so
  multi-character CJK terms match inside unspaced text (`東京` matches
  `東京タワー`).
- Whitespace and punctuation separate word tokens, and tokens are bounded
  at 64 UTF-8 bytes.
- All punctuation, quotes, boolean operators, and SQLite FTS
  metacharacters (`*`, `NEAR`, `OR`, `NOT`, `^`, `:`, `-`, `"`) are
  treated strictly as literal search text, never as query syntax.
  Words such as `OR`, `NOT`, and `NEAR` match literally as lowercase
  tokens (`or`, `not`, `near`); `*` never expands prefixes (`guide*`
  does not match `guidebook`); `title:guide` never filters by column;
  unmatched quotes or punctuation-only queries (such as `q=*` or `q="`)
  never error and return `{"items":[],"next_cursor":null}`.
- All distinct normalized tokens in `q` must match the Entry (logical
  AND across query tokens).

Hits are ordered deterministically by `(relevance DESC, entry_id ASC)`:

- For each matched query token in the Entry, title matches score
  `100 + min(title_hits - 1, 10) * 20` and body matches score
  `20 + min(body_hits - 1, 20) * 5`. Scores are summed as exact 64-bit
  integers strictly within the authenticated Space, with zero cross-Space
  corpus statistics.
- Equal scores break ties deterministically by `entry_id` ascending in
  binary order.
- `snippet` is a bounded plain-text excerpt (up to ~160 Unicode scalar
  characters with `...` markers when truncated) centered around the first
  matched token in `body` (falling back to `title`), with zero injected
  HTML tags. `highlights` lists `{ "start", "end" }` zero-based Unicode
  scalar offset spans into `snippet` for every matched token.
- `next_cursor` is HMAC-SHA256 signed with the running process key and
  bound to the Space, exact `q`, and `type` filter. Changing `q`, `type`,
  or the Space invalidates the cursor with `400`. Changing `limit` across
  pages is allowed. Hidden results never consume page slots or produce a
  cursor.

### Rebuild the search index locally

Run the deterministic, idempotent local CLI rebuild command to
reconstruct one Space's search index cleanly from its current visible
published revisions inside a single SQLite write transaction:

```sh
SANGUINE_DB_PATH=sanguine.sqlite3 ./sanguine search rebuild --space <space-id>
```

On success it prints a JSON summary and exits `0`:

```json
{"space_id":"<space-id>","indexed":12,"skipped":0}
```

Unknown or invalid `--space` exits `2`. Storage errors exit `1`. Running
`search rebuild` repeatedly produces identical index rows and identical
search results without touching other Spaces.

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
| 413 | Expansion target cap (`expansion_limit` at `/expand`) or 1 MiB response cap (`response_too_large`) exceeded |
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
    atlas = server.request("POST", "/v1/manage/entries", json.dumps({
        "type_key": "linked_article", "slug": "atlas", "title": "Atlas", "content": {"title": "Atlas"}
    }).encode(), editor).json()
    assert server.request("POST", f"/v1/manage/entries/{atlas['id']}/publish", json.dumps({
        "expected_version": atlas["version"], "revision_id": atlas["draft_revision_id"]
    }).encode(), editor).status == 200
    draft = server.request("POST", "/v1/manage/entries", json.dumps({
        "type_key": "linked_article", "slug": "guide", "title": "Field guide",
        "content": {"title": "Field guide", "featured": atlas["id"]}
    }).encode(), editor).json()
    path = "/v1/delivery/entries/" + draft["id"]
    assert server.request("GET", path, headers=reader).status == 404
    live = server.request("POST", f"/v1/manage/entries/{draft['id']}/publish", json.dumps({
        "expected_version": draft["version"], "revision_id": draft["draft_revision_id"]
    }).encode(), editor)
    assert live.status == 200
    reply = server.request("GET", path, headers=reader)
    assert reply.status == 200 and reply.json()["revision_id"] == draft["draft_revision_id"]
    assert "included" not in reply.json()
    assert server.request("HEAD", path, headers=reader).body == b""
    expanded = server.request("GET", path + "?expand=1", headers=reader)
    assert atlas["id"] in expanded.json()["included"]
    page = server.request("GET", "/v1/delivery/entries?type=linked_article&limit=1&expand=1", headers=reader)
    assert page.json()["items"] == [reply.json()] and page.json()["included"] == expanded.json()["included"]
    resolved = server.request("GET", "/v1/delivery/resolve?path=guide%2F%2F&expand=1", headers=reader)
    assert resolved.body == expanded.body
    found = server.request("GET", "/v1/delivery/search?q=Field+guide", headers=reader)
    assert found.status == 200 and found.json()["items"][0]["id"] == draft["id"]
    rebuilt = json.loads(cli("search", "rebuild", "--space", space))
    assert rebuilt["space_id"] == space and rebuilt["indexed"] == 2
    print(json.dumps(expanded.json()))
PY
```

Run `blood test`, `python3 -B tests/test_delivery.py`,
`python3 -B tests/test_delivery_browse.py`,
`python3 -B tests/test_delivery_links.py`,
`python3 -B tests/test_search.py` and
`(cd mcp && npm test)` for the regression suite.
