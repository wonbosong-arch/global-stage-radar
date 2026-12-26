"""Official CSI 800 and HSCI rosters for private Mainland and Hong Kong stock research.

The roster, its sector evidence and prices stay in the authenticated Sites store.
Nothing here writes constituent lists or prices to the public repository.
"""
from collections import Counter
from datetime import date, datetime
from gzip import GzipFile
from hashlib import sha256
from io import BytesIO
import json
import re
from zipfile import BadZipFile, ZipFile

import pandas as pd

from market_data import PRICE_COLUMNS
from stage_engine import weekly_bars
from trading_calendar import get_calendar

CSI_CONS = "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/{code}cons.xls"
CSI_FUNDS = "https://www.csindex.com.cn/#/indices/indexProduct"
CSI800 = "000906"
CONNECT_LISTS = {
    "SHS": "https://www.hkex.com.hk/-/media/HKEX-Market/Mutual-Market/Stock-Connect/Eligible-Stocks/"
           "View-All-Eligible-Securities/SSE_Securities.csv",
    "SZS": "https://www.hkex.com.hk/-/media/HKEX-Market/Mutual-Market/Stock-Connect/Eligible-Stocks/"
           "View-All-Eligible-Securities/SZSE_Securities.csv",
}
HSI_API = "https://www.hsi.com.hk/api/wsit-hsi-ddoc-ea-public-website-proxy/v1/"
HSI_REPORTS = HSI_API + "product-data/pub/series/metadata/v2?data=dailyReport&seriesCode={series}"
HSI_COUNT = HSI_API + "product-data/pub/constituent/metadata/v2?data=rt&seriesCode={series}&language=en-hk"
HSI_DOWNLOAD = HSI_API + "content/gcs/download"
HSCI = "hsci"
KIS_MASTERS = {
    exchange: f"https://new.real.download.dws.co.kr/common/master/{exchange.lower()}mst.cod.zip"
    for exchange in ("SHS", "SZS", "HKS")
}
ROSTER = "china_stocks.json"
PRICE_FILES = {exchange: f"china_stock_prices_{exchange.lower()}.csv.gz" for exchange in ("SHS", "SZS", "HKS")}
CALENDARS = {"SHS": "XSHG", "SZS": "XSHG", "HKS": "XHKG"}
CURRENCIES = {"SHS": "CNY", "SZS": "CNY", "HKS": "HKD"}
MAINLAND_BENCHMARK = "510300"
# 2800 tracks the Hang Seng Index of all Hong Kong-listed large caps, the
# wide scope that already serves HK sector relative strength. 2828 covers
# only Mainland enterprises (H shares, red chips and P chips), a subset of HSCI.
HK_BENCHMARK = "02800"
BATCH_SIZE = 150
EXPECTED_CSI800 = 800
HSCI_RANGE = (450, 800)
HSCI_COUNT_TOLERANCE = 2
# A fresh Stock Connect list may not remove more buyable listings than this at once.
CONNECT_DROP_LIMIT = 30
CONNECT_DROP_SHARE = 0.05

# Tracked indexes from CSI's official fund-index product list, checked
# 2026-12-08. Order resolves funds tracking the same index: 512800 is the
# documented bank representative and 512170 the original medical-service fund.
MAINLAND_SECTOR_INDEXES = {
    "512800": "399986", "512700": "399986", "512010": "000913", "512760": "990001",
    "512720": "930651", "512880": "399975", "512980": "399971", "512600": "000932",
    "512200": "931775", "512400": "000819", "515030": "399976", "512580": "000827",
    "512660": "399967", "512690": "399987", "512620": "000949", "515050": "931079",
    "515220": "399998", "515120": "931152", "512480": "H30184", "512170": "399989",
    "159828": "399989", "515070": "930713", "515210": "930606", "516150": "930598",
    "516160": "399808", "516970": "399995", "515880": "931160", "512290": "930726",
    "515170": "000815", "515650": "931139", "515790": "931151", "159526": "H30590",
    "560780": "931743", "516110": "H30015", "159667": "931866", "159996": "930697",
    "159883": "H30217", "561560": "H30199", "516020": "000813", "512630": "931594",
    "560280": "931752", "159745": "931009", "561360": "H30198", "562800": "930632",
    "517520": "931238", "159766": "930633", "159852": "930601", "516510": "930851",
    "159851": "930986", "560080": "930641", "510230": "000018",
}
# Not CSI indexes; no official constituent file was found, so no stock links.
MAINLAND_UNLINKED_ETFS = {"561380": "Hang Seng China A Power Grid Equipment",
                          "159755": "CNI New Energy Vehicle Battery", "159732": "CNI Consumer Electronics"}
