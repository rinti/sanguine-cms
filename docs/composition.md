# Ordered Compositions of typed Parts

A `composition` field represents an ordered sequence of typed Parts stored as a
JSON array inside an Entry revision. Composition schemas, validation, and
normalization live in `sanguine.schema` (`src/domain/schema.blood`) and run
automatically through the typed Entry write helpers in `sanguine.entries`
(`src/domain/entries.blood`).

Follow the [build instructions](../README.md#build-from-a-clean-checkout) from
the repository root, then run the self-contained in-memory example:

```sh
blood run sanguine.example.composition.main
```

```text
schema {"fields":[{"constraints":{"format":"plain","max_length":160,"min_length":1},"help":"Page title shown to readers.","key":"title","kind":"text","label":"Title","required":true},{"constraints":{"max_items":20,"min_items":1,"parts":[{"fields":[{"constraints":{"max":4,"min":2},"default":2,"help":"Heading level from 2 to 4.","key":"level","kind":"integer","label":"Level","required":true},{"constraints":{"format":"plain","max_length":160,"min_length":1},"help":"Heading text.","key":"text","kind":"text","label":"Text","required":true}],"help":"Section heading.","kind":"heading","label":"Heading","max_count":3,"min_count":1},{"fields":[{"constraints":{"format":"plain","max_length":4000,"min_length":1},"help":"Paragraph body text.","key":"text","kind":"text","label":"Text","required":true}],"help":"Body copy paragraph.","kind":"paragraph","label":"Paragraph"},{"fields":[{"constraints":{"values":["info","warning"]},"default":"info","help":"Visual emphasis level.","key":"tone","kind":"enum","label":"Tone","required":true},{"constraints":{"format":"plain","max_length":500,"min_length":1},"help":"Callout message.","key":"text","kind":"text","label":"Text","required":true}],"help":"Highlighted editorial callout.","kind":"callout","label":"Callout","max_count":2}]},"help":"Ordered sequence of content Parts.","key":"body","kind":"composition","label":"Body","required":true}],"help":"Editorial page composed of ordered typed Parts.","label":"Page","type_key":"page","version":1}
rev1 {"title":"Welcome","body":[{"id":"part_1","kind":"heading","value":{"level":2,"text":"Overview"}},{"id":"para_intro","kind":"paragraph","value":{"text":"Ordered typed Parts."}},{"id":"part_2","kind":"heading","value":{"level":3,"text":"Next Steps"}}]}
rev2 {"title":"Welcome","body":[{"id":"part_2","kind":"heading","value":{"level":3,"text":"Next Steps"}},{"id":"part_1","kind":"heading","value":{"level":2,"text":"Updated Overview"}},{"id":"part_3","kind":"callout","value":{"tone":"info","text":"IDs stay stable across edits and reorders."}}]}
```

## Composition schema format

Declare a Composition field using `FieldKind.Composition(CompositionConstraints)`
with optional total bounds (`min_items`, `max_items`) and an ordered non-empty
list of allowed `PartKind` definitions (`parts`):

- `min_items` / `max_items`: optional non-negative 64-bit integer bounds on the
  total number of Parts in the array.
- `parts`: ordered list of `PartKind` definitions allowed in that field. Each
  `PartKind` specifies:
  - `kind`: normalized slug (`[a-z0-9_-]`, 1–64 bytes), unique within the
    Composition field.
  - `label`: required non-empty trimmed display label without ASCII control
    characters.
  - `help`: optional descriptive text without ASCII control characters.
  - `min_count` / `max_count`: optional non-negative 64-bit integer bounds on
    how many times this Part kind may appear in the Composition. Repeated Part
    kinds are allowed up to `max_count` (or unbounded up to `max_items` when
    omitted).
  - `fields`: ordered record field definitions validated for the Part's `value`
    object (bounded by `MAX_RECORD_DEPTH = 8`).

### Canonical schema JSON metadata

In `Schema.to_json()` and `Registry.to_json()`, a `composition` field emits
object keys in strict ASCII lexicographical order while preserving the declared
order of `parts` and each Part's `fields`:

```json
{
  "constraints": {
    "max_items": 20,
    "min_items": 1,
    "parts": [
      {
        "fields": [
          {
            "constraints": { "max": 4, "min": 2 },
            "default": 2,
            "help": "Heading level from 2 to 4.",
            "key": "level",
            "kind": "integer",
            "label": "Level",
            "required": true
          },
          {
            "constraints": { "format": "plain", "max_length": 160, "min_length": 1 },
            "help": "Heading text.",
            "key": "text",
            "kind": "text",
            "label": "Text",
            "required": true
          }
        ],
        "help": "Section heading.",
        "kind": "heading",
        "label": "Heading",
        "max_count": 3,
        "min_count": 1
      }
    ]
  },
  "help": "Ordered sequence of content Parts.",
  "key": "body",
  "kind": "composition",
  "label": "Body",
  "required": true
}
```

### Registration checks

`Registry.register` and `Schema.validate_definition` reject invalid Composition
definitions before they can be used:

- Empty `parts` list (`empty_composition`).
- Invalid Part `kind` key (`invalid_part_kind`), duplicate Part `kind` within
  one Composition (`duplicate_part_kind`), or invalid `label`/`help`.
- Duplicate or invalid field definitions inside a Part's `fields`, or nesting
  depth exceeding `MAX_RECORD_DEPTH` (`max_depth_exceeded`).
- Impossible total or per-kind bounds (`invalid_bounds`): negative `min_items`,
  `max_items`, `min_count`, or `max_count`; `min_items > max_items`;
  `min_count > max_count`; sum of per-kind `min_count` exceeding `max_items`;
  or (when every Part kind has a finite `max_count`) sum of per-kind `max_count`
  below `min_items`.
- Invalid Composition `default` values, including unknown Part kinds, malformed
  or duplicate Part IDs, extra keys, or count violations (`invalid_default`).

## Part wire format and ID lifecycle

Every persisted Composition value is a JSON array of Part objects shaped
exactly as:

```json
{"id":"<opaque-id>","kind":"<part-kind>","value":{...}}
```

Top-level keys on a Part object are restricted strictly to `id`, `kind`, and
`value`. Extra keys are rejected (`unknown_property`) and duplicate keys are
rejected (`duplicate_property`).

### Part ID rules

- **Allowed format**: tight printable ASCII `[A-Za-z0-9_-]{1,64}`
  (`sanguine.schema.valid_part_id`, `MAX_PART_ID_LEN = 64`). Empty strings,
  leading/trailing/internal whitespace, non-ASCII characters, punctuation other
  than `_` and `-`, and strings longer than 64 bytes are rejected with
  `invalid_part_id`.
- **Revision-wide uniqueness**: duplicate Part IDs anywhere within the same
  Entry revision (inside one Composition array or across multiple Composition
  fields on the same Entry) are rejected with `duplicate_part_id`.
- **New Parts omitting `id`**:
  - `Schema.normalize_json` / `Registry.normalize_json` (and
    `sanguine.entries.create_space_typed`, `create_typed`, `save_typed`) draw
    collision-resistant opaque UUIDv4 IDs from OS randomness (`std.sys.Random`).
  - `Schema.normalize_json_with` / `Registry.normalize_json_with` (and
    `sanguine.entries.create_space_typed_with`, `create_typed_with`,
    `save_typed_with`) accept a deterministic `PartIdGenerator`
    (`PartIdGenerator.sequential("part_")`) for reproducible tests and
    fixtures.
  - All valid caller-supplied IDs in the revision are collected before any new
    IDs are generated, so generated IDs never collide with caller-supplied IDs
    appearing later in the same payload.
- **Edits, reorders, removals, and immutability**:
  - Caller-supplied valid IDs are preserved verbatim across edits and reorders.
  - Each `save_typed` / `save_typed_with` call appends a new immutable revision
    in SQLite (`revisions` is protected against `UPDATE`/`DELETE` by the
    `immutable_revision` trigger), leaving prior revision bytes unchanged.
  - `Schema.validate_persisted_json` / `Registry.validate_persisted_json`
    require every persisted Part to carry a valid, unique `id`.

## Nested groups, homogeneous lists, and safety bounds

A `PartKind`'s `fields` record may contain nested `composition` fields (and
nested `record` fields containing `composition` fields). This supports both:

