"""「하락장 반등」 strategy rules (docs/strategy-bear-rebound.md).

Judged on daily closes, traded at the next session's open. Korea targets KOSPI 200
and reads the 150-day line from KOSPI; the US market uses SPY for both. The result
is a rule state computed from stored bars, never the owner's real position.
"""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import pandas as pd

import strategy_history
from strategy_crash_buy import view as crash_view



@dataclass(frozen=True)
class Rules:
    id: str
    market: str
    label: str
    target: str  # stored symbol that is bought
    trend: str  # stored symbol whose 150-day line gates 신저가 멈춤
    target_name: str
    trend_name: str
    prices_file: str
    drop: float  # fall from the 252-session high close that opens buying
    deep: float | None  # fall from which the larger weight applies
    weight: float
    ma: int  # average used by 이격도
    exit_days: int  # closes below that average that sell
    kinds: tuple  # entry order on the same day


KOREA = Rules("bear-rebound", "kr", "한국", "KOSPI200", "KOSPI", "코스피200", "코스피",
              "korea_index_prices.csv", .20, .40, .25, 20, 2, ("이격도", "20일선 돌파", "신저가 멈춤"))
US = Rules("bear-rebound-us", "us", "미국", "SPY", "SPY", "SPY", "SPY",
           "us_strategy_prices.csv", .15, None, .40, 30, 3, ("이격도", "신저가 멈춤"))
MARKETS = (KOREA, US)
STOPS = {"이격도": .92, "20일선 돌파": .93, "신저가 멈춤": .92}
COST = 0.0015
COLUMNS = {"open": "Open", "high": "High", "low": "Low", "close": "Close", "volume": "Volume"}


def signals(k2, ks, rules=KOREA):
    """One row per traded-index session with each entry condition."""
    c = k2.Close
    m = c.rolling(rules.ma).mean()
    peak = c.rolling(252, min_periods=1).max()
    above = ks.Close > ks.Close.rolling(150).mean()
    above = above.reindex(k2.index).fillna(False).astype(bool)
    d = pd.DataFrame({"종가": c, "이평": m, "고점252": peak, "낙폭": 1 - c / peak})
    d["하락장"] = c <= peak * (1 - rules.drop)
    d["이격도"] = d.하락장 & (c <= m * .9)
    d["평균거래량50"] = k2.Volume.shift(1).rolling(50).mean()
    d["거래량"] = k2.Volume
    if "20일선 돌파" in rules.kinds:
        d["20일선 돌파"] = d.하락장 & (c > m) & (c.shift(1) <= m.shift(1)) & (k2.Volume > d.평균거래량50)
    age = c.rolling(60).apply(lambda x: len(x) - 1 - int(np.argmin(x)), raw=True)
    d["150일선위"] = above
    d["신저가 멈춤"] = d.하락장 & (age >= 20) & above
    d["저점경과일"] = age
    d["직전20일최저종가"] = c.shift(1).rolling(20).min()
    d["비중"] = rules.weight if rules.deep is None else np.where(c <= peak * (1 - rules.deep), .40, rules.weight)
    return d


def run(k2, ks, start="1995-01-01", table=None, rules=KOREA):
    """Return the closed trades and the state after the last stored close."""
    d = signals(k2, ks, rules) if table is None else table
    C = d.종가.values
    O = k2.Open.fillna(k2.Close.shift(1)).values
    m, floor = d.이평.values, d.직전20일최저종가.values
    n = len(C)
    i = d.index.searchsorted(pd.Timestamp(start))
    trades = []
    while i < n:
        kind = next((x for x in rules.kinds if d[x].iloc[i]), None)  # Same-day signals follow this order.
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
            elif armed and below >= rules.exit_days:
                why = f"{rules.ma}일선 {'이틀' if rules.exit_days == 2 else '사흘'} 이탈"
            if why:
                break
        trade = dict(신호일=d.index[i], 자리=kind, 비중=float(d.비중.iloc[i]),
                     매수일=d.index[entry], 매수가=float(O[entry]), 손절가=float(stop))
        if why is None:
            return trades, dict(상태="보유 중", **trade, 아래연속=int(below), 위로올라섬=bool(armed))
        if q == n - 1:
            return trades, dict(상태="다음 날 시가 매도", 이유=why, **trade)
        exit_ = q + 1
        trades.append(dict(trade, 매도일=d.index[exit_], 매도가=float(O[exit_]), 이유=why,
                           수익=float(O[exit_] * (1 - COST) / (O[entry] * (1 + COST)) - 1)))
        i = exit_ + 1  # The sale day's close cannot open the next position.
    return trades, dict(상태="신호 대기" if d.하락장.iloc[-1] else "쉬는 중")


def index_frames(prices, rules=KOREA):
    """Split the stored long table into the traded and the trend OHLCV frames."""
    frames = []
    for symbol in (rules.target, rules.trend):
        frame = prices[prices.symbol.eq(symbol)].copy()
        frame["date"] = pd.to_datetime(frame.date)
        frame = frame.sort_values("date").drop_duplicates("date", keep="last").set_index("date")
        frames.append(frame.rename(columns=COLUMNS)[list(COLUMNS.values())].astype(float))
    return frames


def _num(value, digits=2):
    return round(float(value), digits) if np.isfinite(value) else None


def _day(value):
    return value.strftime("%Y-%m-%d")