# Hang Seng series with a public daily constituent report and an existing HK fund.
HK_SECTOR_SERIES = {"03069": "hsbio", "03033": "hstech"}
HS_INDUSTRIES = (
    "Information Technology", "Consumer Discretionary", "Consumer Staples", "Properties and Construction",
    "Telecommunications", "Conglomerates", "Healthcare", "Financials", "Industrials", "Materials",
    "Utilities", "Energy",
)
# Hang Seng reports spell some industries with "&" or split words ("Health Care"); match those
# spellings and keep the canonical names above.
_INDUSTRY_PATTERNS = {name: re.escape(name).replace(r"\ ", r"\s*") for name in HS_INDUSTRIES}
_INDUSTRY_PATTERNS["Properties and Construction"] = r"Properties\s*(?:and|&|&amp;)\s*Construction"
_INDUSTRY_PATTERNS["Healthcare"] = r"Health\s*-?\s*[Cc]are"
_INDUSTRY_PATTERNS["Telecommunications"] = r"Telecommunications?(?:\s+Services)?"
_INDUSTRY = re.compile(r"(?<![A-Za-z])(" + "|".join(_INDUSTRY_PATTERNS.values()) + r")(?![A-Za-z])")


def _industry_name(text):
    for name, pattern in _INDUSTRY_PATTERNS.items():
        if re.fullmatch(pattern, text):
            return name
    raise RosterError("Hang Seng constituent industry not recognised")


def _shape(text):
    """Text layout with letters, digits and CJK masked, so a failure log carries no constituent names."""
    text = re.sub(r"[A-Za-z]", "a", re.sub(r"\d", "9", _CJK.sub("C", text)))
    return " ".join(text.split())[:160]
_HK_CODE = re.compile(r"\b(\d{1,5})\.HK\b")
_MAIN_SECTION = re.compile(r"Hang\s*Seng\s*Composite\s*Index\s*$")
_CJK = re.compile(r"[　-鿿＀-￯]")
EXCHANGE_NAMES = {"shanghai stock exchange": "SHS", "shenzhen stock exchange": "SZS",
                  "hong kong exchanges and clearing ltd": "HKS", "hong kong stock exchange": "HKS"}


class RosterError(ValueError):
    """Validation error whose message carries only aggregate evidence."""


def _iso(value):
    value = str(value).strip().removesuffix(".0")
    if re.fullmatch(r"\d{8}", value):
        return datetime.strptime(value, "%Y%m%d").date().isoformat()
    return date.fromisoformat(value[:10]).isoformat()


def parse_csi_constituents(payload, other_venues_ok=False):
    """Return (as_of, {(exchange, symbol): english_name}) from a CSI cons.xls file.

    Sector indexes may hold listings outside Shanghai, Shenzhen and Hong Kong (for example
    Beijing); with ``other_venues_ok`` those rows are left out, since no CSI 800 stock can match them.
    """
    try:
        frame = pd.read_excel(BytesIO(payload), dtype=str, engine="xlrd")
    except Exception as error:
        raise RosterError("CSI constituent file could not be read") from error
    columns = {}
    for column in frame.columns:
        label = re.sub(r"\s+", "", str(column)).lower()
        for key, token in (("date", "date"), ("code", "constituentcode"), ("name", "constituentname(eng)"),
                           ("exchange", "exchange(eng)")):
            if label.endswith(token):
                columns[key] = column
    if set(columns) != {"date", "code", "name", "exchange"}:
        raise RosterError("CSI constituent columns changed")
    frame = frame.fillna("")
    dates = {_iso(value) for value in frame[columns["date"]]}
    members = {}
    for code, name, exchange in frame[[columns["code"], columns["name"], columns["exchange"]]].itertuples(
            index=False, name=None):
        venue = EXCHANGE_NAMES.get(" ".join(str(exchange).split()).lower())
        code = str(code).strip().removesuffix(".0")
        if venue is None and other_venues_ok:
            continue
        if venue in {"SHS", "SZS"}:
            code = code.zfill(6)
            valid = re.fullmatch(r"\d{6}", code)
        else:
            code = code.zfill(5)
            valid = venue == "HKS" and re.fullmatch(r"\d{5}", code)
        if not valid or (venue, code) in members:
            raise RosterError(f"CSI constituent identity is invalid or duplicated (exchange {str(exchange).strip()!r})")
        members[venue, code] = str(name).strip()
    if len(dates) != 1 or not members:
        raise RosterError("CSI constituent dates disagree")
    return dates.pop(), members


