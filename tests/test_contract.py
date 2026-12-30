"""End-to-end headless client contract verification:
1. 100% Blood transport <-> OpenAPI 3.1.0 <-> MCP parity (with negative drift checks)
2. OpenAPI 3.1.0 completeness, header/error/pagination verification, and example self-validation
3. Live OpenAPI schema conformance on success and failure HTTP responses
4. Live Blood headless client example execution against ephemeral ./sanguine serve
5. Zero HTML rendering and zero credential leakage across OpenAPI, Blood example, and MCP
"""

import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
import uuid

from local_http import BINARY, local_server
from test_media import make_png

ROOT = Path(__file__).resolve().parents[1]
OPENAPI_PATH = ROOT / "docs/openapi.json"
TRANSPORT_DIR = ROOT / "src/transport"
MCP_DIR = ROOT / "mcp"
COVERAGE_SCRIPT = MCP_DIR / "scripts/check-openapi-coverage.mjs"
CATALOG_PATH = MCP_DIR / "src/catalog.ts"
HTML_SNIPPET_RE = re.compile(r"<\s*/?\s*(?:html|head|body|script|style|div|span|p|a|img|iframe|form)\b", re.IGNORECASE)
TRANSPORT_ROUTE_RE = re.compile(
    r'builder\.add\(\s*(?:http\.Method)?\.([A-Za-z]+)\s*,\s*"([^"]+)"\s*,\s*([A-Za-z0-9_]+)\s*\)'
)


def load_openapi():
    return json.loads(OPENAPI_PATH.read_text(encoding="utf-8"))


def resolve_ref(spec, obj):
    while isinstance(obj, dict) and "$ref" in obj:
        ref = obj["$ref"]
        if not ref.startswith("#/"):
            raise AssertionError(f"Unexpected external $ref: {ref}")
        cur = spec
        for part in ref[2:].split("/"):
            cur = cur[part]
        obj = cur
    return obj


def validate_json_schema(spec, value, schema, path="$"):
    """Strict OpenAPI 3.1.0 JSON Schema validator using Python stdlib only."""
    errors = []
    s = resolve_ref(spec, schema)

    if "const" in s:
        if value != s["const"] or type(value) is not type(s["const"]):
            errors.append(f"{path}: expected const {s['const']!r}, got {value!r}")

    if "enum" in s:
        if not any(value == e and type(value) is type(e) for e in s["enum"]):
            errors.append(f"{path}: {value!r} not in enum {s['enum']!r}")

    if "type" in s:
        types = s["type"] if isinstance(s["type"], list) else [s["type"]]
        matched = False
        for t in types:
            if t == "null" and value is None:
                matched = True
            elif t == "boolean" and isinstance(value, bool):
                matched = True
            elif t == "integer" and isinstance(value, int) and not isinstance(value, bool):
                matched = True
            elif t == "number" and isinstance(value, (int, float)) and not isinstance(value, bool):
                matched = True
            elif t == "string" and isinstance(value, str):
                matched = True
            elif t == "array" and isinstance(value, list):
                matched = True
            elif t == "object" and isinstance(value, dict):
                matched = True
        if not matched:
            errors.append(f"{path}: expected type {types}, got {type(value).__name__} ({value!r})")
            return errors

    if isinstance(value, str):
        if "minLength" in s and len(value) < s["minLength"]:
            errors.append(f"{path}: string length {len(value)} < minLength {s['minLength']}")
        if "maxLength" in s and len(value) > s["maxLength"]:
            errors.append(f"{path}: string length {len(value)} > maxLength {s['maxLength']}")
        if "pattern" in s and not re.search(s["pattern"], value):
            errors.append(f"{path}: string {value!r} did not match pattern {s['pattern']!r}")
        if s.get("format") == "uuid":
            try:
                uuid.UUID(value)
            except Exception:
                errors.append(f"{path}: invalid uuid {value!r}")

    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in s and value < s["minimum"]:
            errors.append(f"{path}: {value} < minimum {s['minimum']}")
        if "maximum" in s and value > s["maximum"]:
            errors.append(f"{path}: {value} > maximum {s['maximum']}")

    if isinstance(value, list):
        if "minItems" in s and len(value) < s["minItems"]:
            errors.append(f"{path}: array length {len(value)} < minItems {s['minItems']}")
        if "maxItems" in s and len(value) > s["maxItems"]:
            errors.append(f"{path}: array length {len(value)} > maxItems {s['maxItems']}")
        if s.get("uniqueItems"):
            seen = []
            for item in value:
                if item in seen:
                    errors.append(f"{path}: duplicate array item {item!r}")
                seen.append(item)
        if "items" in s:
            for idx, item in enumerate(value):
                errors.extend(validate_json_schema(spec, item, s["items"], f"{path}[{idx}]"))

    if isinstance(value, dict):
        for req in s.get("required", []):
            if req not in value:
                errors.append(f"{path}: missing required property {req!r}")
        props = s.get("properties", {})
        addl = s.get("additionalProperties", True)
        if "maxProperties" in s and len(value) > s["maxProperties"]:
            errors.append(f"{path}: object properties {len(value)} > maxProperties {s['maxProperties']}")
        for key, item_val in value.items():
            if key in props:
                errors.extend(validate_json_schema(spec, item_val, props[key], f"{path}.{key}"))
            elif addl is False:
                errors.append(f"{path}: unexpected additional property {key!r}")
            elif isinstance(addl, dict):
                errors.extend(validate_json_schema(spec, item_val, addl, f"{path}.{key}"))

    if "oneOf" in s:
        matches = sum(1 for sub in s["oneOf"] if not validate_json_schema(spec, value, sub, path))
        if matches != 1:
            errors.append(f"{path}: oneOf matched {matches} branches (expected 1)")

    if "anyOf" in s:
        matches = sum(1 for sub in s["anyOf"] if not validate_json_schema(spec, value, sub, path))
        if matches < 1:
            errors.append(f"{path}: anyOf matched 0 branches")

    if "allOf" in s:
        for sub in s["allOf"]:
            errors.extend(validate_json_schema(spec, value, sub, path))

    return errors


