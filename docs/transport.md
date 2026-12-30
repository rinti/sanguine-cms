# Loopback JSON API

Build the [CLI](../README.md) and start it in a terminal.

```sh
SANGUINE_LISTEN=127.0.0.1:9090 SANGUINE_MAX_BODY_BYTES=4096 \
  SANGUINE_REQUEST_TIMEOUT_MS=2000 ./sanguine serve
```

Wait for the listening address on stderr. In a second terminal, run the following command.

```sh
curl --noproxy '*' -i http://127.0.0.1:9090/v1/health
```

Expect HTTP 200, `Content-Type: application/json`, a fresh `X-Request-ID` and
`{"status":"ok"}`. Stop with Ctrl-C. This public liveness check requires no
credentials, opens no database and makes no assertion about migrations or
storage availability. HEAD returns the same headers without a body. See the [identity guide](identity.md)
for the authenticated GET and HEAD route at `/v1/manage/me`.
See [editorial permissions](policy.md) for the Space listing and policy POST routes.
[Published Entry delivery](delivery.md) accepts a separate service token for
`GET` and `HEAD` at `/v1/delivery/entries`, `/v1/delivery/entries/{id}`,
`/v1/delivery/resolve`, `/v1/delivery/search` and the
[released media routes](delivery.md#deliver-released-media).
[Preview exchange](preview.md) requires its own separate token.

## Limits and access

The [configuration table](../README.md#configuration) gives accepted ranges.
The listener defaults to `127.0.0.1:8080` and also accepts IPv6 loopback.
Invalid settings exit 2. Failure to bind or start exits 1. The HTTP/1.1 service uses 16 workers with one
request per connection and a bounded accept queue. Keep it behind a trusted TLS terminator. Blood is pre-alpha
and this service uses cleartext loopback sockets.

- Requests with an Origin header, including browser preflights, are denied.
  Responses omit CORS grants. Errors and previews use `private, no-store`.
  [Published delivery](delivery.md#revalidate-cached-responses) supports
  conditional reads with `public, no-cache`.
- Request heads are limited to 8192 bytes and 32 fields. The decoded body
  limit defaults to 1 MiB. A declared excess fails before reading the rest.
  Chunked input is also capped at twice the configured body limit plus
  8192 bytes on the wire, excluding the head.
- The read deadline covers the entire head and body from the start of
  request handling. The final write gets a separate budget of the same
  length. Both default to 10 seconds. These deadlines do not interrupt
  application code.
- For matched routes, nonempty bodies require `application/json` with
  optional UTF-8 charset and exactly one UTF-8 JSON value. Content-Encoding
  is unsupported. Health and current identity accept no body, so valid JSON also
  produces a client error on those routes.
- The service generates a UUID v4 for each request and ignores client
  request IDs. Correlate the response header with stderr. The request
  log records only the generated ID and selected response status.

## Failures and extension

The [OpenAPI contract](openapi.json) maps error codes to HTTP statuses in
`Failure.properties.error.properties.code.x-http-status`. For example, an
unknown path returns 404 with `{"error":{"code":"not_found","path":""}}`.
The path is a JSON Pointer into the body, such as `/parts/0/title`. Use the
empty string for a request-wide error. Escape `~` as `~0` and `/` as `~1`
inside a field name.

| Status | Typical cause |
| --- | --- |
| 400 | Bad framing, invalid UTF-8, malformed JSON or unexpected body |
| 401 | Missing or rejected bearer credential |
| 403 | Origin header present or insufficient scope or permissions |
| 404 | Unknown route or unavailable policy record |
| 405 | Known method unavailable on this route. Check the Allow header. |
| 408 | Incomplete request by the deadline |
| 409 | Stale version, active edit lease (`lease_held` / `stale_lease`, rather than 423), conflicting change or last administrator |
| 413 | Body, candidate snapshot, expansion target or chunked wire limit exceeded |
| 415 | Unsupported media type, charset or encoding |
| 422 | Content schema validation, rich text, Composition, reference or media error |
| 429 | Authentication throttled. Retry after the `Retry-After` delay. |
| 500 | Internal failure, including unavailable identity storage |

The [OpenAPI 3.1.0 contract](openapi.json) defines three bearer security
schemes (`bearer` for `/v1/manage/*`, `deliveryBearer` for `/v1/delivery/*`,
and `previewBearer` for `/v1/preview/exchange`), matching `HEAD` operations for
every `GET` route, concrete JSON examples for every JSON request and 2xx
response, and required response headers (`X-Request-ID`, `Cache-Control`,
`X-Content-Type-Options`, plus `ETag` on delivery/schema routes, `Retry-After`
on `429`, `Allow` on `405`, and `WWW-Authenticate` on `401`).

Register each method and pattern with a unique ID in `Api.routes` in
[src/transport/api.blood](../src/transport/api.blood). The router compiles
before binding. The public health and authenticated delivery handlers are explicit. Other registered routes
default to `management`, which authenticates and checks credential scope.
Add management handlers there, enforce Space and action permissions before
touching domain data, and update the contract and tests together.
Keep transport refusals and handler errors on the same JSON mapping.

## Verification

Run the following after building. The integration suite needs Python 3.10+
and permission to open IPv4 and IPv6 loopback sockets.

```sh
blood test src/transport/api_tests.blood
python3 -B tests/test_transport.py -v
python3 -B tests/test_contract.py -v
(cd mcp && npm run check:coverage)
```

[The harness](../tests/local_http.py) starts the built CLI on a temporary
port, captures output and stops the process on context exit. Use
`with local_server() as server` from another test under `tests/`. Call
`server.request("GET", "/v1/health")` for a reply with status, headers
and a `json()` method. Use `server.raw(data)` for wire bytes. Override
`SANGUINE_BINARY` to test a different build. Pass a disposable
`database` path to reuse a fixture across restarts.
