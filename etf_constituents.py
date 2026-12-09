"""Holdings of the owner-approved US theme/industry ETFs and their GSR stock links.

The saved list ``data/us_theme_etf_constituents.csv`` holds one row per stock
holding of each registered ETF in ``data/us_theme_industry_etf_review.csv``.
Each row keeps the issuer's own ticker and identifier, the listing it was read
as (market + local code) and, separately, the GSR listing it links to. A
foreign ordinary share links to a US line only through the reviewed
cross-listing table (ADR or the same shares listed in the US); that row says so
in ``link_basis`` so ADRs and local listings are never merged silently.

``refresh`` reads the official issuer files once a week. An ETF whose file
cannot be read or fails validation keeps its previous verified rows; the
status file records why. Nothing here adds candidates or collects prices: the
link step only reads the stock rows the snapshot already built.
"""
from __future__ import annotations

import argparse
import csv
import io
import json
import re
from collections import Counter, defaultdict
from datetime import date, datetime, timezone
from html import unescape
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
REVIEW_PATH = DATA / "us_theme_industry_etf_review.csv"
CONSTITUENTS_PATH = DATA / "us_theme_etf_constituents.csv"
STATUS_PATH = DATA / "us_theme_etf_constituents_status.json"
CROSS_LISTINGS_PATH = DATA / "etf_constituent_cross_listings.csv"
CANDIDATES_PATH = DATA / "stock_universe_candidates.csv"
US_CAPS_PATH = DATA / "yahoo_unranked_master_market_caps.csv"

FIELDS = (
    "etf", "as_of", "holding_ticker", "holding_name", "identifier", "weight_pct",
    "listing_market", "local_code", "gsr_market", "gsr_symbol", "link_basis",
)
# Markets GSR can collect through KIS, keyed to the exchange codes of snapshot rows.
GSR_EXCHANGES = {
    "US": {"NAS", "NYS", "AMS"}, "JP": {"TSE"}, "HK": {"HKS"},
    "CN-SH": {"SHS"}, "CN-SZ": {"SZS"}, "KR": {"KRX"},
}
# Bloomberg-style exchange suffixes used by the issuers' holding tickers.
SUFFIX_MARKETS = {
    "JP": "JP", "JT": "JP", "HK": "HK", "C1": "CN-SH", "CH": "CN-SH", "C2": "CN-SZ",
    "KS": "KR", "KQ": "KR", "TT": "TW", "CN": "CA", "CT": "CA", "AU": "AU", "LN": "UK",
    "LI": "UK-GDR", "FP": "FR", "GR": "DE", "GY": "DE", "SW": "CH", "SE": "CH", "IM": "IT",
    "SM": "ES", "NA": "NL", "SS": "SE", "NO": "NO", "FH": "FI", "DC": "DK", "BB": "BE",
    "PL": "PT", "AV": "AT", "BZ": "BR", "MM": "MX", "TI": "TR", "IT": "IL", "SP": "SG",
    "TB": "TH", "IJ": "ID", "SJ": "ZA", "PW": "PL", "AB": "SA", "GA": "GR", "NZ": "NZ",
}
CURRENCY_MARKETS = {
    "US Dollar": "US", "Hong Kong Dollar": "HK", "Japanese Yen": "JP", "South Korean Won": "KR",
    "Korean Won": "KR", "New Taiwan Dollar": "TW", "Euro": "EU", "New Israeli Sheqel": "IL",
    "Norwegian Krone": "NO", "Thai Baht": "TH", "Turkish Lira": "TR", "Canadian Dollar": "CA",
    "Australian Dollar": "AU", "Pound Sterling": "UK", "British Pound": "UK", "Swiss Franc": "CH",
    "Chinese Yuan Renminbi": "CN", "Yuan Renminbi": "CN", "Swedish Krona": "SE", "Danish Krone": "DK",
}
NON_STOCK_WORDS = re.compile(
    r"\b(CASH|MONEY MARKET|TREASURY|GOVT|CURRENCY|DOLLARS?|YEN|EURO|POUNDS?|FRANC|KRONE|KRONA|WON|"
    r"RUPEE|PESO|REAL|SHEQEL|LIRA|BAHT|RAND|RINGGIT|RENMINBI|CVR|CONTINGENT VALUE)\b", re.I)
