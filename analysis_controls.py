"""Analysis-only metrics and selection policy; no Stage/provider changes."""
import pandas as pd

from stage_engine import PREVIOUS_UNKNOWN, STAGE_2A


def analysis_metrics(frame):
    result = frame.copy()
    close = pd.to_numeric(result['close'], errors='coerce')
    ma = pd.to_numeric(result['ma30'], errors='coerce')
    result['ma30_distance_pct'] = ((close / ma.where(ma.gt(0))) - 1) * 100
    return result


def new_stage2_rows(frame):
    return frame[frame['stage_label'].isin((STAGE_2A, 'Stage 2 후보'))
                 & frame['stage2_new_entry'].fillna(False).astype(bool)
                 & frame['previous_stage_label'].fillna(PREVIOUS_UNKNOWN).ne(PREVIOUS_UNKNOWN)]


def choose_analysis_symbol(current, visible, universe):
    all_symbols = universe['symbol'].astype(str).tolist()
    if current in all_symbols:
        return current
    choices = visible['symbol'].astype(str).tolist() or all_symbols
    return choices[0] if choices else None
