"""Print the shared KIS REST token for the pivot watcher's minute-bar reads (read by a pipe, never logged).

Read only: the record the collections keep in the shared encrypted store is decrypted and printed if it is
still valid. Nothing is issued, refreshed, reserved or written here, so this process can never take a token
issuance from the scheduled collections. Without a valid record it fails and alerts go out without minute bars.
"""
import os
import sys
import time

from kis_provider import LIVE_BASE_URL, _credential
from kis_token_store import CONFIG, configured_token_store

MARGIN_SECONDS = 60


def main():
    if not os.getenv(CONFIG):
        sys.exit("shared KIS token store is not configured")
    state, _ = configured_token_store(LIVE_BASE_URL, _credential("KIS_APP_KEY", None)).read()
    if not state.usable(time.time() + MARGIN_SECONDS):
        sys.exit("no valid shared KIS token")
    sys.stdout.write(state.token)


if __name__ == "__main__":
    main()
