"""Exchange sessions and the shared as-of date of completed weekly bars."""
from datetime import datetime, timezone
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


def weekly_as_of(now=None):
    """The one as-of date every market uses to decide which weekly bar is complete.

    A week completes for all exchanges together at Saturday 00:00 UTC (09:00 KST), after the
    last US close. Local dates differ around midnight in Seoul, Shanghai and New York, so
    using them would give a market's stocks and its benchmark different completed weeks.
    """
    now = now or datetime.now(timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=ZoneInfo("Asia/Seoul"))
    return now.astimezone(timezone.utc).date()
