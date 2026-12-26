"""On-demand collection of only the strategy menu's index bars (KIS).

The scheduled Korea close and US morning runs collect the same files. This fills them
when the owner should not wait for those runs, for example on a weekend.
"""
from __future__ import annotations

import os

from kis_domestic_provider import KISDomesticPrices
from kis_provider import KISOverseasPrices
from refresh_korea_index_prices import refresh as refresh_korea
from refresh_us_strategy_prices import refresh as refresh_us


def main() -> int:
    key, secret = os.environ.get("KIS_APP_KEY", ""), os.environ.get("KIS_APP_SECRET", "")
    if not key or not secret:
        raise RuntimeError("Set KIS_APP_KEY and KIS_APP_SECRET as GitHub Actions secrets.")
    failed = 0
    for name, provider, refresh in (("korea_index", KISDomesticPrices, refresh_korea),
                                    ("us_strategy", KISOverseasPrices, refresh_us)):
        try:
            print(name, refresh(provider(app_key=key, app_secret=secret)))
        except Exception as error:
            # One market's failure keeps the other's bars.
            failed = 1
            print(f"::error::{name} not updated ({type(error).__name__}: {str(error)[:200]})")
    return failed


if __name__ == "__main__":
    raise SystemExit(main())
