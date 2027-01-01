"""Holiday weeks and one completed week per market (Christmas 2026, New Year 2027)."""
from datetime import date, datetime, time
from zoneinfo import ZoneInfo

import pandas as pd

from china_stock_research import china_research_stocks
from china_market_explorer import _history, mainland_session
from hong_kong_etf_research import completed_session
from market_data import completed_bar_cutoff_date, scheduled_session_date
from operating_stage_snapshot import operating_stage
from sites.snapshot import completed_week_coverage, completed_week_ends
from sites.study_bases import week_calendar
from stage_engine import weekly_bars
from trading_calendar import get_calendar, week_close, week_sessions, weekly_as_of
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


def operating_weeks(frames, as_of):
    universe = pd.DataFrame(
        [(symbol, exchange, "sector_etf", bench, symbol) for symbol, exchange, bench, _ in frames],
        columns=["symbol", "exchange", "asset_type", "market_benchmark", "sector_benchmark"])
    prices = pd.concat([frame for *_, frame in frames], ignore_index=True)
    screen, _, _ = operating_stage(universe, prices, as_of)
    return {row.symbol: str(row.last_date.date()) for row in screen.itertuples()}


def test_operating_benchmarks_complete_a_shortened_week_like_their_stocks():
    listings = (("1306", "TSE", "XTKS"), ("1617", "TSE", "XTKS"), ("510300", "SHS", "XSHG"),
                ("159915", "SZS", "XSHG"), ("02800", "HKS", "XHKG"), ("SPY", "AMS", "XNYS"))
    for week, sessions, as_of_days in HOLIDAY_WEEKS:
        frames = [(symbol, exchange, "1306", bars(calendar, sessions[calendar], symbol=symbol))
                  for symbol, exchange, calendar in listings]
        for as_of in as_of_days:  # across the new year the label stays in the same week
            assert set(operating_weeks(frames, as_of).values()) == {week}, as_of
    late = [("1306", "TSE", "1306", bars("XTKS", "2026-12-29", symbol="1306")),
            ("1617", "TSE", "1306", bars("XTKS", "2026-12-30", symbol="1617"))]
    assert operating_weeks(late, "2027-01-02") == {"1306": "2026-12-25", "1617": "2027-01-01"}
    normal = [("1306", "TSE", "1306", bars("XTKS", "2026-12-18", symbol="1306"))]
    assert operating_weeks(normal, "2026-12-18") == {"1306": "2026-12-11"}
    assert operating_weeks(normal, "2026-12-19") == {"1306": "2026-12-18"}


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


VENUES = (("XNYS", "NAS"), ("XTKS", "TSE"), ("XKRX", "KRX"), ("XSHG", "SHS"))
SATURDAY = datetime(2026, 12, 19, tzinfo=KST)  # a normal week: the last close is New York, 06:00 KST


def saved_weeks(moment, collected=None):
    """Completed week per venue with the closes collected by `collected` (default: `moment`)."""
    return {venue: last_week(bars(calendar, completed_bar_cutoff_date(venue, collected or moment)),
                             weekly_as_of(moment), calendar) for calendar, venue in VENUES}


def test_every_market_changes_week_after_the_last_close_not_at_a_fixed_hour():
    # 00:12 KST Saturday is still Friday in Shanghai and New York; the US session is open.
    for clock, week in ((time(0, 12), "2026-12-11"), (time(6, 4), "2026-12-11"),
                        (time(6, 5), "2026-12-18"), (time(8, 30), "2026-12-18"), (time(9, 0), "2026-12-18")):
        moment = datetime.combine(SATURDAY, clock, KST)
        assert str(completed_week_ends(moment)["equity"]) == week, clock
        assert set(saved_weeks(moment).values()) == {week}, clock
    assert weekly_as_of(datetime(2026, 12, 19, 0, 12)) == date(2026, 12, 18)  # naive means KST
    shanghai = datetime(2026, 12, 18, 23, 12, tzinfo=ZoneInfo("Asia/Shanghai"))
    assert weekly_as_of(shanghai) == weekly_as_of(datetime(2026, 12, 19, 0, 12, tzinfo=KST))


