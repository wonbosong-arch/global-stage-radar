"""Weekly dashboard summary computed once in the snapshot from completed weekly Stage histories.

Every weekly figure uses completed weekly bars only. Past weeks come from the shared
Stage engine, which never reads later bars, so a mid-week republication cannot change them.
The browser receives this small summary and never downloads chart shards to compute it.
"""
from collections import Counter, defaultdict
from datetime import date, timedelta
from math import isfinite

import pandas as pd

from favorite_assets import asset_id
from stage_engine import ADVANCING_STAGES, STAGE_ORDER, classify_stage_history

TREND_WEEKS = 12
KEPT_WEEKS = TREND_WEEKS + 1
MIN_POOL = 5  # Sectors needed in one country and currency before percentile ranks mean anything.
LIST_LIMIT = 60
MOVER_LIMIT = 40

# Reusable common-sector mapping. Each country lists its representative ETF in a fixed
# priority order, so the representative never depends on returns. A country with no
# listed ETF for a sector is simply absent. Weakly related ETFs are not forced in:
# Japan machinery (not industrials), Korea/China sub-sectors, global ETFs and others.
COMMON_SECTORS = (
    ("반도체", {"미국": ("SOXX", "SMH"), "일본": ("2644", "213A"), "한국": ("091160",), "중국": ("512760",)}),
    ("은행", {"한국": ("091170",), "일본": ("1631", "1615"), "중국": ("512800", "512700")}),
    ("증권", {"한국": ("102970",), "중국": ("512880",)}),
    ("자동차", {"한국": ("091180",), "일본": ("1622",)}),
    ("헬스케어", {"미국": ("XLV",), "일본": ("1621",), "한국": ("244580",), "중국": ("512010",)}),
    ("에너지", {"미국": ("XLE",), "일본": ("1618",)}),
    ("건설", {"한국": ("117700",), "일본": ("1619",), "중국": ("516970",)}),
    ("소재·화학", {"미국": ("XLB",), "일본": ("1620",)}),
    ("철강·비철금속", {"한국": ("117680",), "일본": ("1623",), "중국": ("515210", "512400")}),
    ("정보기술", {"미국": ("XLK",), "일본": ("1626",), "중국": ("512720",)}),
    ("부동산", {"미국": ("XLRE",), "일본": ("1633",), "중국": ("512200",)}),
    ("유틸리티", {"미국": ("XLU",), "일본": ("1627",)}),
    ("필수소비재", {"미국": ("XLP",), "중국": ("512600", "515170")}),
    ("경기소비재", {"미국": ("XLY",), "중국": ("CHIQ",)}),
    ("통신·미디어", {"미국": ("XLC",), "중국": ("512980",)}),
)
# Reviewed and left out of the mapping: reason shown in the report, not in the UI.
EXCLUDED_SECTORS = {
    "게임·애니메이션": "일본 연구 ETF 1개뿐이며 가격 미확인",
    "산업재": "미국 XLI뿐. 일본 기계는 같은 업종이 아님",
    "금융(종합)": "미국 XLF뿐. 일본 금융(은행 제외)은 구성이 다름",
    "보험·배터리·인터넷": "한국 또는 중국 단독",
}
COUNTRY_ORDER = {"미국": 0, "한국": 1, "일본": 2, "중국": 3}
MARKET_EXCLUDED = {"QQQ"}  # Nasdaq-100 repeats the US market.


def week_start(value):
    day = pd.Timestamp(value).normalize()
    return (day - pd.Timedelta(days=day.weekday())).date().isoformat()


def number(value):
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if isfinite(result) else None


def stage_series(weekly):
    """Return the last weeks as {week start: (Stage label, 26-week return, close)}."""
    if weekly is None or len(weekly) == 0:
        return {}
    columns = set(weekly.columns)
    frame = weekly
    if "stage_label" not in columns:
        if not {"date", "open", "high", "low", "close"} <= columns:
            return {}
        frame = classify_stage_history(weekly)
    if "ret26_pct" not in frame.columns:
        frame = frame.assign(ret26_pct=frame.close.pct_change(26) * 100)
    series = {}
    for item in frame.tail(KEPT_WEEKS).itertuples():
        label = item.stage_label if item.stage_label in STAGE_ORDER else None
        series[week_start(item.date)] = (label, number(item.ret26_pct), number(item.close))
    return series


