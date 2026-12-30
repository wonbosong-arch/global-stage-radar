"""Print the shared KIS REST token for the pivot watcher's minute-bar reads (read by a pipe, never logged).

Only the shared encrypted store is used: without it nothing is issued, so this process can never compete with
the scheduled collections for a token of its own.
"""
import os
import sys

from kis_provider import KISOverseasPrices
from kis_token_store import CONFIG


def main():
    if not os.getenv(CONFIG):
        sys.exit("shared KIS token store is not configured")
    sys.stdout.write(KISOverseasPrices()._get_token())


if __name__ == "__main__":
    main()
