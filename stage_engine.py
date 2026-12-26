"""Pure helper functions for weekly Stage Analysis; no UI or network access."""
import numpy as np
import pandas as pd

from trading_calendar import get_calendar, week_sessions, weekly_as_of


STAGE_2A = "Stage 2A"
STAGE_2 = "Stage 2"
NEUTRAL_STAGE = "Stage 1/3"
# Above a rising 30-week SMA after a remembered Stage 4, below a valid prior high.
STAGE_1_PLUS = "Stage 1+"
ADVANCING_ORDER = (STAGE_2A, STAGE_2, "Stage 2-", "Stage 2B", "Stage 2B-")
DECLINING_ORDER = ("Stage 4A", "Stage 4", "Stage 4-", "Stage 4B", "Stage 4B-")
STAGE_ORDER = (NEUTRAL_STAGE, STAGE_1_PLUS, *ADVANCING_ORDER, *DECLINING_ORDER)
# Labels evaluated by the Stage 2A breakout watch (never counted as Stage 2).
BREAKOUT_WATCH_STAGES = frozenset((NEUTRAL_STAGE, STAGE_1_PLUS))
ADVANCING_STAGES = frozenset(ADVANCING_ORDER)
DECLINING_STAGES = frozenset(DECLINING_ORDER)
UNKNOWN_STAGE = "판정 보류 · 주봉 이력 부족"
PREVIOUS_UNKNOWN = "이전 주 데이터 부족"
LEGACY_ADVANCING_STAGES = frozenset(("Stage 2 후보", "Stage 2A 관찰 후보"))
STUDY_MAX_GAP_PCT = 10
# Completed weekly bars after the resistance bar, all with highs at or below it.
MIN_BASE_BARS = 3
# Completed weekly bars after a valid prior high, all with highs at or below it.
VALID_HIGH_CONFIRM_BARS = 3


class _ValidHighTracker:
    """Valid prior high after a remembered Stage 4, using completed bars only.

    See docs/stage-analysis.md "Stage 1+ and valid prior highs" for the rules.
    """

    def __init__(self, start):
        self.start = start
        self.line = np.nan
        self.peak = -1
        self.base_low = np.nan
        self.pending = False
        self.deferred = None

    def confirm(self, i, high, low, close, sma30):
        """Confirm the bar three weeks back; a lower high never lowers the line."""
        p = i - VALID_HIGH_CONFIRM_BARS
        if p < self.start or not np.isfinite(sma30[p]) or close[p] <= sma30[p]:
            return
        if high[p + 1:i + 1].max() > high[p]:
            return
        candidate = (high[p], p, low[self.start:p + 1].min())
        if self.pending:
            # A breakout close is awaiting the moving-average test above the
            # current line. Its own highs cannot move that line until it fails.
            if self.deferred is None or candidate[0] > self.deferred[0]:
                self.deferred = candidate
        elif not np.isfinite(self.line) or candidate[0] > self.line:
            self.line, self.peak, self.base_low = candidate

    def settle(self, price, breakout):
        """Track a close above the line that has not met the trend test yet."""
        if not np.isfinite(self.line) or breakout:
            return
        if price > self.line:
            self.pending = True
            return
        self.pending = False
        if self.deferred is not None and self.deferred[0] > self.line:
            self.line, self.peak, self.base_low = self.deferred
        self.deferred = None

    def resumes_decline(self, i, price, down, low):
        """A close below the preceding low in a downtrend clears the line."""
        if not down:
            return False
        if np.isfinite(self.line):
            floor = self.base_low
        elif i > self.start:
            floor = low[self.start:i].min()
        else:
            return False
        return bool(price < floor)


def stage2_candidate_mask(rows):
    """Select RS-qualified advancing assets, including rows from old snapshots."""
    legacy = rows.stage_label.isin(LEGACY_ADVANCING_STAGES)
    if "stage2_candidate" not in rows:
        return legacy
    return (rows.stage2_candidate.eq(True) & rows.stage_label.isin(ADVANCING_STAGES)) | (
        rows.stage2_candidate.isna() & legacy
    )


