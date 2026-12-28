"""Live loopback integration tests for bounded on-demand image variants."""

from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
from urllib.parse import urlencode
import zlib

from local_http import BINARY, local_server


def png_chunk(kind: bytes, data: bytes) -> bytes:
    body = kind + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def build_exif_tiff(orientation: int, extra_secret: bytes = b"") -> bytes:
    """Build a minimal little-endian TIFF IFD0 block with Orientation tag 0x0112."""
    header = b"II" + struct.pack("<HI", 42, 8)
    entry = struct.pack("<HHIHH", 0x0112, 3, 1, orientation, 0)
    return header + struct.pack("<H", 1) + entry + struct.pack("<I", 0) + extra_secret


def make_quadrant_png(width: int, height: int, *, orientation: int | None = None,
                      secret: bytes = b"", include_icc: bool = False) -> bytes:
    """Build a real 8-bit RGB PNG with 4 colored quadrants (TL=red, TR=green, BL=blue, BR=yellow)."""
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    chunks = [png_chunk(b"IHDR", ihdr)]
    if orientation is not None:
        chunks.append(png_chunk(b"eXIf", build_exif_tiff(orientation, secret)))
    if secret:
        chunks.append(png_chunk(b"tEXt", b"Comment\x00" + secret))
        xmp = b"XML:com.adobe.xmp\x00\x00\x00\x00\x00<x:xmpmeta>" + secret + b"</x:xmpmeta>"
        chunks.append(png_chunk(b"iTXt", xmp))
    if include_icc:
        icc = b"FakeICC\x00\x00" + zlib.compress(b"SECRET_ICC_PROFILE_DATA" + secret)
        chunks.append(png_chunk(b"iCCP", icc))

    half_w = width // 2
    half_h = height // 2
    top_row = b"\x00" + (b"\xf0\x14\x14" * half_w) + (b"\x14\xdc\x14" * (width - half_w))
    bot_row = b"\x00" + (b"\x14\x28\xf0" * half_w) + (b"\xf0\xdc\x14" * (width - half_w))
    raw = (top_row * half_h) + (bot_row * (height - half_h))
    chunks.append(png_chunk(b"IDAT", zlib.compress(raw)))
    chunks.append(png_chunk(b"IEND", b""))
    return b"\x89PNG\r\n\x1a\n" + b"".join(chunks)


def make_split_lr_png(width: int, height: int, *, orientation: int | None = None, secret: bytes = b"") -> bytes:
    """Build a real 8-bit RGB PNG with left half RED and right half BLUE."""
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    chunks = [png_chunk(b"IHDR", ihdr)]
    if orientation is not None:
        chunks.append(png_chunk(b"eXIf", build_exif_tiff(orientation, secret)))
    half_w = width // 2
    row = b"\x00" + (b"\xf0\x14\x14" * half_w) + (b"\x14\x28\xf0" * (width - half_w))
    chunks.append(png_chunk(b"IDAT", zlib.compress(row * height)))
    chunks.append(png_chunk(b"IEND", b""))
    return b"\x89PNG\r\n\x1a\n" + b"".join(chunks)


def make_bomb_png(width: int, height: int) -> bytes:
    """Tiny PNG claiming huge dimensions in IHDR (decompression bomb fixture)."""
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\x00\x00\x00")
    return b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", idat) + png_chunk(b"IEND", b"")


def inject_jpeg_metadata(jpeg_bytes: bytes, *, orientation: int = 1, secret: bytes = b"GPS_SECRET_LAT47_LON8") -> bytes:
    """Insert APP1 EXIF, APP1 XMP, APP2 ICC_PROFILE, APP13 IPTC, and COM markers after SOI."""
    assert jpeg_bytes[:2] == b"\xff\xd8"

    def seg(marker: int, payload: bytes) -> bytes:
        return bytes([0xFF, marker]) + struct.pack(">H", len(payload) + 2) + payload

    exif = b"Exif\x00\x00" + build_exif_tiff(orientation, secret)
    xmp = b"http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta>" + secret + b"</x:xmpmeta>"
    icc = b"ICC_PROFILE\x00\x01\x01" + b"SECRET_ICC_" + secret
    iptc = b"Photoshop 3.0\x008BIM\x04\x04\x00\x00" + b"SECRET_IPTC_" + secret
    com = b"SECRET_COM_" + secret
    injected = seg(0xE1, exif) + seg(0xE1, xmp) + seg(0xE2, icc) + seg(0xED, iptc) + seg(0xFE, com)
    return jpeg_bytes[:2] + injected + jpeg_bytes[2:]