# Holdings that are not listed operating stocks (a physical uranium trust).
EXCLUDED_HOLDINGS = {("CA", "U/U"), ("CA", "U-U")}
MIN_TOTAL_WEIGHT = 60.0  # an ETF file below this stock weight is treated as incomplete
MIN_KEEP_RATIO = 0.5     # and so is a file with fewer than half the previous holdings

UNLINKED_REASONS = {
    "non_kis_market": "KIS 미지원 해외 시장",
    "pending_price_history": "후보 등록, 가격 이력 대기·검토 보류",
    "below_1b": "시가총액 10억 달러 미만",
    "outside_research_universe": "GSR 연구 목록 밖",
}

# Official issuer sources (public pages, no sign-in).
SOURCES = {
    "IGV": ("ishares", "239771"), "IHI": ("ishares", "239516"), "IYT": ("ishares", "239501"),
    **{t: ("ssga", t.lower()) for t in "XBI XAR KRE XHB XRT XOP XME KIE KCE XPH XHS".split()},
    "GDX": ("vaneck", "gold-miners-etf-gdx"), "NLR": ("vaneck", "uranium-nuclear-energy-etf-nlr"),
    "SLX": ("vaneck", "steel-etf-slx"), "OIH": ("vaneck", "oil-services-etf-oih"),
    "TAN": ("invesco", "46138G706"),
    **{t: ("first_trust", t) for t in "CIBR SKYY GRID FDN".split()},
    **{t: ("global_x", t.lower()) for t in "BOTZ DTCR PAVE URA COPX LIT FINX DRIV SIL".split()},
    "UFO": ("procure", "ufo"), "QTUM": ("defiance", "qtum"),
    "AMLP": ("alps", "AMLP"), "JETS": ("us_global", "u-s-global-jets-etf"),
}


def source_url(kind: str, key: str) -> str:
    return {
        "ishares": f"https://www.ishares.com/us/products/{key}/x/latest-holdings.csv",
        "ssga": ("https://www.ssga.com/us/en/intermediary/library-content/products/fund-data/etfs/us/"
                 f"holdings-daily-us-en-{key}.xlsx"),
        "vaneck": f"https://www.vaneck.com/us/en/investments/{key}/downloads/holdings/",
        "invesco": (f"https://dng-api.invesco.com/cache/v1/accounts/en_US/shareclasses/{key}/holdings/fund"
                    "?idType=cusip&productType=ETF"),
        "first_trust": f"https://www.ftportfolios.com/retail/etf/ETFholdings.aspx?Ticker={key}",
        "global_x": f"https://www.globalxetfs.com/funds/{key}?download_full_holdings=true",
        "procure": f"https://www.procureetfs.com/{key}/",
        "defiance": f"https://www.defianceetfs.com/{key}-full-holdings/",
        "alps": ("https://www.alpsfunds.com/_hcms/api/getData?api_url="
                 f"https://secure.alpsinc.com/MarketingAPI/api/v1/Holding/{key}/Full"),
        "us_global": f"https://usglobaletfs.com/fund/{key}/",
    }[kind]


# --------------------------------------------------------------------------- parsing helpers
def number(value) -> float | None:
    text = str(value or "").replace(",", "").replace("%", "").replace("$", "").strip()
    if text.startswith("(") and text.endswith(")"):
        text = "-" + text[1:-1]
    try:
        return float(text)
    except ValueError:
        return None


def parse_date(text: str) -> str:
    text = str(text or "").strip()
    for pattern in ("%m/%d/%Y", "%d-%b-%Y", "%b %d, %Y", "%Y-%m-%d", "%m/%d/%y", "%d/%m/%Y", "%b-%d-%Y"):
        try:
            return datetime.strptime(text, pattern).date().isoformat()
        except ValueError:
            continue
    match = re.search(r"\d{4}-\d{2}-\d{2}", text)
    if match:
        return match.group(0)
    raise ValueError(f"unrecognized date: {text!r}")


