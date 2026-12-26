"""Holiday weeks and one completed week per market (Christmas 2026, New Year 2027)."""
from datetime import date, datetime
from zoneinfo import ZoneInfo

import pandas as pd

from china_stock_research import china_research_stocks
from china_market_explorer import _history, mainland_session
from hong_kong_etf_research import completed_session
from market_data import completed_bar_cutoff_date, scheduled_session_date
from sites.snapshot import completed_week_coverage, completed_week_ends
from sites.study_bases import week_calendar
from stage_engine import weekly_bars
from trading_calendar import get_calendar, week_sessions, weekly_as_of
from unified_stock_explorer import research_chart_weekly
from us_stage_connection_plan import OfflineStageReplay

KST = ZoneInfo("Asia/Seoul")
CHRISTMAS = {"XNYS": "2026-12-24", "XHKG": "2026-12-24", "XKRX": "2026-12-24",
             "XSHG": "2026-12-25", "XTKS": "2026-12-25"}
NEW_YEAR = {"XNYS": "2026-12-31", "XHKG": "2026-12-31", "XSHG": "2026-12-31",
            "XKRX": "2026-12-30", "XTKS": "2026-12-30"}


def bars(calendar, end, *, start="2025-06-02", symbol="TEST", drop=()):
    days = get_calendar(calendar).sessions_in_range(start, end).tz_localize(None)
    close = pd.Series(range(len(days)), dtype=float) * .1 + 100
    frame = pd.DataFrame({"symbol": symbol, "date": days, "open": close, "high": close + 1,
                          "low": close - 1, "close": close, "volume": 1000})
    return frame[~frame.date.isin(pd.to_datetime(list(drop)))].reset_index(drop=True)


def last_week(frame, as_of, calendar):
    return str(weekly_bars(frame, as_of_date=as_of, calendar_name=calendar, min_bars=1).date.iloc[-1].date())


HOLIDAY_WEEKS = (
    ("2026-12-25", CHRISTMAS, ("2026-12-26", "2026-12-27", "2026-12-28", "2026-12-29", "2027-01-01")),
    ("2027-01-01", NEW_YEAR, ("2027-01-02", "2027-01-03", "2027-01-04", "2027-01-05", "2027-01-08")),
)


def test_holiday_week_keeps_one_id_and_the_actual_last_close():
    for week, sessions, as_of_days in HOLIDAY_WEEKS:
        for calendar, last in sessions.items():
            check_holiday_week(week, last, as_of_days, calendar)


def check_holiday_week(week, last, as_of_days, calendar):
    assert str(week_sessions(calendar, week)[-1].date()) == last
    frame = bars(calendar, last)
    for as_of in as_of_days:  # the weekend, and following days before any new close is saved
        assert last_week(frame, as_of, calendar) == week, as_of
    weekly = weekly_bars(frame, as_of_date=as_of_days[0], calendar_name=calendar, min_bars=1)
    assert weekly.close.iloc[-1] == frame.close.iloc[-1]
    assert str(frame.date.max().date()) == last


def test_holiday_week_missing_its_last_session_stays_incomplete():
    for calendar, last in NEW_YEAR.items():
        frame = bars(calendar, last, drop=[last])
        for as_of in ("2027-01-02", "2027-01-05"):
            assert last_week(frame, as_of, calendar) == "2026-12-25", (calendar, as_of)


def test_normal_week_stays_incomplete_until_its_friday_close():
    frame = bars("XNYS", "2026-12-17")
    for as_of in ("2026-12-17", "2026-12-18", "2026-12-19", "2026-12-21"):
        assert last_week(frame, as_of, "XNYS") == "2026-12-11"
    friday = bars("XNYS", "2026-12-18")
    assert last_week(friday, "2026-12-18", "XNYS") == "2026-12-11"
    assert last_week(friday, "2026-12-19", "XNYS") == "2026-12-18"


def test_us_research_replay_matches_spy_in_a_holiday_week():
    prices = pd.concat([bars("XNYS", "2026-12-24", symbol=name) for name in ("SPY", "AAA")]
                       + [bars("XNYS", "2026-12-24", symbol="LATE", drop=["2026-12-24"])])
    replay = OfflineStageReplay(prices, "2026-12-26")
    weeks = {symbol: str(frame.date.iloc[-1].date()) for symbol, frame in replay.weekly.items()}
    assert weeks == {"SPY": "2026-12-25", "AAA": "2026-12-25", "LATE": "2026-12-18"}
    assert str(replay.latest["AAA"].date()) == "2026-12-24"
    chart, forming = research_chart_weekly(prices[prices.symbol.eq("AAA")], "2026-12-26")
    assert not forming and str(chart.date.iloc[-1].date()) == "2026-12-25"
    assert week_calendar({"scope": "us-research", "exchange": "NAS", "asset_type_norm": "stock"}) == "XNYS"


def test_every_market_changes_week_at_the_same_moment():
    # 00:12 KST Saturday is still Friday in Shanghai and New York; the US session is open.
    for moment, week in ((datetime(2026, 12, 19, 0, 12, tzinfo=KST), date(2026, 12, 11)),
                         (datetime(2026, 12, 19, 8, 59, tzinfo=KST), date(2026, 12, 11)),
                         (datetime(2026, 12, 19, 9, 0, tzinfo=KST), date(2026, 12, 18))):
        assert completed_week_ends(moment)["equity"] == week
        for calendar, venue in (("XNYS", "NAS"), ("XTKS", "TSE"), ("XKRX", "KRX"), ("XSHG", "SHS")):
            frame = bars(calendar, completed_bar_cutoff_date(venue, moment))
            assert last_week(frame, weekly_as_of(moment), calendar) == str(week), (calendar, moment)
    assert weekly_as_of(datetime(2026, 12, 19, 0, 12)) == date(2026, 12, 18)  # naive means KST


