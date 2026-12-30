# Structured rich text

A `rich_text` field stores formatted editorial prose as a versioned, strictly
validated JSON document tree with zero HTML storage or generation. It can be
declared on top-level Entry schemas, nested `record` fields, and `composition`
Parts via `FieldKind.RichText(RichTextConstraints)` in `sanguine.schema`
(`src/domain/schema.blood` and `src/domain/rich_text.blood`).

Follow the [build instructions](../README.md#build-from-a-clean-checkout) from
the repository root, then run the self-contained in-memory example:

```sh
blood run sanguine.example.rich_text.main
```

```text
rejected invalid_rich_text_feature@/body/blocks
standalone Standalone block
schema {"fields":[...],"help":"Editorial article with structured rich text fields and rich text Composition Parts.","label":"Rich Article","type_key":"rich_article","version":1}
rev {"title":"Structured Rich Text","intro":{"blocks":[{"children":[{"text":"Plain data with ","type":"text"},{"marks":["emphasis"],"text":"<script>alert(1)</script>","type":"text"},{"text":" &amp; zero HTML.","type":"text"}],"type":"paragraph"}],"version":1},"body":{"blocks":[{"children":[{"text":"Highlights","type":"text"}],"level":2,"type":"heading"},{"children":[{"children":[{"children":[{"text":"Read ","type":"text"},{"children":[{"marks":["strong"],"text":"the guide","type":"text"}],"href":"https://example.com/docs","type":"link"}],"type":"paragraph"}],"type":"list_item"},{"children":[{"children":[{"text":"Nested lists stay structured.","type":"text"}],"type":"paragraph"}],"type":"list_item"}],"type":"bullet_list"}],"version":1},"sections":[{"id":"rt_1","kind":"rich_block","value":{"heading":"Appendix","content":{"blocks":[{"children":[{"text":"Works inside Composition Parts.","type":"text"}],"type":"paragraph"}],"version":1}}}]}
plain:
Structured Rich Text
Plain data with <script>alert(1)</script> &amp; zero HTML.
Highlights
Read the guide
Nested lists stay structured.
Appendix
Works inside Composition Parts.
```

## Versioned JSON document format (`version: 1`)

Every `rich_text` field value is a JSON object shaped strictly as:

```json
{
  "version": 1,
  "blocks": [
    {
      "type": "heading",
      "level": 2,
      "children": [
        { "type": "text", "text": "Release Notes" }
      ]
    },
    {
      "type": "paragraph",
      "children": [
        { "type": "text", "text": "Read " },
        {
          "type": "link",
          "href": "https://example.com/docs",
          "children": [
            { "type": "text", "text": "the guide", "marks": ["emphasis", "strong"] }
          ]
        },
        { "type": "text", "text": " — literal <script>alert(1)</script> and &amp; stay plain text." }
      ]
    },
    {
      "type": "bullet_list",
      "children": [
        {
          "type": "list_item",
          "children": [
            {
              "type": "paragraph",
              "children": [{ "type": "text", "text": "Outer item" }]
            },
            {
              "type": "ordered_list",
              "children": [
                {
                  "type": "list_item",
                  "children": [
                    {
                      "type": "paragraph",
                      "children": [{ "type": "text", "text": "Nested item" }]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    }
  ]
}
```

When persisted through `Schema.normalize_json` / `sanguine.entries.*_typed*`,
all JSON objects are emitted canonically with keys in strict ASCII
lexicographical order (for example `{"blocks":[...],"version":1}`).

### Supported node types and hierarchy rules

Every node must be a JSON object with a string `type` discriminator. Extra
unknown properties (`unknown_property`), duplicate keys (`duplicate_property`),
and JSON `null` (`null_not_allowed`) are rejected on the root document and on
every node.

#### Block nodes

| `type` | Allowed properties | Allowed `children` | Structural placement |
| --- | --- | --- | --- |
| `image` | `type`, `asset_id`, optional `alt_override` and `preset` | No children. [Asset checks](media.md#link-media-to-entries) apply. Search omits the entire block. | Root `blocks` or inside `list_item` |
| `paragraph` | `type`, `children` | Inline nodes (`text`, `link`, `entry_link`) | Root `blocks` or inside `list_item` |
| `heading` | `type`, `level` (integer `1`–`6`), `children` | Inline nodes (`text`, `link`, `entry_link`) | Root `blocks` or inside `list_item` |
| `bullet_list` | `type`, `children` | `list_item` nodes only | Root `blocks` or inside `list_item` |
| `ordered_list` | `type`, `children` | `list_item` nodes only | Root `blocks` or inside `list_item` |
| `list_item` | `type`, `children` | Non-`list_item` block nodes (`paragraph`, `heading`, `bullet_list`, `ordered_list`, `image`) | Directly inside `bullet_list` or `ordered_list` only |

#### Inline nodes

| `type` | Allowed properties | Rules |
| --- | --- | --- |
| `text` | `type`, `text`, optional `marks` | `text` is a plain UTF-8 string preserved verbatim (including `<script>`, `&amp;`, and Unicode). `marks`, when present, is an array of unique, ascending lexicographically sorted names from `["emphasis", "strong"]`. |
| `link` | `type`, `href`, `children` | `href` must pass strict external URL validation. `children` must be a non-empty array of `text` nodes containing at least one non-empty character; nested `link`/`entry_link` nodes and block nodes are rejected. |
| `entry_link` | `type`, `target_id`, `children` | Internal reference to a non-archived Entry in the same Space (enabled via `entry_links: true` with optional `allowed_types`). `children` must be a non-empty array of `text` nodes containing at least one non-empty character; nested `link`/`entry_link` nodes and block nodes are rejected. See [Typed Entry references and reverse usage](references.md). |

Raw HTML and markup node types (such as `html`, `raw_html`, `script`, `iframe`,
`svg`, `markdown`, `div`, `span`, or names containing `<`/`>`) are rejected
with `raw_markup_not_allowed` at `<node>/type`. Literal markup characters
inside `text.text` are preserved strictly as plain text data without HTML
escaping or stripping.

## Per-field schema features and limits

Configure each `rich_text` field with `RichTextConstraints` (or
`RichTextConstraints.standard()` for the full v1 feature set):

| Constraint | Type | Rules & bounds |
| --- | --- | --- |
| `blocks` | `Vec<str>` | Non-empty unique subset of `["paragraph", "heading", "bullet_list", "ordered_list", "list_item", "image"]`. Unknown names fail registration with `invalid_rich_text_feature`, duplicates fail with `duplicate_rich_text_feature`, and empty lists fail with `empty_rich_text_blocks`. Inside an enabled `bullet_list` or `ordered_list`, `list_item` is structurally permitted; outside a list, `list_item` is always rejected with `invalid_child_type`. |
| `marks` | `Vec<str>` | Unique subset (may be empty `[]`) of `["emphasis", "strong"]`. Unknown names fail registration with `invalid_rich_text_feature`; duplicates fail with `duplicate_rich_text_feature`. |
| `links` | `bool` | Enables or disables external inline `link` nodes (`feature_disabled` when `false`). |
| `entry_links` | `bool` | Enables or disables internal inline `entry_link` nodes (`feature_disabled` when `false`; default `false`). Omitted from canonical schema JSON when `false`. |
| `allowed_types` | `Vec<str>` | Optional allowlist of target Entry `type_key` slugs for `entry_link` nodes (default `[]` = any type). Requires `entry_links: true` at registration. Omitted from canonical schema JSON when empty. |
| `max_depth` | `i64` | Bounded block nesting depth in `1..=MAX_RICH_TEXT_DEPTH` (`16`, default `DEFAULT_RICH_TEXT_MAX_DEPTH = 8`). Root `blocks` sit at depth `0`; top-level blocks (`paragraph`, `heading`, `bullet_list`, `ordered_list`, `image`) are depth `1`; `list_item` inside a top-level list is depth `2`; blocks inside that `list_item` are depth `3`, and so on. |
| `max_chars` | `i64` | Maximum total UTF-8 Unicode scalar values across all `text` nodes in the field (including text inside links), in `0..=MAX_RICH_TEXT_CHARS` (`500000`, default `DEFAULT_RICH_TEXT_MAX_CHARS = 50000`). |

### Canonical schema JSON metadata

In `Schema.to_json()` and `Registry.to_json()`, a `rich_text` field emits its
`constraints` keys in strict ASCII lexicographical order (`blocks`, `links`,
`marks`, `max_chars`, `max_depth`):

```json
{
  "constraints": {
    "blocks": ["paragraph", "heading", "bullet_list", "ordered_list", "list_item", "image"],
    "links": true,
    "marks": ["emphasis", "strong"],
    "max_chars": 50000,
    "max_depth": 8
  },
  "help": "Main structured rich text body.",
  "key": "body",
  "kind": "rich_text",
  "label": "Body",
  "required": true
}
```

`Schema.from_json` and `Registry.from_json` round-trip canonical `rich_text`
descriptions and run full registration checks (rejecting unknown feature names,
duplicates, impossible bounds, or invalid defaults).

## Strict external link `href` validation

`sanguine.schema.valid_rich_text_href` enforces a regex-free allowlist on every
`link.href`:

- Requires an exact lowercase `http://` or `https://` scheme prefix and total
  length `<= MAX_RICH_TEXT_HREF_BYTES` (`2048` bytes).
- Requires a non-empty valid hostname or bracketed IPv6 literal with an
  optional port in `1`–`65535`.
- Rejects `javascript:`, `data:`, `vbscript:`, `file:`, `ftp:`, `mailto:`,
  uppercase or mixed-case schemes (`HTTP://`, `HTTPS://`, `JavaScript:`),
  percent-encoded scheme disguises (`java%73cript:`, `http%3a//`), relative
  URLs (`/path`, `./a`, `../a`, `example.com`), and protocol-relative URLs
  (`//example.com`).
- Rejects userinfo (`@`), backslashes (`\`), `<`, `>`, `"`, `` ` ``, ASCII
  control characters, whitespace, C1 controls (`U+0080`–`U+009F`), Unicode
  whitespace/zero-width/bidi format characters (`U+00A0`, `U+2000`–`U+200F`,
  `U+2028`–`U+202F`, `U+2060`–`U+206F`, `U+3000`, `U+FEFF`), malformed percent
  escapes (`%`, `%2`, `%ZZ`), and percent-encoded control bytes
  (`%00`–`%1F`, `%7F`).

## Validation error codes and JSON Pointer paths

All failures report exact RFC 6901 JSON Pointer paths rooted at the revision
object (for example `/body/blocks/0/children/0/href` or
`/sections/0/value/content/blocks/0/type` inside a Composition Part):

| Code | Meaning | Example path |
| --- | --- | --- |
| `unsupported_version` | Document `version` is an integer other than `1` | `/body/version` |
| `invalid_child_type` | Node violates block/inline/list hierarchy (for example `list_item` at root, `paragraph` inside `bullet_list`, or block inside `paragraph`) | `/body/blocks/0/type`, `/body/blocks/0/children/0/type` |
| `unknown_node_type` | Unrecognized non-markup node `type` | `/body/blocks/0/type` |
| `raw_markup_not_allowed` | Raw HTML or markup node `type` (such as `html`, `raw_html`, `script`, `iframe`, `svg`, `div`) | `/body/blocks/0/type`, `/body/blocks/0/children/0/type` |
| `feature_disabled` | Block, mark, or `link` is not enabled in the field's `RichTextConstraints` | `/body/blocks/0/type`, `/body/blocks/0/children/0/marks/0` |
| `nested_link` | `link` node placed inside another `link`'s `children` | `/body/blocks/0/children/0/children/0/type` |
| `empty_link_children` | `link.children` is empty or contains zero text characters | `/body/blocks/0/children/0/children` |
| `invalid_href` | `link.href` fails strict `http://`/`https://` external URL validation | `/body/blocks/0/children/0/href` |
| `unknown_mark` | Inline mark name is not `"emphasis"` or `"strong"` | `/body/blocks/0/children/0/marks/0` |
| `duplicate_mark` | Same mark appears more than once on a `text` node | `/body/blocks/0/children/0/marks/1` |
| `unsorted_marks` | Marks on a `text` node are not sorted ascending (`["emphasis", "strong"]`) | `/body/blocks/0/children/0/marks/1` |
| `out_of_range` | `heading.level` is outside `1`–`6` | `/body/blocks/0/level` |
| `max_depth_exceeded` | Block tree depth exceeds the field's `max_depth` | `/body/blocks/0/children/0/children/1/children/0` |
| `max_chars_exceeded` | Total Unicode scalar count across `text` nodes exceeds `max_chars` | `/body/blocks/1/children/0/text` |
| `unknown_property` | Undeclared property on the root document or any node | `/body/blocks/0/html` |
| `duplicate_property` | Duplicate key in a rich text JSON object | `/body/blocks/0/children` |

## Deterministic plain-text projection

For downstream full-text search indexing without HTML rendering:

- `sanguine.schema.rich_text_to_plain_text(value: std.json.Value) -> str`:
  projects a parsed `rich_text` value into plain text.
- `sanguine.schema.rich_text_json_to_plain_text(raw: str) -> str`: parses and
  validates a raw `rich_text` v1 JSON string before projecting.
- `Schema.extract_plain_text(raw: str)` / `Registry.extract_plain_text(type_key, version, raw)`:
  walks an Entry revision in schema order across plain `text` fields,
  `rich_text` fields, nested `record` fields, and `composition` Parts.

Projection rules:

- Inline `text` spans and `link` / `entry_link` text children within a single `paragraph` or
  `heading` concatenate directly (preserving mid-word marks without emitting
  link URLs, target Entry IDs, or HTML tags).
- Distinct non-empty block segments (`paragraph`, `heading`, list items, and
  nested list items) are joined with `"\n"` so adjacent words across block
  boundaries never merge.
- Empty paragraphs are skipped cleanly; an empty document projects to `""`.
- Literal characters such as `<script>alert(1)</script>` and `&amp;` are
  preserved verbatim with zero HTML generation or escaping.

## Verification

Run the rich text tests, example, and full build checks from the repository
root:

```sh
blood test src/domain/rich_text_tests.blood
blood run sanguine.example.rich_text.main
blood check
blood lint
blood build -o ./sanguine
```
