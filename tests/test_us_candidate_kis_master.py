"""Ranked, already registered candidates keep their KIS identity evidence (issue #482)."""
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pandas as pd

import us_kis_evidence_readiness
import us_research_snapshot
from kis_universe import (
    build_candidate_us_master, build_unranked_us_stock_master, read_candidate_us_master,
    us_security_master_url, write_candidate_us_master,
)
from test_us_research_dashboard import NOW, inputs
from us_kis_evidence_readiness import assess_candidates, with_candidate_master
from us_research_dashboard import build_research
from us_research_snapshot import INPUT_FILES


def registry(symbol="CSCO", name="Cisco Systems Inc.", exchange="NAS", kind="common_stock_candidate", **extra):
    return pd.DataFrame([dict(symbol=symbol, name=name, exchange=exchange, instrument_type=kind,
                              discovery_security_type="", **extra)])


def master(symbol="CSCO", name="CISCO SYSTEMS INC", exchange="NAS", kind="2"):
    return pd.DataFrame([dict(listing_exchange=exchange, symbol=symbol, english_name=name,
                              master_security_type=kind, master_dr_flag="N", master_dr_country_code="")])


def identity(candidates, extra, saved=None):
    saved = master().iloc[:0] if saved is None else saved
    return assess_candidates(candidates, with_candidate_master(candidates, saved, extra), {})[0]


def test_ranked_registered_candidate_is_dropped_by_the_inventory_and_kept_for_identity():
    ranked = pd.DataFrame([dict(listing_exchange="NAS", symb="CSCO")])
    unranked = build_unranked_us_stock_master(master(), ranked)
    assert unranked.empty
    extra = build_candidate_us_master(master(), registry(), unranked)
    assert extra.symbol.tolist() == ["CSCO"]
    assert identity(registry(), extra)["identity_basis"] == "kis_master_consistent"


def test_official_name_or_reviewed_kis_abbreviation_resolves():
    for symbol, name, exchange, kis_name in (
        ("ANET", "Arista Networks Inc.", "NYS", "ARISTA NETWORKS INC"),
        ("PLTR", "Palantir Technologies Inc.", "NAS", "PALANTIR TECH INC"),
        ("IBM", "International Business Machines Corporation", "NYS", "INTERNATIONAL BUS MACH CORP"),
    ):
        row = identity(registry(symbol, name, exchange), master(symbol, kis_name, exchange))
        assert row["identity_basis"] == "kis_master_consistent", symbol


def test_conflicting_or_unknown_identity_stays_held():
    for case, (candidates, extra, basis) in enumerate((
        # A reused ticker or an unreviewed abbreviation stays held.
        (registry(), master(name="OTHER HOLDINGS INC"), "review_needed"),
        (registry("PLTR", "Palantir Technologies Inc."), master("PLTR", "PALANTIR ACQUISITION"), "review_needed"),
        # Listing transfer not yet recorded, fund, non-stock type and two venues are conflicts.
        (registry(), master(exchange="NYS"), "review_needed"),
        (registry(name="Example Fund"), master(name="EXAMPLE FUND"), "review_needed"),
        (registry(), master(kind="3"), "review_needed"),
        (registry(), pd.concat([master(), master(exchange="NYS")]), "review_needed"),
        # Depositary receipts keep their own review; an absent (ended) listing has no evidence.
        (registry(kind="adr_candidate"), master(), "review_needed"),
        (registry(), master().iloc[:0], "missing_kis_master"),
    )):
        assert identity(candidates, extra)["identity_basis"] == basis, case


REVIEWED_ABBREVIATIONS = (
    ("IBM", "NYS", "International Business Machines Corporation", "INTERNATIONAL BUS MACH CORP"),
    ("MCD", "NYS", "McDonald's Corporation", "MCDONALD S CORPORATION"),
    ("PLTR", "NAS", "Palantir Technologies Inc.", "PALANTIR TECH INC"),
    ("TJX", "NYS", "TJX Companies Inc.", "TJX COS INC"),
)


