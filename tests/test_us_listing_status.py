"""Listing status, carried closes, venue transfers and ticker reuse (docs/us-listing-status.md)."""
from datetime import date, datetime, timezone
import json
from pathlib import Path
import unittest

import pandas as pd
try:
    import pytest
except ImportError:
    raise unittest.SkipTest("pytest-only listing status regressions")

import us_listing_events as events
import us_listing_status as check

NOW = datetime(2026, 12, 22, 13, tzinfo=timezone.utc)
DAYS = [day.strftime("%Y-%m-%d") for day in pd.bdate_range("2026-11-02", "2026-12-21")]


def bars(symbol, last_trade=None, close=50.0, days=DAYS):
    """Real sessions, then the flat zero-volume rows KIS returns once trading stopped."""
    rows, price = [], close
    for number, day in enumerate(days):
        if last_trade is None or day <= last_trade:
            price = close + number * 0.1
            rows.append([day, symbol, price - 0.2, price + 0.5, price - 0.5, price, 1000])
        else:
            rows.append([day, symbol, price, price, price, price, 0])
    return pd.DataFrame(rows, columns=["date", "symbol", "open", "high", "low", "close", "volume"])


def market():
    return [bars(f"M{number}") for number in range(5)]


def registry(*rows):
    base = [(f"M{number}", "NYS", f"MARKET {number} INC") for number in range(5)]
    return pd.DataFrame([*base, *rows], columns=["symbol", "exchange", "name"])


def listed(**extra):
    entries = {f"M{number}": ("NYS", f"Market {number}, Inc. Common Stock") for number in range(5)} | extra
    codes = {"NAS": "Q", "NYS": "N", "AMS": "F", "": "V"}
    return {symbol: {"venue": venue, "directory_venue": codes[venue], "name": name, "common": True}
            for symbol, (venue, name) in entries.items()}


def transfer_evidence(**changes):
    return {"events": [{"listing": "NYS:GM", "name": "GENERAL MOTORS CO", "reason": "exchange_transfer",
                        "effective_date": "2026-11-17", "successor": "NAS:GM", "source_url": "https://www.sec.gov/gm",
                        "directory_name": "General Motors Company - Common Stock", "directory_venue": "Q", **changes}]}


def run(rows, prices, directory, previous=None, evidence=None):
    return check.compare(registry(*rows), directory, pd.concat([*market(), *prices], ignore_index=True),
                         previous or {}, evidence or {}, "2026-12-22")


def reasons(exceptions):
    return {item["listing"]: item["reason"] for item in exceptions}


def save(tmp_path, monkeypatch, found, reused=None):
    path = tmp_path / "us_listing_status.json"
    path.write_text(json.dumps({"events": found, "reused_tickers": reused or {}}))
    monkeypatch.setattr(events, "STATUS_PATH", path)


def test_ended_listing_needs_both_missing_directory_entry_and_no_trades():
    row = ("CBZ", "NYS", "CBIZ INC")
    found, notes, _ = run([row], [bars("CBZ", "2026-11-06")], listed())
    assert found["NYS:CBZ"]["status"] == "listing_ended"
    assert found["NYS:CBZ"]["last_trade_date"] == "2026-11-06" and found["NYS:CBZ"]["effective_date"] == "2026-11-09"
    assert reasons(notes) == {"NYS:CBZ": "end_reason_unreviewed"}
    # Still trading while the directory lacks it: a directory gap, not an end.
    found, notes, _ = run([row], [bars("CBZ")], listed())
    assert not found and reasons(notes) == {"NYS:CBZ": "not_in_directory_but_trading"}
    # One silent session is not enough.
    found, notes, _ = run([row], [bars("CBZ", DAYS[-2])], listed())
    assert not found and reasons(notes) == {"NYS:CBZ": "listing_end_pending"}


def test_halted_or_thin_stock_that_stays_listed_never_ends():
    found, notes, counts = run([("HALT", "NAS", "HALTED BIO INC")], [bars("HALT", "2026-11-06")],
                               listed(HALT=("NAS", "Halted Bio, Inc. - Common Stock")))
    assert not found and counts["listed"] == 6
    assert reasons(notes) == {"NAS:HALT": "no_trade_while_listed"}