def advancing_stage_mask(labels):
    return labels.isin(ADVANCING_STAGES | LEGACY_ADVANCING_STAGES)


def first_advancing_stage_mask(labels):
    return labels.isin((STAGE_2A, "Stage 2A 관찰 후보"))


def trailing_carried_closes(frame):
    """Count the last rows that only repeat the previous close without any trade.

    The provider returns such rows for a halted or untraded listing. They are not a new close,
    so they cannot complete a week (same test as us_listing_events.drop_carried_closes).
    """
    if not {"open", "high", "low", "close", "volume"} <= set(frame.columns):
        return 0
    values = frame[["open", "high", "low", "close", "volume"]].to_numpy(dtype=float)
    count = 0
    for row, previous in zip(values[:0:-1], values[-2::-1]):
        if row[4] != 0 or not (row[:3] == row[3]).all() or not abs(row[3] - previous[3]) < 0.0101:
            break
        count += 1
    return count


def weekly_bars(daily: pd.DataFrame, as_of_date=None, calendar_name=None, min_bars: int = 35):
    """Resample daily OHLCV to completed weekly bars.

    Exchange-listed assets use Friday-ending bars; 24/7 crypto uses Sunday-ending
    bars. The current incomplete week is excluded in either calendar. An exchange
    week also needs a real close of that exchange's last session: a repeated quote
    without trading does not complete it.
    """
    as_of = pd.Timestamp(as_of_date if as_of_date is not None else weekly_as_of()).normalize()
    dates = pd.to_datetime(daily["date"], errors="coerce")
    frame = daily.assign(date=dates).loc[dates.dt.normalize().le(as_of)].sort_values("date").set_index("date")
    is_crypto = str(calendar_name or "").strip().upper() == "CRYPTO"
    if calendar_name and not is_crypto and (carried := trailing_carried_closes(frame)):
        frame = frame.iloc[:-carried]
    week_end_days = 6 if is_crypto else 4
    weekly = frame.resample("W-SUN" if is_crypto else "W-FRI").agg({
        "open": "first",
        "high": "max",
        "low": "min",
        "close": "last",
        "volume": "sum",
    }).dropna(subset=["close"]).reset_index()

    # W-FRI assigns the current week's partial data a Friday label. Drop
    # that bar for the entire current week, including Friday, to avoid signals
    # changing during the session. Keep the last bar for historical datasets.
    source_dates = frame.index
    if not source_dates.empty:
        latest_source_date = source_dates.max().normalize()
        current_week_start = as_of - pd.Timedelta(days=as_of.weekday())
        current_week_friday = current_week_start + pd.Timedelta(days=week_end_days)

        # Never use the current week's partial bar. Also guard against stale data:
        # if the latest available session is from an earlier week but falls before
        # Friday, W-FRI would label that incomplete bar as Friday and make it look
        # like a completed weekly close. Conservatively exclude that bar too.
        if current_week_start <= latest_source_date <= as_of:
            # Friday's bar is not final during Friday itself, but is complete
            # on weekends. If the latest source date is earlier than Thursday
            # (e.g. a holiday or stale feed), conservatively exclude that week.
            current_week_is_incomplete = as_of.weekday() < 5
            if as_of.weekday() >= 5 and calendar_name and not is_crypto:
                try:
                    sessions = week_sessions(calendar_name, current_week_friday)
                    expected_last_session = sessions[-1] if len(sessions) else None
                    current_week_is_incomplete = (
                        expected_last_session is None
                        or latest_source_date != expected_last_session
                    )
                except Exception:
                    current_week_is_incomplete = True
            elif as_of.weekday() >= 5:
                current_week_is_incomplete = True if is_crypto else latest_source_date.weekday() < week_end_days
            if current_week_is_incomplete:
                weekly = weekly[weekly["date"].dt.normalize() < current_week_friday].copy()
        elif latest_source_date < current_week_start and latest_source_date.weekday() < week_end_days:
            latest_week_label = latest_source_date + pd.Timedelta(days=week_end_days - latest_source_date.weekday())
            week_is_incomplete = True
            if calendar_name and not is_crypto:
                # A holiday week is complete once its actual last session is stored.
                try:
                    sessions = week_sessions(calendar_name, latest_week_label)
                    week_is_incomplete = not len(sessions) or latest_source_date != sessions[-1]
                except Exception:
                    pass  # Unknown calendar coverage keeps the conservative exclusion.
            if week_is_incomplete:
                weekly = weekly[weekly["date"].dt.normalize() < latest_week_label].copy()

        weekly = weekly[weekly["date"].dt.normalize() <= as_of].copy()

    if len(weekly) < max(1, int(min_bars)):
        return None
    gaps = weekly["date"].diff().gt(pd.Timedelta(days=7))
    if gaps.any() and calendar_name and not is_crypto:
        try:
            calendar = get_calendar(calendar_name)
            dates = weekly["date"].tolist()
            for position in np.flatnonzero(gaps.to_numpy()):
                start = dates[position - 1] + pd.Timedelta(days=3)
                end = dates[position] - pd.Timedelta(days=7)
                # A full exchange holiday has no expected candle to recover.
                if calendar.sessions_in_range(start.date(), end.date()).empty:
                    gaps.iloc[position] = False
        except (ValueError, KeyError, TypeError, RuntimeError):
            pass  # Unknown calendar coverage leaves gaps in place.
    weekly["stage_gap"] = gaps
    weekly["ma30"] = weekly["close"].rolling(30, min_periods=30).mean()
    weekly["slope4_pct"] = (weekly["ma30"] / weekly["ma30"].shift(4) - 1) * 100
    weekly["ret13_pct"] = weekly["close"].pct_change(13) * 100
    weekly["ret26_pct"] = weekly["close"].pct_change(26) * 100
    weekly["vol_ratio"] = weekly["volume"] / weekly["volume"].rolling(10, min_periods=10).mean()
    return weekly