def parse_connect_list(payload):
    """Return (updated, {symbol: instrument_type}) from an HKEX Northbound buy-and-sell list."""
    text = payload.decode("utf-16") if payload[:2] in {b"\xff\xfe", b"\xfe\xff"} else payload.decode("utf-8-sig")
    updated = re.search(r"Updated:\s*(\d{1,2} [A-Za-z]+ \d{4})", text)
    lines = text.splitlines()
    header = next((index for index, line in enumerate(lines) if "Stock Code" in line and "Instrument" in line), None)
    if updated is None or header is None:
        raise RosterError("HKEX Stock Connect list layout changed")
    separator = "\t" if "\t" in lines[header] else ","
    names = [part.strip().strip('"') for part in lines[header].split(separator)]
    try:
        code_index = next(index for index, name in enumerate(names) if name.endswith("Stock Code")
                          and not name.startswith("CCASS"))
        type_index = names.index("Instrument Type")
    except (StopIteration, ValueError) as error:
        raise RosterError("HKEX Stock Connect columns changed") from error
    eligible = {}
    for line in lines[header + 1:]:
        parts = [part.strip().strip('"') for part in line.split(separator)]
        if len(parts) <= max(code_index, type_index) or not re.fullmatch(r"\d{6}", parts[code_index]):
            continue
        eligible[parts[code_index]] = parts[type_index]
    if len(eligible) < 100:
        raise RosterError("HKEX Stock Connect list is unexpectedly short")
    return datetime.strptime(updated.group(1), "%d %B %Y").date().isoformat(), eligible


def parse_hsi_constituents(payload):
    """Return {five-digit code: (english_name, industry)} from a Hang Seng daily constituent PDF."""
    from pypdf import PdfReader

    try:
        text = "\n".join(page.extract_text() or "" for page in PdfReader(BytesIO(payload)).pages)
    except Exception as error:
        raise RosterError("Hang Seng constituent report could not be read") from error
    return hsi_members_from_text(text)


def hsi_members_from_text(text):
    """Each row starts at a ``NNNN.HK`` code; rows may wrap across extracted lines."""
    matches = list(_HK_CODE.finditer(text))
    members, missing, main = {}, [], set()
    for index, match in enumerate(matches):
        before = text[matches[index - 1].end() if index else 0:match.start()]
        if _MAIN_SECTION.search(before):
            main.add(match.group(1).zfill(5))
        end = matches[index + 1].start() if index + 1 < len(matches) else len(text)
        window = text[match.end():end]
        industry = _INDUSTRY.search(window)
        if industry is None:
            missing.append((match.group(1).zfill(5), window))
            continue
        # Some rows lose the exchange and Chinese columns in extraction; the name then ends at the
        # two-digit industry code.
        name = re.split(r"Hong\s*Kong", window[:industry.start()], maxsplit=1)[0]
        name = re.sub(r"\s\d{2}\s*$", "", " ".join(_CJK.split(name)[0].split()))
        record = (name, _industry_name(" ".join(industry.group(1).split())))
        code = match.group(1).zfill(5)
        if code in members and members[code][1] != record[1]:
            raise RosterError("Hang Seng constituent industry disagrees across sections")
        members.setdefault(code, record)
    # The report repeats each stock in several sections; a row without a readable industry is fine
    # when the same stock is classified in another section.
    unclassified = [(code, window) for code, window in missing if code not in members]
    if unclassified:
        raise RosterError(f"Hang Seng constituent industry missing for {len({code for code, _ in unclassified})} stocks "
                          f"({len(missing)} of {len(matches)} rows); first row layout: {_shape(unclassified[0][1])}")
    if not members or any(not name for name, _ in members.values()):
        raise RosterError("Hang Seng constituent identity missing")
    # A composite report lists the whole index first and sub-indexes after it; when the report labels
    # rows with the whole index, only those rows are members (a sub-index may hold other stocks).
    if len(main) >= HSCI_RANGE[0]:
        members = {code: members[code] for code in sorted(main)}
    return members