def test_pending_merger_that_still_trades_is_untouched():
    found, notes, _ = run([("CCC", "NAS", "CCC INTELLIGENT SOLUTIONS HLDGS INC")], [bars("CCC")],
                          listed(CCC=("NAS", "CCC Intelligent Solutions Holdings Inc. - Common Stock")))
    assert not found and not notes


def test_same_stock_at_another_venue_is_a_transfer_and_another_issuer_is_not():
    row, prices = ("GM", "NYS", "GENERAL MOTORS CO"), [bars("GM", "2026-11-16")]
    moved = listed(GM=("NAS", "General Motors Company - Common Stock"))
    found, _, _ = run([row], prices, moved, evidence=transfer_evidence())
    assert found["NYS:GM"]["status"] == "listing_transferred" and found["NYS:GM"]["successor"] == "NAS:GM"
    assert found["NYS:GM"]["effective_date"] == "2026-11-17"
    # The event survives once new-venue closes replace the carried rows.
    again, _, _ = run([row], [bars("GM")], moved, previous=found, evidence=transfer_evidence())
    assert again == found
    # Same name, matching price and stopped trading are not enough without the official notice of this security.
    for evidence in (None, transfer_evidence(directory_name="General Motors Company - Class B Common Stock"),
                     transfer_evidence(directory_venue="F"), transfer_evidence(successor="AMS:GM"),
                     transfer_evidence(source_url="")):
        for previous in (None, found):
            unproven, notes, _ = run([row], prices, moved, previous=previous, evidence=evidence)
            assert not unproven and reasons(notes) == {"NYS:GM": "transfer_evidence_required"}
    found, notes, _ = run([row], prices, listed(GM=("NAS", "Gamma Minerals Ltd. - Ordinary Shares")))
    assert not found and reasons(notes) == {"NYS:GM": "other_venue_identity_review"}


def test_exchange_without_a_confirmed_kis_route_is_never_mapped():
    codes = {"A": "AMS", "P": "AMS", "Z": "AMS", "F": "AMS", "Q": "NAS", "N": "NYS", "V": "", "M": "", "X": ""}
    text = directory_text().splitlines()
    extra = [f"Y|ZZ{code}|Zeta {code} Common Stock|{code}| |N|100|N||ZZ{code}|ZZ{code}|N" for code in codes]
    parsed, _ = check.parse_directory("\n".join([*text[:-1], *extra, text[-1]]), NOW)
    assert {code: parsed[f"ZZ{code}"]["venue"] for code in codes} == codes
    found, notes, _ = run([("GM", "NYS", "GENERAL MOTORS CO")], [bars("GM", "2026-11-16")],
                          listed(GM=("", "General Motors Company - Common Stock")), evidence=transfer_evidence())
    assert not found and reasons(notes) == {"NYS:GM": "unsupported_exchange"}


def test_ticker_change_is_found_by_the_same_name_under_a_new_symbol():
    found, _, _ = run([("OLDT", "NYS", "RENAMED WIDGETS CORP")], [bars("OLDT", "2026-11-13")],
                      listed(NEWT=("NYS", "Renamed Widgets Corporation Common Stock")))
    assert found["NYS:OLDT"]["status"] == "ticker_changed" and found["NYS:OLDT"]["successor"] == "NYS:NEWT"


def test_reviewed_evidence_supplies_the_cause_but_never_ends_a_listing_alone():
    proof = {"events": [{"listing": "NYS:CBZ", "name": "CBIZ INC", "reason": "merger",
                         "effective_date": "2026-11-09", "source_url": "https://www.sec.gov/x"}]}
    row = ("CBZ", "NYS", "CBIZ INC")
    found, notes, _ = run([row], [bars("CBZ", "2026-11-06")], listed(), evidence=proof)
    assert found["NYS:CBZ"]["reason"] == "merger" and not notes
    found, _, _ = run([row], [bars("CBZ")], listed(CBZ=("NYS", "CBIZ, Inc. Common Stock")), evidence=proof)
    assert not found