def volume_confirmation(volume_ratio) -> str:
    """Soft volume context for Stage review; never a standalone pass/fail condition.

    vol_ratio is the current bar's volume divided by its rolling 10-bar average.
    Thresholds are descriptive heuristics, not statistically validated cutoffs.
    """
    if pd.isna(volume_ratio):
        return "거래량 데이터 부족"
    ratio = float(volume_ratio)
    if ratio >= 1.5:
        return "거래량 동반 · 추세 보강"
    if ratio < 0.7:
        return "거래량 약함 · 참고만"
    return "거래량 보통"

def relative_return_difference(asset_weekly: pd.DataFrame, benchmark_weekly: pd.DataFrame, weeks: int = 26) -> pd.Series:
    """Asset minus benchmark cumulative return over the same number of weekly bars, in percentage points."""
    asset_returns = asset_weekly.set_index("date")["close"].pct_change(weeks) * 100
    benchmark_returns = benchmark_weekly.set_index("date")["close"].pct_change(weeks) * 100
    return asset_returns - benchmark_returns.reindex(asset_returns.index)


def is_stale_daily_data(last_date, as_of_date=None, max_age_days: int = 10) -> bool:
    """Return True when a symbol's last daily bar is too old for a current Stage label."""
    if pd.isna(last_date):
        return True
    as_of = pd.Timestamp(as_of_date).normalize() if as_of_date is not None else pd.Timestamp.today().normalize()
    last = pd.Timestamp(last_date).normalize()
    if last > as_of:
        return True
    return (as_of - last).days > max_age_days