def view(prices, expected_session=None, rules=KOREA):
    """Compact JSON for the Sites menu, or None when the stored history is too short."""
    k2, ks = index_frames(prices, rules)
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
    d = signals(k2, ks, rules)
    # The first year has no complete 252-day peak, so no trade may start there.
    start = max(pd.Timestamp("1995-01-01"), k2.index[0] + pd.DateOffset(years=1))
    trades, state = run(k2, ks, start=start, table=d, rules=rules)
    row, previous = d.iloc[-1], d.iloc[-2]
    close, ma = float(row.종가), float(row.이평)
    low60 = k2.Close.iloc[-60:]
    result = {
        "id": rules.id,
        "name": "하락장 반등",
        "market_key": rules.market,
        "market_label": rules.label,
        "target_name": rules.target_name,
        "trend_name": rules.trend_name,
        "rules": {
            "drop_pct": int(round(rules.drop * 100)),
            "deep_pct": int(round(rules.deep * 100)) if rules.deep else None,
            "weight_pct": int(round(rules.weight * 100)),
            "ma_days": rules.ma,
            "exit_days": rules.exit_days,
        },
        "as_of": _day(last),
        "stale": bool(expected_session and _day(last) < str(expected_session)),
        "history_from": _day(k2.index[0]),
        "close": _num(close),
        "market": {
            "bear": bool(row.하락장),
            "peak": _num(row.고점252),
            "drawdown_pct": _num(row.낙폭 * 100),
            "bear_line": _num(row.고점252 * (1 - rules.drop)),
            "deep_line": _num(row.고점252 * (1 - rules.deep)) if rules.deep else None,
            "weight_pct": int(round(row.비중 * 100)) if row.하락장 else None,
        },
        "spots": {
            "gap": {
                "on": bool(row["이격도"]),
                "ma": _num(ma),
                "gap_pct": _num((close / ma - 1) * 100),
                "level": _num(ma * .9),
            },
            "low": {
                "on": bool(row["신저가 멈춤"]),
                "days_since_low": int(row.저점경과일) if np.isfinite(row.저점경과일) else None,
                "low_close": _num(low60.min()),
                "above_ma150": bool(row["150일선위"]),
            },
        },
    }
    if "20일선 돌파" in rules.kinds:
        result["spots"]["cross"] = {
            "on": bool(row["20일선 돌파"]),
            "ma20": _num(ma),
            "was_below": bool(previous.종가 <= previous.이평),
            "above": bool(close > ma),
            "volume_pct": _num(row.거래량 / row.평균거래량50 * 100, 0),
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
            detail.update(exit_rule="ma", exit_line=_num(exit_line))
            if "아래연속" in state:
                detail.update(below_days=state["아래연속"], armed=state["위로올라섬"])
        detail["exit_gap_pct"] = _num((exit_line / close - 1) * 100)
    if "이유" in state:
        detail["reason"] = state["이유"]
    result["position"] = detail
    computed = [{"buy": _day(t["매수일"]), "sell": _day(t["매도일"]), "kind": t["자리"],
                 "weight_pct": int(round(t["비중"] * 100)), "return_pct": round(t["수익"] * 100, 1)}
                for t in trades]
    # Signals are judged from the first session on or after `start`.
    first_day = _day(k2.index[k2.index >= start][0]) if (k2.index >= start).any() else _day(last)
    result["history"] = strategy_history.rebound_history(rules.market, computed, first_day, _day(last))
    return result


def strategy_views(data, expected_sessions):
    """Every strategy and market the menu lists; `expected_sessions` is keyed by market.

    A market without usable prices is still listed as pending, so its fixed record shows.
    """
    results = []
    for rules in MARKETS:
        path = Path(data) / rules.prices_file
        result = None
        if path.exists():
            try:
                result = view(pd.read_csv(path, dtype={"symbol": str}), expected_sessions.get(rules.market), rules)
            except (OSError, ValueError, KeyError, AttributeError) as error:
                # One unreadable market never hides the other.
                print(f"::warning::Strategy market {rules.market} skipped ({type(error).__name__})")
        results.append(result or _pending(rules.id, "하락장 반등", rules.market, strategy_history.rebound_history(
            rules.market, [], strategy_history.THROUGH, strategy_history.THROUGH)))
    crash = _crash_buy(Path(data) / KOREA.prices_file, expected_sessions.get(KOREA.market))
    return results + [crash or _pending("crash-buy", "폭락 매수", KOREA.market, strategy_history.crash_history([strategy_history.CRASH_RUNNING]))]


def _pending(identifier, name, market, history):
    return {"id": identifier, "name": name, "market_key": market, "pending": True, "history": history}


def _crash_buy(path, expected_session):
    """「폭락 매수」 reads the same stored KOSPI closes as the Korea market above."""
    if not path.exists():
        return None
    try:
        prices = pd.read_csv(path, dtype={"symbol": str})
        closes = []
        for symbol in (KOREA.trend, KOREA.target):
            rows = prices[prices.symbol.eq(symbol)].drop_duplicates("date", keep="last")
            closes.append(pd.Series(rows.close.astype(float).values, pd.to_datetime(rows.date)).sort_index())
        kospi, kospi200 = closes
        return crash_view(kospi, expected_session, kospi200 if len(kospi200) else None)
    except (OSError, ValueError, KeyError, AttributeError) as error:
        print(f"::warning::Strategy crash-buy skipped ({type(error).__name__})")
        return None
