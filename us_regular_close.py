"""Regular-session US bar for collections that run while after-hours trading is still open.

KIS daily bars keep moving with after-hours trades until 20:00 New York time, so the 07:00 KST
collection would save an after-hours print as the close. Until that session has settled, the latest
bar's high, low and close are rebuilt from KIS intraday bars. See docs/us-regular-close.md.
"""
from __future__ import annotations

from datetime import datetime, timezone
from functools import lru_cache
from zoneinfo import ZoneInfo

import pandas as pd

US_EXCHANGES = {"NAS", "NYS", "AMS"}
NEW_YORK = ZoneInfo("America/New_York")
MINUTE_PATH = "/uapi/overseas-price/v1/quotations/inquire-time-itemchartprice"
MINUTE_TR_ID = "HHDFS76950200"
MINUTES = 10
# After-hours trading ends at 20:00; KIS had corrected its daily bars by 20:55 in the saved runs.
SETTLED_AT = (20, 45)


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


def intraday_bars(client, symbol, exchange):
    from kis_provider import request_with_token_recovery

    headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
               "appsecret": client.app_secret, "tr_id": MINUTE_TR_ID, "custtype": "P"}
    params = {"AUTH": "", "EXCD": exchange, "SYMB": symbol, "NMIN": str(MINUTES), "PINC": "1", "NEXT": "",
              "NREC": "120", "FILL": "", "KEYB": ""}
    _, payload = request_with_token_recovery(client, MINUTE_PATH, headers, params, 1.0, allow_refresh=True)
    if str((payload or {}).get("rt_cd")) != "0":
        return []
    return payload.get("output2") or []


def regular_session(rows, day):
    """(high, low, close) of the regular session, or None when the intraday bars do not cover it.

    Bars are stamped with their start time. The bar stamped at the close holds the closing auction and
    then after-hours trades, so only its `last` is used and never its range.
    """
    close = session_close(day)
    if close is None:
        return None
    frame = pd.DataFrame(rows)
    if frame.empty or not {"xymd", "xhms", "high", "low", "last"}.issubset(frame.columns):
        return None
    frame = frame[frame.xymd.astype(str).eq(day.replace("-", ""))].copy()
    frame["time"] = frame.xhms.astype(str).str.zfill(6)
    # The answer must reach back past the open, or the session's high and low could be missing.
    if frame.empty or (len(rows) >= 120 and str(rows[-1].get("xymd")) == day.replace("-", "")
                       and str(rows[-1].get("xhms")).zfill(6) > "093000"):
        return None
    for name in ("high", "low", "last"):
        frame[name] = pd.to_numeric(frame[name], errors="coerce")
    end = close.strftime("%H%M%S")
    frame = frame[frame.time.between("093000", end)].dropna(subset=["high", "low", "last"]).sort_values("time")
    frame = frame[frame[["high", "low", "last"]].gt(0).all(axis=1)]
    during = frame[frame.time.lt(end)]
    if during.empty:
        return None
    price = float(frame["last"].iloc[-1])
    return max(float(during.high.max()), price), min(float(during.low.min()), price), price


def settle_latest_bar(client, bars, symbol, exchange, now=None):
    """Return (bars, status); any KIS problem keeps the daily answer and is reported as unconfirmed."""
    if exchange not in US_EXCHANGES or bars is None or bars.empty:
        return bars, "not_needed"
    dates = pd.to_datetime(bars["date"])
    day = dates.max().strftime("%Y-%m-%d")
    latest = dates.eq(dates.max())
    if not unsettled(day, now):
        return bars, "not_needed"
    if not float(bars.loc[latest, "volume"].iloc[0]) > 0:
        return bars, "no_trades"
    try:
        found = regular_session(intraday_bars(client, symbol, exchange), day)
    except Exception:  # noqa: BLE001 - the confirmation never costs the daily bar itself
        return bars, "unconfirmed"
    if found is None:
        return bars, "unconfirmed"
    high, low, close = found
    result = bars.copy()
    opening = float(result.loc[latest, "open"].iloc[0])
    before = float(result.loc[latest, "close"].iloc[0])
    result.loc[latest, ["high", "low", "close"]] = [max(high, opening), min(low, opening), close]
    return result, "corrected" if abs(close / before - 1) > 1e-6 else "confirmed"