def weeks_for(reference):
    first = date.fromisoformat(week_start(reference))
    return [(first - timedelta(weeks=offset)).isoformat() for offset in range(KEPT_WEEKS)]


class Observation:
    """One listing's weekly record, usable only where its Stage was observed."""

    def __init__(self, row, series, weeks):
        self.row, self.series = row, series
        current = series.get(weeks[0])
        # The completed weekly bar decides. A daily close still missing for a market whose
        # newest session has not been collected yet must not drop its finished week.
        self.fresh = bool(row["price_available"]) and current is not None
        self.weeks = weeks

    def at(self, index):
        entry = self.series.get(self.weeks[index])
        if entry is None or entry[0] is None or (index == 0 and not self.fresh):
            return None
        return entry

    def stage2(self, index):
        entry = self.at(index)
        return None if entry is None else entry[0] in ADVANCING_STAGES

    def ret26(self, index):
        entry = self.at(index)
        return None if entry is None else entry[1]

    def ret(self, weeks):
        """Completed-week return over `weeks`; the 26-week value is the engine's own figure."""
        if weeks == 26:
            return self.ret26(0)
        now, before = self.at(0), self.at(weeks)
        if now is None or before is None or not now[2] or not before[2] or before[2] <= 0:
            return None
        return (now[2] / before[2] - 1) * 100

    def returns(self):
        return {str(weeks): self.ret(weeks) for weeks in (1, 4, 26)}


def pick_listings(rows, panel, weeks, qualifies):
    """One observation per listing; a usable current series beats a withheld duplicate."""
    chosen = {}
    for row in rows:
        if not qualifies(row):
            continue
        observation = Observation(row, panel.get(row["id"], {}), weeks)
        key = asset_id(row)
        rank = (observation.at(0) is None, row["scope"] != "operating")
        if key not in chosen or rank < chosen[key][0]:
            chosen[key] = (rank, observation)
    return [item for _, item in chosen.values()]


def ratio(count, total):
    return None if not total else count / total * 100


def summarize(observations):
    candidates = len(observations)
    current = [item for item in observations if item.stage2(0) is not None]
    both = [item for item in current if item.stage2(1) is not None]
    fixed = [item for item in observations if all(item.stage2(index) is not None for index in range(TREND_WEEKS))]
    now = ratio(sum(item.stage2(0) for item in both), len(both))
    before = ratio(sum(item.stage2(1) for item in both), len(both))
    entries = [item for item in both if item.stage2(0) and not item.stage2(1)]
    exits = [item for item in both if item.stage2(1) and not item.stage2(0)]
    trend = [
        ratio(sum(item.stage2(index) for item in fixed), len(fixed)) for index in reversed(range(TREND_WEEKS))
    ] if fixed else []
    return {
        "candidates": candidates,
        "current": len(current),
        "stage2": sum(item.stage2(0) for item in current),
        "ratio": ratio(sum(item.stage2(0) for item in current), len(current)),
        "compared": len(both),
        "compared_ratio": now,
        "delta": None if now is None else now - before,
        "trend": trend,
        "fixed": len(fixed),
        "entries": len(entries),
        "exits": len(exits),
        "entry_ids": ids(entries),
        "exit_ids": ids(exits),
    }


def ids(items):
    ordered = sorted(items, key=lambda item: (-(item.ret26(0) if item.ret26(0) is not None else -1e9), item.row["id"]))
    return [item.row["id"] for item in ordered[:LIST_LIMIT]]


def rank_of(values):
    """Competition ranking, best first; equal returns share a rank."""
    return {key: 1 + sum(other > value for other in values.values()) for key, value in values.items()}