def test_ended_ticker_used_by_another_security_stays_ended_and_a_false_end_is_undone():
    row = ("CBZ", "NYS", "CBIZ INC")
    ended, _, _ = run([row], [bars("CBZ", "2026-11-06")], listed())
    found, notes, _ = run([row], [bars("CBZ")], listed(CBZ=("NYS", "Cobalt Zinc Mining Ltd. Ordinary Shares")), previous=ended)
    assert found == ended and reasons(notes) == {"NYS:CBZ": "ended_ticker_now_used_by_another_security"}
    found, _, _ = run([row], [bars("CBZ")], listed(CBZ=("NYS", "CBIZ, Inc. Common Stock")), previous=ended)
    assert not found


def directory_text(created="1222202608:03", rows=9000):
    header = ("Nasdaq Traded|Symbol|Security Name|Listing Exchange|Market Category|ETF|Round Lot Size|Test Issue|"
              "Financial Status|CQS Symbol|NASDAQ Symbol|NextShares")
    body = [f"Y|S{n}|Name {n} Common Stock|{'QN'[n % 2]}| |N|100|N||S{n}|S{n}|N" for n in range(rows)]
    return "\n".join([header, *body, f"File Creation Time: {created}|||||"])


def test_incomplete_or_old_directory_is_refused():
    assert len(check.parse_directory(directory_text(), NOW)[0]) == 9000
    for text in ("", directory_text().rsplit("\n", 1)[0], directory_text(rows=500), directory_text(created="1201202608:03")):
        with pytest.raises(check.DirectoryError):
            check.parse_directory(text, NOW)


def test_failed_check_keeps_confirmed_events(tmp_path, monkeypatch):
    saved = {"schema_version": 1, "status": "ok", "checked_at_utc": "2026-12-21T22:00:00+00:00",
             "events": {"NYS:CBZ": {"status": "listing_ended"}}}
    path = tmp_path / "us_listing_status.json"
    path.write_text(json.dumps(saved))
    monkeypatch.setattr(check, "STATUS", path)

    def fail(now):
        raise check.DirectoryError("directory_incomplete")
    monkeypatch.setattr(check, "fetch_directory", fail)
    assert check.main() == 0
    after = json.loads(path.read_text())
    assert after["events"] == saved["events"] and after["checked_at_utc"] == saved["checked_at_utc"]
    assert after["status"] == "check_failed" and after["last_error"] == "directory_incomplete"


def test_carried_closes_are_dropped_only_at_the_end_and_only_for_requested_symbols():
    ended, halted = bars("AAA", "2026-11-06"), bars("BBB")
    middle = halted.date.between("2026-11-10", "2026-11-12")
    before = halted.loc[halted.date.eq("2026-11-09"), "close"].iloc[0]
    halted.loc[middle, ["open", "high", "low", "close"]] = before
    halted.loc[middle, "volume"] = 0
    other = bars("ETF", "2026-11-06")
    # A repeated close can lose decimals in a later response.
    ended.loc[ended.index[-1], ["open", "high", "low", "close"]] += 0.0001
    prices = pd.concat([ended, halted, other])  # repeated index labels on purpose
    kept = events.drop_carried_closes(prices, ["AAA", "BBB"])
    assert kept[kept.symbol.eq("AAA")].date.max() == "2026-11-06"
    assert len(kept[kept.symbol.eq("BBB")]) == len(halted) and len(kept[kept.symbol.eq("ETF")]) == len(other)
    assert len(prices) == 3 * len(DAYS)


def transfer(symbol="GM", name="GENERAL MOTORS CO", venue="NAS"):
    return {f"NYS:{symbol}": {"name": name, "status": "listing_transferred", "reason": "exchange_transfer",
                              "effective_date": "2026-11-17", "successor": f"{venue}:{symbol}",
                              "source_url": "https://www.sec.gov/x"}}


