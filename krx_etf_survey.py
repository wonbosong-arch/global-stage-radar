"""Read-only survey of KRX-listed ETFs: liquidity and duplicate-theme grouping.

Never changes data files or the active universe. Output is printed as CSV for review.
"""
from __future__ import annotations

import re
import sys
import time

import pandas as pd

BRANDS = (
    "KODEX", "TIGER", "KBSTAR", "ACE", "SOL", "RISE", "HANARO", "PLUS", "ARIRANG", "KOSEF",
    "TIMEFOLIO", "WON", "1Q", "HK", "마이티", "BNK", "FOCUS", "TRUSTON", "KIWOOM", "UNICORN",
    "에셋플러스", "대신343", "WOORI", "히어로즈", "VITA", "삼성", "KB", "TREX", "합성",
)
_BRAND_RE = re.compile(r"^(?:%s)\s*" % "|".join(re.escape(b) for b in BRANDS), re.IGNORECASE)


def theme_key(name: str) -> str:
    """Normalized name used to group ETFs that track the same theme (draft heuristic)."""
    text = str(name).strip()
    hedged = "(H)" in text.upper() or "환헤지" in text
    text = re.sub(r"\((?:H|합성|UH)[^)]*\)", "", text, flags=re.IGNORECASE)
    text = _BRAND_RE.sub("", text)
    text = re.sub(r"[\s\-_·]+", "", text).upper()
    return text + ("|H" if hedged else "")


def survey(days: int = 20, pause: float = 0.6) -> pd.DataFrame:
    from kis_domestic_provider import KISDomesticPrices
    from krx_master import download_krx_master

    masters = [download_krx_master(m, timeout=30, max_bytes=25_000_000) for m in ("KOSPI", "KOSDAQ")]
    master = pd.concat(masters, ignore_index=True)
    etfs = master[master["is_etp_candidate"]].copy()
    print(f"# ETP candidates in master: {len(etfs)}", file=sys.stderr)
    provider = KISDomesticPrices()
    rows = []
    for symbol, name in zip(etfs["symbol"], etfs["name_ko"]):
        try:
            bars = provider.domestic_daily_bars(symbol, max_pages=1, pause_seconds=pause).tail(days)
            value = float((bars["close"] * bars["volume"]).mean()) if len(bars) else float("nan")
            last = str(bars["date"].max())[:10] if len(bars) else ""
            err = ""
        except Exception as exc:  # report and continue; read-only survey
            value, last, err = float("nan"), "", type(exc).__name__
        rows.append({"symbol": symbol, "name": name, "avg_value_eok": round(value / 1e8, 2),
                     "last_date": last, "error": err, "theme_key": theme_key(name)})
        time.sleep(0.05)
    out = pd.DataFrame(rows)
    out["liquid"] = out["avg_value_eok"] >= 10
    return out


def main() -> None:
    out = survey()
    print("SURVEY_CSV_BEGIN")
    print(out.sort_values("avg_value_eok", ascending=False).to_csv(index=False))
    print("SURVEY_CSV_END")
    liquid = out[out["liquid"]]
    print(f"total={len(out)} liquid={len(liquid)} groups_liquid={liquid['theme_key'].nunique()} errors={int((out['error']!='').sum())}")


if __name__ == "__main__":
    main()