def test_the_new_week_needs_the_collected_final_close():
    # 06:30 KST Saturday: every market has closed, but the US prices are still Thursday's.
    moment = datetime.combine(SATURDAY, time(6, 30), KST)
    assert str(completed_week_ends(moment)["equity"]) == "2026-12-18"
    thursday = bars("XNYS", "2026-12-17")
    assert last_week(thursday, weekly_as_of(moment), "XNYS") == "2026-12-11"
    assert last_week(bars("XTKS", "2026-12-18"), weekly_as_of(moment), "XTKS") == "2026-12-18"
    # A repeated quote without trading is not a close, whatever its date.
    carried = thursday.iloc[[-1]].assign(date=pd.Timestamp("2026-12-18"), volume=0)
    for column in ("open", "high", "low"):
        carried[column] = carried.close
    assert last_week(pd.concat([thursday, carried]), weekly_as_of(moment), "XNYS") == "2026-12-11"
    assert last_week(pd.concat([thursday, carried.assign(volume=10)]), weekly_as_of(moment), "XNYS") == "2026-12-18"


def test_following_weekdays_keep_the_completed_week():
    for day in range(21, 26):
        moment = datetime(2026, 12, day, 8, 30, tzinfo=KST)
        assert str(completed_week_ends(moment)["equity"]) == "2026-12-18"
        assert set(saved_weeks(moment).values()) == {"2026-12-18"}


def test_week_closes_follow_holidays_early_closes_and_daylight_saving():
    for week, close in (
            ("2026-12-18", "2026-12-18 21:05"),  # New York, standard time
            ("2026-07-17", "2026-07-17 20:05"),  # New York, daylight time
            ("2026-11-27", "2026-11-27 18:05"),  # New York closes early after Thanksgiving
            ("2026-12-25", "2026-12-25 07:05"),  # Shanghai trades on Friday, New York ended on Thursday
            ("2027-01-01", "2026-12-31 21:05")):  # nobody trades on Friday
        assert week_close(week) == pd.Timestamp(close, tz="UTC"), week
    # A year without a published Shanghai list falls back to the end of Friday, never earlier.
    assert week_close("2031-01-10") == pd.Timestamp("2031-01-11", tz="UTC")


def test_crypto_keeps_its_own_sunday_week():
    days = pd.date_range("2025-06-02", "2026-12-20")
    close = pd.Series(range(len(days)), dtype=float) + 100
    frame = pd.DataFrame({"date": days, "open": close, "high": close, "low": close, "close": close, "volume": 1})
    for moment, week in ((datetime(2026, 12, 19, 7, tzinfo=KST), "2026-12-13"),
                         (datetime(2026, 12, 21, 8, 59, tzinfo=KST), "2026-12-13"),
                         (datetime(2026, 12, 21, 9, tzinfo=KST), "2026-12-20")):
        assert str(completed_week_ends(moment)["crypto"]) == week
        assert last_week(frame, weekly_as_of(moment), "CRYPTO") == week


