# Editor and service credentials

Use the [local CLI](../README.md) on a trusted host. Anyone with database
write access can provision principals. Restrict access to the database and
its directory. Run `blood pkg fetch` for the updated lockfile, rebuild,
then run `./sanguine migrate` before using identity commands. Migration 3
preserves existing Spaces and starts with no principals or credentials.
Existing revision author IDs confer no access.

## Try a disposable sign-in

From the repository root, run this example with Python 3.10+ and the
compiled CLI. It starts a [loopback test server](transport.md#verification)
on a temporary port, prints only the current identity and revokes the token.
The CLI output containing the token travels through a pipe.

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
    user = cli("identity", "provision", "--space", space, "--kind", "user", "--name", "Alice")
    issued = json.loads(cli("identity", "issue", "--space", space, "--principal", user,
                            "--scope", "identity", "--ttl", "300"))
    headers = {"Authorization": "Bearer " + issued["token"]}
    reply = server.request("GET", "/v1/manage/me", headers=headers)
    assert reply.status == 200 and reply.json()["principal_id"] == user
    print(reply.json())
    cli("identity", "revoke", "--space", space, "--credential", issued["credential_id"])
    assert server.request("GET", "/v1/manage/me", headers=headers).status == 401
PY
```

## Local administration

Use `./sanguine identity --help` and the same `SANGUINE_DB_PATH` as the
server. Supply a Space ID with `--space` for every operation after creation.

| Subcommand | Other required options | Result |
| --- | --- | --- |
| `create-space` | `--locale en` | Creates a Space with an unpublished `index` root and empty JSON object authored by `local`. Prints the Space ID. Skip for an existing Space. |
| `provision` | `--kind user --name Alice` or `--kind service --name Importer` | Creates an enabled principal and prints its ID. Names are unique within a Space, case sensitive, 1–128 UTF-8 bytes, without surrounding whitespace or ASCII controls. |
| `first-admin` | `--principal ID` | Grants the [first Space administrator](policy.md#first-administrator) to an enabled user once. |
| `issue` | `--principal ID --scope identity --ttl 300` | Creates an independent credential. Scope accepts `identity`, `manage`, or service-only [`delivery`](delivery.md) and [`preview`](preview.md). |
| `rotate` | `--credential ID --ttl 300` | Replaces one active credential atomically. Retains the principal, Space and scope. The old ID and token become unusable. |
| `revoke` | `--credential ID` | Permanently invalidates one credential. Other credentials continue working. |
| `disable` | `--principal ID` | Permanently disables the principal, blocking all its tokens, issuance and rotation. Fails if this would disable the last human Space administrator. |

Use a TTL of 1–31536000 seconds. Issue and rotate print one JSON object
with `credential_id`, `expires_ms` (exclusive Unix milliseconds) and
`token`. Capture stdout directly into a secret manager. Keep the ID for
revocation. The token cannot be retrieved again. If delivery fails after
commit, revoke the credential by ID or disable the principal.
Pass only IDs to CLI operations. Keep tokens out of arguments, URLs,
shell tracing and proxy logs.

Invalid options or configuration exit 2. Database failures, duplicate
names, missing or inactive targets and platform failures exit 1. Check
stderr. A failed rotation transaction leaves the original credential
unchanged. A committed change takes effect on the next request.

## API and limits

Send one `Authorization: Bearer TOKEN` header and no body to
`GET /v1/manage/me`. The [contract](openapi.json) defines the response
fields. HEAD checks the same credential and omits the body. The Space,
principal and scope come from the credential lookup. The `identity` scope
only allows this lookup. The `manage` scope also passes the scope check
for management operations, including [policy management](policy.md).
Editorial actions require separate grants. The [delivery scope](delivery.md) allows only published reads and receives
403 on management or preview routes. The service-only [preview scope](preview.md)
allows only `POST /v1/preview/exchange` and receives 403 on management and
delivery routes.

Missing, malformed, duplicate, expired, disabled, rotated and revoked
credentials return 401 with `unauthorized` and a Bearer challenge.
Storage or digest failures return 500 with `internal_error`. Transport
errors such as a forbidden Origin or invalid body can precede authentication.

The listener shares one in-memory budget of eight authentication
failures, replenished by one every five seconds. Success consumes nothing.
At zero, even valid attempts receive 429 with `rate_limited` and
`Retry-After: 5` before lookup. Health remains public. Restarting resets
this budget. Apply per-client limits at a trusted TLS terminator to reduce
the risk of one client blocking others. Loopback HTTP is cleartext.

The issuer uses 32 bytes from the OS through Blood's live random service.
Only the platform SHA-256 digest of the opaque token is bound to SQLite.
The native binding uses CommonCrypto on macOS and OpenSSL on Linux.
Blood is pre-alpha. The server logs generated request IDs and status
codes. It does not guarantee erasure of process memory.

## Verification

```sh
blood test src/identity/credentials_tests.blood src/transport/api_tests.blood
python3 -B tests/test_identity.py -v
```

The tests cover the expiry boundary, throttle recovery, real HTTP,
rotation rollback, cross-Space failures and scans of temporary database
files and logs for raw tokens.