def test_reviewed_abbreviation_needs_the_reviewed_issuer_class_and_venue():
    for symbol, venue, issuer, kis_name in REVIEWED_ABBREVIATIONS:
        extra = master(symbol, kis_name, venue)
        row = identity(registry(symbol, issuer, venue), extra)
        assert row["identity_basis"] == "kis_master_consistent"
        other_venue = "NAS" if venue == "NYS" else "NYS"
        for candidates, rows in (
            (registry(symbol, "OTHER HOLDINGS INC", venue), extra),
            (registry(symbol, issuer, other_venue), extra),
            (registry(symbol, issuer, other_venue), master(symbol, kis_name, other_venue)),
            (registry(symbol, issuer, venue, "adr_candidate"), extra),
            (registry(symbol, issuer, venue, "equity_candidate_unverified"), extra),
            (registry(symbol, issuer, venue), master(symbol, kis_name, venue, "3")),
            (registry(symbol, issuer, venue), master(symbol, "RENAMED HOLDINGS", venue)),
            (registry(symbol, issuer, venue, discovery_dr_country_code="GB"), extra),
        ):
            assert identity(candidates, rows)["identity_basis"] != "kis_master_consistent", (symbol, candidates)


def ranked_discovery(**changes):
    return registry(discovery_source="KIS market-cap ranking", **changes).assign(discovery_security_type="stock")


def test_ranking_discovery_never_answers_over_a_current_master_conflict():
    empty = master().iloc[:0]
    # Absent from the current master: the saved discovery evidence still applies.
    assert identity(ranked_discovery(), empty)["identity_basis"] == "kis_master_consistent"
    for extra, reason in (
        (master(name="OTHER HOLDINGS INC"), "registry_master_issuer_conflict"),
        (master(exchange="NYS"), "exchange_conflict"),
        (master(kind="3"), "security_type_unknown_or_non_stock"),
        (pd.concat([master(), master(exchange="NYS")]), "duplicate_ticker_or_master"),
    ):
        row = identity(ranked_discovery(), extra)
        assert row["identity_basis"] == "review_needed" and reason in row["review_reasons"], reason
        adr = identity(ranked_discovery(kind="adr_candidate", depositary_ratio_status="verified"), extra)
        assert adr["identity_basis"] == "review_needed", reason


def test_clean_depositary_row_and_cut_ranking_name_change_nothing():
    cut = "SUMITOMO MITSUI FINANCIAL GROUP INC SPON ADS EAC"
    full = cut + "H REPR 1.2 ORD SHS"
    adr = ranked_discovery(name=cut, kind="adr_candidate", depositary_ratio_status="verified")
    saved = master().iloc[:0]
    assert with_candidate_master(adr, saved, master(name=full)) is saved
    assert identity(adr, master(name=full))["identity_basis"] == "kis_master_consistent"
    # A reviewed ADR chart expects no master row; a clean candidate row must not add one.
    pending = ranked_discovery(name=cut, kind="adr_candidate")
    assert with_candidate_master(pending, saved, master(name=full)) is saved
    curated = registry("TSM", "Taiwan Semiconductor Manufacturing ADR", "NYS", "adr_candidate")
    listed = master("TSM", "TAIWAN SEMICONDUCTOR MANUFACTURING SPON ADS EACH REP 5 ORD T", "NYS")
    assert with_candidate_master(curated, saved, listed) is saved
    one_word = registry("BABA", "Alibaba Group Holding ADR", "NYS", "adr_candidate")
    listed = master("BABA", "ALIBABA GROUP HOLDING LTD SPON ADS EACH REP 8 ORD SHS", "NYS")
    assert with_candidate_master(one_word, saved, listed) is saved
    assert with_candidate_master(one_word, saved, listed.assign(english_name="OTHER SPON ADS")) is not saved
    full = "INTERNATIONAL EXAMPLE SEMICONDUCTOR EQUIPMENT HOLDINGS"
    common = ranked_discovery(name=full[:48])
    assert identity(common, master(name=full))["identity_basis"] == "kis_master_consistent"
    assert identity(common, master(name="OTHER HOLDINGS INC"))["identity_basis"] == "review_needed"

