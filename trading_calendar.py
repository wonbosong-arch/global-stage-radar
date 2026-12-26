"""Exchange sessions and the shared as-of date of completed weekly bars."""
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from zoneinfo import ZoneInfo

import pandas as pd

# exchange_calendars lists Shanghai holidays by year and stops at the last listed year.
# Weekday closures from the SSE notice of 2026-12-23 (2027 holiday arrangements); SZSE is identical:
# https://www.sse.com.cn/disclosure/announcement/general/c/c_20261223_10841920.shtml
SHANGHAI_HOLIDAYS = {
    2027: (
        "2027-01-01",
        "2027-02-05", "2027-02-08", "2027-02-09", "2027-02-10", "2027-02-11", "2027-02-12",
        "2027-04-05",
        "2027-05-03", "2027-05-04", "2027-05-05",
        "2027-06-09",
        "2027-09-15",
        "2027-10-01", "2027-10-04", "2027-10-05", "2027-10-06", "2027-10-07",
    ),
}

# Minutes after the official close before a daily bar counts as final; same margins as the
# collectors (market_data.completed_bar_cutoff_date, hong_kong_etf_research.completed_session).
SETTLE_MINUTES = {"XNYS": 5, "XKRX": 5, "XTKS": 5, "XSHG": 5, "XHKG": 15}


@lru_cache(maxsize=None)
def get_calendar(name):
    """Return the exchange calendar, extended by published holidays the library lacks."""
    import exchange_calendars as xcals

    calendar = xcals.get_calendar(name)
    if name != "XSHG":
        return calendar
    known = calendar.bound_max().year
    extra = [pd.Timestamp(day) for year, days in SHANGHAI_HOLIDAYS.items() if year > known for day in days]
    if not extra:
        return calendar
    library = type(calendar)

    class ExtendedShanghaiCalendar(library):
        @classmethod
        def precomputed_holidays(cls):
            return [*map(pd.Timestamp, library.precomputed_holidays()), *extra]

    return ExtendedShanghaiCalendar()


def week_sessions(calendar_name, week_end):
    """Actual sessions of the Monday-Friday week that contains or ends on `week_end`."""
    day = pd.Timestamp(week_end).normalize()
    monday = day - pd.Timedelta(days=day.weekday())
    return get_calendar(calendar_name).sessions_in_range(monday, monday + pd.Timedelta(days=4)).tz_localize(None)


@lru_cache(maxsize=None)
def week_close(week_end):
    """Moment the last exchange finishes its actual last session of the week labelled `week_end`.

    Session closes come from the exchange calendars, so early closes, Friday holidays and
    daylight saving are included. An exchange closed all week has nothing to wait for.
    """
    closes = []
    for name, settle in SETTLE_MINUTES.items():
        try:
            sessions = week_sessions(name, week_end)
            if len(sessions):
                closes.append(get_calendar(name).session_close(sessions[-1]) + pd.Timedelta(minutes=settle))
        except (ValueError, KeyError):
            # Outside the listed years, wait until every market has closed on Friday.
            closes.append(pd.Timestamp(week_end).tz_localize("UTC") + pd.Timedelta(days=1))
    return max(closes) if closes else pd.Timestamp(week_end).tz_localize("UTC") + pd.Timedelta(days=1)


def weekly_as_of(now=None):
    """The one as-of date every market uses to decide which weekly bar can be complete.

    `now` is a single instant (a naive value is Seoul time). The target week changes for all
    exchanges together once the last of them has closed its final session of that week; the date
    is then at least the Saturday after the Friday label. Before that it is a weekday, so the
    running week stays incomplete. This only allows the week: `weekly_bars` completes it for a
    series when that exchange's final close is saved.
    """
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=ZoneInfo("Asia/Seoul"))
    now = now.astimezone(timezone.utc)
    day = now.date()
    friday = day + timedelta(days=4 - day.weekday())
    if day <= friday and week_close(friday) <= now:
        return friday + timedelta(days=1)
    return day
