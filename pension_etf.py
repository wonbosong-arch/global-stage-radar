"""Parse the official KIS retirement-pension ETF list and classify each ETF.

The workbook is third-party material of uncertain redistribution rights, so only the
parser and rules live in Git. Parsed rows are kept in private storage by the caller.
Unconfirmed values stay explicit (``UNCLASSIFIED``) instead of being guessed.
"""
from __future__ import annotations

from io import BytesIO
from pathlib import Path
import re

import pandas as pd

SOURCE_URL = "https://www.truefriend.com/pension/nwEtcinfo/Notice.jsp?cmd=A_NW_33030View&num=47729&subFlag=1"
UNCLASSIFIED = "미분류"
LIMIT_LABELS = {0.7: 70, 1.0: 100}
COLUMNS = ("symbol", "name", "major", "middle", "minor", "manager", "limit_pct",
           "listing_date", "country", "sector", "kind", "base_date", "source")

_COUNTRY_BY_MIDDLE = {"미국-섹터": "미국", "중국-섹터": "중국", "일본-섹터": "일본", "유럽": "유럽"}
_COUNTRY_BY_INDEX_MINOR = {"미국": "미국", "일본": "일본", "중국": "중국", "유럽": "유럽", "라틴": "중남미"}
_COUNTRY_BY_OTHER_MINOR = {"대만": "대만", "멕시코": "멕시코", "베트남": "베트남", "인도": "인도",
                           "인도네시아": "인도네시아", "필리핀": "필리핀"}
_COUNTRY_BY_BOND_MINOR = {"미국 국채": "미국", "미국 회사채": "미국", "달러채권": "미국", "일본채권": "일본"}
_GLOBAL_MIDDLE = {"글로벌"}


def _clean(value) -> str:
    return re.sub(r"\s+", " ", str(value)).strip() if value is not None and str(value) != "nan" else ""


def classify(major: str, middle: str, minor: str) -> tuple[str, str, str]:
    """Return (investment country, sector, kind) from the official category labels."""
    major, middle, minor = _clean(major), _clean(middle), _clean(minor)
    if major == "국내주식":
        kind = "시장대표" if middle == "시장대표" else "주식"
        return "대한민국", ("시장" if middle == "시장대표" else minor or UNCLASSIFIED), kind
    if major == "채권":
        if middle == "국내 채권":
            return "대한민국", "채권·" + (minor or "기타"), "채권"
        return _COUNTRY_BY_BOND_MINOR.get(minor, UNCLASSIFIED), "채권·" + (minor or "기타"), "채권"
    if major == "기타" and middle == "해외":
        return "글로벌", minor or UNCLASSIFIED, "원자재"
    if major == "해외주식":
        if middle in _COUNTRY_BY_MIDDLE:
            return _COUNTRY_BY_MIDDLE[middle], ("시장" if minor in {"", "섹터"} else minor), "주식"
        if middle == "인덱스":
            return _COUNTRY_BY_INDEX_MINOR.get(minor, UNCLASSIFIED), "시장", "시장대표"
        if middle == "기타":
            return _COUNTRY_BY_OTHER_MINOR.get(minor, UNCLASSIFIED), "시장", "시장대표"
        if middle in _GLOBAL_MIDDLE:
            kind = "자산배분" if minor == "자산배분" else "주식"
            return "글로벌", minor or UNCLASSIFIED, kind
    return UNCLASSIFIED, UNCLASSIFIED, UNCLASSIFIED