def test_second_venue_stays_visible_when_the_inventory_holds_one():
    saved = master(exchange="NYS")
    ranked = pd.DataFrame([dict(listing_exchange="NAS", symb="CSCO")])
    everything = pd.concat([master(), saved])
    unranked = build_unranked_us_stock_master(everything, ranked)
    extra = build_candidate_us_master(everything, registry(), unranked)
    assert extra.listing_exchange.tolist() == ["NAS"]
    row = identity(registry(), extra, unranked)
    assert row["review_reasons"] == ["duplicate_ticker_or_master"]
    assert row["source"] == "unranked_us_stock_master.csv+us_candidate_kis_master.csv"
    # An identical (venue, symbol) row is not added twice.
    combined = with_candidate_master(registry(), saved, saved)
    pd.testing.assert_frame_equal(combined, saved)


def test_failed_download_keeps_the_file_and_is_not_reported_as_fresh(tmp_path):
    path = tmp_path / "us_candidate_kis_master.csv"
    empty = master().iloc[:0]
    write_candidate_us_master(path, master(), registry(), empty, attempted_at="2026-12-25T00:00:00+00:00")
    saved = path.read_bytes()
    rows, evidence = read_candidate_us_master(path)
    assert evidence["collection_status"] == "fresh"
    assert evidence["source_urls"] == [us_security_master_url("NAS")]
    assert evidence["sha256"] == hashlib.sha256(saved).hexdigest() and evidence["bytes"] == len(saved)
    write_candidate_us_master(path, empty, registry(), empty,
                              attempted_at="2026-12-26T00:00:00+00:00", error="KISError: download failed")
    rows, evidence = read_candidate_us_master(path)
    assert path.read_bytes() == saved
    assert evidence["collection_status"] == "retained_previous"
    assert evidence["observed_at"] == "2026-12-25T00:00:00+00:00"
    assert evidence["last_attempt_at"] == "2026-12-26T00:00:00+00:00" and evidence["error"]
    assert rows.collection_status.tolist() == ["retained_previous"]
    path.write_bytes(saved + b"\n")
    assert read_candidate_us_master(path)[1]["collection_status"] == "unverified"


def test_audit_cli_and_research_snapshot_report_the_same_evidence(tmp_path, monkeypatch):
    parts = list(inputs())
    saved = parts[1]
    name = parts[0].set_index("symbol").loc["TESTA", "name"]
    extra = saved[saved.symbol.eq("TESTA")].assign(english_name=name).drop(columns="market_cap_usd")
    parts[1] = saved[saved.symbol.ne("TESTA")]
    data = tmp_path / "data"
    data.mkdir()
    for filename, frame in zip(INPUT_FILES, parts):
        frame.to_csv(data / filename, index=False)
    pd.DataFrame(columns=["symbol"]).to_csv(data / INPUT_FILES[-1], index=False)
    write_candidate_us_master(data / "us_candidate_kis_master.csv", extra, parts[0], parts[1],
                              attempted_at="2026-10-23T00:00:00+00:00")
    monkeypatch.setattr(us_research_snapshot, "cache_path", lambda *a, **k: tmp_path / "cache.zip")
    monkeypatch.setattr(us_kis_evidence_readiness, "build_audit", lambda *a, **k: {
        "candidate_dimensions": [], "input_files": {}, "actual_bridge": {}})
    versions = us_research_snapshot.input_versions(data)
    research, _ = us_research_snapshot.load_or_build(
        data, versions, None, None, "2026-10-24", "2026-10-23", NOW)
    research = research.set_index("symbol")
    audit = us_kis_evidence_readiness.build_report(data, "2026-10-24")
    row = next(r for r in audit["candidates"] if r["symbol"] == "TESTA")
    used = row["master_rows"][0]
    assert row["source"] == research.loc["TESTA", "identity_source"] == "us_candidate_kis_master.csv"
    for key in ("source_url", "observed_at", "collection_status", "source_sha256", "source_bytes"):
        assert research.loc["TESTA", "identity_" + key] == used[key] != ""
    assert used["source_sha256"] == audit["input_files"]["us_candidate_kis_master.csv"]["sha256"]
    assert research.loc["TESTA", "identity_basis"] == row["identity_basis"] == "kis_master_consistent"
    assert research.loc["TESTA", "identity_basis_before"] == row["identity_basis_without_candidate_master"] \
        == "missing_kis_master"
    # A status-only change (a failed download) must rebuild the cached result.
    write_candidate_us_master(data / "us_candidate_kis_master.csv", master().iloc[:0], parts[0], parts[1],
                              attempted_at="2026-10-24T00:00:00+00:00", error="down")
    assert us_research_snapshot.input_versions(data) != versions


