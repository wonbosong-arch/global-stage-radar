"""「폭락 매수」 strategy rules (docs/strategy-crash-buy.md). Steps are judged on KOSPI closes.

The state is computed from stored index closes. It knows no account, so it never
sizes the later switch into leading stocks and places no orders.
"""
from __future__ import annotations

import pandas as pd

import strategy_history

# Fall from the fixed reference peak -> share of the account bought there.
STEPS = {.40: .20, .50: .10, .60: .10, .70: .10, .80: .10}
HOLD_YEARS = 2


def cycles(close, start=None):
    """Replay every crash cycle. Returns (cycles, locked) after the last close."""
    peak = close.rolling(252, min_periods=1).max()
    first = close.index[0] if start is None else start
    result, current, locked = [], None, False
    for day, price in close.items():
        if day < first:
            continue
        # A new 252-session high close after a cycle started opens the next one.
        if locked and price >= peak[day]:
            locked = False
        if current is None and not locked and price <= peak[day] * (1 - min(STEPS)) + 1e-9:
            reference = float(peak[day])
            current = dict(reference=reference, buys={}, first_buy=day,
                           due=day + pd.DateOffset(years=HOLD_YEARS), sold=None)
            result.append(current)
            locked = True
        if current is None:
            continue
        if day >= current["due"]:
            current["sold"] = day
            current = None
            continue
        for step in STEPS:
            if step not in current["buys"] and price <= current["reference"] * (1 - step) + 1e-9:
                current["buys"][step] = (day, float(price))
    return result, locked


def _num(value):
    # Half-way levels such as 4557.275 round up despite binary float error.
    return round(float(value) + 1e-9, 2)


def _day(value):
    return value.strftime("%Y-%m-%d")


def _record(cycle, close, target=None):
    """A replayed cycle in the shape of strategy_history.CRASH_CYCLES.

    Steps are KOSPI levels; the gain is that of the bought index (`target`, KOSPI200).
    """
    steps = [(int(round(step * 100)), _day(day), _num(price)) for step, (day, price) in sorted(cycle["buys"].items())]
    sold = cycle["sold"]
    added = None
    if sold is not None:
        held = close if target is None else target.reindex(close.index).ffill()
        added = round(sum(STEPS[step] * (float(held[sold]) / float(held[day]) - 1)
                          for step, (day, _) in cycle["buys"].items()) * 100, 1)
    return {"year": cycle["first_buy"].year, "reference": _num(cycle["reference"]), "end": _day(cycle["due"]),
            "invested_pct": int(round(sum(STEPS[step] for step in cycle["buys"]) * 100)),
            "added_pct": added, "steps": steps}


def view(close, expected_session=None, target=None):
    """Compact JSON for the Sites menu, or None when the stored history is too short."""
    close = close.dropna().sort_index()
    if expected_session:
        close = close[close.index <= pd.Timestamp(expected_session)]
    if len(close) < 252:
        return None
    last, price = close.index[-1], float(close.iloc[-1])
    # The first year has no complete 252-session peak, so no cycle may start there.
    history, locked = cycles(close, close.index[0] + pd.DateOffset(years=1))
    latest = history[-1] if history else None
    # The sale day still belongs to its cycle.
    active = latest if latest and latest["sold"] in (None, last) else None
    peak = float(close.iloc[-252:].max())
    reference = active["reference"] if active else peak
    steps = []
    for step in STEPS:
        level = reference * (1 - step)
        bought = active["buys"].get(step) if active else None
        steps.append({
            "drop_pct": int(round(step * 100)),
            "weight_pct": int(round(STEPS[step] * 100)),
            "price": _num(level),
            "gap_pct": _num((level / price - 1) * 100),
            "date": _day(bought[0]) if bought else None,
            "close": _num(bought[1]) if bought else None,
        })
    ma100 = float(close.iloc[-100:].mean())
    return {
        "id": "crash-buy",
        "name": "폭락 매수",
        "market_key": "kr",
        "market_label": "한국",
        "as_of": _day(last),
        "stale": bool(expected_session and _day(last) < str(expected_session)),
        "history_from": _day(close.index[0]),
        "close": _num(price),
        "state": "진행 중" if active else "대기 중",
        "locked": bool(locked and not active),
        "peak": _num(peak),
        "drawdown_pct": _num((1 - price / peak) * 100),
        "reference_peak": _num(reference),
        "steps": steps,
        "first_buy": _day(active["first_buy"]) if active else None,
        "end_date": _day(active["due"]) if active else None,
        "selling_today": bool(active and active["sold"] == last),
        "ma100": _num(ma100),
        "above_ma100": bool(price > ma100),
        "history": strategy_history.crash_history([_record(cycle, close, target) for cycle in history]),
    }
