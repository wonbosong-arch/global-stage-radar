"""Fixed past results for the 「하락장」 screen (docs/strategy-bear-market.md).

Rule replays on past prices, not real trades. The owner's research session supplied
them with data through 2026-12-10. GSR's own stored bars replace the later rebound
trades (from 2008 in Korea, 2013 in the US); the earlier ones cannot be recomputed from them.
"""
from __future__ import annotations

from datetime import date

THROUGH = "2026-12-10"
# First buy date from which GSR's stored bars replace the fixed trades. KIS SPY bars before
# late 2012 are dividend-adjusted even when asked unadjusted, so they cannot replay the rule.
GSR_FROM = {"kr": "2008-01-01", "us": "2013-01-01"}
# buy~sell (YYMMDD), signal+weight (이=이격도, 2=20일선 돌파, 신=신저가 멈춤), return %
KOREA_REBOUND = """
960802~960805 225 -2.0/960930~961007 225 -2.7/961221~961224 225 -2.6/970111~970129 225 +0.2
970201~970224 225 -2.3/970327~970424 225 +4.3/970428~970508 신25 -3.1/970516~970624 225 +9.1
971028~971101 이25 -8.4/971106~971108 225 -10.6/971122~971125 225 -13.0/971127~971202 이40 -12.1
971204~971210 이40 +5.6/971213~971226 이40 +2.7/980106~980213 240 +32.1/980228~980310 신25 -9.2
980312~980324 신25 -6.5/980403~980416 이25 +4.4/980507~980526 이40 -14.9/980528~980611 이40 +2.1
980613~980622 이40 +5.4/980702~980713 240 -4.6/980716~980805 240 +5.4/980819~980831 이40 +4.3
981008~990125 240 +74.1/990223~990224 신25 -1.2/990226~990518 신25 +43.0/991006~991217 이25 +21.5
000229~000315 이25 -1.2/000418~000512 이25 +3.1/000601~000720 225 +7.7/000731~000825 이25 +4.3
000918~001013 이40 -13.6/001018~001122 이40 +6.0/001128~001130 240 -5.1/010105~010207 240 +4.3
010215~010223 225 -6.1/010419~010608 225 +6.0/010612~010621 신25 -2.3/010625~010627 신25 -2.0
010629~010709 신25 -5.2/010802~010831 225 -2.7/010913~011219 이25 +33.3/020627~020723 이25 -1.0
021011~021113 이25 +9.0/021118~021218 225 +3.6/030102~030210 이25 -10.2/030321~030402 225 -5.5
030513~030923 신25 +13.6/040518~040607 이25 +8.7/080123~080213 이25 +0.4/080724~080806 225 -2.4
080916~080918 225 +0.0/080922~081002 225 -2.2/081013~081023 이25 -14.7/081027~081110 이40 +21.7
081121~081203 이40 +11.4/081209~090119 240 +1.8/090303~090528 이40 +33.4/090601~091007 신25 +18.5
110810~110822 이25 -8.0/111010~111114 225 +6.5/190110~190305 225 +5.6/200316~200319 이25 -10.3
200323~200629 이25 +38.7/221125~221207 신25 -2.9/230116~230223 신25 +0.8/250410~250805 이25 +34.7
260401~260709 신25 +51.8/260714~260729 이25 -11.0/260731~260904 이40 +18.3/260908~261013 신25 -12.9
261015~261109 이25 -11.7
"""
# Every SPY position carries 40%.
US_REBOUND = """
980901~981005 이40 +3.4/010322~010613 이40 +12.3/010918~020116 이40 +9.2/020719~020906 이40 +3.1
021129~021216 신40 -5.5/030106~030127 신40 -6.3/030409~030806 신40 +9.1/080930~081008 이40 -14.3
081010~081110 이40 +9.4/081120~081226 이40 +8.5/090224~090306 이40 -8.1/090310~090624 이40 +29.3
090626~090708 신40 -3.8/090710~090713 신40 +0.4/090715~100125 신40 +19.7/110809~110907 이40 +3.8
181226~190510 이40 +20.7/200310~200313 이40 -7.8/200317~200324 이40 -4.6/200326~200915 이40 +36.3
221114~221216 신40 -3.2/230111~230222 신40 +1.6/230323~230810 신40 +13.1/250407~251118 이40 +34.9
"""
RECORDS = {"kr": (KOREA_REBOUND, "1996-01"), "us": (US_REBOUND, "1993-01")}
KINDS = {"이": "이격도", "2": "20일선 돌파", "신": "신저가 멈춤"}