def master_symbols(exchange, payload, symbols):
    """Return listings with exactly one KIS stock master row in the local currency."""
    try:
        with ZipFile(BytesIO(payload)) as archive:
            names = [name for name in archive.namelist() if name.upper() == f"{exchange}MST.COD"]
            if len(names) != 1:
                raise RosterError("Unexpected KIS master archive")
            raw = archive.read(names[0])
    except BadZipFile as error:
        raise RosterError("Invalid KIS master archive") from error
    country = "HK" if exchange == "HKS" else "CN"
    rows, kinds = {symbol: [] for symbol in symbols}, Counter()
    for line in raw.decode("cp949").splitlines():
        fields = line.rstrip("\r").split("\t")
        if len(fields) > 9 and fields[4].strip() in rows:
            rows[fields[4].strip()].append(fields)
    verified = set()
    for symbol, records in rows.items():
        if len(records) != 1:
            continue
        fields = records[0]
        kinds[fields[8]] += 1
        if (len(fields) == 24 and (fields[0], fields[2], fields[9]) == (country, exchange, CURRENCIES[exchange])
                and fields[8] == "2"):
            verified.add(symbol)
    return verified, kinds


def sector_links(members, constituents):
    """Link each listing to funds whose tracked index holds it; the narrowest index is primary."""
    sizes = {index: len(held) for index, held in constituents.items()}
    representatives = {}
    for fund, index in MAINLAND_SECTOR_INDEXES.items():
        representatives.setdefault(index, fund)
    for fund, series in HK_SECTOR_SERIES.items():
        representatives.setdefault(series, fund)
    links = {}
    for key in members:
        held = sorted((sizes[index], index) for index, listings in constituents.items() if key in listings)
        links[key] = [representatives[index] for _, index in held]
    return links


def build_roster(*, csi, connect, hsci, hsci_count, sectors, masters, sources, today):
    """Combine parsed official inputs into the private roster."""
    csi_as_of, mainland = csi
    hsci_as_of, hong_kong = hsci
    # The live constituent count can already reflect a change effective after the dated report;
    # the dated official report decides membership when the two differ by at most two stocks.
    if abs(len(hong_kong) - hsci_count) > HSCI_COUNT_TOLERANCE:
        raise RosterError(f"HSCI report has {len(hong_kong)} listings; the index reports {hsci_count}")
    constituents = {index: set(listings) for index, (_, listings) in sectors.items()}
    keys = [*mainland, *(("HKS", code) for code in hong_kong)]
    links = sector_links(keys, constituents)
    connect_dates = {exchange: updated for exchange, (updated, _) in connect.items()}
    records = []
    for (exchange, symbol), name in mainland.items():
        if exchange not in {"SHS", "SZS"}:
            raise RosterError("CSI 800 contains an unexpected venue")
        records.append({
            "symbol": symbol, "exchange": exchange, "name": name, "index": "CSI 800",
            "connect_buy": connect[exchange][1].get(symbol) == "EQTY",
            "kis_master": symbol in masters[exchange], "industry": None,
            "sector_etfs": [fund for fund in links[exchange, symbol] if fund in MAINLAND_SECTOR_INDEXES],
        })
    for symbol, (name, industry) in hong_kong.items():
        records.append({
            "symbol": symbol, "exchange": "HKS", "name": name, "index": "HSCI", "connect_buy": None,
            "kis_master": symbol in masters["HKS"], "industry": industry,
            "sector_etfs": [fund for fund in links["HKS", symbol] if fund in HK_SECTOR_SERIES],
        })
    roster = {
        "as_of": {"csi800": csi_as_of, "hsci": hsci_as_of, "connect": connect_dates,
                  "sector_indexes": {index: as_of for index, (as_of, _) in sectors.items()}},
        "sources": sources, "scheduled": False, "official_counts": {"CSI 800": EXPECTED_CSI800, "HSCI": len(hong_kong)},
        "hsci_live_count": hsci_count,
        "members": sorted(records, key=lambda row: (row["exchange"], row["symbol"])),
    }
    return read_roster(json.dumps(roster).encode(), today)