def classify_stage_history(weekly: pd.DataFrame) -> pd.DataFrame:
    """Classify completed weeks in date order, restarting after missing weeks."""
    w = weekly.sort_values("date").copy()
    dates = pd.to_datetime(w.date)
    # Preserve the existing RS/return windows. Stage's inputs must be consecutive.
    elapsed = dates.diff()
    gaps = w.get("stage_gap", elapsed.notna() & elapsed.ne(pd.Timedelta(days=7)))
    segments = gaps.cumsum()
    # Four-week SMA slope, flat band and prior-range breakout are adapted from
    # ARCStage (MIT). See docs/stage-analysis.md for attribution and differences.
    if gaps.any():
        close = w.close.groupby(segments)
        sma30 = close.transform(lambda prices: prices.rolling(30).mean())
        sma10 = close.transform(lambda prices: prices.rolling(10).mean())
        slope = (sma30 / sma30.groupby(segments).shift(4) - 1) * 100
        resistance = w.high.groupby(segments).transform(lambda bars: bars.shift().rolling(15).max())
        support = w.low.groupby(segments).transform(lambda bars: bars.shift().rolling(15).min())
        index_in_segment = segments.groupby(segments).cumcount()
    else:
        sma30 = w.close.rolling(30).mean()
        sma10 = w.close.rolling(10).mean()
        slope = (sma30 / sma30.shift(4) - 1) * 100
        resistance = w.high.shift().rolling(15).max()
        support = w.low.shift().rolling(15).min()
        index_in_segment = range(len(w))
    uptrend = w.close.gt(sma30) & slope.gt(0.5)
    downtrend = w.close.lt(sma30) & slope.lt(-0.5)
    highs, lows, closes = (w[column].to_numpy(dtype=float) for column in ("high", "low", "close"))
    slow_values = np.asarray(sma30, dtype=float)
    labels, ages, directions = [], [], []
    prior_lines, next_lines, line_ages, pending_flags = [], [], [], []
    direction, entered, previous_segment, tracker = 0, None, None, None
    for i, (week, segment, count, price, fast, slow, gradient, up, down, ceiling, floor) in enumerate(zip(
        dates, segments, index_in_segment, w.close, sma10, sma30,
        slope, uptrend, downtrend, resistance, support,
    )):
        if segment != previous_segment:
            direction, entered, previous_segment, tracker = 0, None, segment, None
        line = tracker.line if tracker is not None else np.nan
        prior_lines.append(line)
        if not np.isfinite((price, fast, slow, gradient)).all():
            labels.append(UNKNOWN_STAGE)
            ages.append(None)
            directions.append(direction)
            next_lines.append(line)
            line_ages.append(i - tracker.peak if np.isfinite(line) else np.nan)
            pending_flags.append(False)
            continue

        trend = 2 if up else 4 if down else 0
        # After a remembered Stage 4, a valid prior high replaces the 15-week
        # high as the Stage 2A line. Both require a completed weekly close.
        breakout = trend == 2 and price > (line if np.isfinite(line) else ceiling)
        breakdown = trend == 4 and price < floor
        first = bool(direction and trend != direction and (breakout or breakdown))
        stage_1_plus = direction == 4 and trend == 2 and np.isfinite(line) and not first
        if first:
            direction, entered = trend, week
        elif trend and not direction:
            direction = trend
        directions.append(direction)
        if direction != 4:
            tracker = None
        elif tracker is None:
            tracker = _ValidHighTracker(i)
        elif tracker.resumes_decline(i, price, down, lows):
            tracker = _ValidHighTracker(i + 1)
        else:
            tracker.settle(price, breakout)
            tracker.confirm(i, highs, lows, closes, slow_values)
        next_line = tracker.line if tracker is not None else np.nan
        next_lines.append(next_line)
        line_ages.append(i - tracker.peak if np.isfinite(next_line) else np.nan)
        pending_flags.append(bool(tracker is not None and tracker.pending))

        if count < 34:
            labels.append(UNKNOWN_STAGE)
            ages.append(None)
            continue
        age = None if entered is None else (week - entered).days // 7 + 1
        if stage_1_plus:
            labels.append(STAGE_1_PLUS)
            ages.append(None)
            continue
        if trend == 0 or trend != direction:
            labels.append(NEUTRAL_STAGE)
            ages.append(None)
            continue
        label = f"Stage {direction}"
        if first:
            label += "A"
        else:
            if age is not None and age >= 39:
                label += "B"
            if (up and price < fast) or (down and price > fast):
                label += "-"
        labels.append(label)
        ages.append(age)
    w["stage_label"] = labels
    w["stage_weeks"] = pd.array(ages, dtype="Int64")
    w["trend_direction"] = directions
    prior_line = pd.Series(prior_lines, index=w.index, dtype=float)
    next_line = pd.Series(next_lines, index=w.index, dtype=float)
    # The Stage 2A line: a valid prior high when one exists, else the 15-week high.
    w["prior_resistance"] = prior_line.where(prior_line.notna(), resistance)
    w["next_resistance"] = next_line.where(
        next_line.notna(), w.high.groupby(segments).transform(lambda bars: bars.rolling(15).max())
    )
    # Bars since the first week that set that 15-week high. Later highs are at
    # or below it, and a missing expected week restarts the window. A valid
    # prior high reports the bars since its own peak week.
    range_age = w.high.groupby(segments).transform(
        lambda bars: bars.rolling(15).apply(lambda window: len(window) - 1 - np.argmax(window), raw=True)
    )
    w["resistance_age"] = pd.Series(line_ages, index=w.index, dtype=float).where(next_line.notna(), range_age)
    w["resistance_basis"] = np.where(next_line.notna(), "valid_high", "range_high")
    w["valid_high"] = next_line
    w["breakout_pending"] = pending_flags
    w["stage_ma30"] = sma30
    w["stage_slope4_pct"] = slope
    return w