def market_table(observations):
    """Country representatives ranked on USD-listed 26-week returns, never mixed currencies."""
    usable = [item for item in observations if item.ret26(0) is not None and item.row["currency"] == "USD"]
    pair = [item for item in usable if item.ret26(1) is not None]
    now = rank_of({item.row["id"]: item.ret26(0) for item in pair})
    before = rank_of({item.row["id"]: item.ret26(1) for item in pair})
    rows = []
    for item in usable:
        key = item.row["id"]
        rows.append({
            "id": key, "ret1w": item.ret(1), "ret4w": item.ret(4), "ret26": item.ret26(0), "stage": item.at(0)[0],
            "rank": now.get(key), "previous_rank": before.get(key),
            "change": before[key] - now[key] if key in now else None,
        })
    rows.sort(key=lambda entry: (-entry["ret26"], entry["id"]))
    return {"rows": rows, "compared": len(pair)}


def sector_country(row):
    market, exchange = row.get("market"), row.get("exchange")
    if market == "Global":
        return None
    if market == "중국 본토" or (market == "China" and exchange in {"SHS", "SZS"}):
        return "중국"
    if market == "China":
        return "중국(미국 상장)"
    if market in {"홍콩 상장 대형주", "홍콩 상장 중국기업", "Hong Kong"}:
        return "홍콩"
    return {"United States": "미국", "South Korea": "한국", "Japan": "일본", "India": "인도"}.get(market, market or None)


def sector_universe(rows, panel, weeks):
    priority = {symbol: index for _, countries in COMMON_SECTORS for symbols in countries.values()
                for index, symbol in enumerate(symbols)}
    candidates = pick_listings(rows, panel, weeks, lambda row: (
        row["asset_type_norm"] in {"sector_etf", "research_sector_etf"} and sector_country(row)
        and row["scope"] in {"operating", "japan-research", "china-research"}
    ))
    # One representative for the same country and sector, never chosen by return.
    best = {}
    for item in candidates:
        row = item.row
        key = (sector_country(row), row.get("sector"))
        rank = (priority.get(row["symbol"], 99), -int(row.get("history_rows") or 0), row["symbol"])
        if key not in best or rank < best[key][0]:
            best[key] = (rank, item)
    return [item for _, item in best.values()]


def percentile(rank, size):
    """Position inside a country pool: 100 is the strongest sector, 0 the weakest."""
    return (size - rank) / (size - 1) * 100


def leadership(observations):
    """Rank change as a percentile inside one country and currency, so pool size cannot bias it."""
    pools = defaultdict(list)
    for item in observations:
        if item.ret26(0) is not None and item.ret26(1) is not None and item.row["currency"]:
            pools[(sector_country(item.row), item.row["currency"])].append(item)
    moves = []
    for (country, _), pool in pools.items():
        if len(pool) < MIN_POOL:
            continue
        now = rank_of({item.row["id"]: item.ret26(0) for item in pool})
        before = rank_of({item.row["id"]: item.ret26(1) for item in pool})
        for item in pool:
            key = item.row["id"]
            moves.append({
                "id": key, "country": country, "ret1w": item.ret(1), "ret26": item.ret26(0),
                "stage": item.at(0)[0], "stage2": item.stage2(0), "previous_stage2": item.stage2(1),
                "percentile": percentile(now[key], len(pool)),
                "change": percentile(now[key], len(pool)) - percentile(before[key], len(pool)),
                "rank": now[key], "previous_rank": before[key], "pool": len(pool),
            })
    stronger = sorted((entry for entry in moves if entry["stage2"] and entry["change"] > 0),
                      key=lambda entry: (-entry["change"], entry["id"]))
    weaker = sorted((entry for entry in moves if entry["previous_stage2"] and entry["change"] < 0),
                    key=lambda entry: (entry["change"], entry["id"]))
    return {
        "strengthening": stronger[:MOVER_LIMIT], "weakening": weaker[:MOVER_LIMIT], "compared": len(moves),
        "countries": sorted({entry["country"] for entry in moves}), "min_pool": MIN_POOL,
    }