def holding(ticker, name, weight, identifier="", market_hint=""):
    return {"holding_ticker": str(ticker or "").strip(), "holding_name": " ".join(str(name or "").split()),
            "weight_pct": weight, "identifier": str(identifier or "").strip(), "market_hint": market_hint}


class _Tables(HTMLParser):
    """Collect innermost table rows as cell-text lists (stdlib only)."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.rows, self.stack = [], []

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.stack.append({"cells": [], "nested": False, "open": False})
        elif tag == "table" and self.stack:
            self.stack[-1]["nested"] = True
        elif tag in ("td", "th") and self.stack:
            self.stack[-1]["cells"].append("")
            self.stack[-1]["open"] = True

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.stack:
            self.stack[-1]["open"] = False
        elif tag == "tr" and self.stack:
            row = self.stack.pop()
            if not row["nested"]:
                self.rows.append([" ".join(cell.split()) for cell in row["cells"]])

    def handle_data(self, data):
        if self.stack and self.stack[-1]["open"]:
            self.stack[-1]["cells"][-1] += data


def html_table(text: str, required: tuple[str, ...]):
    """Return (header, rows) of the first innermost table whose header has all required labels."""
    parser = _Tables()
    parser.feed(text)
    rows = parser.rows
    for index, row in enumerate(rows):
        if all(any(label.lower() == cell.lower() for cell in row) for label in required):
            body = []
            for item in rows[index + 1:]:
                if len(item) != len(row):
                    continue
                # Responsive tables repeat the column label inside each cell.
                body.append([cell[len(head):].strip() if cell.startswith(head) and head else cell
                             for head, cell in zip(row, item)])
            return row, body
    raise ValueError(f"holdings table not found: {required}")


def as_of_before(text: str, marker: str) -> str:
    plain = re.sub(r"<[^>]+>", " ", text)
    end = plain.find(marker)
    dates = list(re.finditer(r"as of[^0-9A-Za-z]{0,20}(\d{1,2}/\d{1,2}/\d{4})", plain[:end if end > 0 else None], re.I))
    if not dates:
        dates = list(re.finditer(r"as of[^0-9A-Za-z]{0,20}(\d{1,2}/\d{1,2}/\d{4})", plain, re.I))
    if not dates:
        raise ValueError("as-of date not found")
    return parse_date((dates[-1] if end > 0 else dates[0]).group(1))


def xlsx_rows(payload: bytes):
    from openpyxl import load_workbook
    sheet = load_workbook(io.BytesIO(payload), read_only=True, data_only=True).worksheets[0]
    return [["" if value is None else str(value).strip() for value in row] for row in sheet.iter_rows(values_only=True)]


# --------------------------------------------------------------------------- issuer parsers
def parse_ishares(text: str):
    lines = text.lstrip("﻿").splitlines()
    as_of = next(parse_date(line.split(",", 1)[1].strip().strip('"')) for line in lines
                 if line.startswith("Fund Holdings as of"))
    start = next(i for i, line in enumerate(lines) if line.startswith("Ticker,"))
    out = []
    for row in csv.DictReader(lines[start:]):
        if row.get("Asset Class") != "Equity" or str(row.get("Exchange", "")).startswith("NO MARKET"):
            continue
        us = any(word in str(row.get("Exchange", "")) for word in ("NASDAQ", "New York", "NYSE", "Cboe"))
        out.append(holding(row["Ticker"], row["Name"], number(row["Weight (%)"]),
                           market_hint="US" if us else row.get("Location", "")))
    return as_of, out


def parse_ssga(payload: bytes):
    rows = xlsx_rows(payload)
    as_of = next(parse_date(cell.split("As of", 1)[1]) for row in rows[:6] for cell in row if "As of" in cell)
    head_index = next(i for i, row in enumerate(rows) if "Ticker" in row and "Weight" in row)
    head = rows[head_index]
    out = []
    for row in rows[head_index + 1:]:
        item = dict(zip(head, row))
        ticker = item.get("Ticker", "")
        if not ticker or ticker == "-" or not item.get("Name"):
            continue
        hint = "US" if item.get("Local Currency", "USD") in ("USD", "") else item.get("Local Currency")
        out.append(holding(ticker, item["Name"], number(item.get("Weight")), item.get("Identifier", ""), hint))
    return as_of, out


def parse_vaneck(payload: bytes):
    rows = xlsx_rows(payload)
    as_of = next(parse_date(re.search(r"\d{1,2}/\d{1,2}/\d{4}", cell).group(0))
                 for row in rows[:4] for cell in row if re.search(r"\d{1,2}/\d{1,2}/\d{4}", cell))
    head_index = next(i for i, row in enumerate(rows) if "Ticker" in row and "Asset Class" in row)
    head = rows[head_index]
    weight = next(name for name in head if name.startswith("% of Net Assets"))
    out = []
    for row in rows[head_index + 1:]:
        item = dict(zip(head, row))
        if item.get("Asset Class") != "Stock":
            continue
        out.append(holding(item["Ticker"], item.get("Holding Name"), number(item.get(weight)), item.get("Identifier", "")))
    return as_of, out


def parse_invesco(text: str):
    data = json.loads(text)
    out = []
    for item in data["holdings"]:
        if item.get("securityTypeCode") not in ("COM", "ADR", "DR"):
            continue
        market = CURRENCY_MARKETS.get(item.get("localCurrencyName", ""), "OTHER")
        out.append(holding(item["ticker"], item.get("issuerName"), number(item.get("percentageOfTotalNetAssets")),
                           item.get("cusip", ""), market))
    return parse_date(data["effectiveDate"]), out


def parse_first_trust(text: str):
    head, body = html_table(text, ("Security Name", "Identifier", "Weighting"))
    out = []
    for row in body:
        item = dict(zip(head, row))
        if item["Identifier"].startswith("$") or item.get("Classification") == "Other":
            continue
        out.append(holding(item["Identifier"], item["Security Name"], number(item["Weighting"]), item.get("CUSIP", "")))
    return as_of_before(text, "Security Name"), out


def parse_global_x(text: str):
    plain = text.replace('\\"', '"')
    found = re.search(r'"asOfDate":\s*"([^"]+)"', plain)
    if not found:
        raise ValueError("Global X holdings date not found")
    as_of = parse_date(found.group(1))
    start = re.compile(r'"holdings":\s*\[').search(plain, found.end()).end() - 1
    items, _ = json.JSONDecoder().raw_decode(plain[start:])
    out = []
    for item in items:
        if not str(item.get("securityType", "")).startswith("Stock"):
            continue
        weight = number(item.get("netAssets") or item.get("exposurePercent"))
        out.append(holding(item.get("ticker"), item.get("name"), weight, item.get("sedol", "")))
    return as_of, out


def parse_global_x_csv(text: str):
    lines = text.lstrip("\ufeff").splitlines()
    as_of = parse_date(re.search(r"as of (\d{1,2}/\d{1,2}/\d{4})", "\n".join(lines[:3]), re.I).group(1))
    start = next(i for i, line in enumerate(lines) if line.startswith("% of Net Assets,"))
    out = []
    for row in csv.DictReader(lines[start:]):
        ticker = (row.get("Ticker") or "").strip()
        weight = number(row.get("% of Net Assets"))
        if not ticker or weight is None or re.search(r" (Index|Curncy|Comdty)$", ticker):
            continue
        out.append(holding(ticker, row.get("Name"), weight, row.get("SEDOL", "")))
    return as_of, out


def global_x_csv_urls(key: str, today: date):
    """The issuer's dated full-holdings CSV for the last ten calendar days, newest first."""
    from datetime import timedelta
    for back in range(10):
        day = today - timedelta(days=back)
        yield f"https://assets.globalxetfs.com/funds/holdings/{key}_full-holdings_{day:%Y%m%d}.csv"