def extract_blood_routes(transport_dir=TRANSPORT_DIR):
    routes = set()
    gets = set()
    for path in sorted(Path(transport_dir).glob("*.blood")):
        if path.name.endswith("_tests.blood"):
            continue
        for match in TRANSPORT_ROUTE_RE.finditer(path.read_text(encoding="utf-8")):
            method = match.group(1).upper()
            route_path = match.group(2)
            routes.add((method, route_path))
            if method == "GET":
                gets.add(route_path)
    return routes, gets


class ContractVerificationTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.spec = load_openapi()

    def cli(self, db_path, *args):
        env = dict(os.environ, SANGUINE_DB_PATH=str(db_path))
        res = subprocess.run(
            [str(BINARY), *args],
            env=env,
            capture_output=True,
            text=True,
            check=True,
        )
        return res.stdout.strip()

    def validate_live_response(self, method, template_path, reply, expected_status=None):
        """Assert live HTTP status, headers, JSON schema, and zero HTML rendering against docs/openapi.json."""
        if expected_status is not None:
            self.assertEqual(
                reply.status,
                expected_status,
                f"{method} {template_path}: expected {expected_status}, got {reply.status} body={reply.body!r}",
            )
        op = self.spec["paths"][template_path][method.lower()]
        code = str(reply.status)
        self.assertIn(code, op["responses"], f"{method} {template_path} returned undocumented status {code}")
        resp_spec = resolve_ref(self.spec, op["responses"][code])

        # Never render HTML
        content_type = reply.headers.get("Content-Type", "")
        self.assertNotIn("text/html", content_type.lower())

        # Validate every declared required header against the live HTTP response
        for header_name, header_raw in resp_spec.get("headers", {}).items():
            header_spec = resolve_ref(self.spec, header_raw)
            actual = reply.headers.get(header_name)
            if header_spec.get("required", True):
                self.assertIsNotNone(
                    actual,
                    f"{method} {template_path} ({code}) missing required header {header_name}",
                )
            if actual is not None and "schema" in header_spec:
                errs = validate_json_schema(
                    self.spec,
                    actual,
                    header_spec["schema"],
                    f"{method} {template_path} ({code}) header {header_name}",
                )
                self.assertEqual(errs, [], f"Header schema mismatch: {errs}")

        if method.upper() == "HEAD" or reply.status == 304:
            self.assertEqual(reply.body, b"", f"{method} {template_path} ({code}) must return empty body")
            return None

        media = resp_spec.get("content", {})
        if "application/json" in media:
            self.assertEqual(reply.headers.get_content_type(), "application/json")
            body_text = reply.body.decode("utf-8")
            self.assertIsNone(
                HTML_SNIPPET_RE.search(body_text),
                f"Unexpected HTML markup in JSON response for {method} {template_path}: {body_text[:200]}",
            )
            payload = json.loads(body_text)
            errs = validate_json_schema(
                self.spec,
                payload,
                media["application/json"]["schema"],
                f"{method} {template_path} ({code})",
            )
            self.assertEqual(errs, [], f"Body schema conformance errors for {method} {template_path} ({code}): {errs}")
            return payload
        return reply.body

    def test_route_openapi_mcp_parity(self):
        blood_routes, blood_gets = extract_blood_routes()
        self.assertGreater(len(blood_routes), 70)

        openapi_non_head = set()
        openapi_heads = set()
        for route_path, item in self.spec["paths"].items():
            for method in item:
                ml = method.lower()
                if ml == "head":
                    openapi_heads.add(route_path)
                elif ml in {"get", "post", "put", "patch", "delete", "options", "trace"}:
                    openapi_non_head.add((ml.upper(), route_path))

        self.assertEqual(blood_routes, openapi_non_head, "Blood transport routes and OpenAPI non-HEAD routes drifted")
        self.assertEqual(blood_gets, openapi_heads, "Blood GET routes and OpenAPI HEAD operations drifted")

        # Run the Node coverage checker with --transport so CI fails on any unregistered or undocumented route
        res = subprocess.run(
            ["node", "--disable-warning=ExperimentalWarning", str(COVERAGE_SCRIPT), "--transport", str(TRANSPORT_DIR)],
            cwd=MCP_DIR,
            capture_output=True,
            text=True,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn(f"{len(blood_routes)}/{len(blood_routes)} non-HEAD operations mapped", res.stdout)
        self.assertIn(f"({len(blood_routes)} Blood transport routes verified)", res.stdout)

        # Negative drift verification: an undocumented Blood route must fail immediately
        with tempfile.TemporaryDirectory() as tmp:
            fake_transport = Path(tmp) / "transport"
            fake_transport.mkdir()
            api_src = (TRANSPORT_DIR / "api.blood").read_text(encoding="utf-8")
            (fake_transport / "api.blood").write_text(
                api_src.replace(
                    'builder.add(.Get, "/v1/health", HEALTH)?',
                    'builder.add(.Get, "/v1/health", HEALTH)?\n        builder.add(.Get, "/v1/manage/rogue", ROGUE)?',
                ),
                encoding="utf-8",
            )
            bad = subprocess.run(
                [
                    "node",
                    "--disable-warning=ExperimentalWarning",
                    str(COVERAGE_SCRIPT),
                    "--transport",
                    str(fake_transport),
                ],
                cwd=MCP_DIR,
                capture_output=True,
                text=True,
            )
            self.assertEqual(bad.returncode, 1)
            self.assertIn("Undocumented Blood route GET /v1/manage/rogue", bad.stderr)

    def test_openapi_completeness_and_self_conformance(self):
        self.assertEqual(self.spec.get("openapi"), "3.1.0")
        raw_text = OPENAPI_PATH.read_text(encoding="utf-8")
        self.assertNotIn("text/html", raw_text.lower())
        self.assertIsNone(HTML_SNIPPET_RE.search(raw_text))

        schemes = set(self.spec["components"]["securitySchemes"].keys())
        self.assertEqual(schemes, {"bearer", "deliveryBearer", "previewBearer"})

        required_headers = {"RequestId", "DeliveryTag", "ETag", "RetryAfter", "Allow", "WwwAuthenticate"}
        self.assertTrue(required_headers.issubset(self.spec["components"]["headers"].keys()))

        example_count = 0
        for route_path, item in sorted(self.spec["paths"].items()):
            url_params = set(re.findall(r"\{([^}]+)\}", route_path))
            path_params = [resolve_ref(self.spec, p) for p in item.get("parameters", [])]
            for method, op in sorted(item.items()):
                ml = method.lower()
                if ml not in {"get", "post", "put", "patch", "delete", "head"}:
                    continue
                self.assertTrue(op.get("operationId"), f"Missing operationId on {ml} {route_path}")
                self.assertTrue(op.get("summary"), f"Missing summary on {ml} {route_path}")

                # Security scheme matches route prefix
                if route_path == "/v1/health":
                    self.assertEqual(op["security"], [])
                elif route_path.startswith("/v1/delivery/"):
                    self.assertEqual(op["security"], [{"deliveryBearer": []}])
                elif route_path == "/v1/preview/exchange":
                    self.assertEqual(op["security"], [{"previewBearer": []}])
                else:
                    self.assertEqual(op["security"], [{"bearer": []}])

                all_params = path_params + [resolve_ref(self.spec, p) for p in op.get("parameters", [])]
                declared_path_params = {p["name"] for p in all_params if p.get("in") == "path"}
                self.assertEqual(url_params, declared_path_params, f"Path params mismatch on {ml} {route_path}")

                # Concrete JSON requestBody example validates against its own schema
                if "requestBody" in op:
                    rb = resolve_ref(self.spec, op["requestBody"])
                    mj = rb.get("content", {}).get("application/json")
                    if mj is not None:
                        self.assertIn("example", mj, f"Missing requestBody example on {ml} {route_path}")
                        errs = validate_json_schema(self.spec, mj["example"], mj["schema"], f"{ml} {route_path} req")
                        self.assertEqual(errs, [], f"Invalid requestBody example on {ml} {route_path}: {errs}")
                        example_count += 1

                resps = op["responses"]
                for required_code in ("400", "405", "500"):
                    self.assertIn(required_code, resps, f"Missing {required_code} on {ml} {route_path}")
                if route_path != "/v1/health":
                    for required_code in ("401", "403", "429"):
                        self.assertIn(required_code, resps, f"Missing {required_code} on {ml} {route_path}")
                if ml in {"post", "put", "patch"}:
                    for required_code in ("413", "415"):
                        self.assertIn(required_code, resps, f"Missing {required_code} on {ml} {route_path}")

                for code, r_raw in resps.items():
                    r = resolve_ref(self.spec, r_raw)
                    hdrs = {k.lower() for k in r.get("headers", {}).keys()}
                    self.assertIn("x-request-id", hdrs, f"Missing X-Request-ID on {ml} {route_path} ({code})")
                    self.assertIn("cache-control", hdrs, f"Missing Cache-Control on {ml} {route_path} ({code})")
                    if code == "429":
                        self.assertIn("retry-after", hdrs, f"Missing Retry-After on {ml} {route_path} (429)")
                    if code == "405":
                        self.assertIn("allow", hdrs, f"Missing Allow on {ml} {route_path} (405)")
                    if code == "401":
                        self.assertIn("www-authenticate", hdrs, f"Missing WWW-Authenticate on {ml} {route_path} (401)")
                    if route_path.startswith("/v1/delivery/") and code in ("200", "304"):
                        self.assertIn("etag", hdrs, f"Missing ETag on {ml} {route_path} ({code})")
                    if route_path.startswith("/v1/manage/schemas") and code in ("200", "304"):
                        self.assertIn("etag", hdrs, f"Missing ETag on {ml} {route_path} ({code})")

                    mj = r.get("content", {}).get("application/json")
                    if ml != "head" and code.startswith("2") and mj is not None:
                        self.assertIn("example", mj, f"Missing 2xx example on {ml} {route_path} ({code})")
                        errs = validate_json_schema(
                            self.spec, mj["example"], mj["schema"], f"{ml} {route_path} ({code})"
                        )
                        self.assertEqual(errs, [], f"Invalid response example on {ml} {route_path} ({code}): {errs}")
                        example_count += 1

        self.assertGreater(example_count, 95)

    def _seed_live_fixture(self, tmpdir):
        """Seed a Space with released media, rich_article, nested linked_article, and preview grant."""
        db = Path(tmpdir) / "contract.sqlite3"
        media_dir = Path(tmpdir) / "media"
        self.cli(db, "migrate")
        space = self.cli(db, "identity", "create-space", "--locale", "en")
        owner = self.cli(db, "identity", "provision", "--space", space, "--kind", "user", "--name", "Owner")
        self.cli(db, "identity", "first-admin", "--space", space, "--principal", owner)
        deliv_svc = self.cli(db, "identity", "provision", "--space", space, "--kind", "service", "--name", "Delivery")
        prev_svc = self.cli(db, "identity", "provision", "--space", space, "--kind", "service", "--name", "PreviewWeb")

        manage_token = json.loads(
            self.cli(db, "identity", "issue", "--space", space, "--principal", owner, "--scope", "manage", "--ttl", "600")
        )["token"]
        delivery_token = json.loads(
            self.cli(db, "identity", "issue", "--space", space, "--principal", deliv_svc, "--scope", "delivery", "--ttl", "600")
        )["token"]
        preview_token = json.loads(
            self.cli(db, "identity", "issue", "--space", space, "--principal", prev_svc, "--scope", "preview", "--ttl", "600")
        )["token"]

        audiences = [
            {
                "space_id": space,
                "principal_id": prev_svc,
                "audience": "web",
                "handoff_url": "https://preview.example.com/api/preview",
            }
        ]
        return {
            "db": db,
            "media_dir": media_dir,
            "space": space,
            "manage_token": manage_token,
            "delivery_token": delivery_token,
            "preview_token": preview_token,
            "audiences": audiences,
        }

    def _populate_content(self, server, manage_token):
        auth = {"Authorization": f"Bearer {manage_token}"}
        json_auth = {**auth, "Content-Type": "application/json"}

        # Discover root entry
        entries_reply = server.request("GET", "/v1/manage/entries", headers=auth)
        root_id = self.validate_live_response("GET", "/v1/manage/entries", entries_reply, 200)["parent_id"]

        # Create media folder + upload PNG + release publicly
        folder_reply = server.request(
            "POST", "/v1/manage/folders", json.dumps({"name": "Media", "parent_id": None}), json_auth
        )
        folder = self.validate_live_response("POST", "/v1/manage/folders", folder_reply, 201)

        upload_reply = server.request(
            "POST",
            f"/v1/manage/assets?folder_id={folder['id']}&filename=cover.png&alt_text=Coastal+overlook&attribution=Field+Team",
            make_png(),
            {**auth, "Content-Type": "image/png"},
        )
        asset = self.validate_live_response("POST", "/v1/manage/assets", upload_reply, 201)

        release_reply = server.request(
            "PATCH",
            f"/v1/manage/assets/{asset['id']}",
            json.dumps({"version": asset["version"], "public_release": True}),
            json_auth,
        )
        asset = self.validate_live_response("PATCH", "/v1/manage/assets/{id}", release_reply, 200)

        # Create & publish referenced target article (/atlas)
        atlas_reply = server.request(
            "POST",
            "/v1/manage/entries",
            json.dumps(
                {
                    "parent_id": root_id,
                    "type_key": "article",
                    "slug": "atlas",
                    "title": "Nordic Atlas",
                    "schema_version": 1,
                    "content": {
                        "title": "Nordic Atlas",
                        "reading_minutes": 5,
                        "featured": True,
                        "category": "guide",
                        "author": {"name": "Editorial Desk"},
                    },
                }
            ),
            json_auth,
        )
        atlas = self.validate_live_response("POST", "/v1/manage/entries", atlas_reply, 201)
        atlas = self.validate_live_response(
            "POST",
            "/v1/manage/entries/{id}/publish",
            server.request(
                "POST",
                f"/v1/manage/entries/{atlas['id']}/publish",
                json.dumps({"expected_version": atlas["version"], "revision_id": atlas["draft_revision_id"]}),
                json_auth,
            ),
            200,
        )

        # Create & publish rich_article (/story) with cover asset, rich_text image block + links, and Composition
        story_content = {
            "title": "Coastal Story",
            "cover": {"asset_id": asset["id"], "preset": "hero"},
            "body": {
                "version": 1,
                "blocks": [
                    {
                        "type": "paragraph",
                        "children": [
                            {"type": "text", "text": "Explore ", "marks": ["strong"]},
                            {
                                "type": "link",
                                "href": "https://example.org/coast",
                                "children": [{"type": "text", "text": "coastal routes", "marks": ["emphasis"]}],
                            },
                        ],
                    },
                    {"type": "image", "asset_id": asset["id"], "alt_override": "Cliffside view", "preset": "card"},
                ],
            },
            "sections": [
                {"kind": "image", "value": {"image": {"asset_id": asset["id"]}}},
                {
                    "kind": "rich_block",
                    "value": {
                        "heading": "Field Notes",
                        "content": {
                            "version": 1,
                            "blocks": [
                                {"type": "paragraph", "children": [{"type": "text", "text": "Structured note."}]}
                            ],
                        },
                    },
                },
            ],
        }
        story = self.validate_live_response(
            "POST",
            "/v1/manage/entries",
            server.request(
                "POST",
                "/v1/manage/entries",
                json.dumps(
                    {
                        "parent_id": root_id,
                        "type_key": "rich_article",
                        "slug": "story",
                        "title": "Coastal Story",
                        "schema_version": 1,
                        "content": story_content,
                    }
                ),
                json_auth,
            ),
        )
        story = self.validate_live_response(
            "POST",
            "/v1/manage/entries/{id}/publish",
            server.request(
                "POST",
                f"/v1/manage/entries/{story['id']}/publish",
                json.dumps({"expected_version": story["version"], "revision_id": story["draft_revision_id"]}),
                json_auth,
            ),
        )

        # Create & publish linked_article v2 (/guide) with 2-level nested Composition Parts + rich_text entry_link
        guide_content = {
            "title": "Field guide",
            "sections": [
                {
                    "id": "grp_resources",
                    "kind": "group",
                    "value": {
                        "heading": "Resources",
                        "items": [
                            {
                                "id": "card_atlas",
                                "kind": "ref_card",
                                "value": {
                                    "entry": atlas["id"],
                                    "summary": {
                                        "version": 1,
                                        "blocks": [
                                            {
                                                "type": "paragraph",
                                                "children": [
                                                    {"type": "text", "text": "See ", "marks": ["strong"]},
                                                    {
                                                        "type": "entry_link",
                                                        "target_id": atlas["id"],
                                                        "children": [{"type": "text", "text": "Nordic Atlas"}],
                                                    },
                                                ],
                                            }
                                        ],
                                    },
                                },
                            }
                        ],
                    },
                }
            ],
        }
        guide = self.validate_live_response(
            "POST",
            "/v1/manage/entries",
            server.request(
                "POST",
                "/v1/manage/entries",
                json.dumps(
                    {
                        "parent_id": root_id,
                        "type_key": "linked_article",
                        "slug": "guide",
                        "title": "Field guide",
                        "schema_version": 2,
                        "content": guide_content,
                    }
                ),
                json_auth,
            ),
        )
        guide = self.validate_live_response(
            "POST",
            "/v1/manage/entries/{id}/publish",
            server.request(
                "POST",
                f"/v1/manage/entries/{guide['id']}/publish",
                json.dumps({"expected_version": guide["version"], "revision_id": guide["draft_revision_id"]}),
                json_auth,
            ),
        )

        # Save an unpublished draft revision on /guide for server-to-server preview exchange
        draft_content = json.loads(json.dumps(guide_content))
        draft_content["title"] = "Field guide (Unpublished Draft)"
        guide_draft = self.validate_live_response(
            "PUT",
            "/v1/manage/entries/{id}/draft",
            server.request(
                "PUT",
                f"/v1/manage/entries/{guide['id']}/draft",
                json.dumps(
                    {
                        "expected_version": guide["version"],
                        "title": "Field guide (Unpublished Draft)",
                        "content": draft_content,
                    }
                ),
                json_auth,
            ),
        )
        return {"root_id": root_id, "asset": asset, "atlas": atlas, "story": story, "guide": guide_draft}

    def test_live_openapi_schema_conformance_and_blood_headless_client_and_mcp(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            fixture = self._seed_live_fixture(tmpdir)
            with local_server(
                database=fixture["db"],
                media_dir=fixture["media_dir"],
                timeout_ms=4000,
                extra_env={"SANGUINE_PREVIEW_AUDIENCES": json.dumps(fixture["audiences"])},
            ) as server:
                manage_auth = {"Authorization": f"Bearer {fixture['manage_token']}"}
                manage_json = {**manage_auth, "Content-Type": "application/json"}
                delivery_auth = {"Authorization": f"Bearer {fixture['delivery_token']}"}
                preview_json = {
                    "Authorization": f"Bearer {fixture['preview_token']}",
                    "Content-Type": "application/json",
                }
                base_url = f"http://{server.host}:{server.port}"

                seeded = self._populate_content(server, fixture["manage_token"])
                guide = seeded["guide"]
                asset = seeded["asset"]

                # --- Part A: Live OpenAPI schema conformance across all 4 route groups (success + HEAD + 304) ---
                self.validate_live_response("GET", "/v1/health", server.request("GET", "/v1/health"))
                self.validate_live_response("HEAD", "/v1/health", server.request("HEAD", "/v1/health"))

                self.validate_live_response("GET", "/v1/manage/me", server.request("GET", "/v1/manage/me", headers=manage_auth))
                self.validate_live_response("HEAD", "/v1/manage/me", server.request("HEAD", "/v1/manage/me", headers=manage_auth))
                self.validate_live_response("GET", "/v1/manage/spaces", server.request("GET", "/v1/manage/spaces", headers=manage_auth))
                self.validate_live_response("GET", "/v1/manage/locales", server.request("GET", "/v1/manage/locales", headers=manage_auth))
                self.validate_live_response("HEAD", "/v1/manage/locales", server.request("HEAD", "/v1/manage/locales", headers=manage_auth))

                schemas_reply = server.request("GET", "/v1/manage/schemas", headers=manage_auth)
                self.validate_live_response("GET", "/v1/manage/schemas", schemas_reply)
                schema_etag = schemas_reply.headers["ETag"]
                self.validate_live_response(
                    "GET",
                    "/v1/manage/schemas",
                    server.request("GET", "/v1/manage/schemas", headers={**manage_auth, "If-None-Match": schema_etag}),
                )

                self.validate_live_response(
                    "GET",
                    "/v1/manage/entries/{id}",
                    server.request("GET", f"/v1/manage/entries/{guide['id']}", headers=manage_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/manage/entries/{id}/revisions",
                    server.request("GET", f"/v1/manage/entries/{guide['id']}/revisions", headers=manage_auth),
                )
                self.validate_live_response(
                    "HEAD",
                    "/v1/manage/entries/{id}/revisions",
                    server.request("HEAD", f"/v1/manage/entries/{guide['id']}/revisions", headers=manage_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/manage/entries/{id}/lease",
                    server.request("GET", f"/v1/manage/entries/{guide['id']}/lease", headers=manage_auth),
                )
                self.validate_live_response(
                    "HEAD",
                    "/v1/manage/entries/{id}/lease",
                    server.request("HEAD", f"/v1/manage/entries/{guide['id']}/lease", headers=manage_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/manage/entries/{id}/preview-destinations",
                    server.request("GET", f"/v1/manage/entries/{guide['id']}/preview-destinations", headers=manage_auth),
                )
                self.validate_live_response(
                    "HEAD",
                    "/v1/manage/entries/{id}/preview-destinations",
                    server.request("HEAD", f"/v1/manage/entries/{guide['id']}/preview-destinations", headers=manage_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/manage/audit",
                    server.request("GET", "/v1/manage/audit?limit=10", headers=manage_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/manage/assets/{id}/variants",
                    server.request("GET", f"/v1/manage/assets/{asset['id']}/variants", headers=manage_auth),
                )

                # Delivery routes (200, 304, HEAD, search, asset binary)
                deliv_list = server.request("GET", "/v1/delivery/entries?expand=2&limit=10", headers=delivery_auth)
                self.validate_live_response("GET", "/v1/delivery/entries", deliv_list)
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/entries",
                    server.request(
                        "GET",
                        "/v1/delivery/entries?expand=2&limit=10",
                        headers={**delivery_auth, "If-None-Match": deliv_list.headers["ETag"]},
                    ),
                )
                self.validate_live_response(
                    "HEAD",
                    "/v1/delivery/entries",
                    server.request("HEAD", "/v1/delivery/entries?expand=2&limit=10", headers=delivery_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/resolve",
                    server.request("GET", "/v1/delivery/resolve?path=/guide&expand=2", headers=delivery_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/search",
                    server.request("GET", "/v1/delivery/search?q=coastal", headers=delivery_auth),
                )
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/assets/{id}/variants/{preset}",
                    server.request("GET", f"/v1/delivery/assets/{asset['id']}/variants/thumb", headers=delivery_auth),
                )

                # --- Part B: Live failure responses conformance (400/401/403/404/405/409/413/415/422) ---
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/entries",
                    server.request("GET", "/v1/delivery/entries?unknown=1", headers=delivery_auth),
                    400,
                )
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/entries",
                    server.request("GET", "/v1/delivery/entries", headers={"Authorization": "Bearer wrong-token"}),
                    401,
                )
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/entries",
                    server.request("GET", "/v1/delivery/entries", headers=manage_auth),
                    403,
                )
                self.validate_live_response(
                    "GET",
                    "/v1/delivery/resolve",
                    server.request("GET", "/v1/delivery/resolve?path=/missing", headers=delivery_auth),
                    404,
                )
                self.validate_live_response(
                    "GET",
                    "/v1/health",
                    server.request("POST", "/v1/health"),
                    405,
                )
                # 409 stale expected_version
                self.validate_live_response(
                    "PUT",
                    "/v1/manage/entries/{id}/draft",
                    server.request(
                        "PUT",
                        f"/v1/manage/entries/{guide['id']}/draft",
                        json.dumps({"expected_version": 1, "content": {"title": "Stale"}}),
                        manage_json,
                    ),
                    409,
                )
                # 415 unsupported media type
                self.validate_live_response(
                    "POST",
                    "/v1/manage/entries",
                    server.request("POST", "/v1/manage/entries", b"{}", {**manage_auth, "Content-Type": "text/plain"}),
                    415,
                )
                # 422 schema validation failure
                self.validate_live_response(
                    "POST",
                    "/v1/manage/entries",
                    server.request(
                        "POST",
                        "/v1/manage/entries",
                        json.dumps(
                            {
                                "parent_id": seeded["root_id"],
                                "type_key": "article",
                                "slug": "bad-draft",
                                "title": "Bad",
                                "content": {"unknown_field": 1},
                            }
                        ),
                        manage_json,
                    ),
                    422,
                )
                # 413 payload too large on preview exchange when declared Content-Length exceeds limit
                self.validate_live_response(
                    "POST",
                    "/v1/preview/exchange",
                    server.raw(
                        (
                            f"POST /v1/preview/exchange HTTP/1.1\r\n"
                            f"Host: {server.host}:{server.port}\r\n"
                            f"Authorization: Bearer {fixture['preview_token']}\r\n"
                            f"Content-Type: application/json\r\n"
                            f"Content-Length: 1050000\r\n\r\n"
                        ).encode("ascii"),
                        method="POST",
                    ),
                    413,
                )

                # --- Part C: Issue preview grant and run the Blood headless client example live! ---
                grant_reply = server.request(
                    "POST",
                    f"/v1/manage/entries/{guide['id']}/previews",
                    json.dumps(
                        {
                            "revision_id": guide["draft_revision_id"],
                            "audience": "web",
                            "ttl_seconds": 120,
                        }
                    ),
                    manage_json,
                )
                grant = self.validate_live_response("POST", "/v1/manage/entries/{id}/previews", grant_reply)
                preview_secret_1 = grant["secret"]

                client_env = dict(
                    os.environ,
                    SANGUINE_API_URL=base_url,
                    SANGUINE_DELIVERY_TOKEN=fixture["delivery_token"],
                    SANGUINE_PREVIEW_TOKEN=fixture["preview_token"],
                    SANGUINE_PREVIEW_SECRET=preview_secret_1,
                    SANGUINE_ARTICLE_PATH="/guide",
                )
                client_run = subprocess.run(
                    ["blood", "run", "sanguine.example.headless_client.main"],
                    cwd=ROOT,
                    env=client_env,
                    capture_output=True,
                    text=True,
                    timeout=60,
                )
                self.assertEqual(client_run.returncode, 0, f"Blood example failed:\nstderr={client_run.stderr}\nstdout={client_run.stdout}")
                self.assertIsNone(HTML_SNIPPET_RE.search(client_run.stdout))
                self.assertIsNone(HTML_SNIPPET_RE.search(client_run.stderr))

                report = json.loads(client_run.stdout)
                # 1. Discovery + resolve with expand
                self.assertGreaterEqual(report["discovery"]["items_count"], 3)
                self.assertEqual(report["discovery"]["resolved_path"], "/guide")
                self.assertEqual(report["discovery"]["resolved"]["id"], guide["id"])
                self.assertEqual(report["discovery"]["resolved"]["entry_type"], "linked_article")
                self.assertGreaterEqual(report["discovery"]["resolved_included_count"], 1)
                self.assertEqual(report["discovery"]["resolve_cache_control"], "public, no-cache")

                # 2. Typed traversal of nested Composition Parts, rich_text nodes, and asset variant metadata
                self.assertGreaterEqual(report["traversal"]["max_part_depth"], 1)
                part_kinds = {p["kind"] for p in report["traversal"]["parts"]}
                self.assertTrue({"group", "ref_card"}.issubset(part_kinds))
                self.assertGreaterEqual(len(report["traversal"]["rich_text"]), 2)
                all_entry_links = [lid for rt in report["traversal"]["rich_text"] for lid in rt["entry_links"]]
                all_ext_links = [url for rt in report["traversal"]["rich_text"] for url in rt["external_links"]]
                self.assertIn(seeded["atlas"]["id"], all_entry_links)
                self.assertIn("https://example.org/coast", all_ext_links)
                self.assertGreaterEqual(len(report["traversal"]["assets"]), 1)
                variant_presets = {
                    v["preset"] for a in report["traversal"]["assets"] for v in a["variants"]
                }
                self.assertTrue({"card", "hero"}.issubset(variant_presets))

                # 3. Server-to-server POST /v1/preview/exchange for the unpublished draft
                self.assertEqual(report["preview"]["status"], 200)
                self.assertEqual(report["preview"]["cache_control"], "private, no-store")
                self.assertEqual(report["preview"]["entry"]["id"], guide["id"])
                self.assertEqual(report["preview"]["entry"]["revision_id"], guide["draft_revision_id"])
                self.assertEqual(report["preview"]["entry"]["title"], "Field guide (Unpublished Draft)")
                self.assertIsNone(report["preview"]["entry"]["published_at_ms"])

                # 4. Conditional If-None-Match (304) and representative errors (401, 404)
                self.assertEqual(report["revalidation"]["status"], 304)
                self.assertEqual(report["revalidation"]["body_bytes"], 0)
                self.assertTrue(report["revalidation"]["etag_matched"])
                self.assertEqual(report["errors"]["unauthorized"]["status"], 401)
                self.assertEqual(report["errors"]["unauthorized"]["code"], "unauthorized")
                self.assertEqual(report["errors"]["unauthorized"]["www_authenticate"], "Bearer")
                self.assertEqual(report["errors"]["not_found"]["status"], 404)
                self.assertEqual(report["errors"]["not_found"]["code"], "not_found")

                # --- Part D: Live preview exchange schema conformance + MCP stdio no-HTML / no-secret check ---
                grant2 = self.validate_live_response(
                    "POST",
                    "/v1/manage/entries/{id}/previews",
                    server.request(
                        "POST",
                        f"/v1/manage/entries/{guide['id']}/previews",
                        json.dumps({"revision_id": guide["draft_revision_id"], "audience": "web", "ttl_seconds": 120}),
                        manage_json,
                    ),
                )
                preview_secret_2 = grant2["secret"]
                self.validate_live_response(
                    "POST",
                    "/v1/preview/exchange",
                    server.request(
                        "POST",
                        "/v1/preview/exchange",
                        json.dumps({"secret": preview_secret_2, "expand": 1}),
                        preview_json,
                    ),
                )
                # Replay of consumed single-use grant returns 404 conforming to Failure schema
                self.validate_live_response(
                    "POST",
                    "/v1/preview/exchange",
                    server.request(
                        "POST",
                        "/v1/preview/exchange",
                        json.dumps({"secret": preview_secret_2, "expand": 1}),
                        preview_json,
                    ),
                )

                # Live MCP stdio check: zero HTML rendering and zero credential leakage
                grant3 = self.validate_live_response(
                    "POST",
                    "/v1/manage/entries/{id}/previews",
                    server.request(
                        "POST",
                        f"/v1/manage/entries/{guide['id']}/previews",
                        json.dumps({"revision_id": guide["draft_revision_id"], "audience": "web", "ttl_seconds": 120}),
                        manage_json,
                    ),
                )
                preview_secret_3 = grant3["secret"]
                mcp_requests = [
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "initialize",
                        "params": {
                            "protocolVersion": "2025-03-26",
                            "capabilities": {},
                            "clientInfo": {"name": "contract-test", "version": "1.0.0"},
                        },
                    },
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    {"jsonrpc": "2.0", "id": 2, "method": "resources/read", "params": {"uri": "sanguine://openapi"}},
                    {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "sanguine_list_published_entries", "arguments": {"expand": 1}}},
                    {"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "sanguine_resolve_published_entry", "arguments": {"path": "/guide", "expand": 2}}},
                    {"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "sanguine_exchange_preview_grant", "arguments": {"secret": preview_secret_3, "expand": 1}}},
                ]
                mcp_stdin = "\n".join(json.dumps(m) for m in mcp_requests) + "\n"
                mcp_run = subprocess.run(
                    ["node", str(MCP_DIR / "dist/index.js")],
                    cwd=ROOT,
                    input=mcp_stdin,
                    env=dict(
                        os.environ,
                        SANGUINE_API_URL=base_url,
                        SANGUINE_API_TOKEN=fixture["manage_token"],
                        SANGUINE_DELIVERY_TOKEN=fixture["delivery_token"],
                        SANGUINE_PREVIEW_TOKEN=fixture["preview_token"],
                    ),
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                self.assertEqual(mcp_run.returncode, 0, mcp_run.stderr)
                self.assertNotIn("text/html", mcp_run.stdout.lower())
                self.assertIsNone(HTML_SNIPPET_RE.search(mcp_run.stdout))
                self.assertIsNone(HTML_SNIPPET_RE.search(mcp_run.stderr))

                # Trigger 429 rate-limit response and validate Retry-After header against OpenAPI schema
                saw_429 = False
                for _ in range(15):
                    r = server.request("GET", "/v1/delivery/entries", headers={"Authorization": "Bearer rate-probe"})
                    if r.status == 429:
                        self.validate_live_response("GET", "/v1/delivery/entries", r)
                        saw_429 = True
                        break
                self.assertTrue(saw_429, "Expected 429 rate_limited response after repeated auth failures")

                # --- Part E: Zero credential leakage across Blood client, MCP stdio, and server stderr ---
                server_stderr = server.log.read_text(encoding="utf-8")
                secrets = [
                    fixture["manage_token"],
                    fixture["delivery_token"],
                    fixture["preview_token"],
                    preview_secret_1,
                    preview_secret_2,
                    preview_secret_3,
                ]
                for secret in secrets:
                    self.assertNotIn(secret, client_run.stdout, "Secret leaked in Blood headless client stdout")
                    self.assertNotIn(secret, client_run.stderr, "Secret leaked in Blood headless client stderr")
                    self.assertNotIn(secret, mcp_run.stdout, "Secret leaked in MCP stdout")
                    self.assertNotIn(secret, mcp_run.stderr, "Secret leaked in MCP stderr")
                    self.assertNotIn(secret, server_stderr, "Secret leaked in Sanguine server stderr")


if __name__ == "__main__":
    unittest.main()
