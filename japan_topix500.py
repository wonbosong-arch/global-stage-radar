"""Validate a dated JPX roster for the existing private Japan research pipeline."""
from collections import Counter
from datetime import date, datetime
from gzip import GzipFile
from hashlib import sha256
from io import BytesIO
import json
import re

import pandas as pd

from japan_sector_research import overlay_private_japan_prices, read_private_japan_prices

JPX_LIST = "https://www.jpx.co.jp/english/markets/statistics-equities/misc/01.html"
JPX_FILE = JPX_LIST.rsplit("/", 1)[0] + "/tvdivq0000001vg2-att/data_e.xlsx"
JPX_TAXONOMY = "https://www.jpx.co.jp/english/markets/indices/factsheets/files/e_000_fac2_sector.pdf"
TOPIX_ROSTER = "topix500.json"
TOPIX_PRICES = "topix500_prices.csv.gz"
BATCH_SIZE = 75
TIERS = {"Core30": 30, "Large70": 70, "Mid400": 400}
SIZE_CODES = {"1": "Core30", "2": "Large70", "4": "Mid400"}
SIZE_LABELS = {f"topix{tier.lower()}": tier for tier in TIERS}
# JPX's 2026-11-30 workbook lists 401 Mid400 members under both the code and name.
# The index name is retained and every verified listing is included.
OBSERVED_TIER_COUNTS = {"2026-11-30": {**TIERS, "Mid400": 401}}
LOCAL_CODE = re.compile(r"[0-9][0-9A-Z]{3}")
# JPX taxonomy referenced in research PR #234. Group 01 uses ETF 1617, through 17 / 1633.
TOPIX17 = {
    code: group
    for group, codes in enumerate((
        "0050 3050", "1050 3300", "2050 3400 3550", "3100 3150 3200", "3250",
        "3350 3700", "3450 3500", "3600", "3650 3750", "3800 5250 9050",
        "4050", "5050 5100 5150 5200", "6050", "6100", "7050", "7100 7150 7200",
        "8050",
    ), start=1)
    for code in codes.split()
}
ETF_BENCHMARKS = {str(1616 + group) for group in TOPIX17.values()}


class RosterError(ValueError):
    """Validation error whose message contains only safe aggregate evidence."""


def normalized_date(value):
    value = str(value).strip().removesuffix(".0")
    if re.fullmatch(r"\d{8}", value):
        return datetime.strptime(value, "%Y%m%d").date().isoformat()
    return date.fromisoformat(value.split(" ")[0]).isoformat()


def numeric_code(value, width):
    value = str(value).strip().removesuffix(".0")
    return value.zfill(width) if value.isdecimal() else ""


def build_roster(frame, payload, source, master, today):
    """Extract members by the official size category and retain evidence for review."""
    # JPX's English publication has used both Code and Local Code as headers.
    names = {str(column).strip().casefold(): column for column in frame.columns}

    def column(*labels):
        for label in labels:
            if label.casefold() in names:
                return names[label.casefold()]
        raise RosterError("JPX roster column missing")

    relevant = frame.loc[:, [
        column("Date", "Effective Date"), column("Code", "Local Code"),
        column("Company Name", "Name (English)"), column("33 Sector(Code)"),
        column("33 Sector(name)"), column("17 Sector(Code)"), column("Size Code (New Index Series)"),
        column("Size (New Index Series)"),
    ]].fillna("")
    records = []
    dates = set()
    for raw_date, symbol, name, sector33, sector_name, group, size_code, size in relevant.itertuples(index=False, name=None):
        tier = SIZE_LABELS.get(re.sub(r"\s+", "", str(size)).lower())
        if tier != SIZE_CODES.get(numeric_code(size_code, 1).lstrip("0")):
            raise RosterError("JPX size code and label disagree")
        if tier is None:
            continue
        dates.add(normalized_date(raw_date))
        symbol = str(symbol).strip().upper().removesuffix(".0")
        records.append({
            "symbol": symbol, "name": str(name).strip(), "tier": tier,
            "sector33": numeric_code(sector33, 4), "sector_name": str(sector_name).strip(),
            "sector17": numeric_code(group, 2), "kis_master": symbol in master,
        })
    if len(dates) != 1:
        raise RosterError("JPX TOPIX 500 dates disagree")
    result = {"as_of": dates.pop(), "source": source, "sha256": sha256(payload).hexdigest(),
              "scheduled": False, "members": sorted(records, key=lambda row: row["symbol"])}
    return read_roster(json.dumps(result).encode(), today)


def read_roster(payload, today):
    if payload is None:
        return None
    roster = json.loads(payload)
    as_of = roster["as_of"]
    source = roster["source"]
    if (normalized_date(as_of) != as_of or as_of > today.isoformat()
            or not source.startswith("https://www.jpx.co.jp/english/markets/statistics-equities/misc/")
            or not re.fullmatch(r"[a-f0-9]{64}", roster["sha256"])
            or type(roster["scheduled"]) is not bool):
        raise RosterError("Invalid JPX TOPIX 500 source evidence")
    members = roster["members"]
    expected = OBSERVED_TIER_COUNTS.get(as_of, TIERS)
    counts = Counter(row["tier"] for row in members)
    if counts != expected:
        raise RosterError("JPX TOPIX size counts differ from the verified totals")
    if (len({row["symbol"] for row in members}) != len(members)
            or any(not LOCAL_CODE.fullmatch(row["symbol"]) or row["name"] in {"", "-", "N/A"}
                   or type(row["kis_master"]) is not bool for row in members)):
        raise RosterError("JPX TOPIX membership has a duplicate or invalid listing identity")
    return roster


def sector_mapping(member):
    sector = member["sector33"]
    group = TOPIX17.get(sector)
    name = member["sector_name"]
    if group is None or member["sector17"] != f"{group:02d}" or name in {"", "-", "N/A"}:
        return {}
    return {"sector": name, "sector33_code": sector, "sector_benchmark": str(1616 + group)}


def stored_roster(store, today):
    payload, _ = store.get(TOPIX_ROSTER, missing_ok=True, legacy_path_ok=True)
    return read_roster(payload, today)


def merge_stock_prices(topix, legacy):
    """Prefer the newest entire history and keep the legacy series on a tie."""
    if legacy.empty:
        return topix
    topix_dates = topix.groupby("symbol").date.max()
    legacy_dates = legacy.groupby("symbol").date.max().reindex(topix_dates.index).fillna("")
    newer = topix_dates[topix_dates.gt(legacy_dates)].index
    return overlay_private_japan_prices(legacy, topix.loc[topix.symbol.isin(newer)])


def read_topix_prices(payload, as_of_date, cutoff):
    if payload is None:
        return read_private_japan_prices(None, as_of_date, cutoff)
    limit = 64 * 1024 * 1024
    with GzipFile(fileobj=BytesIO(payload)) as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Private TOPIX price history exceeds size limit")
    # Keep admitted history through a later roster update or a temporary exclusion.
    return read_private_japan_prices(data, as_of_date, cutoff, symbols=JapaneseListingCodes())


class JapaneseListingCodes:
    def __contains__(self, value):
        return isinstance(value, str) and LOCAL_CODE.fullmatch(value) is not None
