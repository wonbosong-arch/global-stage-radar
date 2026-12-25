"""「하락장 반등」 strategy rules (docs/strategy-bear-rebound.md).

Judged on daily closes, traded at the next session's open. Targets KOSPI 200;
only the follow-through day (FTD) and the 150-day line use KOSPI. The result is
a rule state computed from stored index bars, never the owner's real position.
"""
from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd

KINDS = ("이격도", "20일선 돌파", "신저가 멈춤")
STOPS = {"이격도": .92, "20일선 돌파": .93, "신저가 멈춤": .92}
COST = 0.0015
PRICES_FILE = "korea_index_prices.csv"
COLUMNS = {"open": "Open", "high": "High", "low": "Low", "close": "Close", "volume": "Volume"}


def ftd_alive(ks, gain=.02, drop=.10):
    """Days with a live KOSPI FTD (ends above the 150-day line), the 150-day flag and FTD dates."""
    H, L, C, V = (ks[k].values for k in ("High", "Low", "Close", "Volume"))
    n = len(C)
    above = (ks.Close > ks.Close.rolling(150).mean()).values
    # Compare with the previous weekday's volume; Saturdays were half sessions.
    dow = ks.index.dayofweek.values
    pv = np.full(n, np.nan)
    for i in range(1, n):
        j = i - 1
        while j > 0 and dow[j] == 5:
            j -= 1
        pv[i] = V[j]
    state, peak = "up0", C[0]
    flow = fday = np.nan
    low, d1, live = np.inf, None, None
    events, alive = [], np.zeros(n, bool)

    def track(i, low, d1):
        if L[i] < low:
            return L[i], (i if C[i] >= (H[i] + L[i]) / 2 else None)
        if d1 is None and i > 0 and C[i] > C[i - 1]:
            return low, i
        return low, d1

    for i in range(n):
        if state in ("up0", "up"):
            peak = max(peak, C[i])
            if (state == "up" and (C[i] < flow or C[i] < fday)) or C[i] <= peak * (1 - drop):
                # A broken low or a new -10% restarts the low; breaking only the FTD day's low keeps the count.
                full = not (state == "up" and C[i] >= flow and C[i] > peak * (1 - drop))
                state = "corr"
                if full:
                    low, d1 = np.inf, None
        if state == "corr":
            if L[i] < low or d1 is None:
                low, d1 = track(i, low, d1)
            elif i - d1 + 1 >= 4 and C[i] / C[i - 1] - 1 >= gain and V[i] > pv[i]:
                state, peak = "up", C[i]
                flow, fday = low, L[i]
                events.append((i, low, L[i]))
        elif state == "up":
            low, d1 = track(i, low, d1)
        if live is not None and (C[i] < live[1] or C[i] < live[2]):
            live = None
        if events and events[-1][0] == i:
            live = events[-1]
        if above[i]:
            live = None
        alive[i] = live is not None
    return pd.Series(alive, ks.index), pd.Series(above, ks.index), [ks.index[e[0]] for e in events]


def signals(k2, ks):
    """One row per KOSPI 200 session with each entry condition."""
    c = k2.Close
    m = c.rolling(20).mean()
    peak = c.rolling(252, min_periods=1).max()
    alive, above, _ = ftd_alive(ks)
    alive = alive.reindex(k2.index).fillna(False).astype(bool)
    above = above.reindex(k2.index).fillna(False).astype(bool)
    d = pd.DataFrame({"종가": c, "이평20": m, "고점252": peak, "낙폭": 1 - c / peak})
    d["하락장"] = c <= peak * .8
    d["이격도"] = d.하락장 & (c <= m * .9)
    d["평균거래량50"] = k2.Volume.shift(1).rolling(50).mean()
    d["거래량"] = k2.Volume
    d["20일선 돌파"] = d.하락장 & (c > m) & (c.shift(1) <= m.shift(1)) & (k2.Volume > d.평균거래량50)
    age = c.rolling(60).apply(lambda x: len(x) - 1 - int(np.argmin(x)), raw=True)
    d["FTD"], d["150일선위"] = alive, above
    d["신저가 멈춤"] = d.하락장 & (age >= 20) & (alive | above)
    d["저점경과일"] = age
    d["직전20일최저종가"] = c.shift(1).rolling(20).min()
    d["비중"] = np.where(c <= peak * .6, .40, .25)
    return d


def run(k2, ks, start="1995-01-01", table=None):
    """Return the closed trades and the state after the last stored close."""
    d = signals(k2, ks) if table is None else table
    C = d.종가.values
    O = k2.Open.fillna(k2.Close.shift(1)).values
    m, floor = d.이평20.values, d.직전20일최저종가.values
    n = len(C)
    i = d.index.searchsorted(pd.Timestamp(start))
    trades = []
    while i < n:
        kind = next((x for x in KINDS if d[x].iloc[i]), None)  # Same-day signals follow KINDS order.
        if kind is None:
            i += 1
            continue
        if i == n - 1:
            return trades, dict(상태="다음 날 시가 매수", 자리=kind, 비중=float(d.비중.iloc[i]), 신호일=d.index[i])
        entry = i + 1
        stop = O[entry] * STOPS[kind]
        below, armed, why = 0, kind == "20일선 돌파", None
        for q in range(entry, n):
            below = below + 1 if C[q] < m[q] else 0
            armed |= C[q] > m[q]
            if C[q] <= stop:
                why = "손절"
            elif kind == "신저가 멈춤":
                why = "20일 신저가" if C[q] < floor[q] else None
            elif armed and below >= 2:
                why = "20일선 이틀 이탈"
            if why:
                break
        trade = dict(신호일=d.index[i], 자리=kind, 비중=float(d.비중.iloc[i]),
                     매수일=d.index[entry], 매수가=float(O[entry]), 손절가=float(stop))
        if why is None:
            return trades, dict(상태="보유 중", **trade, 이평20아래연속=int(below), 이평20위로올라섬=bool(armed))
        if q == n - 1:
            return trades, dict(상태="다음 날 시가 매도", 이유=why, **trade)
        exit_ = q + 1
        trades.append(dict(trade, 매도일=d.index[exit_], 매도가=float(O[exit_]), 이유=why,
                           수익=float(O[exit_] * (1 - COST) / (O[entry] * (1 + COST)) - 1)))
        i = exit_ + 1  # The sale day's close cannot open the next position.
    return trades, dict(상태="신호 대기" if d.하락장.iloc[-1] else "쉬는 중")