def breakout_watch_history(w, *, market_required, is_stock):
    """Score each completed week using only prices and RS known by that week."""
    gap_pct = (w.next_resistance / w.close - 1) * 100
    high = w.high.rolling(8).max()
    low = w.low.rolling(8).min()
    base_range = (high / low - 1) * 100
    missing_rs = pd.Series(np.nan, index=w.index)
    market_rs = w.get("rs_market_26w_pct", missing_rs)
    sector_rs = w.get("rs_sector_26w_pct", missing_rs)
    market_change = market_rs - market_rs.shift(4)
    sector_change = sector_rs - sector_rs.shift(4)
    aligned = w.date.diff(4).eq(pd.Timedelta(weeks=4))
    market_ready = (market_rs.notna() & market_change.notna() & aligned) if market_required else True
    sector_ready = (sector_rs.notna() & sector_change.notna() & aligned) if is_stock else True
    market_support = (market_rs.gt(0) | market_change.gt(0)) if market_required else True
    # With aligned 26-week returns, the difference is sector minus market.
    sector_support = (
        (sector_rs.gt(0) | sector_change.gt(0))
        & ((market_rs - sector_rs).ge(0) | sector_rs.gt(0))
    ) if is_stock else True
    status = np.select(
        [
            w.stage_label.eq(UNKNOWN_STAGE),
            # A close above the valid prior high awaits the moving-average test.
            w.get("breakout_pending", pd.Series(False, index=w.index)).eq(True) & w.trend_direction.eq(4),
            # A completed bar's high above resistance counts as a breakout
            # attempt even when the close fell back below it.
            w.stage_label.isin(ADVANCING_STAGES) | w.high.gt(w.prior_resistance),
            w.stage_label.eq(NEUTRAL_STAGE) & w.trend_direction.eq(2),
            ~w.stage_label.isin(BREAKOUT_WATCH_STAGES) | ~w.trend_direction.eq(4),
            ~(market_ready & sector_ready & base_range.notna()),
            ~w.resistance_age.ge(MIN_BASE_BARS),
            gap_pct.gt(5 + 1e-9),
            base_range.gt(20) | w.close.lt(w.stage_ma30 * .95) | w.stage_slope4_pct.lt(-.5),
            ~(market_support & sector_support & base_range.notna()),
        ],
        ["insufficient", "breakout_pending", "already_broken", "stage3", "no_base", "insufficient",
         "short_base", "too_far", "loose_base", "weak_rs"],
        default="watch",
    )
    return pd.DataFrame({
        "breakout_watch_status": status,
        "breakout_price": w.next_resistance.where(status == "watch"),
        "breakout_gap_pct": gap_pct.where(status == "watch"),
    }, index=w.index)


