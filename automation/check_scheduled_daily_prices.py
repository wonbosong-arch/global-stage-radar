"""Validate Worker inputs and skip already saved scheduled collections."""
from datetime import datetime, timedelta, timezone
from hashlib import file_digest
import json
import os
from pathlib import Path
import sys
from zoneinfo import ZoneInfo


CANDIDATE_STATUS_PATH = Path("data/candidate_daily_prices_status.json")
CANDIDATE_PRICES_PATH = Path("data/candidate_daily_prices.csv")
BENCHMARK_STATUS_PATH = Path("data/sector_benchmark_candidate_prices_status.json")
BENCHMARK_PRICES_PATH = Path("data/sector_benchmark_candidate_prices.csv")
SLOTS = {
    # Legacy 07:00 KST slot: saved history, and the Sunday run that now only does weekly discovery.
    "operating": (22, 0, (6, 0, 1, 2, 3, 4)),
    "korea": (7, 30, range(5)),
    "japan": (8, 30, range(5)),
    "china": (9, 30, range(5)),
    "crypto": (0, 15, range(7)),
    "market_caps": (0, 30, (6,)),
}
AUXILIARY_SNAPSHOTS = {
    "japan": Path("data/japan_candidate_prices.csv"),
    "crypto": Path("data/crypto_daily_prices.csv"),
}


def is_us_close_slot(slot: datetime) -> bool:
    """True when `slot` is 30 minutes after the official close of an NYSE session."""
    local = slot.astimezone(ZoneInfo("America/New_York"))
    if local.weekday() >= 5 or (local.hour, local.minute) not in {(13, 30), (16, 30)}:
        return False
    import exchange_calendars

    calendar = exchange_calendars.get_calendar("XNYS")
    day = local.date().isoformat()
    if not calendar.is_session(day):
        return False
    close = calendar.session_close(day).to_pydatetime()
    return slot.replace(second=0, microsecond=0) == close + timedelta(minutes=30)


def parse_scheduled_slot(scheduled_at: str, collection: str = "operating") -> datetime:
    slot = datetime.fromisoformat(scheduled_at.replace("Z", "+00:00"))
    hour, minute, weekdays = SLOTS[collection]
    expected = slot.weekday() in weekdays and (slot.hour, slot.minute) == (hour, minute)
    if (
        slot.utcoffset() != timedelta(0)
        or slot > datetime.now(timezone.utc)
        or not (expected or (collection == "operating" and is_us_close_slot(slot)))
    ):
        raise ValueError(f"Unexpected {collection} collection slot")
    return slot.replace(second=0, microsecond=0)


def read_status(path: Path) -> dict:
    try:
        status = json.loads(path.read_text(encoding="utf-8"))
        return status if isinstance(status, dict) else {}
    except (OSError, ValueError):
        return {}


def completed_symbols(status: dict, scheduled_slot: str) -> set[str]:
    if scheduled_slot and status.get("scheduled_slot") == scheduled_slot:
        return set(status.get("scheduled_completed_symbols", []))
    return set()


def snapshot_covers_slot(
    slot: datetime, status_path: Path, prices_path: Path, collection: str,
) -> bool:
    status = read_status(status_path)
    try:
        return prices_path.is_file() and parse_scheduled_slot(
            status["last_completed_scheduled_slot"], collection,
        ) >= slot
    except (ValueError, TypeError, KeyError, AttributeError):
        return False


def candidate_snapshot_covers_slot(
    slot: datetime,
    status_path: Path = CANDIDATE_STATUS_PATH,
    prices_path: Path = CANDIDATE_PRICES_PATH,
) -> bool:
    status = read_status(status_path)
    try:
        if status.get("full_revalidation_required"):
            return False
        if parse_scheduled_slot(status["last_completed_scheduled_slot"]) < slot:
            return False
        with prices_path.open("rb") as prices:
            return file_digest(prices, "sha256").hexdigest() == status["snapshot_sha256"]
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return False


def candidate_retry_pending(
    slot: datetime,
    status_path: Path = CANDIDATE_STATUS_PATH,
    prices_path: Path = CANDIDATE_PRICES_PATH,
) -> bool:
    status = read_status(status_path)
    if status.get("collection_phase") != "finished" or not completed_symbols(status, slot.isoformat()):
        return False
    revalidation = status.get("full_revalidation_required")
    if revalidation and revalidation.get("refetch_slot") != slot.isoformat():
        return False
    try:
        with prices_path.open("rb") as prices:
            return file_digest(prices, "sha256").hexdigest() == status["snapshot_sha256"]
    except (OSError, KeyError):
        return False


