# Editorial permissions

Rebuild the [CLI](../README.md) and run `./sanguine migrate` before restarting
the service. Migration 4 preserves existing accounts, credentials and content.
It assigns no grants. It records each Entry's original author from the earliest
inserted revision (lowest SQLite rowid in the existing append-only history).
Later draft saves leave ownership unchanged.

## First administrator

On the trusted database host, [provision a user](identity.md#local-administration)
and run `./sanguine identity first-admin --space "$space" --principal "$user"`.
Use the IDs printed by `create-space` and `provision`. It prints `provisioned`
on success. It exits 1 for an inactive, missing, service or foreign principal
or if the Space already has a human administrator. After bootstrap, use a
`manage` credential and the policy API for further grants.

Every bootstrapped Space must retain an enabled user with Space-wide
`admin`, directly or through a group. Services and subtree administrators
do not count. The check covers revoking grants, removing members and local
account disablement. A credential can still expire or be revoked. A local
operator can issue another one to the enabled user.

## Try a grant and revocation

This example uses Python 3.10+, the compiled CLI and a disposable loopback
server. Run it from the repository root. Tokens stay in memory.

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
    scope = {"kind": "space", "id": space}
    owner, editor = [cli("identity", "provision", "--space", space, "--kind", "user", "--name", name)
                     for name in ("Owner", "Editor")]
    cli("identity", "first-admin", "--space", space, "--principal", owner)
    issued = json.loads(cli("identity", "issue", "--space", space, "--principal", owner,
                            "--scope", "manage", "--ttl", "300"))

    def post(route, **data):
        headers = {"Authorization": "Bearer " + issued["token"], "Content-Type": "application/json"}
        response = server.request("POST", "/v1/manage/policy/" + route,
                                  json.dumps(dict(scope=scope, **data)).encode(), headers)
        assert response.status == 200, response.json()
        return response.json()

    version = post("directory", limit=20, offset=0)["version"]
    grant = {"subject": "principal", "id": editor, "action": "review"}
    for add in (True, False):
        version = post("grants", version=version, add=add, value=grant)["version"]
        result = post("capabilities", principal_id=editor)
        assert ("review" in result["actions"]) == add
        print(result)
PY
```

## How permissions combine

A credential belongs to one Space. `GET /v1/manage/spaces` returns its
one-element array of Space IDs. The `identity` scope only permits
`/v1/manage/me`. Use a `manage` bearer credential for every route below.
An enabled principal starts with no editorial permissions.

Supply a `scope` object with `kind` and `id`. Use the credential's Space ID
for `space`, an Entry ID for `entry` and a private asset folder ID for
`folder`. Direct and group grants add together. A Space grant applies to
all relevant targets. A branch grant includes its anchor and descendants
using their current parents. Moving an Entry changes its inherited grants.
A grant on the moved Entry stays with it.

| Scope | Actions |
| --- | --- |
| Entry | `view_draft`, `create`, `edit_own`, `edit_any`, `move`, `delete`, `publish`, `review`, `preview`, `audit`, `admin` |
| Folder | `media`, `admin` |
| Space | All of the above |

Space-wide `admin` gives every applicable action. A narrower `admin`
allows policy management at that scope and below. Delegates can grant
or revoke only actions they hold at the target. For instance, an Entry
administrator needs `review` to delegate review. Each group belongs to
one exact scope. Changing membership requires authority over every grant
on that group. You cannot grant to yourself, add yourself to a group or
grant to a group you belong to. You can give up access subject to the
last-administrator rule.

## Management API

Use `GET /v1/manage/policy/editorial-actions` with a `manage` credential,
no body and no parameters to discover the signed-in principal's editorial
actions anywhere in this Space. The sorted array includes Entry and group
grants. An empty array indicates no editorial grants. Use this for navigation
only. Check `capabilities` at each target before offering actions there.
`HEAD` returns the same status and headers without a body.

Send JSON with `POST` to `/v1/manage/policy/` followed by the route below.
See the [OpenAPI schemas](openapi.json) for field types. Pages use an
integer `limit` of 1–100 and a nonnegative `offset`.

| Read route | Request and result |
| --- | --- |
| `targets` | Send `kind`, `action`, `limit`, `offset`. Returns authorized IDs in ascending order, deduplicated and filtered before pagination. Use `admin`, `view_draft` or `media` where applicable. |
| `directory` | Send `scope`, `limit`, `offset`. Admin only. Returns the Space policy `version` and independent pages of `principals` (Space directory including disabled accounts), `groups`, `members` and `grants` (exact scope only). Each uses the same offset and limit. Stop when all pages are short. |
| `capabilities` | Send `scope`, `principal_id`. Inspect yourself or, with admin there, another principal. Returns applicable `actions`, the subset also received from ancestors in `inherited`, and `can_edit`. The latter requires an Entry and either `edit_any` or both `edit_own` and original authorship. Unknown or inaccessible targets give no powers. |
| `can-move` | Send `source_id` and `destination_id` (new parent). Returns a boolean for the caller. Requires `move` on the source, which covers descendants, and both `create` and `move` on the destination. Structural validation belongs to the [Entry operation](entries.md). |

All changes require admin and a body with `scope`, the current `version`,
a boolean `add` and a `value`. Set `add` to true to create and false to
remove. Success returns HTTP 200 with the new `version` and `id` of the
group or grant subject. Use that version for the next change. Concurrent
policy changes anywhere in the Space and account disablement invalidate
older versions. A failed operation rolls back the version and all edits.

| Write route | Value |
| --- | --- |
| `groups` | For creation, a unique name at the scope, 1–128 UTF-8 bytes with no surrounding whitespace or ASCII controls. For deletion, the group ID. Remove its grants and members first. |
| `members` | An object with `group_id` and `principal_id`. |
| `grants` | An object with `subject` (`principal` or `group`), its `id` and one `action`. |

The [transport errors](transport.md#failures-and-extension) apply. Expect
400 for invalid input, 401 for inactive credentials, 403 for insufficient
authority or self-escalation, 404 for unavailable members, groups or
grants, and 409 for `last_admin` or `conflict`. On conflict reload the
directory, check for duplicates or a nonempty group, then reconsider the
change. Policy calls require a writable current database. Storage failures
return 500. Use a trusted TLS terminator for the loopback server.

## Integration and verification

Treat capabilities as a snapshot. Recheck the credential and permissions
inside the same writer transaction as the protected operation. Use
`sanguine.policy.effective`, `can_move` and `visible` with the authenticated
Space. Check `can_edit` for saves. Bind new Entry authors to the authenticated
principal. The policy endpoints expose IDs and permissions only. Entry
editing and media upload have no HTTP routes yet. The folder boundary is
`asset_folders(space_id,id,parent_id)`. Folder writers must keep it acyclic
and use stable IDs. The tests seed isolated trees directly.

```sh
blood test src/policy/access_tests.blood src/storage/migrations_tests.blood
python3 -B tests/test_policy.py -v
```