def study_candidate_history(w, *, market_required, is_stock, max_gap_pct=STUDY_MAX_GAP_PCT):
    """Find resumptions below a confirmed swing using completed bars only."""
    segment = w.get("stage_gap", w.date.diff().gt(pd.Timedelta(weeks=1))).cumsum()
    close = w.close.groupby(segment)
    prior_high = w.high.groupby(segment).transform(lambda high: high.shift().rolling(10).max())
    lead_low = w.low.groupby(segment).transform(lambda low: low.rolling(12).min())
    ma_ratio = w.close / w.stage_ma30
    regained = ma_ratio.ge(1) & ma_ratio.groupby(segment).shift().lt(1)
    impulse = (w.close.gt(prior_high) | regained).groupby(segment).transform(
        lambda flag: flag.rolling(6, min_periods=1).max()
    )
    potential_peak = w.high.gt(prior_high) & w.high.ge(1.15 * lead_low) & impulse.eq(1)

    high = w.high.to_numpy()
    prices = w.close.to_numpy()
    anchors = np.full(len(w), np.nan)
    pullbacks = np.zeros(len(w))
    peak_ages = np.zeros(len(w), dtype=int)
    peak_indices = np.full(len(w), -1, dtype=int)
    broken = np.zeros(len(w), dtype=bool)
    weeks = w.date.to_numpy(dtype="datetime64[W]").astype(int)
    active = []
    segment_start = 0
    boundaries = segment.diff().ne(0)
    confirmed_peaks = potential_peak.shift(2, fill_value=False)
    for i, (boundary, possible) in enumerate(zip(boundaries, confirmed_peaks)):
        if boundary:
            active.clear()
            segment_start = i
        peak = i - 2
        # Two lower highs confirm the swing. A high through an active swing
        # has already retired it, so that bar can form the next resistance.
        if peak >= segment_start and possible and high[peak] >= max(high[peak + 1:i + 1]):
            active.append(peak)
        # Keep a mature resistance while the market continues to trade near
        # it. A long-detached formation can give way to a newer swing.
        recent_ceiling = max(prices[max(segment_start, i - 7):i + 1])
        active = [p for p in active if weeks[i] - weeks[p] <= 40 or recent_ceiling >= .8 * high[p]]
        # Any traded high above the resistance breaks it, including a wick.
        broken[i] = bool(active) and high[i] > max(high[p] for p in active)
        active = [p for p in active if high[i] <= high[p]]
        if active:
            peak = max(active, key=lambda p: (high[p], -p))
            anchors[i] = high[peak]
            peak_indices[i] = peak
            peak_ages[i] = i - peak
            pullbacks[i] = 1 - min(prices[peak + 1:i + 1]) / high[peak]

    gap = (anchors / prices - 1) * 100
    rising_sma = w.stage_slope4_pct.ge(0) | w.stage_slope4_pct.gt(w.stage_slope4_pct.groupby(segment).shift())
    recent_reclaim = regained.groupby(segment).transform(lambda flag: flag.rolling(3, min_periods=1).max()).eq(1)
    recent_low = close.transform(lambda price: price.rolling(8).min())
    recent_high = close.transform(lambda price: price.rolling(4).max())
    price_recovery = w.close.ge(recent_low * 1.05) & w.close.ge(recent_high * .95)
    support = ma_ratio.ge(.97) & w.stage_slope4_pct.ge(-1.5) & (rising_sma | recent_reclaim)

    missing_rs = pd.Series(np.nan, index=w.index)
    market_rs = w.get("rs_market_26w_pct", missing_rs)
    sector_rs = w.get("rs_sector_26w_pct", missing_rs)

    def rs_evidence(rs):
        improved = (rs.gt(rs.groupby(segment).shift(4)) | rs.gt(rs.groupby(segment).shift(8)))
        return rs.notna() & (rs.gt(0) | improved)

    def rs_observed(rs, supported):
        # Positive or improving RS is sufficient. A negative determination
        # requires both of the alternative lookbacks to be observed.
        history = rs.groupby(segment)
        return supported | (rs.notna() & history.shift(4).notna() & history.shift(8).notna())

    market_support = rs_evidence(market_rs) if market_required else True
    sector_support = rs_evidence(sector_rs) if is_stock else True
    ready = w.stage_ma30.notna() & w.stage_slope4_pct.notna()
    status = np.select(
        [~ready, broken, np.isnan(anchors), peak_ages < MIN_BASE_BARS, pullbacks < .06,
         gap > max_gap_pct + 1e-9, ma_ratio.lt(1) & w.stage_slope4_pct.lt(-1.5),
         ~(support & price_recovery), ~(ready & market_support & sector_support)],
        ["insufficient", "already_broken", "no_peak", "short_base", "no_reset", "too_far", "downtrend",
         "weak_structure", "weak_rs"],
        default="candidate",
    )
    peak_dates = pd.to_datetime(w.date.to_numpy()[peak_indices]).where(peak_indices >= 0)
    return pd.DataFrame({
        "study_status": status,
        "study_breakout_price": anchors,
        "study_breakout_gap_pct": gap,
        "study_peak_date": peak_dates,
        "study_rs_observed": (rs_observed(market_rs, market_support) if market_required else True)
        & (rs_observed(sector_rs, sector_support) if is_stock else True),
    }, index=w.index)