def rebuilt(parts, extra, **changes):
    report, prices = build_research(*parts[:-1], as_of="2026-10-24", now=NOW, candidate_master=extra, **changes)
    return report.set_index("symbol"), prices


def test_recovered_identity_runs_the_unchanged_stage_checks():
    parts = list(inputs())
    saved = parts[1]
    recovered = saved[saved.symbol.eq("TESTA")]
    name = parts[0].set_index("symbol").loc["TESTA", "name"]
    extra = recovered.assign(english_name=name).drop(columns="market_cap_usd")
    expected, _ = rebuilt(parts, None)
    parts[1] = saved[saved.symbol.ne("TESTA")]
    # The cap came from the dropped test master row, so keep it on the registry row.
    parts[0] = parts[0].assign(discovery_source="", discovery_market_cap_usd="",
                               market_cap_source_url="https://finance.yahoo.com/quote/T/",
                               market_cap_usd_b_secondary="1")
    held, _ = rebuilt(parts, None)
    assert held.loc["TESTA", "review_note"] == "kis_identity_review_required"
    report, prices = rebuilt(parts, extra)
    assert report.loc["TESTA", "research_eligible"] and "TESTA" in set(prices.symbol)
    for column in ("provisional_stage_label", "stage2_candidate", "market_rs_26w_pct", "close", "ma30"):
        assert report.loc["TESTA", column] == expected.loc["TESTA", column]
    # Price, history, cap and benchmark holds are independent of the recovered identity.
    broken = list(parts)
    broken[3] = parts[3][~parts[3].symbol.eq("TESTA") | parts[3].date.isin(sorted(parts[3].date.unique())[-40:])]
    assert "completed_weeks35_missing" in rebuilt(broken, extra)[0].loc["TESTA", "review_note"]
    broken = list(parts)
    broken[0] = parts[0].assign(market_cap_usd_b_secondary="0.5")
    assert rebuilt(broken, extra)[0].loc["TESTA", "review_note"] == "market_cap_below_1b_or_missing"
    broken = list(parts)
    broken[2] = parts[2][parts[2].symbol.ne("SPY")]
    assert "market_benchmark_metadata_missing" in rebuilt(broken, extra)[0].loc["TESTA", "review_note"]


def test_audit_cli_runs_with_a_twice_registered_symbol(tmp_path):
    """A symbol on two venues is reported held instead of stopping the whole audit."""
    root = Path(__file__).resolve().parent.parent
    shutil.copytree(root / "data", tmp_path, dirs_exist_ok=True,
                    ignore=lambda folder, names: [n for n in names if Path(folder, n).is_dir()])
    registry_path = tmp_path / "stock_universe_candidates.csv"
    saved = pd.read_csv(registry_path, dtype=str, keep_default_na=False)
    twice = saved[saved.symbol.eq("CSCO")].assign(exchange="AMS")
    pd.concat([saved, twice]).to_csv(registry_path, index=False)
    result = subprocess.run(
        [sys.executable, str(root / "us_kis_evidence_readiness.py"), "--data-dir", str(tmp_path),
         "--as-of", "2026-12-26"], cwd=root, capture_output=True, text=True, check=True)
    audit = json.loads(result.stdout)
    digest = hashlib.sha256((tmp_path / "us_candidate_kis_master.csv").read_bytes()).hexdigest()
    assert audit["candidate_master"]["sha256"] == digest
    held = [r for r in audit["candidates"] if r["symbol"] == "CSCO"]
    assert len(held) == 2 and all("duplicate_ticker_or_master" in r["review_reasons"] for r in held)


