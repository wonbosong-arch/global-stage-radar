"""Regular-session US bar for collections that run while after-hours trading is still open.

KIS daily bars keep moving with after-hours trades until 20:00 New York time, so the 07:00 KST
collection would save an after-hours print as the close. Until that session has settled, the latest
bar's close, high and low are checked against KIS intraday bars. See docs/us-regular-close.md.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from functools import lru_cache
import time
from zoneinfo import ZoneInfo

import pandas as pd

US_EXCHANGES = ("NAS", "NYS", "AMS")
NEW_YORK = ZoneInfo("America/New_York")
MINUTE_PATH = "/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice"
MINUTE_TR_ID = "HHDFS76950200"
MINUTES = 5
PAUSE_SECONDS = 0.5
# After-hours trading ends at 20:00; KIS had corrected its daily bars by 20:55 in the saved runs.
SETTLED_AT = (20, 45)
# Official ranges differ slightly from intraday ones; only a clearly foreign print is cut off.
RANGE_TOLERANCE = 0.005
RATE_LIMITED = "EGW00201"


@lru_cache(maxsize=32)
def session_close(day):
    """Regular close in New York time (13:00 on early-close days), or None without a session."""
    import exchange_calendars

    calendar = exchange_calendars.get_calendar("XNYS")
    if not calendar.is_session(day):
        return None
    return calendar.session_close(day).to_pydatetime().astimezone(NEW_YORK)


def unsettled(day, now=None):
    """True from the regular close until KIS stops moving that session's daily bar."""
    close = session_close(day)
    if close is None:
        return False
    now = now or datetime.now(timezone.utc)
    return close <= now < close.replace(hour=SETTLED_AT[0], minute=SETTLED_AT[1])


def intraday_bars(client, symbol, exchange, day):
    """Five-minute bars of `day` up to and including the one that starts at the regular close, newest first."""
    from kis_provider import request_with_token_recovery

    until = session_close(day) + timedelta(minutes=MINUTES)
    headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
               "appsecret": client.app_secret, "tr_id": MINUTE_TR_ID, "custtype": "P"}
    params = {"AUTH": "", "EXCD": exchange, "SYMB": symbol, "NMIN": str(MINUTES), "PINC": "1", "NEXT": "1",
              "NREC": "120", "FILL": "", "KEYB": until.strftime("%Y%m%d%H%M%S")}
    for attempt in range(2):
        _, payload = request_with_token_recovery(client, MINUTE_PATH, headers, params, PAUSE_SECONDS, allow_refresh=True)
        if str((payload or {}).get("rt_cd")) == "0":
            return payload.get("output2") or []
        if attempt or (payload or {}).get("msg_cd") != RATE_LIMITED:
            break
        time.sleep(1.0)
    return []


def regular_session(rows, day):
    """Regular-session high, low and close candidates, or None when the intraday bars do not cover it.

    Bars are stamped with their start time. The bar stamped at the close holds the closing auction and the
    first after-hours trades: its first and last prices are close candidates, its range is never used.
    """
    frame = pd.DataFrame(rows)
    if frame.empty or not {"xymd", "xhms", "open", "high", "low", "last"}.issubset(frame.columns):
        return None
    end = session_close(day).strftime("%H%M%S")
    frame["time"] = frame.xhms.astype(str).str.zfill(6)
    names = ["open", "high", "low", "last"]
    frame[names] = frame[names].apply(pd.to_numeric, errors="coerce")
    frame = frame[frame.xymd.astype(str).eq(day.replace("-", "")) & frame.time.between("093000", end)
                  & frame[names].gt(0).all(axis=1)].sort_values("time")
    during = frame[frame.time.lt(end)]
    if during.empty:
        return None
    closing = frame.iloc[-1]
    # Without a trade at the close, the last regular trade is the close.
    closes = [float(closing["last"])] + ([float(closing["open"])] if closing["time"] == end else [])
    return {"high": float(during.high.max()), "low": float(during.low.min()), "closes": closes}


def settle_latest_bar(client, bars, symbol, exchange, now=None):
    """Return (bars, status); any KIS problem keeps the daily answer and is reported as unconfirmed."""
    exchange = str(exchange).strip().upper()
    if exchange not in US_EXCHANGES or bars is None or bars.empty:
        return bars, "not_needed"
    dates = pd.to_datetime(bars["date"])
    day = dates.max().strftime("%Y-%m-%d")
    if not unsettled(day, now):
        return bars, "not_needed"
    index = dates.idxmax()
    opening, high, low, close, volume = (float(bars.at[index, name]) for name in ("open", "high", "low", "close", "volume"))
    if volume <= 0:
        return bars, "no_trades"
    session = None
    try:
        # Some ETFs answer under another US exchange code than their listing label.
        for venue in (exchange, *(code for code in US_EXCHANGES if code != exchange)):
            session = regular_session(intraday_bars(client, symbol, venue, day), day)
            if session:
                break
    except Exception:  # noqa: BLE001 - the confirmation never costs the daily bar itself
        session = None
    if session is None:
        return bars, "unconfirmed"
    agreed = any(abs(value / close - 1) < 1e-5 for value in session["closes"])
    settled = close if agreed else session["closes"][0]
    top, bottom = max(session["high"], opening, settled), min(session["low"], opening, settled)
    new_high = top if high > top * (1 + RANGE_TOLERANCE) else max(high, settled)
    new_low = bottom if low < bottom * (1 - RANGE_TOLERANCE) else min(low, settled)
    if (settled, new_high, new_low) == (close, high, low):
        return bars, "confirmed"
    result = bars.copy()
    result[["high", "low", "close"]] = result[["high", "low", "close"]].astype(float)
    result.loc[index, ["high", "low", "close"]] = [new_high, new_low, settled]
    return result, "corrected"
