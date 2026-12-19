import unittest
from datetime import date, timedelta
from unittest import mock

import pandas as pd

from sites import study_bases
from sites.study_bases import CONTINUED, NEW, REENTRY, apply_study_entries, entry_kind

BASE = pd.Timestamp("2025-11-14")
OTHER = pd.Timestamp("2025-10-10")
FIRST = pd.Timestamp("2025-12-05")


def weeks(statuses, peak=BASE, start=FIRST):
    """Weekly history frame from (status or (status, peak, observed)) entries."""
    rows = []
    for index, item in enumerate(statuses):
        status, week_peak, observed = (item, peak, True) if isinstance(item, str) else item
        rows.append({"date": start + pd.Timedelta(weeks=index), "status": status, "peak": week_peak, "observed": observed})
    return pd.DataFrame(rows)


class EntryKindTest(unittest.TestCase):
    def kind(self, history, prior_state, prior_base=BASE, base=BASE):
        week = history.date.iloc[-1]
        return entry_kind(history, base, week, week - pd.Timedelta(weeks=1), prior_state, prior_base)

    def test_rskd_style_return_after_one_week_out_is_a_reentry(self):
        # Candidate on 12/4, out on 12/11, candidate again on 12/18 for the same base.
        history = weeks(["too_far", "candidate", "weak_structure", "candidate"])
        self.assertEqual(self.kind(history, False), REENTRY)

    def test_first_time_candidate_is_new(self):
        history = weeks(["no_reset", "too_far", "weak_structure", "candidate"])
        self.assertEqual(self.kind(history, False), NEW)

    def test_two_consecutive_candidate_weeks_continue(self):
        history = weeks(["too_far", "candidate", "candidate", "candidate"])
        self.assertEqual(self.kind(history, True), CONTINUED)

    def test_new_base_of_a_listing_that_was_a_candidate_before_is_new(self):
        old = [("candidate", OTHER, True)] * 2
        history = weeks([*old, "weak_structure", ("candidate", BASE, True)])
        self.assertEqual(self.kind(history, False), NEW)
        # A previous-week candidate on another resistance does not make this base a continuation.
        history = weeks([*old, ("candidate", OTHER, True), ("candidate", BASE, True)])
        self.assertEqual(self.kind(history, True, prior_base=OTHER), NEW)

    def test_missing_or_unobservable_history_is_never_called_new(self):
        history = weeks(["too_far", ("insufficient", BASE, False), "weak_structure", "candidate"])
        self.assertIsNone(self.kind(history, False))
        self.assertIsNone(self.kind(weeks(["too_far", "weak_structure", "candidate"]), None))
        # The replay must contain both completed weeks.
        short = weeks(["candidate"])
        self.assertIsNone(entry_kind(short, BASE, short.date.iloc[0], short.date.iloc[0] - pd.Timedelta(weeks=1), False, None))

    def test_an_earlier_candidate_week_proves_a_reentry_despite_unobservable_early_weeks(self):
        history = weeks([("insufficient", BASE, False), ("candidate", BASE, True), "weak_structure", "candidate"])
        self.assertEqual(self.kind(history, False), REENTRY)

    def test_a_replay_that_disagrees_with_the_published_weeks_is_not_trusted(self):
        history = weeks(["too_far", "candidate", "candidate", "candidate"])
        self.assertIsNone(self.kind(history, False))
        self.assertIsNone(self.kind(weeks(["too_far", "candidate", "weak_structure", "weak_structure"]), False))

    def test_other_weeks_with_a_different_resistance_do_not_count_as_this_base(self):
        history = weeks([("candidate", OTHER, True), ("too_far", BASE, True), ("weak_structure", BASE, True), ("candidate", BASE, True)])
        self.assertEqual(self.kind(history, False), NEW)

    def test_price_restatement_keeps_the_base_because_only_the_peak_week_identifies_it(self):
        # A split changes the resistance price, not the peak week, so history still matches.
        history = weeks(["candidate", "weak_structure", "candidate"])
        self.assertEqual(self.kind(history, False), REENTRY)


class ApplyStudyEntriesTest(unittest.TestCase):
    week = date(2026, 12, 18)

    def rows(self):
        def row(row_id, **extra):
            return {"id": row_id, "asset_type_norm": "stock", "last_date": self.week.isoformat(), **extra}
        return [row("cont"), row("back"), row("fresh"), row("nopeak"), row("stale"), row("forming", last_date="2026-12-11")]

    def test_entries_use_completed_weeks_only(self):
        prior_week = self.week - timedelta(weeks=1)
        current = {name: {"id": name, "study_peak_date": "2025-11-14T00:00:00.000"} for name in
                   ("cont", "back", "fresh", "stale", "forming")}
        current["nopeak"] = {"id": "nopeak", "study_peak_date": None}
        prior = {"cont": {"id": "cont", "study_peak_date": "2025-11-14"}, "back": {"id": "back"}, "fresh": {"id": "fresh"},
                 "stale": {"id": "stale"}}
        states = {("cont", self.week): True, ("back", self.week): True, ("fresh", self.week): True,
                  ("nopeak", self.week): True, ("stale", self.week): True, ("forming", self.week): True,
                  ("cont", prior_week): True, ("back", prior_week): False, ("fresh", prior_week): False,
                  ("stale", prior_week): None}
        completed = {("equity", self.week): current, ("equity", prior_week): prior,
                     ("crypto", self.week): {}, ("crypto", prior_week): {}}
        histories = {
            "back": weeks(["candidate", "weak_structure", "candidate"], start=pd.Timestamp("2026-12-04")),
            "fresh": weeks(["too_far", "weak_structure", "candidate"], start=pd.Timestamp("2026-12-04")),
        }
        rows = self.rows()
        with mock.patch.object(study_bases, "study_histories", return_value=histories) as replay:
            apply_study_entries(rows, {"equity": self.week, "crypto": self.week}, completed, None, None, None,
                                lambda row, week: states.get((row["id"], week)) if row else None)
        self.assertEqual({item["id"]: item["study_entry"] for item in rows},
                         {"cont": CONTINUED, "back": REENTRY, "fresh": NEW, "nopeak": None, "stale": None, "forming": None})
        # Only candidates whose same-base history is still unknown are replayed.
        self.assertEqual(set(replay.call_args.args[1]), {"back", "fresh"})


if __name__ == "__main__":
    unittest.main()