def read_roster(payload, today):
    if payload is None:
        return None
    roster = json.loads(payload)
    as_of = roster["as_of"]
    dates = [as_of["csi800"], as_of["hsci"], *as_of["connect"].values(), *as_of["sector_indexes"].values()]
    if (any(_iso(value) != value or value > today.isoformat() for value in dates)
            or type(roster["scheduled"]) is not bool
            or any(not re.fullmatch(r"[a-f0-9]{64}", digest) for digest in roster["sources"].values())):
        raise RosterError("Invalid China stock roster evidence")
    members = roster["members"]
    counts = Counter(row["index"] for row in members)
    if (counts != roster["official_counts"] or counts["CSI 800"] != EXPECTED_CSI800
            or not HSCI_RANGE[0] <= counts["HSCI"] <= HSCI_RANGE[1]):
        raise RosterError("China stock roster counts differ from the official totals")
    keys = {(row["exchange"], row["symbol"]) for row in members}
    if (len(keys) != len(members) or any(
            not re.fullmatch(r"\d{5}" if row["exchange"] == "HKS" else r"\d{6}", row["symbol"])
            or row["exchange"] not in CALENDARS or not row["name"] or type(row["kis_master"]) is not bool
            or (row["exchange"] == "HKS") != (row["connect_buy"] is None)
            or not set(row["sector_etfs"]) <= (MAINLAND_SECTOR_INDEXES.keys() | HK_SECTOR_SERIES.keys())
            for row in members)):
        raise RosterError("China stock roster has an invalid or duplicated listing")
    return roster


# Northbound Stock Connect lets only institutional professional investors buy ChiNext
# (Shenzhen 30xxxx) and STAR Market (Shanghai 68xxxx) shares, so Korean retail accounts
# cannot open new positions even when the HKEX list and a KIS master include them.
RESTRICTED_BOARDS = {"SZS": re.compile(r"30\d{4}"), "SHS": re.compile(r"68\d{4}")}
EXCLUSION_REASONS = ("restricted_board", "not_connect_buy", "broker_unlisted")


def trade_exclusion(row):
    """Why a domestic retail investor cannot newly buy the listing; None when buyable.

    KIS price support (``kis_master``) is a separate question; it only counts here as the
    domestic broker's listing evidence. Hong Kong shares trade directly on HKEX, so the
    Mainland Stock Connect rules never apply to them.
    """
    exchange, symbol = row["exchange"], row["symbol"]
    if exchange in RESTRICTED_BOARDS:
        if RESTRICTED_BOARDS[exchange].fullmatch(symbol):
            return "restricted_board"
        if row["connect_buy"] is not True:
            return "not_connect_buy"
    if not row["kis_master"]:
        return "broker_unlisted"
    return None


def tradable(roster):
    """Listings a domestic retail investor can newly buy; the only ones collected or analysed."""
    return [row for row in roster["members"] if trade_exclusion(row) is None]


def collectable(roster):
    return tradable(roster)


def connect_buy_count(roster):
    return sum(row["connect_buy"] is True and trade_exclusion({**row, "kis_master": True}) is None
               for row in roster["members"] if row["exchange"] in RESTRICTED_BOARDS)