- **Nested group Parts**: for example a `columns` Part declaring `left` and
  `right` `composition` fields, or a `section` Part declaring `title` and an
  `items` `composition` field (see `sanguine.schema.layout_page_v1()`).
- **Homogeneous lists**: a `composition` field configured with a single allowed
  `PartKind` (for example a `gallery` Part whose `photos` `composition` allows
  only `image` Parts).

Part ID uniqueness is enforced **globally across the entire Entry revision**—not
only within a single array—so duplicate Part IDs across separate columns,
separate top-level Compositions, or different nesting levels are rejected with
`duplicate_part_id` at the offending Part's exact RFC 6901 JSON Pointer.

### Hard safety bounds

To prevent unbounded recursion or memory allocation before parsing or mutating
trees, `sanguine.schema` enforces four hard constants:

| Constant | Value | Enforcement point | Error code and path |
| --- | --- | --- | --- |
| `MAX_NESTING_DEPTH` (`MAX_RECORD_DEPTH`) | `8` | Schema registration, schema JSON parsing, and runtime value validation. Top-level Entry fields sit at depth `0`; each nested `record` or `composition` Part record increments depth by `1`. Depth `8` is allowed; depth `9` is rejected. | `max_depth_exceeded` (at offending field/record pointer) |
| `MAX_PARTS_PER_REVISION` | `500` | Runtime validation (stopping immediately upon the 501st Part) and pre-checked before `Insert`/`Duplicate` tree allocation. Counts all Parts summed across all top-level and nested Compositions in the revision. | `max_parts_exceeded` (at the 501st Part or destination insertion pointer) |
| `MAX_REVISION_JSON_BYTES` | `1048576` (1 MiB) | Checked on raw input JSON **before** `std.json.Value.parse` and on normalized output JSON **after** ID generation or structural edits (matching the default `SANGUINE_MAX_BODY_BYTES`). | `payload_too_large` (`""`) |
| `MAX_JSON_DEPTH` | `64` | Zero-allocation iterative `{`/`[` pre-scan on raw JSON **before** `std.json.Value.parse` to reject pathological nesting before parser recursion. | `max_depth_exceeded` (`""`) |