# KOSPI crash cycles before the current one: steps reached (%, date, KOSPI close), and the
# gain added to the account when KOSPI200 was simply held two years (no switch, no cost).
CRASH_CYCLES = (
    {"year": 1997, "reference": 792.29, "end": "1999-10-31", "invested_pct": 40, "added_pct": 56.8,
     "steps": [(40, "1997-10-31", 470.79), (50, "1997-12-01", 393.16), (60, "1998-05-26", 311.99)]},
    {"year": 2000, "reference": 1059.04, "end": "2002-09-15", "invested_pct": 30, "added_pct": 6.3,
     "steps": [(40, "2000-09-15", 628.20), (50, "2000-10-13", 524.60)]},
    {"year": 2003, "reference": 937.61, "end": "2005-03-05", "invested_pct": 20, "added_pct": 16.7,
     "steps": [(40, "2003-03-05", 560.26)]},
    {"year": 2008, "reference": 2064.85, "end": "2010-10-16", "invested_pct": 30, "added_pct": 20.5,
     "steps": [(40, "2008-10-16", 1213.78), (50, "2008-10-24", 938.75)]},
)
# The cycle running at THROUGH, shown only until GSR holds its own KOSPI closes.
CRASH_RUNNING = {"year": 2026, "reference": 9114.55, "end": "2028-11-05", "invested_pct": 20, "added_pct": None,
                 "steps": [(40, "2026-11-05", 5383.80)]}


def _date(text):
    year = int(text[:2])
    return date(year + (1900 if year >= 50 else 2000), int(text[2:4]), int(text[4:])).isoformat()


def fixed_trades(market):
    trades = []
    for item in RECORDS[market][0].replace("\n", "/").split("/"):
        if not item:
            continue
        span, code, gain = item.split()
        buy, sell = span.split("~")
        trades.append({"buy": _date(buy), "sell": _date(sell), "kind": KINDS[code[0]],
                       "weight_pct": int(code[1:]), "return_pct": float(gain)})
    return trades


def summarize(trades):
    """Totals over finished trades: each moves the account by its weight times its return."""
    account = top = 1.0
    worst_fall = 0.0
    losing = longest = 0
    for trade in trades:
        account *= 1 + trade["weight_pct"] / 100 * trade["return_pct"] / 100
        top = max(top, account)
        worst_fall = min(worst_fall, account / top - 1)
        losing = 0 if trade["return_pct"] >= 0 else losing + 1
        longest = max(longest, losing)
    return {
        "count": len(trades),
        "wins": sum(trade["return_pct"] >= 0 for trade in trades),
        "big_wins": sum(trade["return_pct"] > 15 for trade in trades),
        "worst_pct": min((trade["return_pct"] for trade in trades), default=None),
        "losing_streak": longest,
        "account_pct": round((account - 1) * 100, 1),
        "max_fall_pct": round(worst_fall * 100, 1),
    }


def crash_history(replayed):
    """The four fixed cycles, then the ones GSR's own closes show after them.

    `replayed` holds cycles from strategy_crash_buy as dicts with the same keys.
    """
    later = [cycle for cycle in replayed if cycle["steps"][0][1] > CRASH_CYCLES[-1]["end"]]
    return {"cycles": [dict(cycle) for cycle in CRASH_CYCLES] + later}


def rebound_history(market, computed, first_day, as_of):
    """Fixed trades before GSR's own replay can start, then the replayed ones."""
    cutoff = max(GSR_FROM[market], first_day)
    trades = [trade for trade in fixed_trades(market) if trade["buy"] < cutoff]
    trades += [trade for trade in computed if trade["buy"] >= cutoff]
    return {"from": RECORDS[market][1], "through": as_of, "fixed_before": cutoff,
            "summary": summarize(trades), "trades": trades}
