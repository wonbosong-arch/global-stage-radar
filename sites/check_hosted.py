"""Verify the snapshot uploader against the isolated private test Site."""
from datetime import datetime, timezone
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from time import time
from urllib.parse import urlsplit

import requests

from upload import upload


def fixture(directory, epoch, revision, close):
    directory.mkdir()
    as_of = datetime.fromtimestamp(epoch, timezone.utc).isoformat()
    asset = "operating/US:SYNTHETIC"
    day = as_of[:10]
    chart = [[day, close, close, close, close, 100, None, None]]
    catalog = {"source_commit": revision, "as_of": as_of, "coverage": {"operating": 1},
               "rows": [{"id": asset, "symbol": "SYNTHETIC", "scope": "operating", "close": close}]}
    payloads = {"catalog.json.gz": catalog,
                f"bars-{sha256(asset.encode()).hexdigest()[:2]}.json.gz": {asset: {"daily": chart, "weekly": chart}}}
    entries = []
    for name, payload in payloads.items():
        body = gzip.compress(json.dumps(payload).encode(), mtime=0)
        (directory / name).write_bytes(body)
        entries.append({"name": name, "size": len(body), "sha256": sha256(body).hexdigest()})
    manifest = {"version": 1, "id": f"{epoch}-{revision}", "source_commit": revision,
                "as_of": as_of, "coverage": catalog["coverage"], "files": entries}
    (directory / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return manifest


def verify(credentials):
    origin = credentials.get("RADAR_SITE_URL", "").rstrip("/")
    parsed = urlsplit(origin)
    if (parsed.scheme != "https" or parsed.netloc != parsed.hostname or parsed.path
            or parsed.query or parsed.fragment or not re.fullmatch(
                r"global-stage-radar-refresh-verification\.[a-z0-9-]+\.chatgpt(?:-team)?\.site", parsed.hostname or "")):
        raise ValueError("Use the exact origin of the isolated refresh verification Site")
    token = credentials.get("RADAR_SITE_SERVICE_TOKEN")
    secret = credentials.get("RADAR_INGEST_SECRET")
    revision = credentials.get("GITHUB_SHA", "")
    if not token or not secret or not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("The verification environment needs both Sites credentials and a GitHub SHA")
    service = {"OAI-Sites-Authorization": f"Bearer {token}"}
    writer = {**service, "Authorization": f"Bearer {secret}"}
    ingest = origin + "/api/ingest/"

    def request(method, path, expected, headers=None, **body):
        response = requests.request(method, ingest + path, headers=headers, timeout=(8, 30),
                                    allow_redirects=False, **body)
        if response.status_code not in expected:
            raise ValueError(f"{method} verification expected {expected}, received HTTP {response.status_code}")
        return response

    def current():
        return request("GET", "current", (200,), writer).json()["id"]

    request("GET", "current", (401, 403))
    request("GET", "current", (403,), service)
    previous = current()
    epoch = max(int(time()), int(previous.split("-", 1)[0]) + 1) if previous else int(time())
    with TemporaryDirectory() as temporary:
        first, second = Path(temporary) / "first", Path(temporary) / "second"
        baseline = fixture(first, epoch, revision, 100)
        replacement = fixture(second, epoch + 1, revision, 101)
        if upload(first, credentials) != baseline["id"] or current() != baseline["id"]:
            raise ValueError("The first hosted snapshot was not active on readback")

        entry = replacement["files"][0]
        key = replacement["id"] + "/"
        put_headers = {**writer, "X-Radar-SHA256": entry["sha256"]}
        request("PUT", key + entry["name"], (422,), put_headers, data=b"corrupt")
        request("PUT", key + entry["name"], (200,), put_headers, data=(second / entry["name"]).read_bytes())
        request("POST", key + "publish", (409,), writer, json=replacement)
        if current() != baseline["id"]:
            raise ValueError("A rejected hosted update changed the active snapshot")

        if upload(second, credentials) != replacement["id"] or current() != replacement["id"]:
            raise ValueError("The repaired hosted snapshot was not active on readback")
        request("POST", baseline["id"] + "/publish", (409,), writer, json=baseline)
        if current() != replacement["id"]:
            raise ValueError("The stale publish changed the active snapshot")
    print("Hosted verification passed: both authentication gates, two publications, rejected writes, and retention.")


if __name__ == "__main__":
    verify(os.environ)