def write_saved(path, rows=None):
    write_candidate_us_master(path, master() if rows is None else rows, registry(), master().iloc[:0],
                              attempted_at="2026-12-25T00:00:00+00:00")
    return path.with_name(path.stem + "_status.json")


def fail_download(path):
    write_candidate_us_master(path, master().iloc[:0], registry(), master().iloc[:0],
                              attempted_at="2026-12-26T00:00:00+00:00", error="down")


def edit_status(status_path, **changes):
    status = {**json.loads(status_path.read_text(encoding="utf-8")), **changes}
    status_path.write_text(json.dumps({k: v for k, v in status.items() if v is not None}), encoding="utf-8")


DAMAGE = {
    "edited_row": lambda path, status: path.write_bytes(path.read_bytes().replace(b"2026-12-25", b"2026-12-24")),
    "status_missing": lambda path, status: status.unlink(),
    "status_not_json": lambda path, status: status.write_text("{", encoding="utf-8"),
    "status_not_object": lambda path, status: status.write_text("[]", encoding="utf-8"),
    "status_unknown": lambda path, status: edit_status(status, status="ok"),
    "status_hash": lambda path, status: edit_status(status, sha256="0" * 64),
    "status_rows": lambda path, status: edit_status(status, rows=2),
    "status_bytes": lambda path, status: edit_status(status, bytes=None),
    "status_observed": lambda path, status: edit_status(status, observed_at=""),
    "table_unreadable": lambda path, status: path.write_bytes(b""),
}


def test_unverified_file_never_releases_and_is_never_certified_again(tmp_path):
    for damage in DAMAGE:
        check_damaged_file(tmp_path / damage, damage)


def check_damaged_file(folder, damage):
    path = folder / "us_candidate_kis_master.csv"
    status = write_saved(path)
    DAMAGE[damage](path, status)
    before = path.read_bytes(), status.read_bytes() if status.exists() else None

    def check():
        rows, evidence = read_candidate_us_master(path)
        assert evidence["collection_status"] == "unverified"
        row = identity(registry(), rows)
        assert row["identity_basis"] != "kis_master_consistent"
        # The saved ranking discovery path keeps working without these rows.
        assert identity(ranked_discovery(), rows)["identity_basis"] == "kis_master_consistent"

    check()
    fail_download(path)
    assert (path.read_bytes(), status.read_bytes() if status.exists() else None) == before
    check()
    # Only a normal download makes the evidence usable again.
    write_saved(path)
    rows, evidence = read_candidate_us_master(path)
    assert evidence["collection_status"] == "fresh"
    assert identity(registry(), rows)["identity_basis"] == "kis_master_consistent"


def test_verified_previous_file_is_retained_and_a_lost_file_keeps_its_hash(tmp_path):
    path = tmp_path / "us_candidate_kis_master.csv"
    status = write_saved(path)
    saved = path.read_bytes()
    for _ in range(2):
        fail_download(path)
        rows, evidence = read_candidate_us_master(path)
        assert evidence["collection_status"] == "retained_previous" and path.read_bytes() == saved
        assert identity(registry(), rows)["identity_basis"] == "kis_master_consistent"
    recorded = status.read_bytes()
    path.unlink()
    fail_download(path)
    assert status.read_bytes() == recorded
    path.write_bytes(saved)
    assert read_candidate_us_master(path)[1]["collection_status"] == "retained_previous"


def test_row_missing_required_evidence_is_held(tmp_path):
    for column in ("english_name", "master_security_type", "master_dr_flag", "listing_exchange",
                   "source_url", "observed_at"):
        check_incomplete_row(tmp_path / column, column)


def check_incomplete_row(folder, column):
    path = folder / "us_candidate_kis_master.csv"
    status = write_saved(path)
    rows = pd.read_csv(path, dtype=str, keep_default_na=False)
    # A status that describes the bytes does not make an incomplete row usable.
    for frame in (rows.assign(**{column: ""}), rows.drop(columns=column)):
        frame.to_csv(path, index=False)
        content = path.read_bytes()
        edit_status(status, sha256=hashlib.sha256(content).hexdigest(), bytes=len(content))
        saved, _ = read_candidate_us_master(path)
        assert saved.collection_status.tolist() == ["unverified"]
        row = identity(registry(), saved)
        assert row["identity_basis"] == "missing_kis_master" and not row["review_reasons"]
        assert identity(ranked_discovery(), saved)["identity_basis"] == "kis_master_consistent"


