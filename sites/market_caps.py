"""Weekly KIS per-symbol market caps for overseas stocks, stored in the private Site.

One KIS price-detail call per stock (HHDFS76200200). The market cap is KIS's own
listed-share-class value (price x listed shares); it is never converted to company-wide.
KIS gives no as-of date, so `asof` stays empty and `collected_at` is only the call time.
The stored file keeps the last good value per stock: a failed, empty or zero answer
never overwrites it. See docs/market-caps.md.
"""
from __future__ import annotations

from collections import Counter
from datetime import datetime, timezone
from gzip import compress, decompress
from io import BytesIO
import json
import os
import re
import sys
import time

import pandas as pd

from us_listing_events import apply_listing_transfers

KEY = "market_caps.csv.gz"
STATUS_KEY = "market_caps_status.json"
PATH = "/uapi/overseas-price/v1/quotations/price-detail"
TR_ID = "HHDFS76200200"
SOURCE = "kis"
BASIS = "kis_listed_share_class"
COLUMNS = ["exchange", "symbol", "currency", "market_cap", "shares", "source", "collected_at",
           "basis", "asof", "cycle", "last_status"]
CURRENCY = {"NAS": "USD", "NYS": "USD", "AMS": "USD", "TSE": "JPY", "SHS": "CNY", "SZS": "CNY", "HKS": "HKD"}
MARKET = {"NAS": "US", "NYS": "US", "AMS": "US", "TSE": "JP", "SHS": "CN", "SZS": "CN", "HKS": "HK"}
MARKETS = ("US", "JP", "CN", "HK")
MIN_COVERAGE = 0.95
FLUSH_EVERY = 250
PAUSE_SECONDS = 1.0
MAX_CONSECUTIVE_ERRORS = 25
RETRIES = 2
RETRY_WAIT = 5.0
# Warrants, units, rights and debt-like listings need no market cap (ETFs are excluded by master type).
NON_COMMON = re.compile(r"\b(?:WARRANTS?|UNITS?|RIGHTS?|WTS?|C/WTS|SNR|NOTES?|DEBENTURES?)\b", re.I)


def now_iso():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def us_universe(data):
    """US stocks the project collects or discovers: reviewed candidates plus the KIS master stocks."""
    candidates = pd.read_csv(data / "stock_universe_candidates.csv", dtype=str).fillna("")
    candidates = candidates[candidates.exchange.isin(["NAS", "NYS", "AMS"])]
    candidates = apply_listing_transfers(candidates, datetime.now(timezone.utc).date())
    master = pd.read_csv(data / "unranked_us_stock_master.csv", dtype=str).fillna("")
    master = master[master.master_security_type.eq("2") & ~master.english_name.str.contains(NON_COMMON)]
    pairs = {(row.exchange, row.symbol.strip()) for row in candidates.itertuples() if row.symbol.strip()}
    pairs |= {(row.listing_exchange, row.symbol.strip()) for row in master.itertuples()
              if row.listing_exchange in {"NAS", "NYS", "AMS"} and row.symbol.strip()}
    return sorted(pairs)


def asia_universe(china_roster, topix_roster, japan_stocks=()):
    """Japan, mainland China and Hong Kong listings the project collects (KIS-supported, buyable)."""
    pairs = set()
    if china_roster:
        from china_stock_universe import collectable
        pairs |= {(row["exchange"], row["symbol"]) for row in collectable(china_roster)}
    if topix_roster:
        pairs |= {("TSE", row["symbol"]) for row in topix_roster["members"] if row["kis_master"]}
    pairs |= {("TSE", symbol) for symbol in japan_stocks}
    return sorted(pairs)


def read_table(payload):
    """Stored values as {(exchange, symbol): row}."""
    if payload is None:
        return {}
    frame = pd.read_csv(BytesIO(decompress(payload)), dtype=str).fillna("").reindex(columns=COLUMNS).fillna("")
    return {(row["exchange"], row["symbol"]): row for row in frame.to_dict("records")}


def write_table(table):
    frame = pd.DataFrame(list(table.values()), columns=COLUMNS).sort_values(["exchange", "symbol"])
    return compress(frame.to_csv(index=False).encode("utf-8"), mtime=0)


def classify(exchange, payload):
    """Return (status, values). Only 'ok' values may replace stored ones."""
    if not isinstance(payload, dict) or str(payload.get("rt_cd")) not in {"0", "1"}:
        return "error", None
    code = str(payload.get("msg_cd") or "")
    if str(payload.get("rt_cd")) != "0":
        # Rate limit, token or gateway problems are retried later; anything else is a definitive refusal.
        return ("error" if code.startswith("EGW") else "empty"), None
    output = payload.get("output") or {}
    try:
        cap, shares, last = (float(str(output.get(name) or "").replace(",", "")) for name in ("tomv", "shar", "last"))
    except ValueError:
        return "empty", None
    if cap <= 0 or shares <= 0 or last <= 0:
        return "empty", None
    if str(output.get("curr") or "").strip() != CURRENCY[exchange]:
        return "currency_mismatch", None
    if abs(cap / (shares * last) - 1) > 0.01:
        return "unit_mismatch", None
    return "ok", {"currency": CURRENCY[exchange], "market_cap": repr(cap), "shares": repr(shares)}


