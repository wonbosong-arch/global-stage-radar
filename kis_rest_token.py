"""Print the shared KIS REST token for the pivot watcher's minute-bar reads (read by a pipe, never logged).

Read only: the record the collections keep in the shared encrypted store is decrypted and printed if it is
still valid. Nothing is issued, refreshed, reserved or written here, so this process can never take a token
issuance from the scheduled collections. Without a valid record it fails and alerts go out without minute bars.
The exit code alone says why (kis-minute-bars.mjs names it in the watcher's counts).
"""
import os
import sys
import time

from kis_auth import KISError, TokenStoreError
from kis_provider import LIVE_BASE_URL, _credential
from kis_token_store import CONFIG, configured_token_store

MARGIN_SECONDS = 60
# 1 is left to any other failure (for example a missing package).
NOT_CONFIGURED, INVALID_CONFIG, STORE_UNAVAILABLE, NO_TOKEN, EXPIRED, REJECTED = range(10, 16)


def fail(code, message):
    print(message, file=sys.stderr)
    sys.exit(code)


def main():
    if not os.getenv(CONFIG):
        fail(NOT_CONFIGURED, "shared KIS token store is not configured")
    try:
        state, _ = configured_token_store(LIVE_BASE_URL, _credential("KIS_APP_KEY", None)).read()
    except TokenStoreError:
        fail(STORE_UNAVAILABLE, "shared KIS token store is unavailable")
    except KISError:
        fail(INVALID_CONFIG, "shared KIS token store or app key configuration is invalid")
    if not state.usable(time.time() + MARGIN_SECONDS):
        if not state.token:
            fail(NO_TOKEN, "no shared KIS token is stored")
        if state.rejected:
            fail(REJECTED, "the stored KIS token was rejected")
        fail(EXPIRED, "the stored KIS token has expired")
    sys.stdout.write(state.token)


if __name__ == "__main__":
    main()
