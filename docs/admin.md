# Browser admin

Build the [Blood CLI](../README.md) first. Use Node.js 22.22 or newer and
npm. The admin lives in `admin/` and uses React, TypeScript and Vite.
Run these commands from the repository root in two terminals.

## Start a disposable workspace

In a private terminal with tracing and session recording off, create a
temporary database, an administrator and an editor. The issue command
shows the token once.
Keep it out of logs, command arguments, configuration and URLs.

```sh
export SANGUINE_DB_PATH="$(mktemp -d)/demo.sqlite3"
export SANGUINE_LISTEN=127.0.0.1:8080
./sanguine migrate
space=$(./sanguine identity create-space --locale en)
owner=$(./sanguine identity provision --space "$space" --kind user --name Alice)
editor=$(./sanguine identity provision --space "$space" --kind user --name Remy)
./sanguine identity first-admin --space "$space" --principal "$owner"
./sanguine identity issue --space "$space" --principal "$owner" --scope manage --ttl 600
./sanguine serve
```

In the second terminal, install the locked dependencies and start Vite.

```sh
cd admin
npm ci --no-audit --no-fund
npm run dev
```

Open [the local admin](http://127.0.0.1:5173/admin/). Paste only the
`token` value into **Personal credential** and choose **Sign in**.
Decline browser offers to save it. The example expires after ten minutes.
Stop each process with Ctrl-C. Discard the temporary database after use.
For an existing Space, follow the [identity guide](identity.md) to issue
or rotate a user credential.

Vite forwards `/v1/` requests to the [loopback API](transport.md) at
`127.0.0.1:8080`. To change the API port, set the same `SANGUINE_LISTEN`
in both terminals before starting the servers. The proxy accepts
`127.0.0.1` or `[::1]` with a port from 1 through 65535. If the Vite port
is busy, stop the other listener or pass a different port with
`npm run dev -- --port 5174` and use that port in the browser.

## Session and access

The dashboard displays your name, Space ID, credential scope and local
expiry time. **My identity** opens `/admin/identity` and shows your principal
ID. **Refresh identity** repeats the authenticated `GET /v1/manage/me`.
Both `identity` and `manage` allow this lookup. The admin rejects service
identities. Only `manage` opens **Content** at `/admin/entries`, **Media** at
`/admin/media` and **Access** at `/admin/access`. Editorial
permissions depend on [policy grants](policy.md).

Each credential selects exactly one Space. At sign-in and identity refresh,
the admin checks that `GET /v1/manage/spaces` lists that Space alone for
a manage credential. To change Spaces, have your other personal credential
ready. **Switch Space** signs you out immediately, cancels pending requests,
discards forms and directory results, then prompts for the new credential.
Check the Space ID in the header before editing. A change already accepted
by the server stays in effect.

Each tab holds its credential in memory and sends it only in the
Authorization header. **Sign out**, expiry, reloading or leaving the app
clears the session. Back navigation cannot restore it. Signing out leaves
the issued credential valid until expiry or revocation. Keep the device
clock accurate. The browser checks expiry on a timer and on return to
the tab. The API checks expiry, rotation, revocation and account status
on every lookup. Changes on the server take effect on the next request.

A failed identity lookup returns to sign-in. For a rejected credential, check that
you used the personal token and request a replacement if needed. After
too many failed attempts wait five seconds before retrying. For connection
errors check that both servers are running and the database is migrated.

## Navigate the Entry tree

With a personal `manage` credential, open **Content** at `/admin/entries` (or
deep-link directly to `/admin/entries/:id`) to browse and organize the
[Entry tree](entries.md#management-http-api-v1manageentries) wired to
`/v1/manage/entries`.

Try the following as Alice in the disposable workspace.

1. Open **Content**. On an empty Space root, choose **Create first entry** (or
   **New entry** / **New child entry** on a populated parent) to open the
   schema-driven creation form at `/admin/entries/new` (or
   `/admin/entries/new?parent=<id>`). Select a permitted content type from
   `/v1/manage/schemas`, enter the Entry title, slug and schema fields, and
   choose **Create entry**.
2. Open any Entry's draft editor via **Edit draft** (or **Edit** on a child
   row) at `/admin/entries/:id/edit`. Use the clickable **Entry breadcrumb**
   trail to return to any authorized ancestor or back to **Space root**.
3. Expand branches lazily in the **Entry tree** pane by clicking the chevron
   toggle or pressing `ArrowRight`. Use `ArrowUp`, `ArrowDown`, `ArrowLeft`,
   `ArrowRight`, `Home`, `End` and `Enter` (or `Space`) to move focus across
   tree rows and open Entries. In the **Child entries** listing, use `ArrowUp`,
   `ArrowDown`, `Home`, `End` and `Enter` to navigate and open child rows.
4. Check the explicit publication status badge on each Entry in both the tree
   and child listing: `Draft`, `Live`, `Live + Draft` (a published Entry with a
   newer draft revision), or `Archived` (visible when **Show archived** is
   enabled).
5. Use **Move up** and **Move down** to reorder siblings in place. Choose
   **Move** to open the destination picker, which checks live
   `/v1/manage/policy/can-move` permissions and disables the current parent, the
   Entry's own branch, archived parents and destinations where you lack `move`
   and `create`. Choose a permitted destination and **Confirm move**.
6. Choose **Archive** on an empty, unpublished, unreferenced Entry to open the
   confirmation dialog. Pressing Escape or choosing **Cancel** leaves the Entry
   intact and restores focus to **Archive**. Choosing **Confirm archive** hides
   the Entry from active listings.

The explorer enforces live permissions and concurrency invariants:

- Users with `identity` scope do not see **Content** in the navigation rail and
  receive a manage-credential notice at `/admin/entries`.
- Unauthorized siblings are filtered out by the server before pagination; actions
  the user lacks (`create`, `move`, `delete`) are hidden or disabled in the UI
  and still enforced on the server.
- Opening an inaccessible, cross-Space or unknown `/admin/entries/:id` deep link
  shows an **Entry unavailable** state with a **Back to Space root** action and
  no cross-Space leakage.
- Stale-version conflicts (`409 version_conflict`) and server-side rejections
  (`403`, `409 published_branch`, `409 entry_has_children`, `409 entry_referenced`)
  retain the current selection and surface an actionable **Refresh latest state**
  prompt.
- Switching Spaces, signing out, revoking the credential (`401`) or letting the
  session expire immediately cancels pending requests, clears all cached tree
  nodes, breadcrumbs and selection state, and scrubs any Space-scoped Entry ID
  from `/admin/entries/:id`. All titles and slugs are rendered text-safely.

## Create and edit drafts in browser forms

Schema-driven Entry creation (`/admin/entries/new`, with optional `?parent=<id>`)
and draft editing (`/admin/entries/:id/edit`) are powered by
`GET /v1/manage/schemas` (with per-session `ETag` / `If-None-Match` caching) and
`/v1/manage/entries`.

Try the following as Alice in the disposable workspace.

1. From **Content**, navigate to Space root or any permitted parent Entry and
   choose **New entry** (or **New child entry**). Pick a content type such as
   **Article** (`article` v1). Every field renders dynamically with its schema
   label, help text, required badge and constraint hints (`plain`/`slug`/`url`
   text, bounded `integer`, `boolean`, `enum`, and nested `record` fieldsets).
2. Fill in **Entry title** (which auto-suggests **Slug** until edited) and the
   content fields—including explicit `0` for **Reading Minutes**, unchecked
   `false` for **Featured**, and nested **Author** fields—then choose **Create
   entry**. On success, the browser navigates to `/admin/entries/:id/edit` where
   further edits save via `PUT /v1/manage/entries/:id/draft` guarded by
   `expected_version`.
3. Leave a required nested field blank or enter a malformed URL and submit to
   verify structured error mapping: `{ error: { code, path } }` maps by RFC 6901
   JSON Pointer directly onto the exact inline field (`aria-invalid="true"` and
   `aria-describedby`) and a focusable top error summary with jump-to-field
   links.
4. Edit any field without saving and try navigating away via the sidebar,
   breadcrumbs or **Back to Content**. The **Unsaved changes** badge tracks
   dirty state accurately (distinguishing `false`, `0`, `""` and unset), an
   in-app confirmation dialog guards route changes, and `beforeunload` guards
   browser unload or reload.
5. Simulate a concurrent edit with an API call using the same credential
   to advance the Entry version. Choose **Save draft**. A `409` stale-version
   conflict banner appears without discarding your unsaved inputs, offering
   **Keep my edits on latest version**, **Reload latest server state**, and
   **Copy my edits (JSON)**.

Form permissions, value fidelity and round-trip preservation follow these rules:

- **Per-field visibility and editability**: Hidden fields (`!can_read`) are
  omitted by the server and never rendered; read-only fields (`editable: false`)
  render disabled with a **Read-only** badge and are omitted from write payloads
  so existing server-side values survive untouched. Viewers without edit
  permission see a read-only banner with no save button, and mid-flight `403`
  `field_forbidden` rejections map inline to the exact JSON Pointer with a
  **Reload latest permissions** action.
- **Explicit values vs unset**: Required booleans always submit explicit `true`
  or `false`; optional booleans distinguish `Not set` (omitted), `False` and
  `True`; integers preserve `0` distinctly from unset; optional text fields
  preserve explicit empty strings (`""`) loaded from the server with an explicit
  **Unset** control and never emit `null`.
- **Unsupported and future field kinds**: Unrecognized future schema field
  kinds and unknown extra properties display a text-safe read-only JSON preview
  with a **Preserved on save** badge and round-trip unmodified without stripping
  or coercing values. `composition`, `rich_text` and `entry_ref` fields open
  directly in the visual composer, structured rich-text editor and Entry
  reference picker described below.
- **Session teardown**: Signing out, switching Spaces, revoking the credential
  or letting the session expire immediately clears the schema ETag cache, drops
  in-memory draft state and scrubs `/admin/entries/new?parent=...` and
  `/admin/entries/:id/edit` back to `/admin/entries`.

## Edit locks and recovery

Opening `/admin/entries/:id/edit` with edit permission requests a
[120-second lease](entries.md#edit-leases) for that Entry. The header shows
the expiry in local time. The editor renews every 60 seconds while visible
and checks the lock when you return to the tab. A hidden tab can lose its
lock. Viewers can inspect lock status without claiming a lease. Archived
Entries stay read-only. Publication and withdrawal retain their separate
permission and revision checks.

Use a distinct personal management credential for each browser session.
Tabs sharing a credential share one lock and either tab can release it.
To try a handoff in a disposable Space, give Remy **View drafts** and
**Edit any**. Open a draft as Remy and change a paragraph without saving.
Open the same draft as Alice in a second browser session.

1. Alice sees a read-only form, Remy's name and the expiry. **Retry lock**
   checks again after release or expiry. Only an administrator on the Entry
   sees **Take over lock**. Confirming records the override and transfers the
   lock to Alice. An administrator without edit permission can only clear it.
2. Remy sees **Lock lost** on the next failed save or renewal. The same
   warning appears on expiry or a dropped connection. Leave the tab open.
   The form, Parts, undo history and unsaved-change warning stay in memory.
   Reloading, leaving the editor or ending the session discards unsaved work.
3. Save a change as Alice and leave the editor. As Remy, reconnect if needed
   and choose **Retry lock**. On a successful retry, the editor compares
   the current server version with the one loaded in the tab. If unchanged,
   choose **Save draft**. The editor never resubmits automatically.
4. If the version changed, saving stays disabled. Use **Copy my edits (JSON)**
   to keep a copy. **Reload latest server state** discards local changes.
   **Keep my edits on latest version** retains local editable values and
   updates `expected_version`. Review before saving because this can replace
   another editor's changes. Every save still checks the version on the server.

Navigation away, **Sign out**, **Switch Space** and page exit attempt to
release the current `lease_generation`. If the browser cannot send the
release, the lock expires after the last successful renewal. A delayed
release cannot clear a newer generation.

## Arrange nested content in the visual composer

Inside `/admin/entries/new` and `/admin/entries/:id/edit`, `composition`,
`rich_text` and `entry_ref` fields render interactive editors wired to
`/v1/manage/schemas`, `/v1/manage/entries` and
`PUT /v1/manage/entries/{id}/draft`.

### Visual Composition composer

Every `composition` field renders an ordered sequence of typed Parts:

- **Typed Part picker and bounds**: Only Part kinds allowed by the schema appear
  in the inline picker (both at the bottom **Add part** bar and via **Insert
  part before** on any existing Part). Total (`min_items`, `max_items`) and
  per-kind (`min_count`, `max_count`) bounds display live counters and warnings,
  disabling additions and duplicates whenever a total, per-kind, nesting-depth
  (`MAX_NESTING_DEPTH = 8`) or total-revision-Parts (`500`) limit is reached.
- **Nested groups and lists**: Group and homogeneous-list Parts (such as
  **Two Columns** `left`/`right`, **Section** `items`, **Gallery** `photos`, or
  **Reference Group** `items`) render recursive nested Composition editors up to
  the schema depth limit. Paired two-column groups display side by side on wide
  desktops and stack cleanly on narrow viewports (including 360px phones).
- **Part actions and ID lifecycle**:
  - **Insert before** (`+`) inserts any allowed Part kind at the exact index
    with a fresh revision-unique Part ID (`[A-Za-z0-9_-]{1,64}`).
  - **Collapse / Expand** toggles the Part body (`aria-expanded`) and shows a
    compact text-safe summary when collapsed. Collapsed Parts containing a
    server validation error auto-expand on submit so the inline JSON Pointer
    error is immediately visible and focusable.
  - **Pointer drag-and-drop reorder**: Drag any Part's grip handle to reorder
    within a container or drop into a compatible nested container while
    preserving exact existing Part IDs. Press `Escape` to cancel an active drag.
  - **Keyboard reorder**: Use **Move up**, **Move down**, and **Move into
    group** (which lists only non-cyclic compatible destination containers with
    available capacity and depth) to reorganize Parts while preserving every
    existing Part ID.
  - **Duplicate**: Deep-copies the Part and its entire nested subtree right
    after the original, generating distinct fresh Part IDs at every nested level.
  - **Delete**: Removes the Part and its nested subtree, moving keyboard focus
    cleanly to the nearest surviving sibling or the container's add control.

### Structured rich-text editor

Every `rich_text` field edits the versioned v1 JSON document (`{ version: 1,
blocks: [...] }`) directly without emitting or storing HTML strings:

- **Schema feature flags**: Block buttons (`paragraph`, `heading` H1–H6,
  `image`, `bullet_list`, `ordered_list` with nested lists up to `max_depth`), inline
  mark toggles (**Bold** `strong`, **Italic** `emphasis`), **External link**
  (`http://`/`https://` `href` validation), and **Entry link** (`entry_link`
  calling the Space-scoped Entry picker filtered by `allowed_types`) render only
  when enabled in the field's schema constraints.
- **Character limit and text-safe preview**: A live Unicode scalar character
  counter tracks `max_chars`. The preview renders authorized image blocks
  and treats typed text such as `<script>` or `<img onerror=alert(1)>` as
  literal text without parsing HTML.

### Select media in an Entry

Try this in a **Rich Article** with an [accessible folder](#browse-and-upload-media).

1. Choose **Select media** on **Cover image** or add an **Image** Part in
   **Sections** and choose **Select media** there. In **Body**, **Add image**
   opens the same dialog. The paragraph-only **Intro** has no image action.
2. Choose a folder, search by filename, alt text or attribution, then Tab
   to a result and press Enter. Escape cancels and returns focus. The picker
   filters each page by `allowed_mime_types`. Use **Next** even if the current
   page has no matches. Images accept PNG, JPEG and WebP. **Document** accepts
   PDF. **Upload and select** saves a new private asset in the selected folder
   immediately. Discarding the draft leaves that upload in the library.
3. Edit **Alt text for this use** to store an `alt_override` in the draft.
   **Use library alt text** removes the override and follows the shared
   `alt_text` again. An explicit empty override clears the description.
   Cover images require nonblank text. Overrides allow up to 2,000 UTF-8 bytes.
   Choose **Image variant** to save an allowed preset, or leave **No preference**
   to preview the first allowed variant without setting a preset.
4. Save and publish. To change one occurrence, choose **Replace media**, check
   the new file's description and preset, then **Save draft**. Replacement starts
   with the new file's library text and no preset. The published revision keeps
   the previous reference until you publish the new draft. Review the
   [release setting](#adjust-crops-and-public-release) separately.

The picker lists only folders with **Manage media**. If an asset becomes
unavailable, check access, retry or replace the reference. The server validates
folder access again on save and rejects inaccessible references with
`422 invalid_asset_ref`. See [media reference rules](media.md#link-media-to-entries).

### Space-scoped Entry reference picker

Single (`multiple: false`) and bounded-list (`multiple: true`) `entry_ref`
fields, reusable-Entry Parts (`reusable_ref`), and `rich_text` `entry_link`
nodes open a Space-scoped picker backed by `GET /v1/manage/entries`:

- Lists only authorized, non-archived Entries inside the active Space, filtered
  by the field's `allowed_types` and `reusable_only` constraints, with live
  search by title, slug, type key or Entry ID.
- Stores only the target Entry ID (`target_id` / string / string array), never
  copied content or cross-Space references.

### Undo, redo and keyboard shortcuts

The draft form maintains an in-editor Undo/Redo stack covering both structural
changes (insert, move, duplicate, delete, list/block edits, reference picks) and
value edits, restoring keyboard focus cleanly after insert, move, duplicate,
delete, undo and redo.

| Shortcut | Scope | Action |
| --- | --- | --- |
| `Ctrl+Z` / `Cmd+Z` | Draft form | Undo last structural or value change and restore focus |
| `Ctrl+Shift+Z` / `Cmd+Shift+Z` / `Ctrl+Y` | Draft form | Redo undone change and restore focus |
| `Alt+ArrowUp` | Focused Part header | Move Part up within its Composition (preserves Part ID) |
| `Alt+ArrowDown` | Focused Part header | Move Part down within its Composition (preserves Part ID) |
| `Escape` | Active drag or Entry picker | Cancel drag reorder or close picker and restore focus |

## Preview an Entry on a frontend

Configure [preview destinations](preview.md#browser-handoff-setup) on the API
server and a POST handler on each frontend. No Vite configuration or frontend
service credential belongs in the admin. Save a new Entry once to get a draft
revision, then open **Preview** in the editor header. With `view_draft` and
`preview` on this Entry, select a **Frontend** and check its displayed URL.
An empty list means no active service is configured for this Space.

- **Preview saved draft** opens the exact draft revision loaded in this editor.
  You can choose it even when the form has unsaved changes.
- **Preview unsaved changes** appears for a modified draft. It sends a snapshot
  of the current form, including the slug and nested content. It requires edit
  access. Neither option saves, publishes or updates search.
- Follow validation links to the affected fields. For a version conflict,
  choose **Keep my edits on latest version**, review the result and preview
  again. Reduce oversized snapshots to 256 KiB or less.

Each request opens a separate tab and shows a countdown for the one-time
grant. The editor cannot confirm that a tab opened or a grant was consumed.
If the tab was blocked, allow pop-ups and choose **Open preview** for that
grant. Reloading or reopening a consumed preview fails. Request a fresh
preview for later edits or after expiry. **Cancel and revoke preview**
invalidates the grant and removes any pending snapshot. It cannot close
a page already rendered. Revoke before leaving the editor if needed,
as navigation discards the in-memory controls. If the destination changed or
could not be verified, use **Reload destinations** and check the URL again.

## Publish, compare and restore revisions

Open **Edit draft**. The header shows the saved draft and published revision
IDs, the last draft update in local time and its author's ID. **Unpublished
changes** means the saved draft differs from the live revision or the Entry
has no live revision. **Unsaved changes** tracks local form edits. Save those
edits or undo them before publishing, withdrawing or refreshing.

Try this with a Layout Page under Space root in the disposable workspace.

1. Save a draft with two paragraphs. Choose **Publish**, check the exact draft
   ID and choose **Confirm publish**. This makes the revision live immediately.
   Publishing again after a save replaces the previous live revision.
2. Move the second paragraph above the first, edit its text and save. Open
   **History** at `/admin/entries/:id/history`. The newest revisions appear
   first, ten per page. **Draft** and **Live** can appear on the same row.
   **Inspect** shows the stored title, slug, schema version and visible JSON.
3. Select **From** on the live revision and **To** on the draft. The selection
   persists across **Older revisions** and **Newer revisions**. Choose
   **Compare**. Moves show the Part ID, container paths and positions counted
   from one. Additions and removals show the Part kind and location. Edits
   show both values, including edits to moved Parts. Hidden fields stay hidden.
4. Choose **Restore as draft** on the older revision. Review the source,
   current draft and publication impact, then choose **Confirm restore**.
   The server upgrades the snapshot and copies its title, slug and writable
   fields into a new draft. The live revision and earlier drafts remain intact.
   Check **Restored from** on the new row, then choose **Edit draft**.
5. Choose **Withdraw**. Check the live revision ID and choose **Confirm
   withdraw** to take it offline while keeping all drafts and history. Cancel
   any confirmation with **Cancel** or Escape before submitting.

History requires `view_draft`. Restore also requires edit access. Both
[publication actions](entries.md#publish-and-withdraw) require `publish`
on the Entry, independently of edit access. The server checks permissions
and the expected Entry version on each write.

- If another session changes the Entry (`409 version_conflict`), use
  **Refresh entry** or **Refresh history**. Review the current IDs before
  confirming again. A history refresh keeps the page and comparison selection.
- If permission changes (`403`), refresh to check access. Ask a Space
  administrator for the missing grant. A [restore](entries.md#revision-history-and-restore)
  that would delete protected fields also fails. Choose a compatible revision.
- If withdrawal is blocked, withdraw published descendants first. For a
  required live reference, publish the referring Entry without that reference
  or withdraw it. Refresh the original Entry and retry.

## Review and discuss a draft

Use a personal `manage` credential. The navigation rail checks your
[editorial actions](policy.md#management-api) at sign-in and identity refresh.
An Entry-level grant can enable **Reviews** or **Audit**. After a grant
changes, choose **My identity** and **Refresh identity**. Direct links
explain missing permissions. The server checks each read and decision again.

1. Configure a [review policy](workflows.md#configure-a-policy) through
   the management API or MCP. As an editor with `view_draft`, save the
   Entry and choose **Submit for review**. The editor shows the current
   stage, starting at 1. **Publish** waits for approval of that exact
   revision at every assigned stage. Without an assignment, publishers
   can publish directly. Withdrawal is independent of review.
2. As a reviewer, open **Reviews** at `/admin/reviews`. The oldest
   pending assignments appear first. You need `review` and current stage
   membership. A reviewer with no assigned work sees an empty inbox.
   **Inspect revision** opens that exact saved snapshot, even after
   another edit. **Open draft and discussions** opens the current draft.
   Both content views also require `view_draft`. Compare revision IDs
   before commenting or deciding.
3. In the editor, expand **Discussions**. Choose **Whole revision** or
   a saved Part by kind and stable ID. Enter a comment and choose **Open
   thread**. Feedback is literal text, visible to draft readers. Keep
   restricted fields and credentials out of it. Use **Reply** on open
   threads and **Older comments** for earlier messages. Each comment
   accepts up to 4000 UTF-8 bytes. The creator, reviewers and administrators
   can **Resolve** and **Reopen**. A concurrent change can cause a conflict.
   Use **Refresh discussions** and read intervening replies before retrying.
   The original revision link and field or Part location stay visible.
   A repositioned Part shows `moved`. Earlier whole revisions and missing
   or replaced anchors show `outdated`. See [anchor rules](workflows.md#discuss-a-revision).
4. Return to **Reviews**. **Approve** advances one stage. Authors and
   submitters cannot approve their revision. **Request changes** requires
   a reason in the browser, up to 1000 UTF-8 bytes. An editor can read it
   after **Refresh entry** and must save a new draft before resubmitting.
   **Cancel** allows submission of the same draft again. If a decision
   fails, refresh the inbox and check membership and access.
5. Saving a new draft invalidates previous approvals. Check the stale
   approval warning and submit the new revision. After final approval,
   refresh the Entry and publish or schedule it separately.

## Schedule publication and expiry

Expand **Schedule** in the editor. Draft readers can inspect history.
Publishers can set one or both future times after saving their edits.
The browser uses its local time zone and shows its identifier, the offset
and the UTC instant. A skipped clock hour is invalid. For a repeated hour
the browser selects the earlier instant. Verify the UTC preview before
choosing **Review schedule** and **Confirm schedule**. Use **Edit times**
to revise the proposal.

Publication targets the saved draft. Expiry targets the pending release,
including one scheduled together with it, or the current live instance.
Cancel each pending action separately. On a conflict, refresh schedules
and the Entry, then check for duplicate actions or a missing expiry target.
Schedule creation does not publish. Run the [schedule worker](workflows.md#run-due-schedules)
periodically for each Space. It checks access and approvals at execution.
**Refresh schedules** shows pending, executed, cancelled, skipped and failed
actions in time order. For example, `review_incomplete` means the draft
still needed approval at release time. Complete review and schedule again.

## Filter audit history

Open **Audit** at `/admin/audit` with `audit` permission. Use exact Entry
and actor IDs, an action such as `discussion.open`, and inclusive UTC
start and end times. **Apply filters** starts a fresh search. **Load more**
appends up to ten older events using the same filters and cursor.
**Clear filters** returns to the latest visible events. An Entry filter
matches only that Entry. Missing access and zero matches have separate
messages. See [audit visibility](events.md#read-audit-history).

Results show time, action, outcome, actor, target and applicable revision
IDs. They omit credentials, draft bodies, reasons and comments. Filters,
pages, feedback and schedule forms are discarded on Space switch.

## Browse and upload media

With a personal `manage` credential, open **Media** at `/admin/media` to work
with the [private media library](media.md). By default, blobs are stored beside
`SANGUINE_DB_PATH` unless `SANGUINE_MEDIA_DIR` is set.

Try the following as Alice in the disposable workspace.

1. Open **Media** and choose **Create first folder** (or **New folder**).
   Create a top-level folder such as `Editorial` and, optionally, a subfolder
   inside it. Use the folder tree or breadcrumbs to switch folders.
2. Upload a valid PNG, JPEG, WebP or PDF into the active folder using
   **Choose files** or by dragging and dropping onto the upload zone. Watch
   live upload progress or choose **Cancel upload** to abort an in-flight
   upload and continue uploading afterward.
3. Select an uploaded asset to open **Asset details**. Edit **Alt text** and
   **Attribution** (the **Unsaved changes** badge tracks dirty edits) and
   choose **Save metadata**. Choose **Download** to retrieve the original bytes
   through an authorized request.
4. For an unused asset, choose **Archive asset** to open the confirmation
   dialog. Pressing Escape or choosing **Cancel** closes the dialog and
   returns focus to **Archive asset**.
   Choosing **Confirm archive** archives the asset and removes it from the
   active listing.

Private thumbnails, image variants, PDF previews and downloads are fetched with
the in-memory `Authorization: Bearer` header and rendered through `Blob` object
URLs (`URL.createObjectURL`). Bearer tokens never appear in `<img src>`,
`<a href>`, `<object data>`, query strings or browser storage. All created
object URLs are revoked on unmount, page change, folder switch, Space switch or
sign-out. Unauthenticated requests to `/v1/manage/assets/{id}/content` fail
with `401`.

The library enforces [folder media permissions](media.md#permissions-and-anti-enumeration):

- Users with `identity` scope do not see **Media** in the navigation rail and
  receive a manage-credential notice at `/admin/media`.
- Users with `manage` scope and no accessible folders see an actionable
  permission message with a refresh action and a link to **Access**.
- Opening an inaccessible or unknown `?folder=` target displays an access-denied
  state without exposing upload controls or folder contents.
- Server rejections report explicit errors for unsupported or mismatched file
  types (`415`), files exceeding `SANGUINE_MAX_UPLOAD_BYTES` (`413`) and denied
  writes (`403`).
- Concurrent metadata or archive edits guarded by expected `version` report a
  `409` version conflict with a **Reload latest version** action.

### Adjust crops and public release

In **Media**, open an image in **Asset details**. Drag the marker over the
subject or focus **Adjust focal point** and use the arrow keys to move by
one percentage point. Enter centers the marker. Choose **Preview variant**
to inspect the direct `thumb` crop, the wide `card` crop or the uncropped
`hero`. A small image or a crop near an edge may look unchanged. The live
preview uses the original image in the browser. **Save metadata** writes
normalized `focal_x` and `focal_y` (0–1) with the current asset version and
loads the [server variant](media.md#named-presets). Encoding can change
pixel colors slightly. **Discard changes** restores the saved settings.

**Public release** shows the saved `public_release` flag. Changing **Allow
public release** requires **Manage media** on the folder and **Publish** on
the Space. Review the original and its embedded metadata first. Once a visible
published Entry includes the asset in its public content, release allows
[delivery of the original and variants](delivery.md#deliver-released-media).
Saving a release change can enable or stop delivery immediately. Shared crop
and metadata edits can also affect all live uses without republishing.

### Check active usage before archive

**Active usage** shows the Entries you can view, their field paths and whether
each reference is in the draft, publication or both. Follow a title to edit the
draft. Save any pending asset edits before leaving Media. Use **Refresh usage**
after changes. The list comes from `GET /v1/manage/assets/{id}/usage?scope=active`
and excludes historical revisions.

**Confirm archive** returns `409` while any active reference remains, including
one hidden by permissions. Replace or remove each draft reference and publish
the updated draft or withdraw the old publication. Withdrawal leaves the draft
intact. If the list is empty, check the asset version and ask an administrator
to check for other uses. **Reload latest version** discards local metadata
edits after a conflict.

## Manage access

Try the following as Alice in the disposable workspace.

1. Open **Access** and leave **Whole Space** selected. Under **Groups**,
   enter `Reviewers` and choose **Create group**.
2. Select Remy as the new member and choose **Add member**. Under **Grants**,
   choose the Reviewers group, select **Review** and choose **Grant access**.
3. Under **Effective access**, select Remy to see Review. Choose an Entry
   from the scope list and inspect Remy again. Review now appears under
   **Inherited**. Entry editing also depends on the original author for
   **Edit own**.
4. Return to **Whole Space**. Choose **Revoke** on the group's Review
   grant. Check the recipient, permission and scope in the dialog. Escape
   or **Cancel** leaves it intact. Choose **Confirm removal** to proceed.
   Remove Remy from the group and delete the empty group, confirming each.
   Check Remy's effective access again.

The scope list includes the Space and Entry or folder IDs you administer.
Use **Check a known Entry or folder ID** for your own access elsewhere.
Missing targets and targets with no permissions both show no access.
Each group and grant is managed at its original scope. Permissions from
parents, the Space or another group can survive removal of a local grant.

Administrators can inspect other accounts and delegate actions they hold
at that scope. You cannot add yourself to a group, grant to yourself or
grant to a group you belong to. Changing membership requires every action
the group holds. A group must have no grants or members before deletion.
Space administration includes every applicable action. Give another active
user Space administration before removing the last administrator.

Use **Refresh access** to get the latest snapshot. The server checks every
request, including writes from an open tab. A revoked credential returns
you to sign-in on the next request. Losing administration removes the
directory and editing controls on refresh or a denied change. If a change
conflicts, review the refreshed list and check for duplicates before trying
again. After a connection failure, refresh to check whether a write landed.

## Static build and verification

In `admin/`, run the following after installing dependencies.

```sh
npm run typecheck
npm run build
npm run preview
```

Open [the built identity route](http://127.0.0.1:4173/admin/identity)
directly. Sign in to view the same administrator. Preview uses the same proxy
and history fallback as development. Both servers are for local testing.

For static hosting, mount the **contents** of `admin/dist/` at `/admin/`.
Serve existing files there and fall back to `/admin/index.html` for
admin page navigations. Route `/v1/` separately to Blood on the same origin,
preserving Authorization, `GET`/`POST`/`PUT`/`PATCH`/`DELETE` methods, JSON
request bodies including lease releases on `DELETE`, streaming binary upload
bodies up to `SANGUINE_MAX_UPLOAD_BYTES`, JSON status codes and the server's
cache directives. Preserve `Cache-Control: private, no-store` on errors and
private file responses. Blood denies requests carrying an Origin header.
Vite removes it only when the Host and Origin match its own `http://127.0.0.1`
listener and port, and serves static admin responses with
`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and
`Referrer-Policy: no-referrer`. Use that exact address. Configure the static
host proxy to verify the public Host and Origin against the configured site,
reject foreign origins, set the same defensive headers on `/admin/` assets and
strip the verified same-origin header before forwarding browser writes. Session expiry and `401` revocation clear Space-scoped URL query parameters
and Entry deep-link IDs (`/admin/entries/:id` -> `/admin/entries`) and revoke
all active `Blob` object URLs. Keep the API on loopback behind a trusted TLS
terminator. Exclude credentials from proxy logging. Blood never serves the UI.

To verify with installed Google Chrome, stop preview and run in `admin/`.

```sh
PLAYWRIGHT_CHANNEL=chrome npm test
```

The tests rebuild, launch their own loopback servers and temporary
databases, and exercise desktop and 360px phone layouts in headless Chrome.
The asset picker tests use the production build at both widths. They check
keyboard selection in Parts and rich text, inline
upload, contextual descriptions, draft replacement against published delivery,
private variants, crop pixels, release permissions and archive conflicts.
The preview cases run a disposable external frontend with server-side exchange,
check replay denial and verify that publication and search are unchanged.
The workflow cases exercise submission, self-approval denial, Part discussions,
change requests, approval, scheduled release and cancellation, worker outcomes,
audit pagination and Space teardown.
They cover edit lock contention, takeover, renewal, expiry, offline recovery,
release on exit, publication and withdrawal with live permission changes, concurrent
sessions, blocked withdrawals, cross-page revision comparison, restore conflicts
and live revision preservation. They also cover two Spaces, Entry explorer deep links, empty roots, lazy branch
expansion, filtered unauthorized siblings, `Draft`/`Live`/`Live + Draft`/`Archived`
badges, tree and child-listing keyboard navigation, creating Entries from the
explorer via schema-driven `/admin/entries/new` forms, editing drafts at
`/admin/entries/:id/edit` with `expected_version`, explicit `false`/`0`/`""`/unset
round-trips, inline RFC 6901 JSON Pointer validation errors (`aria-invalid`,
`aria-describedby` and top error summary), read-only/hidden field enforcement
and mid-flight `403 field_forbidden` recovery, in-app and `beforeunload`
unsaved-change guards, `409` stale-version conflicts preserving user input
(keep/reload/copy), unknown and future field kind preservation, visual
Composition authoring (inline typed Part picker with total and per-kind min/max
limits, `MAX_NESTING_DEPTH = 8` depth limits, nested two-column groups and
homogeneous lists, insert at index, collapse/expand, pointer drag-and-drop and
keyboard reorder including Move into group preserving Part IDs, duplicate
generating distinct fresh nested IDs, delete, in-editor undo/redo and focus
restoration), structured JSON `rich_text` editing (schema feature flags,
headings/lists/marks/external links/internal `entry_link`, literal
`<img onerror=alert(1)>` XSS safety, and nested Part RFC 6901 validation
auto-expanding collapsed Parts), Space-scoped `entry_ref` and reusable-Entry
pickers filtered by allowed types with cross-Space isolation, sibling reorder,
permitted vs prohibited
moves, stale-version conflicts retaining selection, archive confirmation, reload
persistence, complete state wipe on Space switch and session expiry, delegation,
stale writes, revocation, the last administrator, pagination, recovery after a
failed refresh, PNG and PDF uploads, rejected active or mismatched file types
(`415`), oversized uploads (`413`), aborted upload recovery, inaccessible
folders, `alt_text` and `attribution` persistence across reload, version
conflicts, archive confirmation, authorized downloads, unauthenticated byte
rejection and `Blob` object URL revocation.
With Playwright's Chromium installed, omit `PLAYWRIGHT_CHANNEL`. Set
`SANGUINE_BINARY` to an absolute path to use a different CLI build.

## Manual accessibility checklist

Run this quick manual pass against the production build (`npm run preview`) at
both desktop width (1280px+) and narrow phone width (360px) before shipping UI
changes:

- **Keyboard navigation and focus visibility**: Move through sign-in, the
  navigation rail, Entry tree (`ArrowUp`/`ArrowDown`/`ArrowLeft`/`ArrowRight`,
  `Home`, `End`, `Enter`), schema forms, visual Composition controls
  (`Alt+ArrowUp`/`Alt+ArrowDown`), rich-text editor, reviews, audit filters,
  media library, and access controls using only the keyboard. Confirm every
  interactive control shows a clear visible focus indicator (`:focus-visible`)
  and follows a logical reading order with no keyboard traps.
- **Dialogs and focus restoration**: Open and cancel every modal dialog (move
  destination picker, media picker, Entry reference picker, archive/publish/
  withdraw/restore confirmations, lock takeover, access revocation, and
  unsaved-changes prompt) with `Escape` and **Cancel**. Confirm focus enters
  the dialog on open and returns to the triggering control on close.
- **Forms, validation, and status announcements**: Trigger inline validation
  errors and stale-version (`409`) conflicts in `/admin/entries/new` and
  `/admin/entries/:id/edit`. Confirm collapsed Composition Parts containing
  errors auto-expand, invalid inputs expose `aria-invalid="true"` and
  `aria-describedby`, error summary links jump directly to the failing field,
  and save/review/lock alerts are announced via accessible alert/status regions.
- **Media and focal-point controls**: Upload an image, focus **Adjust focal
  point**, move the crop point with arrow keys and `Enter`, and confirm
  meaningful alternative text is required where configured and preserved in
  previews and delivery.
- **Non-color cues and contrast**: Verify status badges (`Draft`, `Live`,
  `Live + Draft`, `Archived`, `Public release · On/Off`, review stages,
  `moved`/`outdated` discussion anchors) convey meaning through explicit text
  labels rather than color alone, and check readable contrast in standard and
  high-contrast system modes.
- **Reflow and zoom**: Check 360px mobile width and 200% browser zoom across
  all routes and dialogs. Confirm two-column Parts stack cleanly, controls stay
  reachable, and there is no unintended horizontal page overflow.