def sector_benchmark_linked(sector_benchmark) -> bool:
    """True when a sector ETF is assigned; a blank assignment means "not linked".

    An assigned ETF whose prices are missing or stale is a data problem and keeps
    the stock on hold; only an unassigned ETF switches to market-only RS.
    """
    if sector_benchmark is None or (isinstance(sector_benchmark, float) and np.isnan(sector_benchmark)):
        return False
    return bool(str(sector_benchmark).strip())


def sector_rs_required(asset_type, sector_benchmark) -> bool:
    return str(asset_type).lower() == "stock" and sector_benchmark_linked(sector_benchmark)


def stage_data_freshness_status(symbol: str, asset_type: str, market_benchmark: str, sector_benchmark: str, latest_dates: dict, as_of_date=None) -> str:
    """Return a conservative status when the asset or required benchmark is stale."""
    if is_stale_daily_data(latest_dates.get(symbol), as_of_date=as_of_date):
        return "asset_stale"
    if market_benchmark != symbol and is_stale_daily_data(latest_dates.get(market_benchmark), as_of_date=as_of_date):
        return "market_benchmark_stale"
    if sector_rs_required(asset_type, sector_benchmark) and sector_benchmark != symbol and is_stale_daily_data(latest_dates.get(sector_benchmark), as_of_date=as_of_date):
        return "sector_benchmark_stale"
    return "fresh"