def keep_verified_connect(roster, existing):
    """Carry the last verified Stock Connect evidence when a fresh list would drop many listings.

    A truncated or temporarily wrong HKEX download must not exclude normal stocks in bulk.
    Listings new to the roster stay excluded until a full list confirms them.
    Returns True when the previous evidence was kept.
    """
    if not existing:
        return False
    before, after = connect_buy_count(existing), connect_buy_count(roster)
    if after >= before - max(CONNECT_DROP_LIMIT, int(CONNECT_DROP_SHARE * before)):
        return False
    previous = {(row["exchange"], row["symbol"]): row["connect_buy"] for row in existing["members"]}
    for row in roster["members"]:
        if row["exchange"] in RESTRICTED_BOARDS:
            row["connect_buy"] = previous.get((row["exchange"], row["symbol"])) is True
    roster["as_of"]["connect"] = dict(existing["as_of"]["connect"])
    roster["sources"].update({key: value for key, value in existing["sources"].items() if key.startswith("connect_")})
    return True


def read_prices(payload, exchange, as_of_date):
    """Validate a private price shard; every listing must belong to the shard's venue."""
    if payload is None:
        return pd.DataFrame(columns=list(PRICE_COLUMNS))
    limit = 64 * 1024 * 1024
    with GzipFile(fileobj=BytesIO(payload)) as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Private China stock price history exceeds size limit")
    prices = pd.read_csv(BytesIO(data), dtype={"symbol": str})
    pattern = r"\d{5}" if exchange == "HKS" else r"\d{6}"
    if (tuple(prices.columns) != PRICE_COLUMNS or prices.empty
            or not prices.symbol.str.fullmatch(pattern).all() or prices.date.gt(str(as_of_date)).any()
            or prices.duplicated(["symbol", "date"]).any()):
        raise ValueError("Invalid private China stock price file")
    return prices


def stock_history(raw, exchange, as_of_date, cutoff):
    """Validate one saved series against its exchange sessions; None when unusable."""
    calendar_name = CALENDARS[exchange]
    try:
        daily = raw.loc[:, list(PRICE_COLUMNS)].copy()
        daily["date"] = pd.to_datetime(daily.date)
        daily = daily.loc[daily.date.le(pd.Timestamp(cutoff))].sort_values("date").reset_index(drop=True)
        if daily.empty:
            return None
        calendar = get_calendar(calendar_name)
        expected = calendar.sessions_in_range(daily.date.iloc[0], daily.date.iloc[-1]).tz_localize(None)
        values = daily[["open", "high", "low", "close", "volume"]].astype(float)
        if (not pd.DatetimeIndex(daily.date).equals(expected) or not values[["open", "high", "low", "close"]].gt(0).all().all()
                or daily.close.pct_change().abs().gt(.5).any()):
            return None
    except (ValueError, TypeError, KeyError):
        return None
    start = daily.date.iloc[0]
    monday = start - pd.Timedelta(days=start.weekday())
    first_session = calendar.date_to_session(monday, direction="next").tz_localize(None)
    complete = daily if start == first_session else daily.loc[daily.date.ge(monday + pd.Timedelta(weeks=1))]
    weekly = weekly_bars(complete, as_of_date=as_of_date, calendar_name=calendar_name, min_bars=1)
    return daily, weekly, daily.date.iloc[-1].date().isoformat()


def roster_summary(roster):
    """Aggregate counts only; safe for logs."""
    summary = {}
    for label, index in (("mainland", "CSI 800"), ("hong_kong", "HSCI")):
        members = [row for row in roster["members"] if row["index"] == index]
        reasons = Counter(trade_exclusion(row) for row in members)
        summary[label] = {
            "official": len(members),
            "tradable": reasons.pop(None, 0),
            "not_tradable": sum(reasons.values()),
            "excluded": {reason: reasons[reason] for reason in EXCLUSION_REASONS if reasons[reason]},
            "kis_supported": sum(row["kis_master"] for row in members),
            "kis_unverified": sum(not row["kis_master"] for row in members),
            "sector_linked": sum(bool(row["sector_etfs"]) for row in members),
            "industry_classified": sum(bool(row["industry"]) for row in members),
        }
    summary["as_of"] = roster["as_of"]
    return summary


def source_digest(payload):
    return sha256(payload).hexdigest()