def parse_pension_etf_workbook(payload: bytes, source: str = SOURCE_URL) -> pd.DataFrame:
    """Parse the ETF sheet. Raises ValueError when the layout differs from the known one."""
    import openpyxl

    workbook = openpyxl.load_workbook(BytesIO(payload), read_only=True, data_only=True)
    if "ETF" not in workbook.sheetnames:
        raise ValueError("Pension ETF workbook has no ETF sheet")
    rows = list(workbook["ETF"].iter_rows(values_only=True))
    if len(rows) < 6:
        raise ValueError("Pension ETF sheet is too short")
    header = [_clean(cell) for cell in rows[2][:7]]
    if header[3:5] != ["ETF 명", "종목코드"] or "퇴직연금 투자한도" not in header[6]:
        raise ValueError("Pension ETF sheet header differs from the expected layout")
    match = re.search(r"\d{4}-\d{2}-\d{2}", _clean(rows[1][0]))
    if not match:
        raise ValueError("Pension ETF sheet has no base date")
    base_date = match.group(0)
    labels = ["", "", ""]
    out = []
    for raw in rows[4:]:
        raw = list(raw) + [None] * 11
        for position in range(3):
            if _clean(raw[position]):
                labels[position] = _clean(raw[position])
                for later in range(position + 1, 3):
                    labels[later] = ""
        symbol = _clean(raw[4])
        if not re.fullmatch(r"[0-9A-Z]{6}", symbol):
            continue
        try:
            limit = LIMIT_LABELS.get(round(float(raw[6]), 2))
        except (TypeError, ValueError):
            limit = None
        country, sector, kind = classify(*labels)
        listed = raw[9]
        out.append({
            "symbol": symbol, "name": _clean(raw[3]), "major": labels[0], "middle": labels[1],
            "minor": labels[2], "manager": _clean(raw[5]), "limit_pct": limit,
            "listing_date": str(listed)[:10] if listed is not None else "",
            "country": country, "sector": sector, "kind": kind, "base_date": base_date, "source": source,
        })
    frame = pd.DataFrame(out, columns=list(COLUMNS))
    if frame.empty or frame.symbol.duplicated().any():
        raise ValueError("Pension ETF list is empty or has duplicate symbols")
    return frame


def summarize(frame: pd.DataFrame, priced: set[str] | None = None) -> dict:
    """Aggregate counts for the completion report; unknown limit/class counted separately."""
    result = {
        "total": int(len(frame)),
        "limit_70": int((frame.limit_pct == 70).sum()),
        "limit_100": int((frame.limit_pct == 100).sum()),
        "limit_unconfirmed": int(frame.limit_pct.isna().sum()),
        "country_unclassified": int((frame.country == UNCLASSIFIED).sum()),
    }
    if priced is not None:
        result["priced"] = int(frame.symbol.isin(priced).sum())
    return result


EXCLUSIONS_PATH = Path(__file__).resolve().parent / "data" / "pension_etf_exclusions.csv"
EXCLUSION_COLUMNS = ("symbol", "representative_symbol", "group", "basis", "source", "other_menu_use")


def load_exclusions(path: Path = EXCLUSIONS_PATH) -> pd.DataFrame:
    """Approved duplicate exclusions: symbol -> representative. Codes are read as text (leading zeros, letters)."""
    frame = pd.read_csv(path, dtype=str, keep_default_na=False)
    if list(frame.columns) != list(EXCLUSION_COLUMNS):
        raise ValueError("Pension ETF exclusion file has unexpected columns")
    code = r"[0-9A-Z]{6}"
    if not frame.symbol.str.fullmatch(code).all() or not frame.representative_symbol.str.fullmatch(code).all():
        raise ValueError("Pension ETF exclusion file has a malformed code")
    if frame.symbol.duplicated().any() or frame.symbol.eq(frame.representative_symbol).any():
        raise ValueError("Pension ETF exclusion file has duplicate or self-referencing rows")
    if frame.representative_symbol.isin(frame.symbol).any():
        raise ValueError("A representative ETF must not itself be excluded")
    return frame


def applicable_exclusions(listing: pd.DataFrame, exclusions: pd.DataFrame | None = None) -> tuple[set[str], dict[str, str]]:
    """Split approved exclusions into those applied now and those held back.

    An exclusion is held (the ETF stays in the menu) when the representative is not in the
    current official list or its retirement-pension limit differs, so a delisting or a limit
    change never removes an exposure from the menu.
    """
    exclusions = load_exclusions() if exclusions is None else exclusions
    limits = dict(zip(listing.symbol, pd.to_numeric(listing.limit_pct, errors="coerce")))
    applied, held = set(), {}
    for row in exclusions.itertuples(index=False):
        if row.symbol not in limits:
            continue
        if row.representative_symbol not in limits:
            held[row.symbol] = "representative_missing"
        elif limits[row.symbol] != limits[row.representative_symbol]:
            held[row.symbol] = "limit_differs"
        else:
            applied.add(row.symbol)
    return applied, held