def saved_closes(prices_path: Path, status: dict, day: str):
    """Symbols with a valid close on `day`; None unless the file is the valid one `status` recorded."""
    from candidate_refresh_state import validate_prices
    import pandas as pd

    try:
        with prices_path.open("rb") as handle:
            if file_digest(handle, "sha256").hexdigest() != status["snapshot_sha256"]:
                return None
        prices = validate_prices(pd.read_csv(prices_path, dtype={"symbol": str}))
    except (OSError, KeyError, ValueError, RuntimeError):
        return None
    return set(prices.loc[prices["date"].eq(day), "symbol"])


def domestic_research_skip(slot: datetime, status_path: Path = CANDIDATE_STATUS_PATH,
                           prices_path: Path = CANDIDATE_PRICES_PATH,
                           benchmark_status_path: Path = BENCHMARK_STATUS_PATH,
                           benchmark_prices_path: Path = BENCHMARK_PRICES_PATH) -> str:
    """Why the Korean-only research collection needs no request for `slot`, or an empty string.

    Stocks and sector benchmarks must each be recorded complete, and their saved files must still
    hold those closes.
    """
    from market_data import scheduled_session_date

    if scheduled_session_date("KRX", slot) != slot.astimezone(ZoneInfo("Asia/Seoul")).date().isoformat():
        return "Skipped collection: the Korea Exchange is closed on this day."
    for status_file, prices_file in ((status_path, prices_path), (benchmark_status_path, benchmark_prices_path)):
        status = read_status(status_file)
        try:
            record = status["domestic_close"]
            saved_slot = parse_scheduled_slot(record["scheduled_slot"], "korea")
            closes = saved_closes(prices_file, status, scheduled_session_date("KRX", saved_slot))
            if not (record["complete"] and saved_slot >= slot and closes is not None
                    and set(record["completed_symbols"]) <= closes):
                return ""
        except (ValueError, TypeError, KeyError, AttributeError):
            return ""
    return "Skipped collection: the Korean research closes of this slot are already saved."


def write_step_outputs(**values: str) -> None:
    path = os.environ.get("GITHUB_OUTPUT")
    if path:
        with Path(path).open("a", encoding="utf-8") as output:
            for name, value in values.items():
                output.write(f"{name}={value}\n")


def main() -> None:
    scheduled_at = os.environ.get("SCHEDULED_AT", "")
    if not scheduled_at:
        return

    mode = sys.argv[1].removeprefix("--") if len(sys.argv) > 1 else "operating"
    collection = {
        "candidate": "operating", "japan-operating": "japan", "korea-operating": "korea",
        "domestic-research": "korea",
    }.get(mode, mode)
    slot = parse_scheduled_slot(scheduled_at, collection)
    message = "Skipped collection: a complete price snapshot already covers this slot."
    if mode == "domestic-research":
        message = domestic_research_skip(slot)
        skip = bool(message)
    elif mode == "candidate":
        skip = candidate_snapshot_covers_slot(slot)
        if not skip and candidate_retry_pending(slot):
            write_step_outputs(retry="true")
    else:
        prices = AUXILIARY_SNAPSHOTS.get(mode, Path("data/daily_prices.csv"))
        status = prices.with_name(f"{prices.stem}_status.json")
        if mode in {"japan-operating", "korea-operating"}:
            status = Path(f"data/{mode.removesuffix('-operating')}_operating_prices_status.json")
        skip = snapshot_covers_slot(slot, status, prices, collection)

    write_step_outputs(scheduled_slot=slot.isoformat())
    if mode == "operating" and slot.weekday() == 6 and (slot.hour, slot.minute) == (22, 0):
        # Sunday has no US close: run the weekly discovery and market caps without price requests.
        write_step_outputs(weekly="true", skip="true")
        print("Weekly discovery slot: no US session closed, so no prices are collected.")
        return
    if skip:
        write_step_outputs(skip="true")
        print(message)
        with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a", encoding="utf-8") as summary:
            summary.write(f"{message}\n")


if __name__ == "__main__":
    main()