def strongest(entries):
    """Pick the leader inside the largest group sharing one currency, or report no basis."""
    groups = defaultdict(list)
    for entry in entries:
        if entry["ret26"] is not None:
            groups[entry["currency"]].append(entry)
    usable = [group for group in groups.values() if len(group) >= 2]
    if not usable:
        return None
    group = max(usable, key=lambda members: (len(members), members[0]["currency"] == "USD"))
    leader = max(group, key=lambda entry: (entry["ret26"], entry["id"]))
    return {"id": leader["id"], "country": leader["country"], "ret26": leader["ret26"],
            "currency": leader["currency"], "basis": len(group), "total": len(entries)}


def global_sectors(rows, panel, weeks):
    by_symbol = defaultdict(list)
    for row in rows:
        if row["asset_type_norm"] in {"sector_etf", "research_sector_etf"}:
            by_symbol[row["symbol"]].append(row)
    result = []
    for name, countries in COMMON_SECTORS:
        entries = []
        for country, symbols in countries.items():
            observations = []
            for symbol in symbols:
                observations = pick_listings(by_symbol.get(symbol, []), panel, weeks, lambda row: True)
                observations = [item for item in observations if item.at(0) is not None]
                if observations:
                    break
            if not observations:
                continue
            item = observations[0]
            entries.append({
                "id": item.row["id"], "country": country, "currency": item.row["currency"],
                "stage2": item.stage2(0), "previous_stage2": item.stage2(1), "ret26": item.ret26(0),
                "ret": item.returns(),
            })
        both = [entry for entry in entries if entry["previous_stage2"] is not None]
        count = sum(entry["stage2"] for entry in entries)
        result.append({
            "name": name, "markets": len(entries), "stage2_markets": count,
            "ratio": ratio(count, len(entries)),
            "delta": sum(entry["stage2"] for entry in both) - sum(entry["previous_stage2"] for entry in both)
            if both else None,
            "delta_basis": len(both),
            "strongest": strongest(entries), "entries": sorted(entries, key=lambda entry: entry["country"]),
        })
    eligible = [item for item in result if item["markets"] >= 2]
    eligible.sort(key=lambda item: (-item["stage2_markets"], -item["ratio"],
                                    -(item["delta"] if item["delta"] is not None else -99), item["name"]))
    return {
        "rows": eligible, "eligible": len(eligible),
        "comparable": [item["name"] for item in eligible],
        "countries": sorted({entry["country"] for item in eligible for entry in item["entries"]},
                            key=lambda name: (name not in COUNTRY_ORDER, COUNTRY_ORDER.get(name, 0), name)),
        "excluded": EXCLUDED_SECTORS,
    }


def build_dashboard(rows, panel, reference):
    weeks = weeks_for(reference)
    markets = pick_listings(rows, panel, weeks, lambda row: (
        row.get("market_menu_group") == "국가" and row["asset_type_norm"] == "market_etf"
        and row["symbol"] not in MARKET_EXCLUDED and row["scope"] == "operating"
    ))
    sectors = sector_universe(rows, panel, weeks)
    stocks = pick_listings(rows, panel, weeks, lambda row: (
        row["asset_type_norm"] == "stock" and bool(row.get("market"))
        and (row["scope"] == "operating" or row.get("stage2_research_comparable") is True)
    ))
    stock_markets = Counter(item.row["market"] for item in stocks if item.stage2(0) is not None)
    summaries = {"markets": summarize(markets), "sectors": summarize(sectors), "stocks": summarize(stocks)}
    return {
        "week": date.fromisoformat(weeks[0]).isoformat(),
        "week_end": (date.fromisoformat(weeks[0]) + timedelta(days=4)).isoformat(),
        "weeks": list(reversed(weeks[:TREND_WEEKS])),
        "week_ends": [(date.fromisoformat(week) + timedelta(days=4)).isoformat() for week in reversed(weeks[:TREND_WEEKS])],
        **summaries,
        "stock_markets": [[name, count] for name, count in stock_markets.most_common(6)],
        "market_table": market_table(markets),
        "leadership": leadership(sectors),
        "global_sectors": global_sectors(rows, panel, weeks),
    }
