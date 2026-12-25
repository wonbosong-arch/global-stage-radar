"""Collect KOSPI and KOSPI 200 daily index bars from KIS for the strategy menu."""
from __future__ import annotations

from datetime import datetime, timedelta
import os
from pathlib import Path
import time
from zoneinfo import ZoneInfo

import pandas as pd
import requests

from kis_auth import KISError, safe_kis_error_code
from kis_provider import request_with_token_recovery
from market_data import completed_bar_cutoff_date

PATH = Path(__file__).resolve().parent / "data" / "korea_index_prices.csv"
INDEXES = {"KOSPI200": "2001", "KOSPI": "0001"}
API_PATH = "/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice"
TR_ID = "FHKUP03500100"
FIELDS = {"open": "bstp_nmix_oprc", "high": "bstp_nmix_hgpr", "low": "bstp_nmix_lwpr",
          "close": "bstp_nmix_prpr", "volume": "acml_vol"}
COLUMNS = ["date", "symbol", *FIELDS]
# The 252-day peak and the carried position state need long history; KIS may start later than this.
BACKFILL_START = "19950101"


def fetch_page(client, code, start, end, pause_seconds):
    """One KIS answer: the newest bars between start and end."""
    params = {"FID_COND_MRKT_DIV_CODE": "U", "FID_INPUT_ISCD": code, "FID_INPUT_DATE_1": start,
              "FID_INPUT_DATE_2": end, "FID_PERIOD_DIV_CODE": "D"}
    for attempt in range(4):
        headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
                   "appsecret": client.app_secret, "tr_id": TR_ID, "custtype": "P",
                   "content-type": "application/json; charset=utf-8"}
        try:
            response, payload = request_with_token_recovery(
                client, API_PATH, headers, params, pause_seconds, allow_refresh=True)
        except requests.RequestException:
            if attempt == 3:
                raise KISError(f"KIS index request failed for {code} after retries.") from None
        else:
            if response.ok and payload is not None and str(payload.get("rt_cd")) == "0":
                return payload.get("output2") or []
            code_text = str((payload or {}).get("msg_cd", ""))
            retry = response.status_code in {429, 500, 502, 503, 504} or code_text == "EGW00201"
            if not retry or attempt == 3:
                raise KISError(f"KIS index request failed for {code} (HTTP {response.status_code}) "
                               f"({safe_kis_error_code(code_text)})")
        time.sleep(2 ** attempt)
    return []


def parse(rows, symbol):
    frame = pd.DataFrame(rows)
    if frame.empty:
        return pd.DataFrame(columns=COLUMNS)
    if not {"stck_bsop_date", *FIELDS.values()}.issubset(frame.columns):
        # KIS pads an exhausted range with empty objects.
        if "stck_bsop_date" not in frame.columns:
            return pd.DataFrame(columns=COLUMNS)
        raise KISError("KIS index response fields differ from the expected daily-chart schema.")
    result = pd.DataFrame({"date": pd.to_datetime(frame.stck_bsop_date, format="%Y%m%d", errors="coerce"),
                           "symbol": symbol})
    for name, field in FIELDS.items():
        result[name] = pd.to_numeric(frame[field], errors="coerce")
    result = result.dropna(subset=["date", "close"])
    result = result[result.close.gt(0)]
    result["date"] = result.date.dt.strftime("%Y-%m-%d")
    return result[COLUMNS]


def fetch_index(client, symbol, start, end, pause_seconds=0.5, max_pages=200):
    """Page backwards from end until start or the provider's first bar."""
    pages, cursor = [], end
    for _ in range(max_pages):
        page = parse(fetch_page(client, INDEXES[symbol], start, cursor, pause_seconds), symbol)
        if page.empty:
            break
        pages.append(page)
        oldest = datetime.strptime(page.date.min(), "%Y-%m-%d")
        cursor = (oldest - timedelta(days=1)).strftime("%Y%m%d")
        if cursor < start:
            break
    return pd.concat(pages, ignore_index=True) if pages else pd.DataFrame(columns=COLUMNS)


def refresh(client, path=PATH, now=None):
    """Merge new bars into the stored file. A first run or a missing symbol backfills."""
    now = now or datetime.now(ZoneInfo("Asia/Seoul"))
    cutoff = completed_bar_cutoff_date("KRX", now)
    existing = pd.read_csv(path, dtype={"symbol": str}) if path.exists() else pd.DataFrame(columns=COLUMNS)
    frames = [existing]
    for symbol in INDEXES:
        saved = existing.loc[existing.symbol.eq(symbol), "date"]
        start = BACKFILL_START
        if not saved.empty:
            start = (datetime.strptime(saved.max(), "%Y-%m-%d") - timedelta(days=14)).strftime("%Y%m%d")
        fresh = fetch_index(client, symbol, start, now.strftime("%Y%m%d"))
        if fresh.empty:
            raise KISError(f"KIS returned no {symbol} index bars.")
        frames.append(fresh[fresh.date <= str(cutoff)])
    merged = pd.concat([frame for frame in frames if not frame.empty], ignore_index=True)
    merged = merged.drop_duplicates(["date", "symbol"], keep="last").sort_values(["symbol", "date"])
    path.parent.mkdir(parents=True, exist_ok=True)
    merged[COLUMNS].to_csv(path, index=False)
    return {symbol: (group.date.min(), group.date.max(), len(group)) for symbol, group in merged.groupby("symbol")}


if __name__ == "__main__":
    from kis_domestic_provider import KISDomesticPrices

    print(refresh(KISDomesticPrices(app_key=os.environ.get("KIS_APP_KEY"), app_secret=os.environ.get("KIS_APP_SECRET"))))