def procure_csv_url(page: str) -> str:
    match = re.search(r'https?://[^"\'\s]+Holdings[^"\'\s]*\.csv', page)
    if not match:
        raise ValueError("Procure holdings CSV link not found")
    return unescape(match.group(0))


def parse_procure(text: str):
    out, dates = [], set()
    for row in csv.DictReader(io.StringIO(text.lstrip("﻿"))):
        ticker = (row.get("StockTicker") or "").strip()
        if not ticker or (row.get("CUSIP") or "").strip().upper().startswith("CASH"):
            continue
        dates.add(parse_date(row["Date"]))
        out.append(holding(ticker, row.get("SecurityName"), number(row.get("Weightings")), row.get("CUSIP", "")))
    return max(dates), out


def parse_defiance(text: str):
    head, body = html_table(text, ("Ticker", "Name", "ETF Weight"))
    out = [holding(item["Ticker"], item["Name"], number(item["ETF Weight"]), item.get("CUSIP", ""))
           for item in (dict(zip(head, row)) for row in body)
           if not item.get("CUSIP", "").upper().startswith("CASH")]
    return as_of_before(text, "ETF Weight"), out


def parse_alps(text: str):
    items = json.loads(text)
    out = [holding(item.get("holdingsymbol"), item.get("name"), 100 * float(item.get("weight") or 0),
                   item.get("cusip", ""), "US" if item.get("clientcountry") == "United States" else "")
           for item in items if item.get("holdingtype") == "Common Stock"]
    return parse_date(items[0]["asofdate"][:10]), out


