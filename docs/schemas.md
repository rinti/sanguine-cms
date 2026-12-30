# Versioned content schemas

Sanguine validates Entry revisions against immutable, versioned schema
definitions registered in `sanguine.schema` (`src/domain/schema.blood`). Follow
the [build instructions](../README.md#build-from-a-clean-checkout) from the
repository root, then run the self-contained in-memory example:

```sh
blood run sanguine.example.schema.main
```

```text
registered=2 article_versions=1
schemas {"schemas":[...]}
revision article@v1 {"title":"Welcome to Sanguine","summary":"Typed editorial content.","reading_minutes":4,"featured":true,"category":"guide","author":{"name":"Ada Lovelace","website":"https://ada.example.org"}}
```

## Schema definitions and immutability

Schemas are keyed by `(type_key, version)`:

- `type_key`: normalized slug containing only ASCII lowercase letters (`a`-`z`),
  digits (`0`-`9`), `_`, and `-`, 1 to 64 bytes long.
- `version`: positive signed 64-bit integer (`>= 1`).
- `label`: required non-empty trimmed display label without ASCII control
  characters.
- `help`: optional descriptive text without ASCII control characters.
- `reusable`: boolean flag (`false` by default). Reusable types (`reusable: true`)
  skip public URL path reservation on publication while keeping Space scoping,
  Entry permissions, immutable revisions, and publication lifecycle. All
  registered versions of a `type_key` must agree on `reusable`
  (`inconsistent_reusable` otherwise). See
  [Reusable Entries and bounded reference resolution](reusable-entries.md).
- `fields`: ordered list of field definitions.

Once registered in a `Registry`, a `(type_key, version)` definition is
immutable. Registering another definition under the same `(type_key, version)`
fails with `RegisterError.DuplicateSchema` and leaves the existing definition
unchanged. Older versions remain registered alongside newer versions so
historical revisions can always be read and validated under their original
schema version.

## Field kinds and constraints

Each `Field` declares `key` (normalized slug, 1 to 64 bytes), `label`, `help`,
`required`, optional `default` (`Option<std.json.Value>`), `public` (`bool`,
default `false` — deny by default for `/v1/delivery` and public previews unless
explicitly marked `true`), optional `read_actions` (`Vec<str>`, default `[]`),
optional `write_actions` (`Vec<str>`, default `[]`), and `kind`:

| Kind | Constraints | Rules |
| --- | --- | --- |
| `text` | `min_length`, `max_length`, `format` (`plain`, `slug`, `url`) | Lengths count UTF-8 Unicode scalar values (for example `雪` and `😀` each count as `1`). `slug` requires non-empty `[a-z0-9_-]`. `url` uses a regex-free check requiring lowercase `http://` or `https://`, a valid non-empty host (hostname or bracketed IPv6) with optional port `1`–`65535`, and no userinfo (`@`), whitespace, control characters, or backslashes. |
| `integer` | `min`, `max` | Exact signed 64-bit JSON integers (`i64::MIN`..=`i64::MAX`). Fractions (`1.5`), scientific notation (`1e2`), booleans, and strings are rejected as `invalid_type`; out-of-range integer literals are rejected as `out_of_range`. |
| `boolean` | none | Accepts JSON `true` or `false` only. |
| `enum` | `values` | Non-empty list of unique, non-empty string values without ASCII control characters. |
| `record` | `fields` | Ordered nested fields validated as a JSON object. Nesting depth is bounded by `MAX_NESTING_DEPTH = 8` (`MAX_RECORD_DEPTH = 8`; top-level Entry fields are depth `0`; each nested `record` or `composition` Part record increments depth by `1`). |
| `composition` | `min_items`, `max_items`, `parts` (per-kind `kind`, `label`, `help`, `min_count`, `max_count`, `fields`) | Ordered JSON array of typed Part objects shaped strictly as `{"id":"<opaque-id>","kind":"<part-kind>","value":{...}}`. Part records may contain nested `composition` fields (groups and single-kind homogeneous lists) up to `MAX_NESTING_DEPTH = 8`, `MAX_PARTS_PER_REVISION = 500`, and `MAX_REVISION_JSON_BYTES = 1048576`. See [Ordered Compositions of typed Parts](composition.md) for the wire format, Part ID lifecycle, structural operations, and fixtures. |
| `asset` | `allowed_mime_types`, optional `required_alt` and `presets` | [Media reference](media.md#link-media-to-entries) by asset ID or object with an optional local alt override and image preset. |
| `rich_text` | `blocks`, `marks`, `links`, `entry_links`, `allowed_types`, `max_depth`, `max_chars` | Versioned structured JSON document (`{"version":1,"blocks":[...]}`) supporting `paragraph`, `heading` (`level` 1–6), `bullet_list`, `ordered_list`, `list_item`, `image`, inline `text` with sorted unique `marks` (`emphasis`, `strong`), non-nested external `link` nodes with strict `http://`/`https://` `href` validation, and optional internal `entry_link` nodes. Zero HTML storage or generation; includes deterministic plain-text projection. See [Structured rich text](rich-text.md). |
| `entry_ref` | `allowed_types`, `multiple`, `min_items`, `max_items`, `reusable_only` | Typed reference to a non-archived Entry in the same Space. Single mode (`multiple: false`) stores a target Entry ID string; list mode (`multiple: true`) stores a bounded array of target Entry ID strings with required `max_items` in `1..=100` (`MAX_ENTRY_REF_ITEMS`). Optional `allowed_types` restricts target `type_key`, and `reusable_only: true` restricts targets to reusable Entry types (`reusable: true`). Backed by atomic reverse-usage tracking and archive guards. See [Typed Entry references and reverse usage](references.md) and [Reusable Entries and bounded reference resolution](reusable-entries.md). |

### Registration rejections

`Registry.register` (and `Schema.validate_definition`) rejects:

- Invalid `type_key`, `version < 1`, invalid `label`/`help`, or invalid field `key`.
- Conflicting or duplicate `(type_key, version)` registrations (`duplicate_schema`), or conflicting `reusable` flags across versions of the same `type_key` (`inconsistent_reusable`).
- Duplicate field keys within the top-level schema or any nested `record` (`duplicate_field_key`).
- Impossible bounds: negative `min_length`/`max_length`, `min_length > max_length`, `max_length == 0` with `slug`/`url` format, or integer `min > max` (`invalid_bounds`).
- Empty `enum` value lists (`empty_enum`), duplicate enum values (`duplicate_enum_value`), or blank/control enum options (`invalid_enum_value`).
- Empty `composition` `parts` lists (`empty_composition`), invalid Part `kind` keys (`invalid_part_kind`), duplicate Part `kind` keys (`duplicate_part_kind`), or impossible total/per-kind count bounds (`min_items > max_items`, `min_count > max_count`, `sum(min_count) > max_items`, or all-bounded `sum(max_count) < min_items`).
- Empty `rich_text` `blocks` lists (`empty_rich_text_blocks`), unknown `rich_text` block/mark feature names (`invalid_rich_text_feature`), duplicate feature names (`duplicate_rich_text_feature`), `allowed_types` set when `entry_links` is `false` (`invalid_bounds`), or out-of-range `max_depth` (`1..=16`) / `max_chars` (`0..=500000`) bounds (`invalid_bounds`).
- Invalid or duplicate `allowed_types` entries on `entry_ref` or `rich_text` (`invalid_allowed_type`, `duplicate_allowed_type`), `min_items`/`max_items` on single `entry_ref` (`invalid_bounds`), or missing/out-of-range `max_items` (`1..=100`) / `min_items` on list `entry_ref` (`invalid_bounds`).
- Nested `record` or `composition` Part field depth exceeding `MAX_RECORD_DEPTH` (`max_depth_exceeded`).
- Unknown policy action names in `read_actions` / `write_actions` (`invalid_policy_action`) or duplicate action entries in the same list (`duplicate_policy_action`). Valid actions are the editorial policy actions: `admin`, `view_draft`, `create`, `edit_own`, `edit_any`, `move`, `delete`, `publish`, `review`, `preview`, `audit`.
- Any `default` value that fails its own field's kind or constraints, including `null` defaults, unknown Part kinds, bad Part IDs, or invalid nested records (`invalid_default`).

## Per-field visibility, writeability, and delivery policy

Every field (top-level, inside a nested `record`, or inside a `composition`
Part) carries explicit visibility and writeability configuration:

- **`public: bool` (default `false`)**: Controls whether the field may appear in
  public delivery (`/v1/delivery`) and `ResolveContext.Public` projections.
  Fields default to non-public (default deny). If a parent `record` or
  `composition` field has `public: false`, its entire subtree is excluded from
  public projections and none of its references are expanded.
- **`read_actions: Vec<str>` (default `[]`)**: When empty, any actor who holds
  editorial read access (`view_draft` on the Entry, or Space editorial access
  for schema discovery) can read the field. When non-empty, the actor must hold
  at least one listed action (Space `admin` holds all editorial actions).
  Unreadable fields are omitted from schema discovery responses and redacted
  from Entry detail responses (`GET`, `POST`, `PUT`, `move`, `archive`, and
  `AuthorizedPreview` resolution).
- **`write_actions: Vec<str>` (default `[]`)**: When empty, any actor with base
  edit/create capability on the target scope can write the field (provided the
  field is also readable). When non-empty, the actor must hold at least one
  listed action in addition to base write permission and field readability.
  Hidden fields (`!can_read`) are never writable. When a parent `record` or
  `composition` field is read-only (`editable: false`), all nested fields inside
  it inherit `editable: false`.

### Enforcement on Entry reads and draft writes

- **Read redaction**: `GET /v1/manage/entries/{id}` (as well as Entry detail
  responses returned by `POST`, `PUT`, `move`, and `archive`) redacts every
  field that the caller cannot read under their live permissions on that Entry,
  including nested `record` fields and `composition` Part fields.
- **Write enforcement (`403 field_forbidden`)**: `POST /v1/manage/entries` and
  `PUT /v1/manage/entries/{id}/draft` enforce field permissions before schema
  value validation and return HTTP `403` with
  `{"error":{"code":"field_forbidden","path":"/content/..."}}` pointing to the
  exact RFC 6901 JSON Pointer (for example `/content/editorial_status`,
  `/content/internal_notes`, `/content/author/verified`,
  `/content/author/internal_email`, or `/content/body/1/value/review_note`).
  Failed writes roll back the SQLite transaction completely.
- **Zero hidden-value oracle**: Submitting a hidden field (`!can_read`) on
  `POST` or `PUT` always fails with `403 field_forbidden`, even if the submitted
  value happens to match the server-side value.
- **Protected-field preservation on `PUT`**: When an editor saves permitted
  fields on an existing draft via `PUT /v1/manage/entries/{id}/draft`, existing
  server-side values of hidden fields (omitted by the editor) and read-only
  fields (either omitted or echoed back unchanged from `GET`) survive untouched
  in the newly appended immutable revision, including inside nested `record`s
  and matched Composition Parts (matched by existing `id` and `kind`). Trying
  to delete a parent `record` that contains populated protected subfields is
  rejected with `403 field_forbidden`.

## Management schema discovery HTTP API (`/v1/manage/schemas`)

Authenticated schema discovery endpoints require a `manage`-scoped bearer
credential (see [identity](identity.md) and [policy](policy.md)) and return
caller-filtered schema descriptions annotated with `editable: bool`,
`public: bool`, constraints, Part choices, and limits:

| Route | Query parameters | Behavior |
| --- | --- | --- |
| `GET /v1/manage/schemas` (`HEAD`) | Optional `entry_id` | Lists registered `(type_key, version)` schemas sorted canonically by `(type_key ASC, version ASC)`, filtered to fields readable by the caller and annotated with `editable` and `public`, plus the Space's current `policy_version`. Principals with zero editorial grants in the Space receive `{"policy_version":...,"schemas":[]}`. |
| `GET /v1/manage/schemas/{type_key}` (`HEAD`) | Optional `version` (`>= 1`, defaults to latest registered version), optional `entry_id` | Returns the caller's permitted description for one content type version along with `available_versions` and `policy_version`. Returns `404` for unknown `type_key`, unknown `version`, inaccessible `entry_id`, or principals with zero editorial grants. |

When `entry_id` is omitted, permissions are evaluated from the caller's live
Space-level and Entry-level editorial grants in their Space. When `entry_id` is
supplied, the server enforces live `view_draft` on that Entry (`404` if missing,
cross-Space, or unauthorized) and evaluates exact Entry-scoped capabilities
(including `edit_own` ownership via `can_edit`).

### Conditional GET (`ETag` and `If-None-Match`)

Both `GET`/`HEAD /v1/manage/schemas` and `GET`/`HEAD /v1/manage/schemas/{type_key}`
emit:

- A strong `ETag` (`"<64-hex-sha256>"`) computed over the Space ID, principal
  ID, `spaces.policy_version`, optional `entry_id`, caller's effective actions
  and editability, and the canonical filtered JSON response body (which embeds
  every schema version and permitted field).
- `Cache-Control: private, no-cache` and `Vary: Authorization`.

Sending `If-None-Match` with a matching tag (supporting exact `"..."`, weak
`W/"..."`, comma-separated lists, and `*` per RFC 9110 §13.1.2) returns
`304 Not Modified` with an empty body and matching `ETag`. Any policy mutation
in the Space (`policy/groups`, `policy/members`, `policy/grants`,
`first-admin`, or `principal.disable`) increments `spaces.policy_version`
atomically, immediately invalidating cached ETags so the next conditional GET
returns a fresh `200 OK` with a new `ETag`.

### Try schema discovery against a disposable server

Run from the repository root after `blood build -o ./sanguine`:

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
    owner = cli("identity", "provision", "--space", space, "--kind", "user", "--name", "Owner")
    cli("identity", "first-admin", "--space", space, "--principal", owner)
    token = json.loads(cli("identity", "issue", "--space", space, "--principal", owner,
                           "--scope", "manage", "--ttl", "300"))["token"]
    headers = {"Authorization": f"Bearer {token}"}

    r1 = server.request("GET", "/v1/manage/schemas/article", headers=headers)
    assert r1.status == 200, r1.body
    etag = r1.headers["etag"]
    r2 = server.request("GET", "/v1/manage/schemas/article",
                        headers={**headers, "If-None-Match": etag})
    assert r2.status == 304, r2.body
    print(r1.json()["type_key"], "v" + str(r1.json()["version"]), "etag=" + etag[:14] + "...", "304=ok")
PY
```

## Canonical schema JSON description

`Registry.to_json()` and `Schema.to_json()` emit deterministic, compact RFC 8259
JSON suitable for client code generation and authenticated schema discovery:

- Registered schemas are sorted canonically by `(type_key ASC, version ASC)`,
  independently of registration order.
- Every emitted JSON object writes its keys in strict ASCII lexicographical
  order (`constraints`, `default` if present, `help`, `key`, `kind`, `label`,
  `public`, `read_actions` if non-empty, `required`, `write_actions` if
  non-empty; and `fields`, `help`, `label`, `reusable`, `type_key`, `version`).
  Caller-filtered discovery endpoints omit raw `read_actions`/`write_actions`
  and add `editable` (`bool`) on every visible field.
- Field arrays inside records and `values` arrays inside enums preserve their
  declared order.
- `Registry.from_json` and `Schema.from_json` validate and round-trip canonical
  descriptions back into immutable in-memory definitions.

## Write validation semantics

Write validation runs before any SQLite mutation via `Registry.validate_json`,
`Schema.validate_json`, or the typed Entry operations
(`sanguine.entries.create_space_typed`, `create_typed`, `save_typed`).

Missing fields, JSON `null`, `false`, `0`, and `""` are never conflated:

| Input value | Required field | Optional field |
| --- | --- | --- |
| Property omitted (missing) | Rejected: `missing_required` | Accepted |
| JSON `null` | Rejected: `null_not_allowed` | Rejected: `null_not_allowed` |
| `false` | Accepted for `boolean`; `invalid_type` otherwise | Accepted for `boolean`; `invalid_type` otherwise |
| `0` | Accepted for `integer` within `[min, max]`; `out_of_range` or `invalid_type` otherwise | Accepted for `integer` within `[min, max]`; `out_of_range` or `invalid_type` otherwise |
| `""` | Accepted for `plain` `text` when `min_length` is unset or `0`; `too_short`, `invalid_format`, `invalid_enum_value`, or `invalid_type` otherwise | Same constraint checks as required (never treated as missing) |

`default` values are validated at registration and exposed in the canonical
schema JSON description for clients; write validation does not synthesize
omitted required fields.

Unknown extra properties on the root object or any nested `record` are always
rejected (`unknown_property`), as are duplicate keys in the same JSON object
(`duplicate_property`).

### Validation error codes and RFC 6901 JSON Pointers

Failed writes return a `ValidationError` containing the first issue's `code`,
`path`, and `message` plus the full deterministically ordered `issues` list.
Paths follow RFC 6901 JSON Pointer syntax (`""` for the root document,
`"/author/name"` for nested fields, and `~0`/`~1` escaping for literal `~` and
`/` in unknown property names). Messages never echo private field values.

| Code | Meaning |
| --- | --- |
| `unknown_schema` | `(type_key, schema_version)` is not registered |
| `malformed_json` | Payload contains NUL bytes, invalid JSON, or trailing tokens |
| `invalid_type` | JSON kind does not match the field kind (or non-integer number for `integer`) |
| `missing_required` | Required property is absent |
| `null_not_allowed` | Property is present with JSON `null` |
| `unknown_property` | Extra property is not declared in the schema record |
| `duplicate_property` | Same JSON key appears more than once in one object |
| `too_short` | Text UTF-8 scalar count is less than `min_length` |
| `too_long` | Text UTF-8 scalar count exceeds `max_length` |
| `invalid_format` | Text does not satisfy `slug` or `url` rules |
| `out_of_range` | Integer is outside `[min, max]` or signed 64-bit bounds |
| `invalid_enum_value` | String is not in the enum's allowed `values` |
| `unknown_part_kind` | Composition Part `kind` is not declared in the field's `parts` |
| `invalid_part_id` | Composition Part `id` does not match `[A-Za-z0-9_-]{1,64}` |
| `duplicate_part_id` | Composition Part `id` appears more than once in the same revision |
| `too_few_items` | Composition has fewer Parts than `min_items` |
| `too_many_items` | Composition exceeds `max_items` Parts |
| `part_kind_too_few` | Composition has fewer Parts of a declared kind than `min_count` |
| `part_kind_too_many` | Composition exceeds `max_count` Parts for a declared kind |
| `id_generation_failed` | Part ID generator could not produce a fresh unique ID |
| `max_depth_exceeded` | Nested `record`/`composition` exceeds `MAX_NESTING_DEPTH` (`8`) or raw JSON exceeds `MAX_JSON_DEPTH` (`64`) |
| `max_parts_exceeded` | Revision exceeds `MAX_PARTS_PER_REVISION` (`500`) total Parts across all Compositions |
| `payload_too_large` | Raw or normalized revision JSON exceeds `MAX_REVISION_JSON_BYTES` (`1048576` bytes) |
| `unknown_part_id` | Target `part_id` for `Move`, `Duplicate`, or `Delete` does not exist in the revision |
| `unknown_container` | Destination `ContainerPath` field or parent `part_id` does not exist |
| `not_a_composition` | Destination `ContainerPath` field is not a `composition` field |
| `out_of_range_index` | Target 0-based index is outside `0..=len` for the destination container |
| `cyclic_move` | `Move` targets the Part itself or one of its descendants |
| `unsupported_version` | `rich_text` document `version` is not `1` |
| `invalid_child_type` | `rich_text` node violates block/inline/list parent-child rules |
| `unknown_node_type` | Unrecognized non-markup `rich_text` node `type` |
| `raw_markup_not_allowed` | Raw HTML or markup node `type` in `rich_text` |
| `feature_disabled` | `rich_text` block, mark, or `link` is disabled in the field's schema constraints |
| `nested_link` | `rich_text` `link` nested inside another `link` |
| `empty_link_children` | `rich_text` `link` has empty `children` or zero text characters |
| `invalid_href` | `rich_text` `link.href` fails strict external `http://`/`https://` URL validation |
| `unknown_mark` | `rich_text` `text` mark is not `"emphasis"` or `"strong"` |
| `duplicate_mark` | Duplicate mark on a `rich_text` `text` node |
| `unsorted_marks` | `rich_text` `text` marks are not in ascending lexicographical order |
| `max_chars_exceeded` | `rich_text` total Unicode scalar character count exceeds `max_chars` |
| `invalid_entry_ref` | Target Entry ID is malformed, missing, in another Space, archived, or inaccessible (`!view_draft`) — reported identically to prevent ID enumeration |
| `disallowed_target_type` | Authorized non-archived target Entry's `type_key` is not in the field's `allowed_types` |
| `non_reusable_target` | Authorized non-archived target Entry's schema is not marked `reusable: true` for a `reusable_only` `entry_ref` field or `reusable_ref` Part |

## Persistence and migration 8

Migration 8 (`revision type key`) adds a non-empty `type_key` column to
`revisions`, backfills existing revisions from their owning `entries` row,
re-installs the `immutable_revision` update trigger, and adds
`check_revision_type_key` to enforce that every inserted revision records its
Entry's exact `type_key`. Run `./sanguine migrate` on a version 7 store before
opening it.

Every revision persists both `type_key` and `schema_version` (`Revision.type_key`
and `Revision.snapshot.schema_version`). Because `save_typed` validates inside
the SQLite transaction before appending a revision or writing audit/outbox rows,
any rejected write leaves the prior revision, Entry version, and all SQLite
tables unchanged.

## Sample schemas

`sanguine.schema.article_v1()` (included in `sanguine.schema.sample_registry()`)
defines a version 1 `article` schema with public editable fields (`title`,
optional `summary`, optional `canonical_slug` (`slug`), optional `source_url`
(`url`), `reading_minutes` (`integer`, `0`–`240`, default `5`), `featured`
(`boolean`, default `false`), `category` (`enum`: `news`, `guide`, `release`,
default `"news"`)), optional policy-protected fields (`editorial_status`
read-only to authors / writable by `review` or `admin`, `internal_notes`
admin-only hidden), and a nested `author` `record` (`name`, optional `bio`,
optional `website` URL, optional admin-writable `verified` badge, and optional
admin-only hidden `internal_email`). See
[`src/examples/schema.blood`](../src/examples/schema.blood) for a complete
round-trip example.

`sanguine.schema.page_v1()` defines a version 1 `page` schema with a required
`body` `composition` field (`heading`, `paragraph`, and `callout` Parts with
total and per-kind count limits, plus optional `review_note` and
`internal_note` policy-protected fields on `callout`). `sanguine.schema.layout_page_v1()` extends
this pattern with nested group Parts (`columns` and `section`) and a
homogeneous single-kind list Part (`gallery` allowing only `image` Parts). See
[Ordered Compositions of typed Parts](composition.md),
[`src/examples/composition.blood`](../src/examples/composition.blood), and
[`src/examples/nested_parts.blood`](../src/examples/nested_parts.blood).

`sanguine.schema.rich_article_v1()` demonstrates `rich_text` fields both at the
top level (`intro` and `body` with distinct per-field feature bounds) and
inside a Composition Part (`sections` -> `rich_block` -> `content`). See
[Structured rich text](rich-text.md) and
[`src/examples/rich_text.blood`](../src/examples/rich_text.blood).

`sanguine.schema.linked_article_v1()` demonstrates single and bounded-list
`entry_ref` fields, `rich_text` with internal `entry_link` nodes, and nested
Composition Parts (`ref_card` and `group`) carrying Entry references. See
[Typed Entry references and reverse usage](references.md) and
[`src/examples/references.blood`](../src/examples/references.blood).

`sanguine.schema.callout_v1()` (`reusable: true`),
`sanguine.schema.reusable_article_v1()`, and `sanguine.schema.reusable_ref_part(...)`
demonstrate reusable Entry types and Composition Parts storing only stable
target Entry IDs. See
[Reusable Entries and bounded reference resolution](reusable-entries.md) and
[`src/examples/reusable.blood`](../src/examples/reusable.blood).

`sanguine.schema.layout_page_v2()`, `sanguine.schema.layout_page_v3()`, and
`sanguine.schema.linked_article_v2()` (paired with explicit adjacent-version
transforms in `sanguine.schema.builtin_transforms()`) demonstrate multi-step
schema evolution without mutating history or published pointers. See
[Schema evolution and draft upgrades](schema-evolution.md) and
[`src/examples/evolution.blood`](../src/examples/evolution.blood).

## Verification

Run the schema and migration test suites from the repository root:

```sh
blood test src/domain/schema_tests.blood src/domain/schema_policy_tests.blood
blood test src/storage/migrations_tests.blood
blood run sanguine.example.schema.main
blood check
blood lint
blood build -o ./sanguine
python3 -B tests/test_schema_api.py -v
cd mcp && npm test
```
