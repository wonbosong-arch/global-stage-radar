"""US regular session for the pivot-proximity watcher (docs/us-pivot-alerts.md).

Prints JSON for the New York date of ``--now`` (default: current time): the
regular-session open and close in UTC, and the previous completed sessions
(newest first) with their early-close flag. A non-session day has ``open`` null.
"""
from argparse import ArgumentParser
import json

import exchange_calendars as xcals
import pandas as pd

HISTORY = 60


def session_info(now):
    calendar = xcals.get_calendar("XNYS")
    now = pd.Timestamp(now)
    now = now.tz_localize("UTC") if now.tzinfo is None else now.tz_convert("UTC")
    day = pd.Timestamp(now.tz_convert("America/New_York").date())
    early = set(calendar.early_closes)
    if calendar.is_session(day):
        opened, closed = calendar.session_open(day), calendar.session_close(day)
        previous = calendar.sessions_window(day, -(HISTORY + 1))[:-1]
    else:
        opened = closed = None
        previous = calendar.sessions_window(calendar.date_to_session(day, "previous"), -HISTORY)
    iso = lambda value: value.tz_convert("UTC").strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "date": day.strftime("%Y-%m-%d"),
        "open": iso(opened) if opened is not None else None,
        "close": iso(closed) if closed is not None else None,
        "previous": [{"date": item.strftime("%Y-%m-%d"), "early": item in early} for item in reversed(previous)],
    }


if __name__ == "__main__":
    parser = ArgumentParser()
    parser.add_argument("--now")
    args = parser.parse_args()
    print(json.dumps(session_info(args.now or pd.Timestamp.now(tz="UTC"))))