def index_frames(prices):
    """Split the stored long table into KOSPI 200 and KOSPI OHLCV frames."""
    frames = []
    for symbol in ("KOSPI200", "KOSPI"):
        frame = prices[prices.symbol.eq(symbol)].copy()
        frame["date"] = pd.to_datetime(frame.date)
        frame = frame.sort_values("date").drop_duplicates("date", keep="last").set_index("date")
        frames.append(frame.rename(columns=COLUMNS)[list(COLUMNS.values())].astype(float))
    return frames


def _num(value, digits=2):
    return round(float(value), digits) if np.isfinite(value) else None


def _day(value):
    return value.strftime("%Y-%m-%d")


def view(prices, expected_session=None):
    """Compact JSON for the Sites menu, or None when the stored history is too short."""
    k2, ks = index_frames(prices)
    if expected_session:
        # A bar for a session that has not closed yet is never judged.
        cutoff = pd.Timestamp(expected_session)
        k2, ks = k2[k2.index <= cutoff], ks[ks.index <= cutoff]
    if len(k2) < 252 or len(ks) < 252:
        return None
    last = k2.index[-1]
    if ks.index[-1] != last:
        last = min(last, ks.index[-1])
        k2, ks = k2[k2.index <= last], ks[ks.index <= last]
    d = signals(k2, ks)
    # The first year has no complete 252-day peak, so no trade may start there.
    start = max(pd.Timestamp("1995-01-01"), k2.index[0] + pd.DateOffset(years=1))
    trades, state = run(k2, ks, start=start, table=d)
    row, previous = d.iloc[-1], d.iloc[-2]
    close, ma = float(row.종가), float(row.이평20)
    low60 = k2.Close.iloc[-60:]
    result = {
        "id": "bear-rebound",
        "name": "하락장 반등",
        "as_of": _day(last),
        "stale": bool(expected_session and _day(last) < str(expected_session)),
        "history_from": _day(k2.index[0]),
        "close": _num(close),
        "market": {
            "bear": bool(row.하락장),
            "peak": _num(row.고점252),
            "drawdown_pct": _num(row.낙폭 * 100),
            "bear_line": _num(row.고점252 * .8),
            "deep_line": _num(row.고점252 * .6),
            "weight_pct": int(round(row.비중 * 100)) if row.하락장 else None,
        },
        "spots": {
            "gap": {
                "on": bool(row["이격도"]),
                "ma20": _num(ma),
                "gap_pct": _num((close / ma - 1) * 100),
                "level": _num(ma * .9),
            },
            "cross": {
                "on": bool(row["20일선 돌파"]),
                "ma20": _num(ma),
                "was_below": bool(previous.종가 <= previous.이평20),
                "above": bool(close > ma),
                "volume_pct": _num(row.거래량 / row.평균거래량50 * 100, 0),
            },
            "low": {
                "on": bool(row["신저가 멈춤"]),
                "days_since_low": int(row.저점경과일) if np.isfinite(row.저점경과일) else None,
                "low_close": _num(low60.min()),
                "ftd": bool(row.FTD),
                "above_ma150": bool(row["150일선위"]),
            },
        },
    }
    detail = {"state": state["상태"]}
    if "자리" in state:
        detail.update(kind=state["자리"], weight_pct=int(round(state["비중"] * 100)), signal_date=_day(state["신호일"]))
    if "매수가" in state:
        kind, stop = state["자리"], state["손절가"]
        detail.update(
            buy_date=_day(state["매수일"]), buy_price=_num(state["매수가"]), stop_price=_num(stop),
            stop_pct=int(round((STOPS[kind] - 1) * 100)),
            stop_gap_pct=_num((stop / close - 1) * 100),
            return_pct=_num((close / state["매수가"] - 1) * 100),
        )
        if kind == "신저가 멈춤":
            # Tomorrow's close is compared with the lowest of the last 20 closes, today's included.
            exit_line = float(k2.Close.iloc[-20:].min())
            detail.update(exit_rule="low20", exit_line=_num(exit_line))
        else:
            exit_line = ma
            detail.update(exit_rule="ma20", exit_line=_num(exit_line))
            if "이평20아래연속" in state:
                detail.update(below_days=state["이평20아래연속"], armed=state["이평20위로올라섬"])
        detail["exit_gap_pct"] = _num((exit_line / close - 1) * 100)
    if "이유" in state:
        detail["reason"] = state["이유"]
    result["position"] = detail
    return result


def strategy_views(data, expected_session):
    """Every strategy the menu lists; new strategies are appended here."""
    path = Path(data) / PRICES_FILE
    if not path.exists():
        return []
    result = view(pd.read_csv(path, dtype={"symbol": str}), expected_session)
    return [result] if result else []