def test_edited_row_neither_releases_a_held_name_nor_passes_the_ranking_discovery(tmp_path):
    path = tmp_path / "us_candidate_kis_master.csv"
    write_saved(path, master(name="OTHER HOLDINGS INC"))
    path.write_bytes(path.read_bytes().replace(b"OTHER HOLDINGS INC", b"CISCO SYSTEMS INC"))
    assert identity(registry(), read_candidate_us_master(path)[0])["identity_basis"] == "missing_kis_master"
    write_saved(path)
    path.write_bytes(path.read_bytes().replace(b"CISCO SYSTEMS INC", b"OTHER HOLDINGS INC"))
    row = identity(ranked_discovery(), read_candidate_us_master(path)[0])
    assert row["review_reasons"] == ["registry_master_issuer_conflict"]


def test_unverified_conflict_is_not_passed_by_the_ranking_discovery(tmp_path):
    path = tmp_path / "us_candidate_kis_master.csv"
    for extra, reason in (
        (master(name="OTHER HOLDINGS INC"), "registry_master_issuer_conflict"),
        (master(exchange="NYS"), "exchange_conflict"),
        (master(kind="3"), "security_type_unknown_or_non_stock"),
        (pd.concat([master(), master(exchange="NYS")]), "duplicate_ticker_or_master"),
    ):
        status = write_saved(path, extra)
        status.unlink()
        rows, _ = read_candidate_us_master(path)
        row = identity(ranked_discovery(), rows)
        assert row["identity_basis"] == "review_needed" and reason in row["review_reasons"], reason


def test_audit_cli_and_research_hold_the_same_unverified_rows(tmp_path, monkeypatch):
    parts = list(inputs())
    saved = parts[1]
    name = parts[0].set_index("symbol").loc["TESTA", "name"]
    extra = saved[saved.symbol.eq("TESTA")].assign(english_name=name).drop(columns="market_cap_usd")
    parts[1] = saved[saved.symbol.ne("TESTA")]
    data = tmp_path / "data"
    data.mkdir()
    for filename, frame in zip(INPUT_FILES, parts):
        frame.to_csv(data / filename, index=False)
    pd.DataFrame(columns=["symbol"]).to_csv(data / INPUT_FILES[-1], index=False)
    path = data / "us_candidate_kis_master.csv"
    write_candidate_us_master(path, extra, parts[0], parts[1], attempted_at="2026-10-23T00:00:00+00:00")
    monkeypatch.setattr(us_research_snapshot, "cache_path", lambda *a, **k: tmp_path / "cache.zip")
    monkeypatch.setattr(us_kis_evidence_readiness, "build_audit", lambda *a, **k: {
        "candidate_dimensions": [], "input_files": {}, "actual_bridge": {}})

    def judged():
        research, _ = us_research_snapshot.load_or_build(
            data, us_research_snapshot.input_versions(data), None, None, "2026-10-24", "2026-10-23", NOW)
        audit = us_kis_evidence_readiness.build_report(data, "2026-10-24")
        row = next(r for r in audit["candidates"] if r["symbol"] == "TESTA")
        found = research.set_index("symbol").loc["TESTA"]
        assert found.identity_basis == row["identity_basis"]
        assert found.identity_candidate_master_unverified == row["candidate_master_unverified"]
        return found, audit["candidate_master"]["collection_status"]

    found, state = judged()
    assert state == "fresh" and found.identity_basis == "kis_master_consistent"
    assert not found.identity_candidate_master_unverified
    path.write_bytes(path.read_bytes() + b"\n")
    found, state = judged()
    assert state == "unverified" and not found.research_eligible and not found.stage2_candidate
    assert "kis_identity_review_required" in found.review_note
    assert "kis_candidate_master_unverified" in found.review_note