def parse_us_global(text: str):
    head, body = html_table(text, ("% Net Assets", "Name", "Ticker"))
    out = [holding(item["Ticker"], item["Name"], number(item["% Net Assets"]), item.get("CUSIP", ""))
           for item in (dict(zip(head, row)) for row in body)
           if not item.get("CUSIP", "").upper().startswith("CASH")]
    return as_of_before(text, "% Net Assets"), out


TEXT_PARSERS = {"ishares": parse_ishares, "invesco": parse_invesco, "first_trust": parse_first_trust,
                "global_x": parse_global_x, "procure": parse_procure, "defiance": parse_defiance,
                "alps": parse_alps, "us_global": parse_us_global}
BINARY_PARSERS = {"ssga": parse_ssga, "vaneck": parse_vaneck}


# --------------------------------------------------------------------------- normalization
def listing(ticker: str, hint: str = "") -> tuple[str, str]:
    """Return (listing market, local code) for an issuer ticker."""
    ticker = " ".join(str(ticker).replace("_", " ").split())
    match = re.match(r"^(.+?)[ .]([A-Z][A-Z0-9])$", ticker)
    if match and match.group(2) in SUFFIX_MARKETS:
        market, code = SUFFIX_MARKETS[match.group(2)], match.group(1).strip()
    elif hint and hint not in ("US", "USD"):
        market, code = CURRENCY_MARKETS.get(hint, hint if len(hint) <= 5 else "OTHER"), ticker
    else:
        market, code = "US", ticker
    code = code.replace(".", "/").replace(" ", "/").upper()
    if market == "JP":
        code = code.zfill(4)
    elif market == "HK":
        code = code.zfill(5)
    elif market == "KR":
        code = code.zfill(6)
    elif market == "CN":  # Invesco names only the currency; six-digit codes tell the board.
        market = "CN-SH" if code.startswith("6") else "CN-SZ"
    return market, code


def is_stock(item) -> bool:
    ticker = item["holding_ticker"].upper()
    if not ticker or ticker.startswith("$") or re.fullmatch(r"[A-Z]{3}XX", ticker):
        return False
    if item["identifier"].upper().startswith("CASH"):
        return False
    if item["weight_pct"] is None or item["weight_pct"] <= 0:
        return False
    return not NON_STOCK_WORDS.search(item["holding_name"]) or bool(re.search(r"\b(INC|CORP|LTD|PLC|AG|SA|NV|CO)\b",
                                                                              item["holding_name"], re.I))


