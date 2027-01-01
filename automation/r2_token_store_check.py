"""Temporary check (#517) of the shared-token R2 store with a synthetic object.

Never calls KIS and never receives the KIS app key, so it cannot derive the name
of the operating token object. Output is limited to fixed step names: no
configuration, object name, ETag, response or exception text.
"""
from __future__ import annotations

import secrets
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from kis_auth import TokenState  # noqa: E402
from kis_token_store import configured_token_store  # noqa: E402

FAKE_BASE_URL = "https://r2-check.invalid"


class Failed(Exception):
    pass


def run(store, pause=lambda: time.sleep(1.1), report=print):
    """Return True when every step and the cleanup succeed."""
    first = TokenState(token="synthetic-first-" + secrets.token_hex(16), expires_at=1)
    second = TokenState(token="synthetic-second-" + secrets.token_hex(16), expires_at=2)
    versions = {}
    current = "start"

    def step(name, check):
        nonlocal current
        current = name
        if not check():
            raise Failed
        report(f"PASS {name}")

    def create():
        versions["first"] = store.write(first, None)
        return versions["first"] is not None

    def update():
        versions["second"] = store.write(second, versions["first"])
        return versions["second"] not in (None, versions["first"])

    def stored_bytes_hide_token():
        body = store.client.get_object(Bucket=store.bucket, Key=store.key)["Body"]
        try:
            data = body.read()
        finally:
            body.close()
        return bool(data) and first.token.encode() not in data and b"expires_at" not in data

    passed, written = True, False
    try:
        step("absent_before", lambda: store.read() == (TokenState(), None))
        written = True
        step("create_if_none_match", create)
        step("read_decrypt_created", lambda: store.read() == (first, versions["first"]))
        step("stored_encrypted", stored_bytes_hide_token)
        pause()
        step("second_create_rejected", lambda: store.write(second, None) is None)
        pause()
        step("update_if_match", update)
        pause()
        step("stale_etag_rejected", lambda: store.write(first, versions["first"]) is None)
        step("read_decrypt_updated", lambda: store.read() == (second, versions["second"]))
    except Exception:
        report(f"FAIL {current}")
        passed = False
    finally:
        if written:
            try:
                pause()
                store.client.delete_object(Bucket=store.bucket, Key=store.key)
                if store.read() != (TokenState(), None):
                    raise Failed
                report("PASS cleanup")
            except Exception:
                report("FAIL cleanup")
                passed = False
    return passed


def main():
    try:
        # A random app key gives every run its own object name.
        store = configured_token_store(FAKE_BASE_URL, "synthetic-" + secrets.token_hex(16))
    except Exception:
        print("FAIL config_format")
        return 1
    if store is None:
        print("FAIL secret_present")
        return 1
    print("PASS secret_present")
    print("PASS config_format")
    return 0 if run(store) else 1


if __name__ == "__main__":
    sys.exit(main())