def test_transfer_routes_the_stock_and_merges_its_duplicate_row(tmp_path, monkeypatch):
    save(tmp_path, monkeypatch, transfer())
    source = pd.DataFrame([dict(symbol="GM", exchange="NYS", name="GENERAL MOTORS CO"),
                           dict(symbol="GM", exchange="NAS", name="GENERAL MOTORS CO"),
                           dict(symbol="AAA", exchange="NYS", name="OTHER INC")])
    before = source.copy()
    moved = events.apply_listing_transfers(source, date(2026, 12, 22))
    assert moved[["symbol", "exchange", "previous_listing"]].values.tolist() == [
        ["GM", "NAS", "NYS:GM"], ["AAA", "NYS", ""]]
    pd.testing.assert_frame_equal(source, before)
    early = events.apply_listing_transfers(source, date(2026, 11, 16))
    assert early.exchange.tolist() == ["NYS", "NAS", "NYS"]
    # The new route is never treated as ended.
    assert events.reviewed_listing_end("GM", "NAS", "GENERAL MOTORS CO", "stock", date(2026, 12, 22)) is None


def test_new_venue_bars_extend_history_only_when_the_price_continues():
    from refresh_candidate_prices import ListingTransferMismatch, transferred_listing_bars

    saved = bars("GM", "2026-11-16")
    fresh = bars("GM", close=50.5)
    added = transferred_listing_bars(fresh, saved, "GM", "2026-11-17")
    assert added.date.min() == "2026-11-17" and added.volume.gt(0).all()
    with pytest.raises(ListingTransferMismatch):
        transferred_listing_bars(bars("GM", close=5.0), saved, "GM", "2026-11-17")
    with pytest.raises(ListingTransferMismatch):  # the new route also only repeats the old close
        transferred_listing_bars(bars("GM", "2026-11-16"), saved, "GM", "2026-11-17")


def test_transfer_stays_locked_until_a_real_trade_continues_the_history(tmp_path, monkeypatch):
    from provisional_candidate_stage import build_provisional_stage_report

    save(tmp_path, monkeypatch, transfer())
    source = pd.DataFrame([dict(symbol="GM", exchange="NYS", name="GENERAL MOTORS CO", asset_type="stock"),
                           dict(symbol="AAA", exchange="NYS", name="HALTED INC", asset_type="stock")])
    moved = events.apply_listing_transfers(source, date(2026, 12, 22))
    halted = bars("AAA", "2026-12-18")
    carried, traded = bars("GM", "2026-11-16"), bars("GM")
    broken = traded.copy()
    broken.loc[broken.date.ge("2026-11-17"), ["open", "high", "low", "close"]] *= 3
    late = traded[~traded.date.between("2026-11-17", "2026-12-04")]
    for prices, pending in ((carried, {"GM"}), (broken, {"GM"}), (late, {"GM"}), (traded, set())):
        frame = pd.concat([prices, halted], ignore_index=True)
        # A halted stock is never treated as an unverified transfer.
        assert events.pending_transfers(moved, frame) == pending
        report = build_provisional_stage_report(source, frame, as_of_date="2026-12-21").set_index("symbol")
        assert (report.data_status["GM"] == "listing_transfer_unverified") == bool(pending)
        assert not (pending and report.stage2_candidate["GM"])


def test_kis_transfer_check_reports_the_route_without_prices(tmp_path, monkeypatch):
    from us_listing_transfer_kis_check import check as kis_check

    save(tmp_path, monkeypatch, {**transfer(), **transfer("HLT", "HILTON", "NAS")})

    class Client:
        def daily_bars(self, symbol, exchange, **_):
            assert exchange == "NAS"
            return bars(symbol) if symbol == "GM" else bars(symbol, "2026-11-16")

    saved = pd.concat([bars("GM", "2026-11-16"), bars("HLT", "2026-11-16")], ignore_index=True)
    results = kis_check(Client(), saved, events.saved_listing_status()[0], NOW)
    assert [(item["new_listing"], item["status"]) for item in results] == [
        ("NAS:GM", "continues_saved_history"), ("NAS:HLT", "ListingTransferMismatch")]
    assert "close" not in json.dumps(results)


def test_reused_ticker_keeps_only_the_current_security(tmp_path, monkeypatch):
    save(tmp_path, monkeypatch, {}, {"SUPN": {"effective_date": "2026-11-03"}})
    prices = pd.concat([bars("SUPN"), bars("AAA")], ignore_index=True)
    kept = events.trim_reused_history(prices)
    assert kept[kept.symbol.eq("SUPN")].date.min() == "2026-11-03"
    assert kept[kept.symbol.eq("AAA")].date.min() == DAYS[0]


