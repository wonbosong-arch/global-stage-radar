"""Ranked, already registered candidates keep their KIS identity evidence (issue #482)."""
import pandas as pd

from kis_universe import build_candidate_us_master, build_unranked_us_stock_master
from test_us_research_dashboard import NOW, inputs
from us_kis_evidence_readiness import assess_candidates, with_candidate_master
from us_research_dashboard import build_research


def registry(symbol="CSCO", name="Cisco Systems Inc.", exchange="NAS", kind="common_stock_candidate"):
    return pd.DataFrame([dict(symbol=symbol, name=name, exchange=exchange, instrument_type=kind,
                              discovery_security_type="")])


def master(symbol="CSCO", name="CISCO SYSTEMS INC", exchange="NAS", kind="2"):
    return pd.DataFrame([dict(listing_exchange=exchange, symbol=symbol, english_name=name,
                              master_security_type=kind, master_dr_flag="N", master_dr_country_code="")])


def identity(candidates, extra):
    empty = master().iloc[:0]
    return assess_candidates(candidates, with_candidate_master(candidates, empty, extra), {})[0]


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
        (registry(), master(name="OTHER HOLDINGS INC"), "missing_kis_master"),
        (registry("PLTR", "Palantir Technologies Inc."), master("PLTR", "PALANTIR ACQUISITION"), "missing_kis_master"),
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


def test_unranked_inventory_rows_are_never_overridden():
    saved = master(exchange="NYS")
    combined = with_candidate_master(registry(), saved, master())
    pd.testing.assert_frame_equal(combined, saved)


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
