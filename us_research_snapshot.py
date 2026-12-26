"""Prepare and reuse the US research snapshot inside the private app host."""
from datetime import datetime
from functools import lru_cache
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import BadZipFile, ZipFile
from zoneinfo import ZoneInfo

import pandas as pd
import pyarrow

from kis_universe import read_candidate_us_master
from market_data import completed_bar_cutoff_date
from trading_calendar import weekly_as_of
from us_listing_events import STATUS_PATH

CANDIDATE_MASTER = "us_candidate_kis_master.csv"
CANDIDATE_MASTER_STATUS = "us_candidate_kis_master_status.json"


INPUT_FILES = (
    "stock_universe_candidates.csv", "unranked_us_stock_master.csv",
    "monitoring_universe.csv", "candidate_daily_prices.csv", "daily_prices.csv",
    "provisional_candidate_stage_report.csv", "yahoo_market_cap_supplement.csv",
)


def input_versions(data_dir):
    versions = []
    for name in INPUT_FILES:
        info = (data_dir / name).stat()
        versions.append((name, info.st_mtime_ns, info.st_ctime_ns, info.st_size))
    # Ended and transferred listings change the result without any price file changing.
    for optional in (data_dir / STATUS_PATH.name, data_dir / CANDIDATE_MASTER, data_dir / CANDIDATE_MASTER_STATUS):
        if optional.exists():
            info = optional.stat()
            versions.append((optional.name, info.st_mtime_ns, info.st_ctime_ns, info.st_size))
    return tuple(versions)


@lru_cache(maxsize=2)
def source_revision(files):
    # Include transitive research and Stage dependencies on disk.
    digest = sha256()
    for name, *_ in files:
        path = Path(name)
        digest.update(path.name.encode())
        digest.update(sha256(path.read_bytes()).digest())
    return digest.hexdigest()


def snapshot_key(versions, raw, receipt, as_of, completed_session, *, include_study=False, completed_week=False):
    root = Path(__file__).resolve().parent
    sources = tuple((str(path), path.stat().st_mtime_ns, path.stat().st_size)
                    for path in sorted(root.glob("*.py")) if not path.name.startswith("_"))
    fields = (versions, sha256(raw).hexdigest(), receipt, as_of, completed_session,
              include_study, completed_week, source_revision(sources), pd.__version__, pyarrow.__version__)
    return sha256(json.dumps(fields, sort_keys=True).encode()).hexdigest()


def cache_path(data_dir, *, scope="us-research"):
    namespace = sha256(os.fsencode(data_dir.resolve())).hexdigest()
    return Path.home() / ".cache" / "global-stage-radar" / f"{scope}-{namespace}.zip"


def read_snapshot(path, key, *, names=("report.feather", "prices.feather")):
    try:
        with ZipFile(path) as archive:
            if archive.comment != key.encode():
                return None
            return tuple(pd.read_feather(BytesIO(archive.read(name)))
                         for name in names)
    except (OSError, BadZipFile, KeyError, ValueError):
        return None


def write_snapshot(path, key, frames, *, names=("report.feather", "prices.feather")):
    temporary = None
    try:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=path.parent, delete=False) as output:
            temporary = Path(output.name)
            with ZipFile(output, "w") as archive:
                archive.comment = key.encode()
                for name, frame in zip(names, frames):
                    buffer = BytesIO()
                    frame.to_feather(buffer)
                    archive.writestr(name, buffer.getbuffer())
        os.replace(temporary, path)
    except (OSError, ValueError, TypeError):
        # The existing in-process result still works on read-only hosts.
        pass
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass


def load_or_build(data_dir, versions, raw, receipt, as_of, completed_session, now, *, include_study=False, completed_week=False):
    from us_research_dashboard import build_research

    # A temporary classification outage must not replace the approved result.
    key = snapshot_key(
        versions, raw, receipt, as_of, completed_session, include_study=include_study, completed_week=completed_week,
    ) if raw is not None else None
    path = cache_path(data_dir, scope="us-research-weekly" if completed_week else "us-research")
    frames = read_snapshot(path, key) if key else None
    if frames is None:
        def read(name):
            return pd.read_csv(data_dir / name, dtype=str, keep_default_na=False)

        *prices_and_metadata, supplement = map(read, INPUT_FILES)
        candidate_master, _ = read_candidate_us_master(data_dir / CANDIDATE_MASTER)
        frames = build_research(*prices_and_metadata, raw=raw, receipt=receipt, candidate_master=candidate_master,
                                supplement=supplement, as_of=as_of, now=now, include_study=include_study,
                                completed_week=completed_week)
        if key and versions == input_versions(data_dir):
            write_snapshot(path, key, frames)
    if versions != input_versions(data_dir):
        raise ValueError("Research inputs changed during snapshot preparation")
    return frames


if __name__ == "__main__":
    from us_research_dashboard import approved_classification

    data_dir = Path(__file__).resolve().parent / "data"
    raw, receipt = approved_classification()
    now = datetime.now(ZoneInfo("Asia/Seoul"))
    report, prices = load_or_build(data_dir, input_versions(data_dir), raw, receipt,
                                   weekly_as_of(now).isoformat(), completed_bar_cutoff_date("NAS", now), now)
    print(f"US research snapshot prepared for {len(report):,} rows and {prices.symbol.nunique():,} charts.")
