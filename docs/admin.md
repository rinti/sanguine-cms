# Browser admin

Build the [Blood CLI](../README.md) first. Use Node.js 22.22 or newer and
npm. The admin lives in `admin/` and uses React, TypeScript and Vite.
Run these commands from the repository root in two terminals.

## Start a disposable workspace

In a private terminal with tracing and session recording off, create a
temporary database and an editor. The issue command shows the token once.
Keep it out of logs, command arguments, configuration and URLs.

```sh
export SANGUINE_DB_PATH="$(mktemp -d)/demo.sqlite3"
export SANGUINE_LISTEN=127.0.0.1:8080
./sanguine migrate
space=$(./sanguine identity create-space --locale en)
editor=$(./sanguine identity provision --space "$space" --kind user --name Alice)
./sanguine identity issue --space "$space" --principal "$editor" --scope identity --ttl 600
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
Both `identity` and `manage` allow this lookup. Neither grants editorial
actions in this build. The admin rejects service identities.

Each tab holds its credential in memory and sends it only in the
Authorization header. **Sign out**, expiry, reloading or leaving the app
clears the session. Back navigation cannot restore it. Signing out leaves
the issued credential valid until expiry or revocation. Keep the device
clock accurate. The browser checks expiry on a timer and on return to
the tab. The API checks expiry, rotation, revocation and account status
on every lookup. Changes on the server take effect on the next request.

A failed lookup returns to sign-in. For a rejected credential, check that
you used the personal token and request a replacement if needed. After
too many failed attempts wait five seconds before retrying. For connection
errors check that both servers are running and the database is migrated.

## Static build and verification

In `admin/`, run the following after installing dependencies.

```sh
npm run typecheck
npm run build
npm run preview
```

Open [the built identity route](http://127.0.0.1:4173/admin/identity)
directly. Sign in to view the same editor. Preview uses the same proxy
and history fallback as development. Both servers are for local testing.

For static hosting, mount the **contents** of `admin/dist/` at `/admin/`.
Serve existing files there and fall back to `/admin/index.html` for
admin page navigations. Route `/v1/` separately to Blood on the same origin,
preserving Authorization, JSON status codes and `Cache-Control: no-store`.
Keep the API on loopback behind a trusted TLS terminator. Exclude credentials
from proxy logging. Blood never serves the UI.

To verify with installed Google Chrome, stop preview and run in `admin/`.

```sh
PLAYWRIGHT_CHANNEL=chrome npm test
```

The tests rebuild, launch their own loopback servers and temporary
databases, and exercise desktop and phone layouts in headless Chrome.
With Playwright's Chromium installed, omit `PLAYWRIGHT_CHANNEL`. Set
`SANGUINE_BINARY` to an absolute path to use a different CLI build.