def read_cross_listings(path: Path = CROSS_LISTINGS_PATH) -> dict:
    with path.open(encoding="utf-8") as handle:
        return {(row["listing_market"], row["local_code"]): row for row in csv.DictReader(handle)}


def normalize(etf: str, as_of: str, items, cross_listings: dict) -> list[dict]:
    merged: dict[tuple, dict] = {}
    for item in items:
        if not is_stock(item):
            continue
        market, code = listing(item["holding_ticker"], item.get("market_hint", ""))
        if (market, code) in EXCLUDED_HOLDINGS:
            continue
        key = (market, code)
        if key in merged:  # e.g. two share lines of one ticker in a fund file
            merged[key]["weight_pct"] = round(merged[key]["weight_pct"] + item["weight_pct"], 6)
            continue
        cross = cross_listings.get(key)
        if market in GSR_EXCHANGES:
            target, basis = (market, code), "listing"
        elif cross:
            target, basis = ("US", cross["us_symbol"]), "us_" + cross["relation"]
        else:
            target, basis = ("", ""), "non_kis_market"
        merged[key] = {
            "etf": etf, "as_of": as_of, "holding_ticker": item["holding_ticker"],
            "holding_name": item["holding_name"], "identifier": item["identifier"],
            "weight_pct": round(float(item["weight_pct"]), 6), "listing_market": market, "local_code": code,
            "gsr_market": target[0], "gsr_symbol": target[1], "link_basis": basis,
        }
    return sorted(merged.values(), key=lambda row: (-row["weight_pct"], row["local_code"]))


def validate(rows: list[dict], previous: list[dict], as_of: str, previous_as_of: str | None) -> str | None:
    if not rows:
        return "no_stock_holdings"
    total = sum(row["weight_pct"] for row in rows)
    if total < MIN_TOTAL_WEIGHT or total > 110:
        return f"stock_weight_out_of_range:{total:.1f}"
    if previous and len(rows) < MIN_KEEP_RATIO * len(previous):
        return f"holding_count_dropped:{len(previous)}->{len(rows)}"
    if previous_as_of and as_of < previous_as_of:
        return f"older_than_saved:{as_of}<{previous_as_of}"
    return None


# --------------------------------------------------------------------------- storage
def registered_etfs(path: Path = REVIEW_PATH) -> list[str]:
    with path.open(encoding="utf-8") as handle:
        return [row["symbol"] for row in csv.DictReader(handle) if row["decision"] == "registered"]


def read_constituents(path: Path = CONSTITUENTS_PATH) -> list[dict]:
    if not path.exists():
        return []
    with path.open(encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    for row in rows:
        row["weight_pct"] = float(row["weight_pct"])
    return rows


def write_constituents(rows: list[dict], path: Path = CONSTITUENTS_PATH) -> None:
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=FIELDS, lineterminator="\n")
        writer.writeheader()
        for row in rows:
            writer.writerow({field: row[field] for field in FIELDS})


def fetch(url: str, binary: bool = False):
    import time
    import requests
    accept = "application/json" if "invesco.com" in url else "*/*"
    for attempt in range(3):
        response = requests.get(url, timeout=60, headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36",
            "Accept": accept, "Accept-Language": "en-US,en;q=0.9",
        })
        if response.status_code != 429 or attempt == 2:
            break
        time.sleep(min(float(response.headers.get("Retry-After") or 10 * (attempt + 1)), 60))
    response.raise_for_status()
    return response.content if binary else response.text


def is_missing(error: Exception) -> bool:
    return getattr(getattr(error, "response", None), "status_code", None) == 404


