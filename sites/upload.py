"""Send an existing immutable snapshot to the owner-only Sites writer."""
from argparse import ArgumentParser
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

import requests


def writer_config(credentials):
    names = ("RADAR_SITE_URL", "RADAR_SITE_SERVICE_TOKEN", "RADAR_INGEST_SECRET")
    endpoint, service_token, ingest_secret = (credentials[name] for name in names)
    parsed = urlsplit(endpoint)
    if (parsed.scheme != "https" or not parsed.hostname
            or not parsed.hostname.endswith((".chatgpt.site", ".chatgpt-team.site"))
            or parsed.netloc != parsed.hostname or parsed.path not in ("", "/")
            or parsed.query or parsed.fragment):
        raise ValueError("Use the exact HTTPS Sites origin")
    if not service_token or not ingest_secret:
        raise ValueError("Sites service credentials are missing")
    return endpoint.rstrip("/"), {
        "OAI-Sites-Authorization": "Bearer " + service_token,
        "Authorization": "Bearer " + ingest_secret,
    }


def upload(bundle, credentials):
    endpoint, headers = writer_config(credentials)
    manifest = json.loads((bundle / "manifest.json").read_text(encoding="utf-8"))
    generation = manifest["id"]
    if not re.fullmatch(r"\d{10}-[0-9a-f]{40}", generation):
        raise ValueError("Invalid snapshot ID")
    ingest = endpoint + "/api/ingest/"
    prefix = ingest + generation + "/"

    def require_ok(response):
        if not response.ok or response.is_redirect:
            raise ValueError(f"Sites returned HTTP {response.status_code}")
        return response.json()

    def put(file):
        name = file["name"]
        if not re.fullmatch(r"(catalog|bars-[0-9a-f]{2})\.json\.gz", name):
            raise ValueError("Invalid snapshot file")
        body = (bundle / name).read_bytes()
        if len(body) != file["size"] or sha256(body).hexdigest() != file["sha256"]:
            raise ValueError("Snapshot file failed local integrity validation")
        response = requests.put(prefix + name, data=body,
                                headers={**headers, "X-Radar-SHA256": file["sha256"]},
                                timeout=(8, 30), allow_redirects=False)
        if not require_ok(response).get("stored"):
            raise ValueError("Snapshot file was not stored")

    probe = requests.get(ingest + "probe", headers=headers, timeout=(8, 15), allow_redirects=False)
    runtime = require_ok(probe)
    if not all(runtime.get(key) is True for key in ("worker", "r2", "writer_configured")):
        raise ValueError("The authenticated Sites snapshot writer is unavailable")

    with ThreadPoolExecutor(max_workers=6) as workers:
        list(workers.map(put, manifest["files"]))
    response = requests.post(prefix + "publish", json=manifest, headers=headers,
                             timeout=(8, 30), allow_redirects=False)
    if require_ok(response) != {"published": True, "id": generation}:
        raise ValueError("Sites did not confirm the active snapshot")
    response = requests.get(ingest + "current", headers=headers, timeout=(8, 15), allow_redirects=False)
    if require_ok(response) != {"id": generation}:
        raise ValueError("Sites readback did not match the published snapshot")
    return generation


def main():
    parser = ArgumentParser()
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--credentials-stdin", action="store_true")
    args = parser.parse_args()
    credentials = json.load(sys.stdin) if args.credentials_stdin else os.environ
    print(upload(args.bundle, credentials))


if __name__ == "__main__":
    main()