def parse_png(data: bytes):
    """Parse PNG chunks and decode non-interlaced 8-bit RGB/RGBA pixels."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "Not a PNG"
    pos = 8
    chunks = []
    idat = bytearray()
    width = height = bit_depth = color_type = 0
    while pos + 12 <= len(data):
        length = struct.unpack(">I", data[pos:pos + 4])[0]
        kind = data[pos + 4:pos + 8]
        payload = data[pos + 8:pos + 8 + length]
        chunks.append(kind)
        if kind == b"IHDR":
            width, height, bit_depth, color_type, _, _, _ = struct.unpack(">IIBBBBB", payload)
        elif kind == b"IDAT":
            idat.extend(payload)
        elif kind == b"IEND":
            break
        pos += 12 + length

    assert bit_depth == 8 and color_type in (2, 6), f"Unsupported PNG mode {bit_depth}/{color_type}"
    bpp = 3 if color_type == 2 else 4
    stride = width * bpp
    raw = zlib.decompress(bytes(idat))
    pixels = bytearray(height * stride)

    def paeth(a, b, c):
        p = a + b - c
        pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
        if pa <= pb and pa <= pc:
            return a
        return b if pb <= pc else c

    src = 0
    for y in range(height):
        filt = raw[src]
        src += 1
        row_off = y * stride
        for i in range(stride):
            x_val = raw[src + i]
            a = pixels[row_off + i - bpp] if i >= bpp else 0
            b = pixels[row_off - stride + i] if y > 0 else 0
            c = pixels[row_off - stride + i - bpp] if (y > 0 and i >= bpp) else 0
            if filt == 0:
                val = x_val
            elif filt == 1:
                val = (x_val + a) & 0xFF
            elif filt == 2:
                val = (x_val + b) & 0xFF
            elif filt == 3:
                val = (x_val + ((a + b) // 2)) & 0xFF
            elif filt == 4:
                val = (x_val + paeth(a, b, c)) & 0xFF
            else:
                raise AssertionError(f"Unknown PNG filter {filt}")
            pixels[row_off + i] = val
        src += stride

    def pixel(x, y):
        off = y * stride + x * bpp
        return (pixels[off], pixels[off + 1], pixels[off + 2])

    return width, height, chunks, pixel


def parse_jpeg_markers_and_dims(data: bytes):
    """Return (width, height, marker_list) for a JPEG stream."""
    assert data[:2] == b"\xff\xd8", "Not a JPEG"
    pos = 2
    markers = []
    width = height = 0
    while pos < len(data):
        if data[pos] != 0xFF:
            break
        while pos < len(data) and data[pos] == 0xFF:
            pos += 1
        if pos >= len(data):
            break
        mark = data[pos]
        pos += 1
        markers.append(mark)
        if mark in (0xD9, 0xDA):
            break
        if mark in (0x01, 0xD8) or 0xD0 <= mark <= 0xD7:
            continue
        seg_len = struct.unpack(">H", data[pos:pos + 2])[0]
        if mark in (0xC0, 0xC1, 0xC2):
            height, width = struct.unpack(">HH", data[pos + 3:pos + 7])
        pos += seg_len
    return width, height, markers


def parse_webp_chunks_and_dims(data: bytes):
    """Return (width, height, chunk_fourccs) for a WebP container."""
    assert data[:4] == b"RIFF" and data[8:12] == b"WEBP", "Not a WebP"
    pos = 12
    chunks = []
    width = height = 0
    while pos + 8 <= len(data):
        fourcc = data[pos:pos + 4]
        size = struct.unpack("<I", data[pos + 4:pos + 8])[0]
        payload = data[pos + 8:pos + 8 + size]
        chunks.append(fourcc)
        if fourcc == b"VP8 " and len(payload) >= 10:
            width = struct.unpack("<H", payload[6:8])[0] & 0x3FFF
            height = struct.unpack("<H", payload[8:10])[0] & 0x3FFF
        elif fourcc == b"VP8L" and len(payload) >= 5:
            bits = struct.unpack("<I", payload[1:5])[0]
            width = (bits & 0x3FFF) + 1
            height = ((bits >> 14) & 0x3FFF) + 1
        elif fourcc == b"VP8X" and len(payload) >= 10:
            width = int.from_bytes(payload[4:7], "little") + 1
            height = int.from_bytes(payload[7:10], "little") + 1
        pos += 8 + size + (size & 1)
    return width, height, chunks


def decode_webp_pixels(data: bytes, workdir: Path):
    """Decode WebP bytes to PNG via dwebp and return (width, height, pixel_fn)."""
    src = workdir / "tmp_dec.webp"
    dst = workdir / "tmp_dec.png"
    src.write_bytes(data)
    subprocess.run(["dwebp", str(src), "-o", str(dst)], check=True, capture_output=True)
    w, h, _, px = parse_png(dst.read_bytes())
    return w, h, px


def png_to_jpeg(png_bytes: bytes, workdir: Path) -> bytes:
    """Convert PNG bytes to a real baseline JPEG via macOS sips."""
    src = workdir / "src_conv.png"
    dst = workdir / "dst_conv.jpg"
    src.write_bytes(png_bytes)
    subprocess.run(["sips", "-s", "format", "jpeg", str(src), "--out", str(dst)],
                   check=True, capture_output=True)
    return dst.read_bytes()


class VariantsIntegration(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / "variants.sqlite3"
        self.media_dir = self.root / "media-store"
        self.cli("migrate")

        self.space = self.cli("identity", "create-space", "--locale", "en")
        self.other_space = self.cli("identity", "create-space", "--locale", "en")
        self.owner = self.cli("identity", "provision", "--space", self.space, "--kind", "user", "--name", "Owner")
        self.viewer = self.cli("identity", "provision", "--space", self.space, "--kind", "user", "--name", "Viewer")
        self.outsider = self.cli("identity", "provision", "--space", self.other_space, "--kind", "user", "--name", "Outsider")
        self.cli("identity", "first-admin", "--space", self.space, "--principal", self.owner)
        self.cli("identity", "first-admin", "--space", self.other_space, "--principal", self.outsider)

        self.tokens = {
            "owner": self.issue(self.space, self.owner, "manage"),
            "viewer": self.issue(self.space, self.viewer, "manage"),
            "identity_only": self.issue(self.space, self.owner, "identity"),
            "outsider": self.issue(self.other_space, self.outsider, "manage"),
        }
        ctx = local_server(database=self.db, media_dir=self.media_dir,
                           upload_limit=10 * 1024 * 1024, timeout_ms=5000)
        self.server = ctx.__enter__()
        self.addCleanup(ctx.__exit__, None, None, None)

        self.folder_id = self.json_req("POST", "/v1/manage/folders", {"name": "Photos"}).json()["id"]

    def cli(self, *args):
        env = dict(os.environ, SANGUINE_DB_PATH=str(self.db), SANGUINE_MEDIA_DIR=str(self.media_dir))
        res = subprocess.run([BINARY, *args], cwd=self.root, env=env, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, res.stderr)
        return res.stdout.strip()

    def issue(self, space, principal, scope="manage"):
        raw = self.cli("identity", "issue", "--space", space, "--principal", principal,
                       "--scope", scope, "--ttl", "300")
        return json.loads(raw)["token"]

    def auth(self, who="owner", extra=None):
        headers = {}
        if who is not None:
            headers["Authorization"] = f"Bearer {self.tokens[who]}"
        if extra:
            headers.update(extra)
        return headers

    def json_req(self, method, path, data=None, who="owner"):
        headers = self.auth(who, {"Content-Type": "application/json"} if data is not None else None)
        body = json.dumps(data).encode("utf-8") if data is not None else None
        return self.server.request(method, path, body, headers)

    def upload(self, filename, content_type, data, who="owner", folder_id=None):
        qs = urlencode({"folder_id": folder_id or self.folder_id, "filename": filename})
        return self.server.request("POST", f"/v1/manage/assets?{qs}", data,
                                   self.auth(who, {"Content-Type": content_type}))

    def variant_files(self):
        vdir = self.media_dir / "variants"
        if not vdir.exists():
            return []
        return sorted(p.relative_to(vdir).as_posix() for p in vdir.rglob("*") if p.is_file())

    def tmp_files(self):
        tdir = self.media_dir / ".tmp"
        return sorted(p.name for p in tdir.iterdir()) if tdir.exists() else []

    def test_dimensions_focal_crops_and_validation(self):
        # 1. Large 1600x800 PNG verifies exact preset dimensions for crop, cover, contain
        large_png = make_quadrant_png(1600, 800)
        up_large = self.upload("large.png", "image/png", large_png)
        self.assertEqual(up_large.status, 201, up_large.body)
        large = up_large.json()
        self.assertEqual(large["focal_x"], 0.5)
        self.assertEqual(large["focal_y"], 0.5)

        meta_before = self.json_req("GET", f"/v1/manage/assets/{large['id']}/variants")
        self.assertEqual(meta_before.status, 200, meta_before.body)
        info = meta_before.json()
        self.assertEqual((info["source_width"], info["source_height"]), (1600, 800))
        by_preset = {v["preset"]: v for v in info["variants"]}
        self.assertEqual((by_preset["thumb"]["width"], by_preset["thumb"]["height"]), (160, 160))
        self.assertEqual((by_preset["card"]["width"], by_preset["card"]["height"]), (640, 360))
        self.assertEqual((by_preset["hero"]["width"], by_preset["hero"]["height"]), (1280, 640))
        self.assertIsNone(by_preset["thumb"]["byte_size"])
        self.assertFalse(by_preset["thumb"]["cached"])

        # Fetch all 3 presets and verify exact binary formats, headers, and pixel dimensions
        r_thumb = self.server.request("GET", f"/v1/manage/assets/{large['id']}/variants/thumb", headers=self.auth())
        self.assertEqual(r_thumb.status, 200)
        self.assertEqual(r_thumb.headers["Content-Type"], "image/webp")
        self.assertEqual(r_thumb.headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(r_thumb.headers["Cache-Control"], "private, no-store")
        tw, th, _ = parse_webp_chunks_and_dims(r_thumb.body)
        self.assertEqual((tw, th), (160, 160))

        r_card = self.server.request("GET", f"/v1/manage/assets/{large['id']}/variants/card", headers=self.auth())
        self.assertEqual(r_card.status, 200)
        self.assertEqual(r_card.headers["Content-Type"], "image/jpeg")
        cw, ch, _ = parse_jpeg_markers_and_dims(r_card.body)
        self.assertEqual((cw, ch), (640, 360))

        r_hero = self.server.request("GET", f"/v1/manage/assets/{large['id']}/variants/hero", headers=self.auth())
        self.assertEqual(r_hero.status, 200)
        self.assertEqual(r_hero.headers["Content-Type"], "image/png")
        hw, hh, _, _ = parse_png(r_hero.body)
        self.assertEqual((hw, hh), (1280, 640))

        # Metadata now reflects exact cached byte_size for all 3 presets
        meta_after = self.json_req("GET", f"/v1/manage/assets/{large['id']}/variants").json()
        by_preset_after = {v["preset"]: v for v in meta_after["variants"]}
        self.assertEqual(by_preset_after["thumb"]["byte_size"], len(r_thumb.body))
        self.assertEqual(by_preset_after["card"]["byte_size"], len(r_card.body))
        self.assertEqual(by_preset_after["hero"]["byte_size"], len(r_hero.body))
        self.assertTrue(all(v["cached"] for v in meta_after["variants"]))

        # 2. 400x200 4-quadrant PNG verifies exact focal-point crop regions & cache invalidation
        quad_id = self.upload("quad.png", "image/png", make_quadrant_png(400, 200)).json()["id"]

        # Patch focal point to top-left (0.0, 0.0) -> RED quadrant
        p1 = self.json_req("PATCH", f"/v1/manage/assets/{quad_id}",
                           {"version": 1, "focal_x": 0.0, "focal_y": 0.0})
        self.assertEqual(p1.status, 200, p1.body)
        self.assertEqual(p1.json()["version"], 2)
        tl_webp = self.server.request("GET", f"/v1/manage/assets/{quad_id}/variants/thumb", headers=self.auth()).body
        w, h, px_tl = decode_webp_pixels(tl_webp, self.root)
        self.assertEqual((w, h), (160, 160))
        r, g, b = px_tl(80, 80)
        self.assertGreater(r, 200, f"Expected red at top-left focal crop, got {(r, g, b)}")
        self.assertLess(g, 60)
        self.assertLess(b, 60)

        # Patch focal point to bottom-right (1.0, 1.0) -> YELLOW quadrant (new version = new cache file)
        p2 = self.json_req("PATCH", f"/v1/manage/assets/{quad_id}",
                           {"version": 2, "focal_x": 1.0, "focal_y": 1.0})
        self.assertEqual(p2.status, 200, p2.body)
        self.assertEqual(p2.json()["version"], 3)
        br_webp = self.server.request("GET", f"/v1/manage/assets/{quad_id}/variants/thumb", headers=self.auth()).body
        self.assertNotEqual(tl_webp, br_webp)
        w, h, px_br = decode_webp_pixels(br_webp, self.root)
        self.assertEqual((w, h), (160, 160))
        r, g, b = px_br(80, 80)
        self.assertGreater(r, 200, f"Expected yellow at bottom-right focal crop, got {(r, g, b)}")
        self.assertGreater(g, 180)
        self.assertLess(b, 60)

        # Stale version rejected with 409; invalid focal coordinates rejected with 400
        self.assertEqual(self.json_req("PATCH", f"/v1/manage/assets/{quad_id}",
                                       {"version": 2, "focal_x": 0.5}).status, 409)
        for bad_payload in [
            b'{"version":3,"focal_x":-0.01}',
            b'{"version":3,"focal_x":1.01}',
            b'{"version":3,"focal_y":-0.5}',
            b'{"version":3,"focal_y":2.0}',
            b'{"version":3,"focal_x":NaN}',
            b'{"version":3,"focal_x":Infinity}',
            b'{"version":3,"focal_x":-Infinity}',
            b'{"version":3,"focal_x":1e309}',
            b'{"version":3,"focal_x":"0.5"}',
            b'{"version":3,"focal_x":null}',
        ]:
            res = self.server.request("PATCH", f"/v1/manage/assets/{quad_id}", bad_payload,
                                      self.auth("owner", {"Content-Type": "application/json"}))
            self.assertEqual(res.status, 400, f"{bad_payload!r} -> {res.status} {res.body}")

    def test_exif_orientation_and_complete_metadata_removal(self):
        # 1. Real JPEG 240x120 (left=RED, right=BLUE) with EXIF Orientation=6 (90 deg CW)
        #    plus GPS, XMP, ICC_PROFILE, IPTC, and COM markers.
        base_jpg = png_to_jpeg(make_split_lr_png(240, 120), self.root)
        secret = b"GPS_SECRET_47.3769_8.5417"
        dirty_jpg = inject_jpeg_metadata(base_jpg, orientation=6, secret=secret)

        jpg_id = self.upload("rotated.jpg", "image/jpeg", dirty_jpg).json()["id"]

        # Metadata endpoint resolves oriented dimensions (120x240, swapped from 240x120!)
        meta = self.json_req("GET", f"/v1/manage/assets/{jpg_id}/variants").json()
        self.assertEqual((meta["source_width"], meta["source_height"]), (120, 240))
        by_preset = {v["preset"]: v for v in meta["variants"]}
        self.assertEqual((by_preset["hero"]["width"], by_preset["hero"]["height"]), (120, 240))

        # Hero PNG must be rotated 90 deg CW: 120x240, TOP half RED, BOTTOM half BLUE, zero metadata chunks!
        hero_png = self.server.request("GET", f"/v1/manage/assets/{jpg_id}/variants/hero", headers=self.auth()).body
        hw, hh, png_chunks, px = parse_png(hero_png)
        self.assertEqual((hw, hh), (120, 240))
        top_rgb = px(60, 20)
        bot_rgb = px(60, 220)
        self.assertGreater(top_rgb[0], 190, f"Expected RED at top after 90CW EXIF rotation, got {top_rgb}")
        self.assertLess(top_rgb[2], 70)
        self.assertGreater(bot_rgb[2], 190, f"Expected BLUE at bottom after 90CW EXIF rotation, got {bot_rgb}")
        self.assertLess(bot_rgb[0], 70)
        for forbidden in (b"eXIf", b"iCCP", b"tEXt", b"iTXt", b"zTXt"):
            self.assertNotIn(forbidden, png_chunks)
        for marker in (secret, b"Exif", b"xmpmeta", b"ICC_PROFILE", b"Photoshop", b"SECRET_"):
            self.assertNotIn(marker, hero_png)

        # Card JPEG must contain ZERO APP1/APP2/APP13/COM markers and ZERO secret bytes
        card_jpg = self.server.request("GET", f"/v1/manage/assets/{jpg_id}/variants/card", headers=self.auth()).body
        _, _, jpg_markers = parse_jpeg_markers_and_dims(card_jpg)
        for forbidden_m in (0xE1, 0xE2, 0xED, 0xFE):
            self.assertNotIn(forbidden_m, jpg_markers)
        for marker in (secret, b"Exif", b"xmpmeta", b"ICC_PROFILE", b"Photoshop", b"SECRET_"):
            self.assertNotIn(marker, card_jpg)

        # Thumb WebP must contain ZERO EXIF/XMP/ICCP chunks and ZERO secret bytes
        thumb_webp = self.server.request("GET", f"/v1/manage/assets/{jpg_id}/variants/thumb", headers=self.auth()).body
        _, _, webp_chunks = parse_webp_chunks_and_dims(thumb_webp)
        for forbidden_c in (b"EXIF", b"XMP ", b"ICCP"):
            self.assertNotIn(forbidden_c, webp_chunks)
        for marker in (secret, b"Exif", b"xmpmeta", b"ICC_PROFILE", b"Photoshop", b"SECRET_"):
            self.assertNotIn(marker, thumb_webp)

        # 2. PNG with eXIf Orientation=8 (270 deg CW -> left becomes bottom, right becomes top) + iCCP + tEXt + iTXt
        dirty_png = make_split_lr_png(200, 100, orientation=8, secret=b"PNG_GPS_PRIVATE")
        png_id = self.upload("rot8.png", "image/png", dirty_png).json()["id"]
        rot8_hero = self.server.request("GET", f"/v1/manage/assets/{png_id}/variants/hero", headers=self.auth()).body
        w8, h8, chunks8, px8 = parse_png(rot8_hero)
        self.assertEqual((w8, h8), (100, 200))
        self.assertGreater(px8(50, 20)[2], 190, "Orientation 8 puts right (BLUE) on top")
        self.assertGreater(px8(50, 180)[0], 190, "Orientation 8 puts left (RED) on bottom")
        self.assertNotIn(b"eXIf", chunks8)
        self.assertNotIn(b"PNG_GPS_PRIVATE", rot8_hero)

    def test_pdf_unknown_preset_bomb_concurrency_and_auth(self):
        # 1. PDF rejected cleanly with 400 on metadata and variant endpoints; unknown preset returns 404
        pdf_bytes = b"%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF\n"
        pdf_id = self.upload("doc.pdf", "application/pdf", pdf_bytes).json()["id"]
        self.assertEqual(self.json_req("GET", f"/v1/manage/assets/{pdf_id}/variants").status, 400)
        self.assertEqual(self.server.request("GET", f"/v1/manage/assets/{pdf_id}/variants/thumb",
                                             headers=self.auth()).status, 400)
        self.assertEqual(self.json_req("PATCH", f"/v1/manage/assets/{pdf_id}",
                                       {"version": 1, "focal_x": 0.4}).status, 400)

        img_id = self.upload("sample.png", "image/png", make_quadrant_png(800, 600)).json()["id"]
        self.assertEqual(self.server.request("GET", f"/v1/manage/assets/{img_id}/variants/unknown",
                                             headers=self.auth()).status, 404)

        # 2. Decompression bomb (6000x6000 = 36MP > 32MP) and oversized dimension (9000x100 > 8192) -> 422
        wide_id = self.upload("wide.png", "image/png", make_bomb_png(9000, 100)).json()["id"]
        bomb_id = self.upload("bomb.png", "image/png", make_bomb_png(6000, 6000)).json()["id"]
        for bad_id in (wide_id, bomb_id):
            r_meta = self.json_req("GET", f"/v1/manage/assets/{bad_id}/variants")
            self.assertEqual(r_meta.status, 422, r_meta.body)
            r_bytes = self.server.request("GET", f"/v1/manage/assets/{bad_id}/variants/thumb", headers=self.auth())
            self.assertEqual(r_bytes.status, 422, r_bytes.body)
        self.assertEqual(self.variant_files(), [])
        self.assertEqual(self.tmp_files(), [])

        # 3. 8 concurrent requests for the same uncached variant coalesce to ONE cached artifact
        def fetch_card(_i):
            return self.server.request("GET", f"/v1/manage/assets/{img_id}/variants/card", headers=self.auth())

        with ThreadPoolExecutor(max_workers=8) as pool:
            replies = list(pool.map(fetch_card, range(8)))

        for rep in replies:
            self.assertEqual(rep.status, 200)
            self.assertEqual(rep.headers["Content-Type"], "image/jpeg")
            self.assertEqual(rep.body, replies[0].body)
        cached = self.variant_files()
        self.assertEqual(len(cached), 1, f"Expected exactly 1 cached artifact, got {cached}")
        self.assertEqual(self.tmp_files(), [])

        # 4. Authorization: unauthenticated -> 401, identity scope -> 403, unauthorized/cross-Space/missing -> identical 404 + zero bytes
        unauth = self.server.request("GET", f"/v1/manage/assets/{img_id}/variants/card")
        self.assertEqual(unauth.status, 401)
        self.assertNotIn(b"\xff\xd8", unauth.body)

        wrong_scope = self.server.request("GET", f"/v1/manage/assets/{img_id}/variants/card",
                                          headers=self.auth("identity_only"))
        self.assertEqual(wrong_scope.status, 403)
        self.assertNotIn(b"\xff\xd8", wrong_scope.body)

        for suffix in ("/variants", "/variants/card"):
            unauth_viewer = self.server.request("GET", f"/v1/manage/assets/{img_id}{suffix}", headers=self.auth("viewer"))
            cross_space = self.server.request("GET", f"/v1/manage/assets/{img_id}{suffix}", headers=self.auth("outsider"))
            missing = self.server.request("GET", f"/v1/manage/assets/nonexistent-id{suffix}", headers=self.auth("viewer"))
            pdf_unauth = self.server.request("GET", f"/v1/manage/assets/{pdf_id}{suffix}", headers=self.auth("viewer"))
            for r in (unauth_viewer, cross_space, missing, pdf_unauth):
                self.assertEqual(r.status, 404, f"{suffix}: {r.status} {r.body}")
                self.assertNotIn(b"\xff\xd8", r.body)
                self.assertNotIn(b"WEBP", r.body)
            self.assertEqual(unauth_viewer.body, missing.body)
            self.assertEqual(cross_space.body, missing.body)
            self.assertEqual(pdf_unauth.body, missing.body)


if __name__ == "__main__":
    unittest.main()
