# Space locales and Entry translations

Each Space has one enabled default locale. Each Entry belongs to one translation group and has a fixed locale. Only one Entry per locale can belong to a group. A translation gets its own ID, version, history, reviews, publication schedule and path reservation.

## Upgrade a database

Stop older writers, back up the store and run `./sanguine migrate` with the intended `SANGUINE_DB_PATH`. Migration 24 normalizes historical locale casing, registers existing locales as enabled, uses the root locale as the default and sets the configuration version to 1. Each existing Entry starts a separate group. Matching slugs never imply a translation. The migration backfills the locale of existing search documents. No search rebuild is needed for an up-to-date index.

Before upgrading, check `SELECT DISTINCT locale FROM entries` on a copy of the old database. Malformed legacy tags cause `InvalidSchema` and roll back the upgrade. Correct them in the old store while checking for sibling slug or published path collisions, then retry. New Spaces use the normalized `identity create-space --locale` value as their initial default.

## Configure a Space

Use a [management credential](identity.md) with Space `admin`. Read `GET /v1/manage/locales` for `version` and `locales`, ordered with the default first and then by code. Send the entire replacement list to `PUT /v1/manage/locales`. For a new English Space, this example configures Canadian French to try French and then English.

```json
{
  "expected_version": 1,
  "locales": [
    {"locale_code": "en", "label": "English", "is_default": true, "enabled": true},
    {"locale_code": "fr", "label": "Français", "is_default": false, "enabled": true, "fallback_locale_code": "en"},
    {"locale_code": "fr-ca", "label": "Français (Canada)", "is_default": false, "enabled": true, "fallback_locale_code": "fr"}
  ]
}
```

A successful write returns `200` with the new list and incremented version. It records `locales.update` in the same transaction. Omit a fallback or set it to `null` to end a chain. A stale version returns `409 version_conflict`. Reload and reconcile before retrying.

- Codes use BCP 47 syntax, up to 255 ASCII bytes. The server normalizes casing, for example `ZH-hant-tw` becomes `zh-Hant-TW`. Validation is syntactic and does not consult the language registry or rewrite deprecated aliases.
- Provide a nonblank label of at most 128 UTF-8 bytes with no surrounding whitespace or ASCII controls. Exactly one locale must be the default and it must be enabled.
- Duplicate codes, malformed tags, missing or disabled fallback targets, cycles and removal of an in-use locale return `400`. To retire an in-use locale, disable it and remove incoming fallback links. Disabled translations retain their history and group slot.
- Normal `POST /v1/manage/entries` creation requires an enabled `locale` and starts a new group. Omission inherits the parent locale. When the parent locale is disabled, pass an enabled code explicitly.

## Translate an Entry

Read the source with `GET /v1/manage/entries/{id}`. Send its current version with the target locale to `POST /v1/manage/entries/{id}/translations`. For a source at version 2, the request can be as small as this.

```json
{"expected_version": 2, "locale_code": "fr"}
```

The caller needs `view_draft` on the source and `create` on its parent. The operation copies the readable working revision to a new child of the same parent. Supply an optional `slug` to override the source slug. The copy preserves a source visibility restriction and rechecks destination field writes, schema, references and media access. Normal `entry.create` audit and outbox writes are atomic with the link.

The `201` response includes the [Entry detail](entries.md), `translation_group_id`, `locale_code`, `source_entry_id`, `source_revision_id` and `is_stale_source`. Use the returned Entry ID and version for draft saves. [Review and publish](workflows.md) the new draft independently. Source edits never overwrite a translation or carry over approval.

`GET /v1/manage/entries/{id}/translations` returns the group ID and an `items` array of active siblings with `view_draft`, excluding the requested Entry. A sibling becomes stale when the recorded source revision differs from the current source draft head, including after publishing that newer draft. Publishing the same revision leaves it current. When the source is unreadable or absent, provenance IDs are null and staleness is false.

Missing credentials return `401`. Insufficient privileges return `403` or `404` for a hidden or foreign Entry. A stale source version, duplicate locale (`duplicate_translation`), duplicate slug, archived source or attempt to translate a Space root returns `409`. An unknown or disabled target returns `400`.

## Read a locale

[Delivery](delivery.md) detail, list, resolve and search and [preview exchange](preview.md#exchange-a-preview-grant) accept `locale` and `fallback` once each. The defaults are the Space default locale and `false`. Unknown, disabled or malformed codes and flags other than `true` or `false` return `400`. No implicit parent language or default-locale fallback occurs.

For the configuration above, suppose only the English guide is published.

| Request | Result |
| --- | --- |
| `GET /v1/delivery/resolve?path=/guide&locale=fr` | `404` |
| `GET /v1/delivery/entries?locale=fr&fallback=false` | The guide is omitted. |
| `GET /v1/delivery/resolve?path=/guide&locale=fr-CA&fallback=true` | The English guide, with `requested_locale` set to `fr-CA`, `resolved_locale` set to `en` and `available_locales` equal to `["en"]`. |

A detail ID must itself be publicly visible. Resolution checks path reservations in chain order. Hidden, archived, restricted and draft-only Entries cannot expose a group. The response uses the chosen publication's actual ID, path and revision. Each item reports enabled, currently visible published locales in code order, including its own if public. Expanded references retain explicit target IDs and report their actual locale.

Lists and search select the first visible publication per group before returning results. Once French is published, an English-only term cannot match that group in a French fallback search. Search documents are indexed by Space and locale. The request's fallback chain selects the eligible documents at read time. Cursors and ETags include Space, requested locale, fallback flag and chain, even for empty results. Restart pagination after changing these inputs.

For preview, pass the grant Entry's own locale to see the pinned saved or unsaved revision. A different requested locale can return only a visible publication, even if the chain reaches the grant Entry. A failed selection returns `404` without consuming the grant. Keep the one-time secret in the POST body.

## Verify locally

After building the CLI, run `python3 -B tests/test_locales.py`. It creates temporary Spaces and exercises configuration, permissions, review, publication, lookup, search, preview, pagination and conditional reads on loopback. The [MCP guide](mcp.md) lists the corresponding tools and resources.