def read_holdings(etf: str, getter=fetch, today: date | None = None):
    kind, key = SOURCES[etf]
    url = source_url(kind, key)
    if kind == "global_x":
        # The dated CSV is served from the issuer's asset host; the fund page is the fallback.
        for csv_url in global_x_csv_urls(key, today or date.today()):
            try:
                return csv_url, *parse_global_x_csv(getter(csv_url))
            except Exception as error:  # noqa: BLE001 - try the previous day, then the page
                if not is_missing(error):
                    break
    if kind == "procure":
        url = procure_csv_url(getter(url))
    if kind in BINARY_PARSERS:
        return url, *BINARY_PARSERS[kind](getter(url, binary=True))
    return url, *TEXT_PARSERS[kind](getter(url))


def refresh(etfs, previous_rows, previous_status, cross_listings, getter=fetch, now=None):
    """Return (rows, status). Failed ETFs keep their previous verified rows."""
    now = now or datetime.now(timezone.utc)
    by_etf = defaultdict(list)
    for row in previous_rows:
        by_etf[row["etf"]].append(row)
    rows, status = [], {}
    for etf in etfs:
        previous = by_etf.get(etf, [])
        previous_as_of = previous[0]["as_of"] if previous else None
        entry = {"checked_at_utc": now.isoformat(timespec="seconds")}
        try:
            url, as_of, items = read_holdings(etf, getter, now.date())
            fresh = normalize(etf, as_of, items, cross_listings)
            problem = validate(fresh, previous, as_of, previous_as_of)
        except Exception as error:  # noqa: BLE001 - any source failure keeps the saved list
            url, fresh, problem = source_url(*SOURCES[etf]), [], f"{type(error).__name__}: {str(error)[:160]}"
        if problem:
            rows.extend(previous)
            entry.update(status="kept_previous" if previous else "missing", error=problem,
                         as_of=previous_as_of, holdings=len(previous))
            entry["last_success_utc"] = (previous_status.get(etf) or {}).get("last_success_utc")
        else:
            rows.extend(fresh)
            entry.update(status="updated", as_of=fresh[0]["as_of"], holdings=len(fresh),
                         stock_weight_pct=round(sum(row["weight_pct"] for row in fresh), 2),
                         last_success_utc=entry["checked_at_utc"])
        entry["source_url"] = url
        status[etf] = entry
    return rows, status


# --------------------------------------------------------------------------- snapshot link
def gsr_key(exchange: str, symbol: str):
    for market, exchanges in GSR_EXCHANGES.items():
        if exchange in exchanges:
            return market, str(symbol).upper()
    return None


def us_context(candidates_path: Path = CANDIDATES_PATH, caps_path: Path = US_CAPS_PATH):
    """US candidate symbols and saved secondary caps, used only to explain missing links."""
    candidates, caps = set(), {}
    if candidates_path.exists():
        with candidates_path.open(encoding="utf-8") as handle:
            candidates = {row["symbol"].upper() for row in csv.DictReader(handle)
                          if row.get("activation_status") == "pending_review"}
    if caps_path.exists():
        with caps_path.open(encoding="utf-8") as handle:
            for row in csv.DictReader(handle):
                value = number(row.get("market_cap_usd_b_secondary"))
                if value is not None:
                    caps[row["symbol"].upper()] = value
    return candidates, caps


def unlinked_reason(row, candidates, caps) -> str:
    if not row["gsr_market"]:
        return "non_kis_market"
    if row["gsr_market"] == "US":
        symbol = row["gsr_symbol"].upper()
        if symbol in candidates:
            return "pending_price_history"
        if symbol in caps and caps[symbol] < 1:
            return "below_1b"
    return "outside_research_universe"