CHINA_MOMENTS = (
    (datetime(2026, 12, 26, 0, 12, tzinfo=KST), "2026-12-18"),
    (datetime(2026, 12, 26, 9, 30, tzinfo=KST), "2026-12-25"),
    (datetime(2027, 1, 2, 0, 12, tzinfo=KST), "2026-12-25"),
    (datetime(2027, 1, 2, 9, 30, tzinfo=KST), "2027-01-01"),
    (datetime(2027, 1, 4, 9, 30, tzinfo=KST), "2027-01-01"),
)


def test_china_and_hong_kong_stocks_share_the_benchmark_week(monkeypatch):
    monkeypatch.setattr("china_stock_research.tradable", lambda roster: roster["members"])
    for moment, week in CHINA_MOMENTS:
        check_china_week(moment, week)


def check_china_week(moment, week):
    members = [
        {"exchange": exchange, "symbol": symbol, "name": symbol, "sector_etfs": [], "industry": "x",
         "kis_master": True, "index": index}
        for exchange, symbol, index in (("SHS", "600000", "CSI 800"), ("HKS", "00700", "HSCI"))]
    ends = {"SHS": mainland_session(moment), "HKS": completed_session(moment)}
    prices = pd.concat([
        bars("XSHG", ends["SHS"], symbol="600000").assign(exchange="SHS"),
        bars("XHKG", ends["HKS"], symbol="00700").assign(exchange="HKS")])
    benchmarks = {}
    for symbol, exchange, calendar in (("510300", "SHS", "XSHG"), ("02800", "HKS", "XHKG")):
        history, metrics = _history(bars(calendar, ends[exchange], symbol=symbol).to_dict("records"), symbol,
                                    ends[exchange], weekly_as_of(moment), calendar)
        assert metrics["stage_ready"]
        benchmarks[symbol] = history
    rows, charts = china_research_stocks({"members": members}, prices, benchmarks, {}, moment)
    assert rows.stage_ready.all()
    for symbol, bench in (("600000", "510300"), ("00700", "02800")):
        assert str(charts[symbol][1].date.iloc[-1].date()) == week
        assert str(benchmarks[bench][1].date.iloc[-1].date()) == week


def test_china_explorer_uses_the_shared_date(monkeypatch, tmp_path):
    import china_market_explorer as explorer
    seen = []
    monkeypatch.setattr(explorer, "private_root", lambda root: tmp_path)
    monkeypatch.setattr("china_private_pipeline.current_snapshot", lambda root: tmp_path)

    def load(snapshot, *, as_of_date, **_):
        seen.append(as_of_date)
        raise ValueError
    monkeypatch.setattr(explorer, "load_kis_stage", load)
    monkeypatch.setattr(explorer, "_read_json", lambda *_: {"exchange": "SHS", "currency": "CNY",
                        "price_basis": "KIS_ADJUSTED", "master_verified": True, "history": []})

    def history(data, symbol, expected, today, calendar, **_):
        seen.append(today)
        return None, {}
    monkeypatch.setattr(explorer, "_history", history)
    moment = datetime(2026, 12, 28, 0, 30, tzinfo=KST)
    explorer.load_explorer(tmp_path, moment)
    assert seen == [weekly_as_of(moment)] * 2


def test_shanghai_sessions_continue_into_2027():
    moment = datetime(2027, 1, 2, 9, 30, tzinfo=KST)
    assert str(mainland_session(moment).date()) == "2026-12-31"
    assert scheduled_session_date("SHS", datetime(2027, 1, 4, 18, tzinfo=KST)) == "2027-01-04"
    calendar = get_calendar("XSHG")
    for closed in ("2027-01-01", "2027-02-05", "2027-02-12", "2027-06-09", "2027-10-07"):
        assert not calendar.is_session(closed)
    for opened in ("2027-01-04", "2027-02-04", "2027-02-15", "2027-05-06", "2027-10-08"):
        assert calendar.is_session(opened)
    assert not calendar.is_session("2026-10-01") and calendar.is_session("2026-10-08")


def test_missing_benchmark_week_is_reported_as_held_not_zero():
    def row(symbol, exchange, market, last, kind="stock", bench=None):
        return {"symbol": symbol, "exchange": exchange, "market": market, "last_date": last, "scope": "x",
                "asset_type_norm": kind, "market_benchmark": bench, "price_available": True}
    rows = [row("600000", "SHS", "중국 본토", "2026-12-25T00:00:00", bench="510300"),
            row("510300", "SHS", "중국 본토", "2026-12-18T00:00:00", "market_etf"),
            row("AAA", "NAS", "United States", "2026-12-25T00:00:00", bench="SPY"),
            row("BBB", "NYS", "United States", "2026-12-18T00:00:00", bench="SPY"),
            row("SPY", "AMS", "United States", "2026-12-25T00:00:00", "market_etf")]
    coverage = completed_week_coverage(rows, date(2026, 12, 25))
    assert coverage["중국 본토"]["held"] and coverage["중국 본토"]["benchmarks_behind"] == ["510300"]
    us = coverage["United States"]
    assert (us["held"], us["on_week"], us["stocks"], us["last_session"]) == (False, 1, 2, "2026-12-24")
    # A full-week exchange holiday has no bar to miss.
    holiday = completed_week_coverage(rows[:2], date(2027, 2, 12))["중국 본토"]
    assert holiday["last_session"] is None and not holiday["held"]