CHINA_MOMENTS = (
    (datetime(2026, 12, 19, 0, 12, tzinfo=KST), "2026-12-11"),
    (datetime(2026, 12, 19, 8, 30, tzinfo=KST), "2026-12-18"),
    (datetime(2026, 12, 26, 0, 12, tzinfo=KST), "2026-12-25"),
    (datetime(2026, 12, 26, 9, 30, tzinfo=KST), "2026-12-25"),
    (datetime(2027, 1, 2, 0, 12, tzinfo=KST), "2027-01-01"),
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


def stock(symbol, exchange, market, last, *, kind="stock", bench=None, sector=None, daily="2026-12-25", priced=True):
    return {"symbol": symbol, "exchange": exchange, "market": market, "last_date": last, "scope": "x",
            "asset_type_norm": kind, "market_benchmark": bench, "sector_benchmark": sector,
            "last_daily_date": daily, "price_available": priced}


def coverage_rows(spy="2026-12-25", xlk="2026-12-25"):
    week = "2026-12-25T00:00:00"
    return [
        stock("600000", "SHS", "중국 본토", week, bench="510300"),
        stock("510300", "SHS", "중국 본토", "2026-12-18T00:00:00", kind="market_etf"),
        stock("AAA", "NAS", "United States", week, bench="SPY", sector="XLK", daily="2026-12-24"),
        stock("BBB", "NYS", "United States", week, bench="SPY", daily="2026-12-24"),
        stock("CCC", "NYS", "United States", week, bench="SPY", daily="2026-12-24"),
        stock("LATE", "NYS", "United States", "2026-12-18T00:00:00", bench="SPY", daily="2026-12-23"),
        stock("SPY", "AMS", "United States", spy, kind="market_etf"),
        stock("XLK", "AMS", "United States", xlk, kind="sector_etf"),
    ]


EXPECTED = {"United States": 5, "Japan": None, "중국 본토": 1, "홍콩": 3}


def test_missing_benchmark_week_is_reported_as_held_not_zero():
    coverage = completed_week_coverage(coverage_rows(), date(2026, 12, 25), EXPECTED)
    china = coverage["중국 본토"]
    assert china["held"] and china["state"] == "held" and china["benchmarks_behind"] == ["510300"]
    us = coverage["United States"]
    assert (us["held"], us["state"], us["last_session"]) == (False, "partial", "2026-12-24")
    assert (us["expected"], us["on_week"], us["stale"], us["no_history"], us["short_history"]) == (5, 3, 1, 1, 0)
    late_spy = completed_week_coverage(coverage_rows(spy="2026-12-18"), date(2026, 12, 25), EXPECTED)
    assert late_spy["United States"]["state"] == "held"
    # A full-week exchange holiday has no bar to miss.
    holiday = completed_week_coverage(coverage_rows()[:2], date(2027, 2, 12))["중국 본토"]
    assert holiday["last_session"] is None and not holiday["held"] and holiday["state"] == "closed"


def test_uncollected_markets_stay_in_the_coverage():
    coverage = completed_week_coverage(coverage_rows(), date(2026, 12, 25), EXPECTED)
    japan, hong_kong = coverage["Japan"], coverage["홍콩"]
    assert japan["held"] and japan["expected"] is None and japan["last_session"] == "2026-12-25"
    assert hong_kong["held"] and hong_kong["no_history"] == 3 and hong_kong["last_session"] == "2026-12-24"


def test_missing_sector_benchmark_and_short_history_are_told_apart():
    coverage = completed_week_coverage(coverage_rows(xlk="2026-12-18"), date(2026, 12, 25))["United States"]
    assert coverage["sector_benchmarks_behind"] == ["XLK"] and coverage["sector_benchmark_stocks"] == 1
    assert coverage["state"] == "partial" and not coverage["benchmarks_behind"]
    rows = [row for row in coverage_rows() if row["symbol"] != "LATE"]
    assert completed_week_coverage(rows, date(2026, 12, 25))["United States"]["state"] == "complete"
    rows.append(stock("NEW", "NAS", "United States", None, bench="SPY", daily="2026-12-24"))
    new = completed_week_coverage(rows, date(2026, 12, 25))["United States"]
    assert (new["state"], new["short_history"], new["stale"]) == ("complete", 1, 0)


def test_frozen_operating_copy_does_not_hide_the_current_sector_benchmark():
    week = "2026-12-25T00:00:00"
    frozen = stock("512760", "SHS", "China", "2026-10-23T00:00:00", kind="sector_etf") | {"scope": "operating"}
    rows = [stock("600000", "SHS", "중국 본토", week, bench="510300", sector="512760"),
            stock("510300", "SHS", "중국 본토", week, kind="market_etf"), frozen,
            stock("512760", "SHS", "중국 본토", week, kind="research_sector_etf")]
    assert completed_week_coverage(rows, date(2026, 12, 25))["중국 본토"]["state"] == "complete"
    assert completed_week_coverage(rows[:3], date(2026, 12, 25))["중국 본토"]["sector_benchmarks_behind"] == ["512760"]