def apply_links(rows, constituents, candidates=frozenset(), caps=None):
    """Add ETF symbols to the stock rows' ``theme_etfs`` and return per-ETF link stats.

    Only stock rows already in the snapshot are linked; Stage, benchmarks and
    prices are untouched. One stock may belong to several ETFs.
    """
    caps = caps or {}
    index = defaultdict(list)
    for row in rows:
        if row.get("asset_type_norm") == "stock":
            key = gsr_key(str(row.get("exchange") or ""), row.get("symbol") or "")
            if key:
                index[key].append(row)
    stats = {}
    for etf, group in _grouped(constituents).items():
        linked, weight, linked_weight, reasons, missing = 0, 0.0, 0.0, Counter(), []
        markets = Counter()
        for holding_row in group:
            weight += holding_row["weight_pct"]
            targets = index.get((holding_row["gsr_market"], holding_row["gsr_symbol"].upper()), [])
            if targets:
                linked += 1
                linked_weight += holding_row["weight_pct"]
                markets[holding_row["gsr_market"]] += 1
                for target in targets:
                    current = list(target.get("theme_etfs") or [])
                    if etf not in current:
                        target["theme_etfs"] = [*current, etf]
            else:
                reason = unlinked_reason(holding_row, candidates, caps)
                reasons[reason] += 1
                missing.append([holding_row["holding_ticker"], round(holding_row["weight_pct"], 2), reason])
        stats[etf] = {
            "as_of": group[0]["as_of"], "holdings": len(group), "linked": linked,
            "linked_pct": round(100 * linked / len(group), 1),
            "linked_weight_pct": round(100 * linked_weight / weight, 1) if weight else 0.0,
            "linked_by_market": dict(markets), "unlinked_by_reason": dict(reasons), "unlinked": missing,
        }
    return stats


def coverage(stats, rows) -> dict:
    linked_rows = {row["id"] for row in rows if row.get("asset_type_norm") == "stock"
                   and any(etf in stats for etf in row.get("theme_etfs") or [])}
    reasons = Counter()
    for entry in stats.values():
        reasons.update(entry["unlinked_by_reason"])
    return {
        "etf_constituent_etfs": len(stats),
        "etf_constituent_holdings": sum(entry["holdings"] for entry in stats.values()),
        "etf_constituent_links": sum(entry["linked"] for entry in stats.values()),
        "etf_constituent_linked_stocks": len(linked_rows),
        "etf_constituent_hk_links": sum(entry["linked_by_market"].get("HK", 0) for entry in stats.values()),
        **{f"etf_constituent_unlinked_{reason}": count for reason, count in sorted(reasons.items())},
    }


def _grouped(constituents):
    groups = defaultdict(list)
    for row in constituents:
        groups[row["etf"]].append(row)
    return groups


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("command", choices=["refresh", "check"],
                        help="refresh: fetch and save; check: fetch and report without saving")
    parser.add_argument("--etf", action="append", help="limit to these ETFs")
    args = parser.parse_args(argv)
    etfs = args.etf or registered_etfs()
    previous = read_constituents()
    previous_status = json.loads(STATUS_PATH.read_text(encoding="utf-8")).get("etfs", {}) if STATUS_PATH.exists() else {}
    rows, status = refresh(etfs, previous, previous_status, read_cross_listings())
    if args.etf:  # keep untouched ETFs as saved
        rows = [row for row in previous if row["etf"] not in set(etfs)] + rows
    saved = Counter(row["etf"] for row in previous)
    for etf, entry in status.items():
        print(f"{etf}: {entry['status']} as_of={entry.get('as_of')} holdings={entry.get('holdings')} "
              f"saved={saved.get(etf, 0)} weight={entry.get('stock_weight_pct')} {entry.get('error', '')}")
    counts = Counter(entry["status"] for entry in status.values())
    print(json.dumps({"etfs": len(status), **counts, "rows": len(rows)}))
    if args.command == "refresh":
        order = {etf: index for index, etf in enumerate(registered_etfs())}
        rows.sort(key=lambda row: (order.get(row["etf"], 999), -row["weight_pct"], row["local_code"]))
        write_constituents(rows)
        STATUS_PATH.write_text(json.dumps({"updated_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                                           "etfs": dict(sorted(status.items()))}, indent=2, ensure_ascii=False) + "\n",
                               encoding="utf-8")
    return 1 if counts.get("missing") else 0


if __name__ == "__main__":
    raise SystemExit(main())