def price_detail(client, exchange, symbol):
    from kis_provider import request_with_token_recovery
    headers = {"authorization": f"Bearer {client._get_token()}", "appkey": client.app_key,
               "appsecret": client.app_secret, "tr_id": TR_ID, "custtype": "P"}
    _, payload = request_with_token_recovery(
        client, PATH, headers, {"AUTH": "", "EXCD": exchange, "SYMB": symbol}, PAUSE_SECONDS, allow_refresh=True)
    return payload or {}


def select(universe, table, cycle, mode):
    """Symbols still to query. `full` skips stocks already answered in this cycle; `new` takes never-seen ones."""
    if mode == "new":
        return [pair for pair in universe if pair not in table]
    return [pair for pair in universe if table.get(pair, {}).get("cycle") != cycle]


def apply(table, exchange, symbol, status, values, cycle, collected_at):
    """Update one stock in place. A non-ok answer keeps the last good value and its collection time."""
    row = table.get((exchange, symbol)) or {name: "" for name in COLUMNS} | {
        "exchange": exchange, "symbol": symbol, "currency": CURRENCY[exchange]}
    if status == "ok":
        row.update(values, source=SOURCE, collected_at=collected_at, basis=BASIS, asof="")
    row["last_status"] = status
    if status != "error":
        row["cycle"] = cycle  # answered definitively; a rerun of this cycle skips it
    table[(exchange, symbol)] = row


def statistics(universe, table, cycle, started, seconds, complete, mode):
    """Per-market counts. A stock with a stored value counts as covered, even from an earlier cycle."""
    markets = {}
    for market in MARKETS:
        pairs = [pair for pair in universe if MARKET[pair[0]] == market]
        valued = [table[pair] for pair in pairs if table.get(pair, {}).get("market_cap")]
        missing = [pair for pair in pairs if not table.get(pair, {}).get("market_cap")]
        dates = sorted(row["collected_at"] for row in valued)
        markets[market] = {
            "targets": len(pairs), "stored_values": len(valued),
            "collected_this_cycle": sum(row["cycle"] == cycle and row["last_status"] == "ok" for row in valued),
            "coverage_pct": round(100 * len(valued) / len(pairs), 2) if pairs else None,
            "failed": sum(table.get(pair, {}).get("last_status") in {"error", "currency_mismatch", "unit_mismatch"}
                          for pair in pairs),
            "missing": len(missing),
            "missing_reasons": dict(Counter(table.get(pair, {}).get("last_status", "not_attempted") for pair in missing)),
            "missing_symbols": [f"{pair[0]}:{pair[1]}" for pair in missing[:300]],
            "last_collected_at": dates[-1] if dates else None,
        }
    return {"schema": "gsr-market-caps/1", "mode": mode, "cycle": cycle, "started_at": started,
            "finished_at": now_iso(), "seconds": round(seconds), "complete": complete,
            "source": SOURCE, "basis": BASIS, "asof": None, "markets": markets}


def collect(universe, table, *, cycle, mode, fetch, save, deadline, sleep=time.sleep):
    """Query pending stocks, updating `table` in place; checkpoint through `save`.

    Returns (attempted, stopped_reason). Transient errors leave no cycle mark, so a rerun retries them.
    """
    pending = select(universe, table, cycle, mode)
    attempted = errors = 0
    for number, (exchange, symbol) in enumerate(pending, 1):
        if time.monotonic() > deadline:
            return attempted, "time_budget"
        status, values = "error", None
        for attempt in range(RETRIES + 1):
            try:
                status, values = classify(exchange, fetch(exchange, symbol))
            except Exception as error:  # a network or token failure is an outage signal, not a symbol fact
                if attempt == RETRIES:
                    print(f"::warning::{exchange}:{symbol} {type(error).__name__}")
                status, values = "error", None
            if status != "error":
                break
            sleep(RETRY_WAIT * (attempt + 1))
        attempted += 1
        errors = errors + 1 if status == "error" else 0
        apply(table, exchange, symbol, status, values, cycle, now_iso())
        if number % FLUSH_EVERY == 0:
            save(table)
        if errors >= MAX_CONSECUTIVE_ERRORS:
            return attempted, "outage"
    return attempted, None


def below_target(stats):
    return [market for market, row in stats["markets"].items()
            if row["targets"] and row["stored_values"] / row["targets"] < MIN_COVERAGE]