def weekly_stage_metrics(symbol, asset_type, market_benchmark, sector_benchmark,
                         weekly, weekly_by_symbol, latest_daily_dates, *, as_of_date=None, include_study=False):
    """Apply the dashboard's Stage, data guards and new-entry rules to one asset."""
    w = classify_stage_history(weekly)
    for key, bench in (("market", market_benchmark), ("sector", sector_benchmark)):
        if bench in weekly_by_symbol and bench != symbol:
            benchmark = weekly_by_symbol[bench]
            if not benchmark.date.is_monotonic_increasing:
                benchmark = benchmark.sort_values("date")
            w[f"rs_{key}_26w_pct"] = relative_return_difference(w, benchmark, 26).to_numpy()
        else:
            w[f"rs_{key}_26w_pct"] = np.nan
    last = w.iloc[-1]
    freshness_status = stage_data_freshness_status(
        symbol=str(symbol),
        asset_type=str(asset_type),
        market_benchmark=str(market_benchmark),
        sector_benchmark=str(sector_benchmark) if sector_benchmark_linked(sector_benchmark) else "",
        latest_dates=latest_daily_dates,
        as_of_date=as_of_date,
    )
    stale_data = freshness_status == "asset_stale"
    benchmark_stale = freshness_status in {"market_benchmark_stale", "sector_benchmark_stale"}
    is_stock = str(asset_type).lower() == "stock"
    # Stocks without a linked sector ETF use market RS alone; sector RS stays unknown.
    sector_required = sector_rs_required(asset_type, sector_benchmark)
    is_market_proxy = str(asset_type).lower() == "market_etf"
    market_required = market_benchmark != symbol
    market_known = w.rs_market_26w_pct.notna() if market_required else True
    sector_known = w.rs_sector_26w_pct.notna() if sector_required else True
    rs_known = pd.Series(market_known & sector_known, index=w.index)
    market_pass = is_market_proxy or not market_required
    rs_pass = (market_pass | w.rs_market_26w_pct.gt(0)) & (
        w.rs_sector_26w_pct.gt(0) if sector_required else True
    )
    current_rs_ready = freshness_status == "fresh" and bool(rs_known.iloc[-1])
    label = "데이터 오래됨 · 판정 보류" if stale_data else last.stage_label
    previous_stage_label = PREVIOUS_UNKNOWN
    if len(w) >= 2 and (
        last.date - w.iloc[-2].date == pd.Timedelta(days=7)
        or ("stage_gap" in w and not last.stage_gap)
    ):
        prior_label = w.iloc[-2].stage_label
        if prior_label != UNKNOWN_STAGE:
            previous_stage_label = prior_label
    comparable = previous_stage_label != PREVIOUS_UNKNOWN
    # Require observable RS on both dates for alerts, without using RS polarity
    # to decide whether a price trend switched direction.
    as_of = pd.Timestamp(as_of_date if as_of_date is not None else weekly_as_of()).normalize()
    end_day = 6 if str(asset_type).lower() == "crypto_asset" else 4
    days_since_end = (as_of.weekday() - end_day) % 7 or 7
    latest_completed_week = as_of - pd.Timedelta(days=days_since_end)
    signal_ready = (
        comparable and last.date == latest_completed_week
        and current_rs_ready and bool(rs_known.iloc[-2])
    )
    stage2_candidate = label in ADVANCING_STAGES and current_rs_ready and bool(rs_pass.iloc[-1])
    stage2_new_entry = label == STAGE_2A and signal_ready
    stage2_rs_new_qualification = (
        signal_ready and stage2_candidate and not bool(rs_pass.iloc[-2])
    )
    watch = breakout_watch_history(w, market_required=market_required, is_stock=sector_required).iloc[-1].to_dict()
    if freshness_status != "fresh" or last.date != latest_completed_week:
        watch.update(breakout_watch_status="stale", breakout_price=None, breakout_gap_pct=None)
    study = {}
    if include_study:
        study = study_candidate_history(
            w, market_required=market_required and not is_market_proxy, is_stock=sector_required,
        ).iloc[-1].to_dict()
        if freshness_status != "fresh" or last.date != latest_completed_week:
            study["study_status"] = "stale"
        if study["study_status"] != "candidate":
            study.update(study_breakout_price=None, study_breakout_gap_pct=None, study_peak_date=None)
    return w, {
        **watch,
        **study,
        "last_date": last.date,
        "last_daily_date": latest_daily_dates.get(str(symbol)),
        "data_stale": stale_data,
        "benchmark_data_stale": benchmark_stale,
        "benchmark_data_missing": not bool(rs_known.iloc[-1]),
        "rs_basis": "market_only" if is_stock and not sector_required else "market_sector" if is_stock else "market",
        "close": last.close,
        "ma30": last.ma30,
        "slope4_pct": last.slope4_pct,
        "ret13_pct": last.ret13_pct,
        "ret26_pct": last.ret26_pct,
        "rs_market_26w_pct": last.rs_market_26w_pct,
        "rs_sector_26w_pct": last.rs_sector_26w_pct,
        "vol_ratio": last.vol_ratio,
        "volume_confirmation": volume_confirmation(last.vol_ratio),
        "stage_label": label,
        "previous_stage_label": previous_stage_label,
        "stage2_new_entry": stage2_new_entry,
        "stage2_candidate": stage2_candidate,
        "stage2_rs_new_qualification": stage2_rs_new_qualification,
        "stage_weeks": last.stage_weeks if not stale_data else None,
    }
