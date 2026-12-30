# MCP server

Sanguine ships a Model Context Protocol (MCP) server under `mcp/` written in
TypeScript for **Node.js 22.22+** with a locked dependency tree
(`mcp/package-lock.json`). It speaks standard MCP JSON-RPC 2.0 over stdio and
connects strictly through the [Sanguine HTTP API](transport.md). It never opens
SQLite directly.

## Setup and build

Install locked dependencies and compile `mcp/dist/index.js` from the `mcp/`
directory:

```sh
cd mcp
npm ci
npm run typecheck
npm run build
npm run check:coverage
npm test
```

`npm test` runs `typecheck`, `build`, `check:coverage`, unit tests and real
stdio end-to-end tests against a disposable `./sanguine serve` process and
temporary SQLite database. Build artifacts (`/mcp/dist/`), dependencies
(`/mcp/node_modules/`) and local env files (`/mcp/.env*`) are excluded from
Git.

## Configuration

| Variable | Default | Accepted values |
| --- | --- | --- |
| `SANGUINE_API_URL` | `http://$SANGUINE_LISTEN` or `http://127.0.0.1:8080` | Base `http://` or `https://` origin without path prefix, query string, fragment or embedded credentials. Plain `http://` is restricted to loopback hosts (`127.0.0.0/8`, `localhost`, `[::1]`) by default. |
| `SANGUINE_LISTEN` | Unset | Used as `http://$SANGUINE_LISTEN` when `SANGUINE_API_URL` is unset. Must be a `host:port` loopback address without scheme or credentials. |
| `SANGUINE_ALLOW_INSECURE_HTTP` | `false` | `true`, `false`, `1`, or `0`. Set `true` only to opt in to plain `http://` against a non-loopback host on a trusted private network. |
| `SANGUINE_API_TOKEN` | Unset | Opaque bearer token issued with [`./sanguine identity issue`](identity.md#local-administration) for `/v1/manage/*`. Optional at startup so public health and OpenAPI inspection still work; required for management tools and resources. Must not contain whitespace or ASCII control characters. |
| `SANGUINE_DELIVERY_TOKEN` | Unset | Service token with [delivery scope](delivery.md) for published reads. Optional at startup. No fallback to `SANGUINE_API_TOKEN`. |
| `SANGUINE_PREVIEW_TOKEN` | Unset | Service token with [preview scope](preview.md) for `POST /v1/preview/exchange`. Optional at startup. No fallback to `SANGUINE_API_TOKEN` or `SANGUINE_DELIVERY_TOKEN`. |
| `SANGUINE_REQUEST_TIMEOUT_MS` | `10000` | Integer from `1` to `300000` milliseconds, decimal digits only. |

Invalid configuration writes a redacted diagnostic to `stderr` and exits with
status `2`.

## MCP client configuration

Point your stdio MCP client at the compiled `mcp/dist/index.js` entrypoint and
pass credentials through environment variables rather than command arguments or
URLs:

```json
{
  "mcpServers": {
    "sanguine": {
      "command": "node",
      "args": ["/absolute/path/to/sanguine-cms/mcp/dist/index.js"],
      "env": {
        "SANGUINE_API_URL": "http://127.0.0.1:8080",
        "SANGUINE_API_TOKEN": "<manage-bearer-token>",
        "SANGUINE_DELIVERY_TOKEN": "<delivery-service-token>",
        "SANGUINE_PREVIEW_TOKEN": "<preview-service-token>",
        "SANGUINE_REQUEST_TIMEOUT_MS": "10000"
      }
    }
  }
}
```

Issue a scoped `manage` token locally with `./sanguine identity issue` (see the
[identity guide](identity.md)) and bootstrap an administrator with
`./sanguine identity first-admin` (see the [policy guide](policy.md)).

## Protocol and security invariants

- **Stdio framing**: Only newline-delimited JSON-RPC 2.0 responses are written
  to `stdout`. Diagnostics go exclusively to `stderr`.
- **Supported methods**: `initialize`, `notifications/initialized`, `ping`,
  `tools/list`, `tools/call`, `resources/list`, `resources/templates/list` and `resources/read`. Requests
  other than `initialize` and `ping` are rejected before initialization.
- **No `Origin` header**: Outbound requests never send an `Origin` header (the
  Sanguine transport rejects browser cross-origin requests with `403`).
- **Scoped authentication**: Management and delivery requests use their respective
  tokens. Health sends no credentials. HTTP redirects are rejected
  (`redirect: "error"`) to avoid credential leakage.
- **Secret redaction**: Configured tokens (`SANGUINE_API_TOKEN`,
  `SANGUINE_DELIVERY_TOKEN`, `SANGUINE_PREVIEW_TOKEN`, and their URL-encoded
  forms), `Authorization: Bearer` headers, embedded URL credentials, and inline
  request/response `secret`/`token` values are redacted from `stderr`
  diagnostics and error payloads (while `sanguine_issue_preview_grant` returns
  the newly issued one-time handoff `secret` strictly in its `201` tool
  response).

## Tools

Every non-HEAD operation in [openapi.json](openapi.json) is registered as a
typed MCP tool with strict JSON Schema validation (`additionalProperties: false`
at every object level) and MCP annotations (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint: false`).

| Tool | OpenAPI `operationId` | HTTP Route | Read-only | Destructive | Idempotent | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `sanguine_health` | `health` | `GET /v1/health` | `true` | `false` | `true` | Process liveness check (no credential required). |
| `sanguine_list_published_entries` | `listPublishedEntries` | `GET /v1/delivery/entries` | `true` | `false` | `true` | Browse [published Entries](delivery.md#browse-published-entries) by type and parent, newest first, with optional `expand` (0–3). |
| `sanguine_resolve_published_entry` | `resolvePublishedEntry` | `GET /v1/delivery/resolve` | `true` | `false` | `true` | Resolve a [published path](delivery.md#resolve-a-path) in the selected locale, with optional `expand` (0–3). |
| `sanguine_search_published_entries` | `searchPublishedEntries` | `GET /v1/delivery/search` | `true` | `false` | `true` | [Search published Entries](delivery.md#search-published-entries) across public searchable fields by `q`, optional `type`, `limit` (1–50) and `cursor`. |
| `sanguine_get_published_entry` | `getPublishedEntry` | `GET /v1/delivery/entries/{id}` | `true` | `false` | `true` | Read [published JSON](delivery.md) by `id` with optional `expand` (0–3). Hidden and missing Entries return `404 not_found`. |
| `sanguine_current_identity` | `currentIdentity` | `GET /v1/manage/me` | `true` | `false` | `true` | Read principal, Space, credential ID, scope and expiry. |
| `sanguine_current_spaces` | `currentSpaces` | `GET /v1/manage/spaces` | `true` | `false` | `true` | List Space IDs bound to the `manage` credential. |
| `sanguine_policy_directory` | `policyDirectory` | `POST /v1/manage/policy/directory` | `true` | `false` | `true` | Read policy `version` and paginated `principals`, `groups`, `members` and `grants` for a `scope` (`limit` 1–100, `offset` >= 0). |
| `sanguine_effective_capabilities` | `effectiveCapabilities` | `POST /v1/manage/policy/capabilities` | `true` | `false` | `true` | Inspect `actions`, `inherited` and `can_edit` for `scope` and `principal_id`. |
| `sanguine_policy_targets` | `policyTargets` | `POST /v1/manage/policy/targets` | `true` | `false` | `true` | List authorized target IDs for `kind` (`space`, `entry`, `folder`), `action` (`admin`, `view_draft`, `media`), `limit` and `offset`. |
| `sanguine_can_move` | `canMove` | `POST /v1/manage/policy/can-move` | `true` | `false` | `true` | Check placement permission for `source_id` and `destination_id`. |
| `sanguine_edit_group` | `editGroup` | `POST /v1/manage/policy/groups` | `false` | `true` | `false` | Create a group by name (`add: true`) or delete an empty group by ID (`add: false`) with optimistic `version`. |
| `sanguine_edit_membership` | `editMembership` | `POST /v1/manage/policy/members` | `false` | `true` | `false` | Add or remove `{ group_id, principal_id }` at `scope` with optimistic `version`. |
| `sanguine_edit_grant` | `editGrant` | `POST /v1/manage/policy/grants` | `false` | `true` | `false` | Grant or revoke `{ subject, id, action }` at `scope` with optimistic `version`. |
| `sanguine_list_folders` | `listFolders` | `GET /v1/manage/folders` | `true` | `false` | `true` | List authorized media folders with optional `parent_id`, `limit` and `offset`. |
| `sanguine_create_folder` | `createFolder` | `POST /v1/manage/folders` | `false` | `false` | `false` | Create a media folder with `name` and optional `parent_id`. |
| `sanguine_list_assets` | `listAssets` | `GET /v1/manage/assets` | `true` | `false` | `true` | List authorized media assets filtered by `folder_id`, `q`, `include_archived`, `limit` and `offset`. |
| `sanguine_upload_asset` | `uploadAsset` | `POST /v1/manage/assets` | `false` | `false` | `false` | Upload a base64-encoded PNG, JPEG, WebP or PDF into `folder_id` with magic-byte verification. |
| `sanguine_get_asset_usage` | `getAssetUsage` | `GET /v1/manage/assets/{id}/usage` | `true` | `false` | `true` | Read [filtered usage](media.md#link-media-to-entries) with optional `scope`, `limit` and `offset`. |
| `sanguine_get_published_asset` | `getPublishedAsset` | `GET /v1/delivery/assets/{id}` | `true` | `false` | `true` | Read a [released original](delivery.md#deliver-released-media) as base64. |
| `sanguine_get_published_asset_variant` | `getPublishedAssetVariant` | `GET /v1/delivery/assets/{id}/variants/{preset}` | `true` | `false` | `true` | Read a released image derivative as base64. |
| `sanguine_get_asset` | `getAsset` | `GET /v1/manage/assets/{id}` | `true` | `false` | `true` | Read metadata for one authorized media asset. |
| `sanguine_update_asset` | `updateAsset` | `PATCH /v1/manage/assets/{id}` | `false` | `false` | `false` | Update `alt_text`, `attribution`, `filename`, `folder_id`, `public_release` (folder `media` and Space `publish`) or focal point (`focal_x`, `focal_y`) guarded by expected `version`. |
| `sanguine_archive_asset` | `archiveAsset` | `POST /v1/manage/assets/{id}/archive` | `false` | `true` | `false` | Archive an unreferenced asset by `version`. Active usage returns 409. |
| `sanguine_download_asset_content` | `downloadAssetContent` | `GET /v1/manage/assets/{id}/content` | `true` | `false` | `true` | Download authorized raw asset bytes (returned as base64 with `content_type` and `content_disposition`). |
| `sanguine_list_asset_variants` | `listAssetVariants` | `GET /v1/manage/assets/{id}/variants` | `true` | `false` | `true` | List bounded image transform presets, resolved dimensions, cache status, and variant URLs for an authorized image asset. |
| `sanguine_get_asset_variant` | `getAssetVariant` | `GET /v1/manage/assets/{id}/variants/{preset}` | `true` | `false` | `true` | Generate on demand or fetch a cached metadata-stripped derivative image variant (`thumb`, `card`, `hero`) as base64. |
| `sanguine_list_entries` | `listEntries` | `GET /v1/manage/entries` | `true` | `false` | `true` | List authorized child Entries of a parent Entry or the Space root, filtered by `view_draft` before pagination. |
| `sanguine_get_locales` | `getLocales` | `GET /v1/manage/locales` | `true` | `false` | `true` | Read [Space locales](locales.md) and version as administrator. |
| `sanguine_update_locales` | `updateLocales` | `PUT /v1/manage/locales` | `false` | `true` | `false` | Replace `locales` with `expected_version`. |
| `sanguine_list_translations` | `listTranslations` | `GET /v1/manage/entries/{id}/translations` | `true` | `false` | `true` | Read permitted siblings with source staleness. |
| `sanguine_create_translation` | `createTranslation` | `POST /v1/manage/entries/{id}/translations` | `false` | `false` | `false` | Copy the readable draft with `id`, `locale_code`, `expected_version` and optional `slug`. |
| `sanguine_create_entry` | `createEntry` | `POST /v1/manage/entries` | `false` | `false` | `false` | Create a typed child Entry with `parent_id`, `type_key`, `slug`, `title`, initial `content`, and optional `position`, `schema_version`, and `locale`. |
| `sanguine_get_entry` | `getEntry` | `GET /v1/manage/entries/{id}` | `true` | `false` | `true` | Read Entry metadata, authorized breadcrumbs, revision pointers, and current draft payload. |
| `sanguine_save_entry_draft` | `saveEntryDraft` | `PUT /v1/manage/entries/{id}/draft` | `false` | `false` | `false` | Append a schema-validated immutable draft revision guarded by `expected_version` without altering published pointers. |
| `sanguine_move_entry` | `moveEntry` | `POST /v1/manage/entries/{id}/move` | `false` | `false` | `false` | Move or reorder an Entry under `destination_parent_id` at `position` guarded by `expected_version`. |
| `sanguine_archive_entry` | `archiveEntry` | `POST /v1/manage/entries/{id}/archive` | `false` | `true` | `false` | Archive an empty, unpublished, unreferenced Entry guarded by `expected_version`. |
| `sanguine_get_entry_lease` | `getEntryLease` | `GET /v1/manage/entries/{id}/lease` | `true` | `false` | `true` | Read edit lease status with view_draft. Only the holding credential sees its generation. |
| `sanguine_acquire_entry_lease` | `acquireEntryLease` | `POST /v1/manage/entries/{id}/lease` | `false` | `false` | `false` | Acquire for 120 seconds or renew the active generation with the same credential. Requires view_draft and edit. |
| `sanguine_release_entry_lease` | `releaseEntryLease` | `DELETE /v1/manage/entries/{id}/lease` | `false` | `false` | `false` | Release the active generation with the same credential. Requires view_draft and edit. |
| `sanguine_override_entry_lease` | `overrideEntryLease` | `POST /v1/manage/entries/{id}/lease/override` | `false` | `true` | `false` | Break an active lease with view_draft and admin. Take over when authorized to edit, otherwise clear it. Record an audit event. |
| `sanguine_list_entry_revisions` | `listEntryRevisions` | `GET /v1/manage/entries/{id}/revisions` | `true` | `false` | `true` | List newest revisions with optional `limit` and `cursor`. |
| `sanguine_get_entry_revision` | `getEntryRevision` | `GET /v1/manage/entries/{id}/revisions/{rev_id}` | `true` | `false` | `true` | Read a permission-filtered snapshot. |
| `sanguine_diff_entry_revisions` | `diffEntryRevisions` | `GET /v1/manage/entries/{id}/revisions/diff` | `true` | `false` | `true` | Compare `from` and `to` by Part ID and visible paths. |
| `sanguine_restore_entry_revision` | `restoreEntryRevision` | `POST /v1/manage/entries/{id}/revisions/{rev_id}/restore` | `false` | `false` | `false` | Append a draft with `id`, `rev_id` and `expected_version`. |
| `sanguine_list_review_policies` | `listReviewPolicies` | `GET /v1/manage/review-policies` | `true` | `false` | `true` | List current review policies and assignments as Space admin. |
| `sanguine_create_review_policy` | `createReviewPolicy` | `POST /v1/manage/review-policies` | `false` | `false` | `false` | Create an ordered policy as Space admin. |
| `sanguine_update_review_policy` | `updateReviewPolicy` | `PUT /v1/manage/review-policies/{id}` | `false` | `true` | `false` | Replace the expected policy version as Space admin and invalidate affected reviews. |
| `sanguine_assign_review_policy` | `assignReviewPolicy` | `PUT /v1/manage/review-policies/assignments` | `false` | `true` | `false` | Assign a policy to an empty Space or Entry anchor with admin there. |
| `sanguine_unassign_review_policy` | `unassignReviewPolicy` | `DELETE /v1/manage/review-policies/assignments` | `false` | `true` | `false` | Remove the exact assignment with admin at its scope. The next closest policy applies. |
| `sanguine_list_editorial_actions` | `listEditorialActions` | `GET /v1/manage/policy/editorial-actions` | `true` | `false` | `true` | Discover actions anywhere in the Space. Check individual targets separately. |
| `sanguine_get_review_status` | `getReviewStatus` | `GET /v1/manage/entries/{id}/reviews` | `true` | `false` | `true` | Read draft review status with view_draft. Only editors see change reasons. |
| `sanguine_submit_review` | `submitReview` | `POST /v1/manage/entries/{id}/reviews` | `false` | `false` | `false` | Submit the exact draft with view_draft and edit permission. |
| `sanguine_list_reviews` | `listReviews` | `GET /v1/manage/reviews` | `true` | `false` | `true` | List pending reviews with current stage membership and scoped review permission before pagination. |
| `sanguine_approve_review` | `approveReview` | `POST /v1/manage/reviews/{review_id}/approve` | `false` | `true` | `false` | Approve the current stage with review permission and membership. Authors and submitters cannot approve. Publication remains separate. |
| `sanguine_request_review_changes` | `requestReviewChanges` | `POST /v1/manage/reviews/{review_id}/request-changes` | `false` | `true` | `false` | Require a new draft as a current stage reviewer with review permission. |
| `sanguine_cancel_review` | `cancelReview` | `POST /v1/manage/reviews/{review_id}/cancel` | `false` | `true` | `false` | Cancel the pending request as a current stage reviewer with review permission. |
| `sanguine_list_audit_events` | `listAuditEvents` | `GET /v1/manage/audit` | `true` | `false` | `true` | Read summaries within current audit grants, newest first. |
| `sanguine_list_entry_discussions` | `listEntryDiscussions` | `GET /v1/manage/entries/{id}/discussions` | `true` | `false` | `true` | List threads and current anchor states with `view_draft`. |
| `sanguine_open_entry_discussion` | `openEntryDiscussion` | `POST /v1/manage/entries/{id}/discussions` | `false` | `false` | `false` | Open a thread on a revision, Part or field. |
| `sanguine_reply_to_entry_discussion` | `replyToEntryDiscussion` | `POST /v1/manage/entries/{id}/discussions/{thread_id}/replies` | `false` | `false` | `false` | Reply to an open thread. |
| `sanguine_resolve_entry_discussion` | `resolveEntryDiscussion` | `POST /v1/manage/entries/{id}/discussions/{thread_id}/resolve` | `false` | `true` | `false` | Resolve at the expected thread version. |
| `sanguine_reopen_entry_discussion` | `reopenEntryDiscussion` | `POST /v1/manage/entries/{id}/discussions/{thread_id}/reopen` | `false` | `true` | `false` | Reopen at the expected thread version. |
| `sanguine_list_entry_schedules` | `listEntrySchedules` | `GET /v1/manage/entries/{id}/schedules` | `true` | `false` | `true` | List schedule history with `view_draft`, `limit` and `offset`. |
| `sanguine_create_entry_schedules` | `createEntrySchedules` | `POST /v1/manage/entries/{id}/schedules` | `false` | `true` | `false` | Schedule publication, expiry or both with `view_draft` and `publish`. |
| `sanguine_cancel_entry_schedule` | `cancelEntrySchedule` | `DELETE /v1/manage/entries/{id}/schedules/{schedule_id}` | `false` | `true` | `true` | Cancel a pending schedule with `view_draft` and `publish`. |
| `sanguine_list_preview_destinations` | `listPreviewDestinations` | `GET /v1/manage/entries/{id}/preview-destinations` | `true` | `false` | `true` | List active audience names and exact [handoff URLs](preview.md) with `view_draft` and `preview`. |
| `sanguine_issue_preview_grant` | `issuePreviewGrant` | `POST /v1/manage/entries/{id}/previews` | `false` | `false` | `false` | Issue a short-lived one-time [preview grant](preview.md) for either a saved `revision_id` or an unsaved `candidate` edit and configured `audience` (TTL 1–300s). |
| `sanguine_revoke_preview_grant` | `revokePreviewGrant` | `DELETE /v1/manage/entries/{id}/previews/{grant_id}` | `false` | `true` | `true` | Idempotently revoke a Space- and Entry-scoped [preview grant](preview.md) with `preview` or `admin` and delete any bound candidate snapshot. |
| `sanguine_exchange_preview_grant` | `exchangePreviewGrant` | `POST /v1/preview/exchange` | `false` | `false` | `false` | Atomically consume a single-use [preview grant](preview.md) using `SANGUINE_PREVIEW_TOKEN` and return the bound unsaved snapshot or pinned saved revision in delivery JSON shape with optional public-only `expand` (0–3). |
| `sanguine_publish_entry` | `publishEntry` | `POST /v1/manage/entries/{id}/publish` | `false` | `true` | `false` | Publish the exact current draft with `id`, `expected_version` and `revision_id`. |
| `sanguine_withdraw_entry` | `withdrawEntry` | `POST /v1/manage/entries/{id}/withdraw` | `false` | `true` | `false` | Withdraw the exact live revision with `id`, `expected_version` and `revision_id`. |
| `sanguine_list_schemas` | `listSchemas` | `GET /v1/manage/schemas` | `true` | `false` | `true` | List caller-filtered content schemas and versions in the authenticated Space (optional `entry_id` scope). |
| `sanguine_get_schema` | `getSchema` | `GET /v1/manage/schemas/{type_key}` | `true` | `false` | `true` | Fetch the caller-filtered schema description for one `type_key` with optional `version` and `entry_id`. |

### Browse, resolve, search and expand published Entries

Delivery JSON tools and preview exchange accept an optional `locale` string
and boolean `fallback`. The [locale rules](locales.md#read-a-locale) apply
to tools and resource queries. Use the grant Entry's own locale for drafts.
Only the locale options go into the preview query. The secret stays in the body.

Use `SANGUINE_DELIVERY_TOKEN` for all delivery tools. Their results
and delivery resources expose the quoted validator in
`result._meta.etag` and HTTP status in `result._meta.status`. For
[conditional reads](delivery.md#revalidate-cached-responses), pass the
saved string as the optional tool argument `if_none_match` or in
`params._meta.if_none_match` on `resources/read` (1–1024 printable ASCII
characters). MCP sends it as a header and keeps resource URIs unchanged.
A match returns status 304 in metadata and `{"not_modified":true}` as
the JSON text. A 200 keeps the full public JSON shape. The MCP server
stores no cached responses. Access loss still returns an error.
[Webhook administration](delivery.md#send-public-webhooks) remains local
to the CLI.

Call
`sanguine_list_published_entries` with `{"type":"index","limit":2}`.
The payload contains `items` and `next_cursor`. An empty result is
`{"items":[],"next_cursor":null}`. Pass any non-null continuation as
`cursor` with the same `type` and `parent_id` filters. Page size defaults
to 20 and ranges from 1 to 100. Restart pagination if the server restarts
or rejects the cursor with `400 bad_request`.

Call `sanguine_search_published_entries` with `{"q":"field guide","limit":10}`
and optional `type` and `cursor` to run full-text search across public
searchable fields (title, public plain text fields, nested Composition
Parts and `rich_text` plain-text projections), ordered by `(relevance DESC,
id ASC)`. All punctuation and FTS metacharacters are treated strictly as
literal text. Each hit includes plain-text `snippet` and `highlights`
offset spans without HTML tags. Page size ranges from 1 to 50 (default 20).
See [search published Entries](delivery.md#search-published-entries) for
tokenization, ranking and rebuild details.

Pass an unencoded path to `sanguine_resolve_published_entry`. For example,
`{"path":"guide//map/"}` looks up `/guide/map`. The result matches
`sanguine_get_published_entry` for the published ID. A hidden or missing
reservation returns `404 not_found`. Dot segments and control characters
return `400 bad_request`.

`sanguine_list_published_entries`, `sanguine_resolve_published_entry`, and
`sanguine_get_published_entry` accept optional integer `expand` from `0` to `3`
(default `0`). Invisible references are redacted at every depth, including
`expand: 0`. Values `1`–`3` add a deduplicated `included` map of up to 50
additional visible targets (shared across the page on list calls) within
the 1 MiB response cap, stopping cycles cleanly. Out-of-range `expand`
values fail locally with `invalid_arguments` on tools (or `400 bad_request`
on resource URIs). Exceeding target or byte caps returns `413` with
`expansion_limit` (path `/expand`) or `response_too_large`. Unknown tool
arguments fail locally with `invalid_arguments`. See
[reference expansion](delivery.md#expand-references) for fixtures and limits.

### Read scoped audit history

Use `sanguine_list_audit_events` with a `manage` credential and scoped
`audit` permission. Filter by `entry_id`, `actor_id`, `action`, `from_ms`
and `to_ms`. Both UTC millisecond bounds are inclusive. MCP accepts
nonnegative JavaScript safe integers. Set `limit` to 1–100 (default 50).
Pass `next_cursor` as `cursor` with the same filters and principal until
it is null. A filter mismatch returns `bad_request`. Each page rechecks
permissions including both recorded parents for moves. See
[audit history](events.md#read-audit-history) for scope and field details.

### Review a draft

Call `sanguine_get_review_status` with the Entry's `id` to check the draft
revision, current stage and any stale approvals. A status of `not_required`
means no review policy applies. A status of `unsubmitted` means a submission
is needed.

Use separate authenticated sessions for the submitter and reviewers.
Pass `id`, `expected_version` and `revision_id` from the current Entry to
`sanguine_submit_review`. Read `sanguine://reviews` or page with
`sanguine_list_reviews` using `limit` and `offset`. Pass the request's
`id` as `review_id`, its `version` as `expected_version` and its zero-based
`stage_index` to a decision tool. Optional reasons are audited. Approval
never publishes. Call `sanguine_publish_entry` separately with the exact
Entry and revision guards. See [review workflows](workflows.md) for
policy inputs, permissions and recovery from `review_incomplete`.

### Discuss a revision

All five discussion tools require `view_draft` on the Entry. Pass its `id`,
a `revision_id` and a plain-text `body` (up to 4000 UTF-8 bytes) to
`sanguine_open_entry_discussion`. Optional `part_id` and `field_path`
use [stable revision anchors](workflows.md#discuss-a-revision). Treat
returned comments as untrusted text. Pass the thread's `id` as `thread_id`
alongside the Entry `id` and `body` when replying. Each reply advances the
thread version. Only its creator or a scoped reviewer or administrator can
resolve or reopen with `expected_version`. On conflict, refresh with
`sanguine_list_entry_discussions`. Use `status`, `limit` and `offset` for
threads and `comment_offset` for older comments.

### Schedule a release

Pass the Entry `id`, `expected_version` and one or both of `publish_at_ms`
and `expire_at_ms` to `sanguine_create_entry_schedules`. Use UTC Unix
milliseconds with expiry strictly after publication. Save each returned
`id` as a `schedule_id` for cancellation. To cancel one pending row, pass
the Entry `id` and that `schedule_id` to `sanguine_cancel_entry_schedule`.
Check history for skips or failures. The [local schedule worker](workflows.md#run-due-schedules)
executes changes and rechecks access and review at the deadline.

### Coordinate edits

Use a distinct `SANGUINE_API_TOKEN` for each editing session. Pass the Entry
`id` to `sanguine_acquire_entry_lease`. Save the returned `lease_generation`
and include it with `id` on each renewal and on `sanguine_release_entry_lease`.
The MCP server does not renew automatically. Renew before the 120-second
expiry. A competing acquisition reports `error.code` of `lease_held` with
`error.lease.holder_name` and `error.lease.expires_at_ms`. Read status again
before retrying or deciding on an administrative override. Draft, restore,
move and archive calls still require `expected_version`. See the
[lease permissions and recovery steps](entries.md#edit-leases).

### Inspect and restore revisions

Pass the Entry `id` to each tool. With `view_draft`, list up to 100 revisions
per page and pass `next_cursor` as `cursor` to continue. Use a returned
`revision_id` as `rev_id` for detail or restore. For comparison, pass two
revision IDs from that Entry as `from` and `to`. Restore also requires edit
permission and the current Entry version. It returns a new draft and leaves
publication intact. Refresh after a `409`. See [history, comparison paths
and restore errors](entries.md#revision-history-and-restore).

### Publish and withdraw

Use `sanguine_get_entry` or the `sanguine://entries` resource to read the
current `version` and both revision pointers. Supply that version as
`expected_version` and use `draft_revision_id` for publication or
`published_revision_id` for withdrawal as the `revision_id` argument.
Both tools require `view_draft` and `publish`. A successful call returns
the current management detail. Refresh after a conflict. Repeating a publish
at the current version is a no-op, while replaying a stale request fails
with `409`. See [publication rules and errors](entries.md#publish-and-withdraw).

### Tool errors

- Unknown tool names or non-object `arguments` return JSON-RPC error `-32602`.
- Schema validation failures return an MCP tool error (`isError: true`) with
  `error.code = "invalid_arguments"` and a JSON Pointer `error.path` without
  calling the HTTP API.
- Missing tokens return `isError: true` with `error.code = "missing_credential"`.
- HTTP API failures return `isError: true` with the Sanguine `error.code`
  (such as `unauthorized`, `forbidden`, `not_found`, `conflict`, `last_admin`,
  `rate_limited`), HTTP `status`, `path`, `request_id` (and `retry_after` on
  `429`).
- Timeouts and connectivity failures return `isError: true` with
  `request_timeout` or `network_error`.

## Resources

The following fixed resources return read-only JSON.

| URI | Source | Auth required | Description |
| --- | --- | --- | --- |
| `sanguine://openapi` | `docs/openapi.json` | None | Current Sanguine HTTP API OpenAPI 3.1.0 contract. |
| `sanguine://health` | `GET /v1/health` | None | Live liveness status JSON. |
| `sanguine://me` | `GET /v1/manage/me` | `SANGUINE_API_TOKEN` | Authenticated principal and Space metadata. |
| `sanguine://spaces` | `GET /v1/manage/spaces` | `SANGUINE_API_TOKEN` | Space IDs bound to the manage credential. |
| `sanguine://locales` | `GET /v1/manage/locales` | `SANGUINE_API_TOKEN` | Space administrator locale configuration. |
| `sanguine://folders` | `GET /v1/manage/folders` | `SANGUINE_API_TOKEN` | Authorized media folders in the authenticated Space. |
| `sanguine://delivery/entries` | `GET /v1/delivery/entries` | `SANGUINE_DELIVERY_TOKEN` | First 20 visible published Entries. |
| `sanguine://entries` | `GET /v1/manage/entries` | `SANGUINE_API_TOKEN` | Authorized Space-root children with versions, draft and published revision IDs and published paths. |
| `sanguine://review-policies` | `GET /v1/manage/review-policies` | `SANGUINE_API_TOKEN` | Space admin policy directory and assignments. |
| `sanguine://editorial-actions` | `GET /v1/manage/policy/editorial-actions` | `SANGUINE_API_TOKEN` | Current editorial actions across the Space. |
| `sanguine://reviews` | `GET /v1/manage/reviews` | `SANGUINE_API_TOKEN` | First 50 pending requests for the current reviewer. |
| `sanguine://audit` | `GET /v1/manage/audit` | `SANGUINE_API_TOKEN` | First 50 visible audit summaries. |
| `sanguine://schemas` | `GET /v1/manage/schemas` | `SANGUINE_API_TOKEN` | Caller-filtered content type schemas and versions in the authenticated Space. |

Use `resources/templates/list` to discover read-only templates for queries,
Entry IDs and revision IDs. Delivery templates and tools use only
`SANGUINE_DELIVERY_TOKEN`. If it is unset, they report `missing_credential`.
The other templates use `SANGUINE_API_TOKEN` and the same access as their tools.

- `sanguine://assets/{id}/usage{?scope,limit,offset}` uses the management credential. The default `active` scope includes both heads. Use `historical` or `all` for past usage.
- `sanguine://delivery/assets/{id}` and `sanguine://delivery/assets/{id}/variants/{preset}` return a base64 `blob` with its file MIME type, or empty `contents` on 304. The matching tools return `content_base64`, `content_type`, `content_disposition` and `byte_size`, or `{"not_modified":true}` on 304. Both check current publication and release before comparing tags.
- `sanguine://delivery/entries{?type,parent_id,expand,limit,cursor,locale,fallback}` accepts the same filters, expansion depth and cursor as the list tool.
- `sanguine://delivery/resolve{?path,expand,locale,fallback}` accepts a query-encoded path and optional `expand` (0–3), such as `sanguine://delivery/resolve?path=%2Fguide%2Fmap&expand=1`.
- `sanguine://delivery/search{?q,type,limit,cursor,locale,fallback}` searches visible published Entries with the same parameters as `sanguine_search_published_entries`, such as `sanguine://delivery/search?q=field%20guide&limit=10`.
- `sanguine://delivery/entries/{id}{?expand,locale,fallback}` returns the [public projection](delivery-example.json) in the service's Space, with optional `expand` (0–3).
- `sanguine://entries/{id}/reviews` returns the current draft review gate.
- `sanguine://entries/{id}/discussions` returns the newest 20 threads with up to ten comments each.
- `sanguine://entries/{id}/schedules` returns the first 50 schedules by run time. Page with `sanguine_list_entry_schedules`.
- `sanguine://entries/{id}/lease` returns the current edit lease status.
- `sanguine://entries/{id}/translations` lists permitted sibling translations.
- `sanguine://entries/{id}/preview-destinations` returns the same Space-scoped allowlist as the list tool. No grant is issued.
- `sanguine://entries/{id}/revisions` returns the first page. Use the list tool for pagination.
- `sanguine://entries/{id}/revisions/{rev_id}` returns revision detail.
- `sanguine://entries/{id}/revisions/diff{?from,to}` expands with `?from={rev_a}&to={rev_b}` in that order.

Unknown resource URIs return JSON-RPC error `-32002`.

## OpenAPI parity and commit checks

`mcp/scripts/check-openapi-coverage.mjs` compares every non-HEAD operation
(`operationId`, HTTP method and path) in [openapi.json](openapi.json) against
the MCP tool catalog in `mcp/src/catalog.ts`. When passed
`--transport ../src/transport` (the default for `npm run check:coverage`), it
also compares every route registered via `builder.add(...)` in
`src/transport/*.blood` against both `docs/openapi.json` (including a matching
`HEAD` operation for every Blood `GET` route) and `mcp/src/catalog.ts`, failing
immediately on any unregistered, undocumented, or unmapped route.

Run it manually from `mcp/`:

```sh
npm run check:coverage
```

You can also pass `--openapi <path>` or `--transport <dir>` to verify another
OpenAPI file or transport directory. From the repository root, run
`python3 -B tests/test_contract.py -v` to verify full route parity, OpenAPI
3.1.0 schema conformance on live success and failure responses, the headless
Blood client example, zero HTML rendering, and zero credential logging. The
local `.githooks/pre-commit` hook enforces three rules automatically:

1. Changes to `src/`, `package.blood` or `mcp/` require staged documentation
   under `docs/`.
2. Route changes (`builder.add(...)`) in `src/transport/` require staged
   updates to both `docs/openapi.json` and `mcp/`.
3. Any staged change to `docs/openapi.json` or `mcp/` runs
   `mcp/scripts/check-openapi-coverage.mjs`.

## Try over stdio against a disposable server

From the repository root, after building `./sanguine` and `mcp/dist/index.js`:

```sh
node --input-type=module - <<'JS'
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "sanguine-mcp-demo-"));
const probe = createServer().listen(0, "127.0.0.1");
await once(probe, "listening");
const listen = `127.0.0.1:${probe.address().port}`;
probe.close();
await once(probe, "close");

const env = { ...process.env, SANGUINE_DB_PATH: join(dir, "demo.sqlite3"), SANGUINE_LISTEN: listen };
const cli = (...args) => execFileSync("./sanguine", args, { env, encoding: "utf8" }).trim();
cli("migrate");
const space = cli("identity", "create-space", "--locale", "en");
const owner = cli("identity", "provision", "--space", space, "--kind", "user", "--name", "Owner");
cli("identity", "first-admin", "--space", space, "--principal", owner);
const issued = JSON.parse(cli("identity", "issue", "--space", space, "--principal", owner, "--scope", "manage", "--ttl", "300"));

const srv = spawn("./sanguine", ["serve"], { env });
await once(srv.stderr, "data");

const mcp = spawn("node", ["mcp/dist/index.js"], {
  env: { ...process.env, SANGUINE_API_URL: `http://${listen}`, SANGUINE_API_TOKEN: issued.token },
  stdio: ["pipe", "pipe", "pipe"],
});

const requests = [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "demo", version: "1.0.0" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sanguine_health", arguments: {} } },
  { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "sanguine_current_spaces", arguments: {} } },
  { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "sanguine_list_audit_events", arguments: { action: "space.create" } } },
];
for (const msg of requests) mcp.stdin.write(JSON.stringify(msg) + "\n");
mcp.stdin.end();

let out = "";
mcp.stdout.on("data", (d) => { out += d.toString("utf8"); });
await once(mcp, "exit");
console.log(out.trim());

srv.kill("SIGTERM");
await once(srv, "exit");
rmSync(dir, { recursive: true, force: true });
JS
```

## Limitations

- Each credential is bound to a single Space. Switching Spaces requires a
  credential issued for that Space.
- Loopback HTTP is cleartext; use a trusted TLS terminator and `https://` for
  any non-loopback deployment.
- MCP rejects `.`, `..`, slashes, and ASCII control characters in path
  parameters, rejects ASCII control characters in upload `content_type`, and
  caps incoming stdio JSON-RPC lines at 32 MiB (returning JSON-RPC `-32600`
  without terminating the session).
- MCP resource subscriptions, prompts, sampling and Streamable HTTP transport
  are not implemented in this version.