class Writer:
    """Conditional private writes; the previous ETag is carried between saves."""

    def __init__(self, store):
        self.store = store
        payload, self.etag = store.get(KEY, missing_ok=True)
        self.table = read_table(payload)  # {(exchange, symbol): row}
        self.status_etag = store.get(STATUS_KEY, missing_ok=True)[1]

    def save(self, table):
        self.store.put(KEY, write_table(table), previous=self.etag)
        self.etag = self.store.get(KEY)[1]

    def save_status(self, stats):
        self.store.put(STATUS_KEY, json.dumps(stats, ensure_ascii=False, sort_keys=True).encode(),
                       previous=self.status_etag)
        self.status_etag = self.store.get(STATUS_KEY)[1]


def read_private(store):
    """Stored table and collection status for the Sites snapshot (missing files read as empty)."""
    payload, _ = store.get(KEY, missing_ok=True)
    status, _ = store.get(STATUS_KEY, missing_ok=True)
    return read_table(payload), json.loads(status) if status else None


def apply_market_caps(rows, table):
    """Attach KIS market caps to stock rows. Nothing else on a row changes; a missing cap stays missing."""
    attached = 0
    for row in rows:
        if row.get("asset_type_norm") != "stock":
            continue
        stored = table.get((row.get("exchange"), row.get("symbol")))
        # US research rows carry no currency column; the stored currency follows the exchange.
        if not stored or not stored["market_cap"] or row.get("currency") not in (None, "", stored["currency"]):
            continue
        row.update(market_cap_local=float(stored["market_cap"]), market_cap_source=stored["source"],
                   market_cap_collected_at=stored["collected_at"], market_cap_basis=stored["basis"],
                   market_cap_asof=stored["asof"] or None)
        attached += 1
    return attached


def status_entry(status):
    """Compact collection status for the Sites data-status screen."""
    if not status:
        return None
    markets = status["markets"]
    return {"finished_at_utc": status["finished_at"], "latest_date": status["finished_at"][:10], "requested_symbols": sum(m["targets"] for m in markets.values()),
            "successful_symbols": sum(m["stored_values"] for m in markets.values()),
            "error_count": len(below_target(status)), "status": "complete" if status["complete"] else "incomplete",
            "markets": {name: {key: m[key] for key in ("targets", "stored_values", "coverage_pct", "missing", "last_collected_at")}
                        for name, m in markets.items()}}


def cycle_for(scheduled_at):
    if scheduled_at:
        from automation.check_scheduled_daily_prices import parse_scheduled_slot
        return parse_scheduled_slot(scheduled_at, "market_caps").date().isoformat()
    return "manual-" + datetime.now(timezone.utc).date().isoformat()


def main(argv=None):
    from pathlib import Path
    from japan_stock_research import JAPAN_STOCKS
    from japan_topix500 import stored_roster
    from china_stock_universe import ROSTER, read_roster
    from kis_provider import KISOverseasPrices
    from sites.china_store import SiteInputStore

    mode = (argv or sys.argv[1:] or ["full"])[0]
    if mode not in {"full", "new"}:
        raise SystemExit("mode must be full or new")
    cycle = cycle_for(os.environ.get("SCHEDULED_AT", ""))
    started, begin = now_iso(), time.monotonic()
    today = datetime.now(timezone.utc).date()
    store = SiteInputStore(os.environ, "tracking")
    writer = Writer(store)
    china_payload, _ = SiteInputStore(os.environ, "china").get(ROSTER, missing_ok=True)
    topix = stored_roster(SiteInputStore(os.environ, "japan"), today)
    universe = sorted(set(us_universe(Path("data"))) | set(asia_universe(
        read_roster(china_payload, today), topix, JAPAN_STOCKS)))
    client = KISOverseasPrices()
    budget = float(os.environ.get("MARKET_CAPS_SECONDS", 19000))
    table = writer.table
    if mode == "new" and not table:
        print("No stored market caps yet; the first full collection must run before the Monday new-stock step.")
        return 0
    attempted, stopped = collect(
        universe, table, cycle=cycle, mode=mode, save=writer.save,
        fetch=lambda exchange, symbol: price_detail(client, exchange, symbol), deadline=begin + budget)
    writer.save(table)
    stats = statistics(universe, table, cycle, started, time.monotonic() - begin, complete=stopped is None, mode=mode)
    stats["attempted"], stats["stopped"] = attempted, stopped
    writer.save_status(stats)
    print(json.dumps({"mode": mode, "cycle": cycle, "attempted": attempted, "stopped": stopped,
                      "markets": {m: {k: v for k, v in r.items() if k not in {"missing_symbols"}}
                                  for m, r in stats["markets"].items()}}, ensure_ascii=False, sort_keys=True))
    short = below_target(stats) if mode == "full" else []
    if stopped or short:
        print(f"::error::Market-cap collection incomplete (stopped={stopped}, below 95%={short}). "
              "Rerun with the same scheduled_at to resume.")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