def test_unreadable_status_file_adds_no_events(tmp_path, monkeypatch):
    path = tmp_path / "us_listing_status.json"
    path.write_text("{broken")
    monkeypatch.setattr(events, "STATUS_PATH", path)
    assert events.saved_listing_status() == ({}, {})


def research(symbol, name, exchange, last, previous="", status="fresh"):
    return dict(symbol=symbol, name=name, exchange=exchange, previous_listing=previous, data_status=status,
                proposed_sector="", market_benchmark="SPY", suggested_sector_benchmark="", research_eligible=status == "fresh",
                provisional_stage_label="Stage 2", stage2_candidate=status == "fresh", review_note="",
                ma30_slope_4w_pct=1.0, market_rs_26w_pct=5.0, sector_rs_26w_pct=None, completed_weekly_date="2026-12-18",
                candidate_latest_daily_date=last, close=50.0, ret26_pct=12.0)


def test_ended_listing_leaves_current_rows_but_keeps_its_id_and_history(tmp_path, monkeypatch):
    pytest.importorskip("exchange_calendars")
    from sites.snapshot import Buckets, ended_listing_rows, identifier
    from unified_stock_explorer import unified_stock_rows

    save(tmp_path, monkeypatch, {"NYS:CBZ": {"name": "CBIZ INC", "status": "listing_ended", "reason": "merger",
                                              "effective_date": "2026-11-09", "successor": "", "source_url": "https://x"}})
    report = pd.DataFrame([research("CBZ", "CBIZ INC", "NYS", "2026-11-06", status="listing_ended"),
                           research("GM", "GENERAL MOTORS CO", "NAS", "2026-12-21", previous="NYS:GM")])
    history = pd.concat([events.drop_carried_closes(bars("CBZ", "2026-11-06"), ["CBZ"]), bars("GM")], ignore_index=True)
    history["date"] = pd.to_datetime(history.date)
    current, symbols = unified_stock_rows(report.iloc[:0], report, history)
    assert symbols == {"GM"} and current.symbol.tolist() == ["GM"]
    assert identifier("us-research", current.iloc[0]) == "us-research/NYS:GM"

    buckets = Buckets()
    rows = ended_listing_rows(buckets, report, history,
                              {"CBZ": (history[history.symbol.eq("CBZ")], None)}, NOW)
    assert [row["id"] for row in rows] == ["us-research/NYS:CBZ"]
    row = rows[0]
    assert row["listing_status"] == "listing_ended" and row["listing_end_date"] == "2026-11-09"
    assert row["data_stale"] is True and row["ret26_pct"] is None and row["stage2_candidate"] is False
    stored = [entry for bucket in buckets.values() for entry in bucket.values()]
    assert stored[0]["daily"][-1][0] == "2026-11-06"


def test_workflow_checks_listings_before_collection_without_blocking_it():
    workflow = (Path(check.__file__).resolve().parent / ".github/workflows/candidate_prices_manual.yml").read_text(encoding="utf-8")
    step = workflow[workflow.index("- name: Check US listings"):workflow.index("run: python refresh_candidate_prices.py")]
    assert "continue-on-error: true" in step and "timeout-minutes: 3" in step and "run: python us_listing_status.py" in step
    assert "data/us_listing_status.json; do" in workflow


def test_saved_status_covers_the_reported_listings():
    root = Path(check.__file__).resolve().parent / "data"
    saved = json.loads((root / "us_listing_status.json").read_text())["events"]
    evidence = {item["listing"]: item for item in json.loads((root / "us_listing_evidence.json").read_text())["events"]}
    for listing in ("NYS:CBZ", "NYS:UTZ", "NAS:ROKU", "NYS:KVUE", "NYS:AES"):
        assert saved[listing]["status"] == "listing_ended" and evidence[listing]["source_url"].startswith("https://")
    for symbol in ("GM", "HLT"):
        assert saved[f"NYS:{symbol}"]["successor"] == f"NAS:{symbol}"
    transfers = {listing for listing, event in saved.items() if event["status"] == "listing_transferred"}
    assert transfers == {"NYS:GM", "NYS:HLT", "NYS:CFR"} and all(evidence[item]["directory_name"] for item in transfers)
    assert "NAS:CCC" not in saved