## Atomic structural editing operations

Domain-level structural edits live in `sanguine.schema`
(`src/domain/composition.blood`) and persist atomically through
`sanguine.entries.edit_composition` / `sanguine.entries.edit_composition_with`
(`src/domain/entries.blood`).

### Container addressing (`ContainerPath`)

- `ContainerPath.Root { field }`: addresses a top-level `composition` field on
  the Entry (for example `field: "body"`).
- `ContainerPath.Part { part_id, field }`: addresses a nested `composition`
  field on the `value` record of an existing Part identified by `part_id` (for
  example `part_id: "cols_1", field: "right"`).

If the targeted `composition` field is optional and currently omitted on the
Entry or parent Part, `Insert`, `Move`, and `Duplicate` treat it as an empty
container (`len = 0`) and materialize it when inserting at `index = 0`.

### Operations (`CompositionOp`)

| Operation | Behavior and Part ID rule |
| --- | --- |
| `Insert { container, index, part_json }` | Parses `part_json` under the hard JSON size/depth bounds, validates any caller-supplied `id` format/type, strips valid IDs from the inserted Part and every nested Part inside it (leaving regular `record` fields named `id` untouched), inserts at `index`, and assigns fresh unique Part IDs throughout the inserted subtree. |
| `Move { part_id, container, index }` | Relocates the existing Part `part_id` and its entire nested subtree to `container` at `index`, preserving every Part ID unchanged. Rejects cyclic moves into `part_id` itself or any descendant. |
| `Duplicate { part_id, container, index }` | Deep-copies `part_id` and its entire nested subtree into `container` at `index`, stripping Part IDs across every nested Composition level (guided by the source schema) and assigning fresh unique Part IDs throughout the copy while leaving the original subtree unchanged. |
| `Delete { part_id }` | Removes `part_id` and its entire nested subtree. |

Every operation constructs an in-memory candidate revision via a single-pass
transform keyed by original RFC 6901 JSON Pointers, runs full schema, global ID
uniqueness, total/per-kind count, depth, total-Part, and payload-size
validation on the resulting tree, and only then persists a new immutable
revision inside a SQLite transaction checked against the Entry's `expected`
version (`sanguine.entries.Error.Conflict` on stale version). Any validation or
version failure rolls back atomically, leaving `entries`, `revisions`,
`audit_events`, and `outbox` untouched.

### Index semantics (`0..=len`)

All indexed operations (`Insert`, `Duplicate`, cross-container `Move`, and
same-container `Move`) use uniform **0-based pre-mutation insertion-slot
indices** in `0..=len`, where `len` is the destination container's item count
before the operation:

- `index = 0` prepends before all existing Parts; `index = len` appends after
  the last Part.
- `index < 0` or `index > len` is rejected with `out_of_range_index` at the
  destination container's JSON Pointer.
- **Same-container `Move`** of a Part currently at index `from` to `index`:
  - **Backward move (`index <= from`)**: no index adjustment; the Part is
    removed from `from` and inserted at `index`, shifting `[index, from)` right
    by `1`.
  - **Forward move (`index > from`)**: removing `from` shifts subsequent items
    left by `1`, so the adjusted insertion index is `index - 1`, shifting
    `(from, index)` left by `1`. Moving to `index = len` places the Part at the
    end (`len - 1`). Moving to `from` or `from + 1` leaves order unchanged.

Concrete examples on `[A, B, C, D]` (`len = 4`):

- `Move(A, index=3)` (forward, `from=0`): adjusted `3 - 1 = 2` -> `[B, C, A, D]` (before `D`).
- `Move(A, index=4)` (forward at `len`, `from=0`): adjusted `4 - 1 = 3` -> `[B, C, D, A]` (appended).
- `Move(D, index=1)` (backward, `from=3`): unadjusted `1` -> `[A, D, B, C]` (before `B`).
- `Move(B, index=1)` or `Move(B, index=2)` (`from=1`): `[A, B, C, D]` (no-op).

### Nested structural editing example

Run the self-contained nested groups and structural editing example in an
isolated in-memory SQLite store:

```sh
blood run sanguine.example.nested_parts.main
```

```text
bounds depth=8 parts=500 bytes=1048576 json_depth=64
init {"title":"Layout Demo","body":[{"id":"np_1","kind":"columns","value":{"left":[{"id":"np_2","kind":"paragraph","value":{"text":"Left intro"}},{"id":"np_3","kind":"gallery","value":{"title":"Photos","photos":[{"id":"np_4","kind":"image","value":{"caption":"Sunrise","url":"https://example.com/sunrise.jpg"}}]}}],"right":[{"id":"np_5","kind":"paragraph","value":{"text":"Right intro"}}]}}]}
moved {"title":"Layout Demo","body":[{"id":"np_1","kind":"columns","value":{"left":[{"id":"np_2","kind":"paragraph","value":{"text":"Left intro"}}],"right":[{"id":"np_5","kind":"paragraph","value":{"text":"Right intro"}},{"id":"np_3","kind":"gallery","value":{"title":"Photos","photos":[{"id":"np_4","kind":"image","value":{"caption":"Sunrise","url":"https://example.com/sunrise.jpg"}}]}}]}}]}
final {"title":"Layout Demo","body":[{"id":"np_11","kind":"heading","value":{"level":2,"text":"Overview"}},{"id":"np_1","kind":"columns","value":{"left":[{"id":"np_2","kind":"paragraph","value":{"text":"Left intro"}}],"right":[{"id":"np_5","kind":"paragraph","value":{"text":"Right intro"}},{"id":"np_3","kind":"gallery","value":{"title":"Photos","photos":[{"id":"np_4","kind":"image","value":{"caption":"Sunrise","url":"https://example.com/sunrise.jpg"}}]}}]}},{"id":"np_6","kind":"columns","value":{"left":[{"id":"np_7","kind":"paragraph","value":{"text":"Left intro"}}],"right":[{"id":"np_8","kind":"paragraph","value":{"text":"Right intro"}}]}}]}
```

## Input vs normalized output JSON fixtures

All fixtures below use `sanguine.schema.page_v1()` with
`PartIdGenerator.sequential("part_")` (verified verbatim in
[`src/domain/composition_tests.blood`](../src/domain/composition_tests.blood)).

### Revision 1: initial save (mixed omitted and caller-supplied IDs)

Input JSON (unsorted object keys, whitespace, omitted IDs on parts `0` and `2`,
caller-supplied ID `"para_intro-01"` on part `1`):

```json
{
  "body": [
    { "value": { "text": "Introduction", "level": 2 }, "kind": "heading" },
    { "id": "para_intro-01", "kind": "paragraph", "value": { "text": "Sanguine stores ordered typed Parts." } },
    { "kind": "heading", "value": { "level": 3, "text": "Details" } }
  ],
  "title": "Composition Guide"
}
```

Normalized persisted JSON:

```json
{"title":"Composition Guide","body":[{"id":"part_1","kind":"heading","value":{"level":2,"text":"Introduction"}},{"id":"para_intro-01","kind":"paragraph","value":{"text":"Sanguine stores ordered typed Parts."}},{"id":"part_2","kind":"heading","value":{"level":3,"text":"Details"}}]}
```

### Revision 2: edit, reorder, remove, and add without ID

Input JSON (reorders `part_2` ahead of `part_1`, edits `part_1`'s text, removes
`para_intro-01`, and appends a new `callout` without an `id`):

```json
{
  "title": "Composition Guide",
  "body": [
    { "id": "part_2", "kind": "heading", "value": { "level": 3, "text": "Details" } },
    { "id": "part_1", "kind": "heading", "value": { "level": 2, "text": "Updated Introduction" } },
    { "kind": "callout", "value": { "tone": "info", "text": "Part IDs survive edits and reorders." } }
  ]
}
```

Normalized persisted JSON (even when a fresh sequential generator restarts at
`part_1`, it skips existing `part_1` and `part_2` and assigns `part_3`):

```json
{"title":"Composition Guide","body":[{"id":"part_2","kind":"heading","value":{"level":3,"text":"Details"}},{"id":"part_1","kind":"heading","value":{"level":2,"text":"Updated Introduction"}},{"id":"part_3","kind":"callout","value":{"tone":"info","text":"Part IDs survive edits and reorders."}}]}
```

Revision 1 remains stored with its original bytes unchanged.

## Validation errors and JSON Pointer paths

Composition validation reports structured `ValidationIssue` entries carrying
stable machine codes and exact RFC 6901 JSON Pointer paths (escaping `~` as
`~0` and `/` as `~1`):

| Failure | Code | Example path |
| --- | --- | --- |
| Disallowed Part `kind` | `unknown_part_kind` | `/body/1/kind` |
| Extra top-level key on Part | `unknown_property` | `/body/1/extra` |
| Invalid Part payload field | field error code (e.g. `too_short`, `out_of_range`, `unknown_property`) | `/body/2/value/text` |
| Malformed Part `id` | `invalid_part_id` | `/body/1/id` |
| `null` Part `id`, `kind`, `value`, or element | `null_not_allowed` | `/body/1/id`, `/body/0` |
| Duplicate Part `id` anywhere in revision | `duplicate_part_id` | `/body/2/id` |
| Missing `id` on persisted revision check | `missing_required` | `/body/1/id` |
| Fewer Parts than `min_items` | `too_few_items` | `/body` |
| More Parts than `max_items` | `too_many_items` | `/body` |
| Fewer Parts of a kind than `min_count` | `part_kind_too_few` | `/body` |
| More Parts of a kind than `max_count` | `part_kind_too_many` | `/body` |
| Exhausted/failing Part ID generator | `id_generation_failed` | `""` |
| Nesting depth exceeds `MAX_NESTING_DEPTH` (`8`) or raw JSON exceeds `MAX_JSON_DEPTH` (`64`) | `max_depth_exceeded` | `/body/0/value/...` or `""` |
| Total Parts across revision exceeds `MAX_PARTS_PER_REVISION` (`500`) | `max_parts_exceeded` | `/body/0/value/right/249` |
| Raw or normalized JSON exceeds `MAX_REVISION_JSON_BYTES` (`1048576`) | `payload_too_large` | `""` |
| Unknown target `part_id` in `Move`/`Duplicate`/`Delete` | `unknown_part_id` | `""` |
| Unknown container parent `part_id` or undeclared container field | `unknown_container` | `""`, `/missing`, `/body/0/value/middle` |
| Target container field is not a `composition` | `not_a_composition` | `/title`, `/body/0/value/title` |
| Target index outside `0..=len` | `out_of_range_index` | `/body`, `/body/0/value/left` |
| Cyclic `Move` into self or descendant | `cyclic_move` | `/body/0/value/left`, `/body/0/value/left/0/value/items` |

Any rejected write fails inside the SQLite transaction before appending a
revision or writing audit/outbox rows, leaving the Entry version, prior
revisions, and all database tables unchanged.

## Verification

Run the Composition tests, example, and full build checks from the repository
root:

```sh
blood test src/domain/composition_tests.blood
blood test src/domain/nested_parts_tests.blood
blood run sanguine.example.composition.main
blood run sanguine.example.nested_parts.main
blood check
blood lint
blood build -o ./sanguine
```
