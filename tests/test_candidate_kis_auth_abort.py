"""Run the candidate collector with simulated KIS authentication outcomes."""
import json
import tempfile
import unittest
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import pandas as pd

from kis_auth import KISError, RESERVATION_SECONDS
import refresh_candidate_prices as collector


class CandidateKISAuthTests(unittest.TestCase):
    @staticmethod
    def bars(symbol):
        return pd.DataFrame([dict(
            date="2026-12-21", symbol=symbol, open=10, high=11,
            low=9, close=10, volume=100,
        )])

    def run_snapshot(self, responses, budget=3600):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            root = Path(tmp)
            files = {name: root / name for name in ("CANDIDATES", "UNIVERSE", "PRICES", "STATUS")}
            pd.DataFrame([
                dict(symbol=s, exchange="NAS", asset_type="stock", activation_status="pending_review")
                for s in ("AAA", "BBB", "CCC")
            ]).to_csv(files["CANDIDATES"], index=False)
            pd.DataFrame({"symbol": ["SPY"]}).to_csv(files["UNIVERSE"], index=False)
            self.bars("AAA").assign(date="2026-12-18").to_csv(files["PRICES"], index=False)
            for name, path in files.items():
                stack.enter_context(patch.object(collector, name, path))
            env = {
                "KIS_APP_KEY": "fake", "KIS_APP_SECRET": "fake",
                "CANDIDATE_SCHEDULED_SLOT": "2026-12-22T07:00:00+09:00",
                "CANDIDATE_REFRESH_BUDGET_SECONDS": str(budget),
            }
            stack.enter_context(patch.dict("os.environ", env, clear=True))
            clock = stack.enter_context(patch.object(collector, "datetime"))
            clock.now.return_value = datetime(2026, 12, 21, 22, 6, tzinfo=timezone.utc)
            clock.fromisoformat.side_effect = datetime.fromisoformat
            for name in ("KISOverseasPrices", "KISDomesticPrices"):
                stack.enter_context(patch.object(collector, name))
            stack.enter_context(patch.object(collector.time, "monotonic", return_value=0))
            sleep = stack.enter_context(patch.object(collector.time, "sleep"))
            fetch = stack.enter_context(patch.object(collector, "fetch_candidate_daily", side_effect=responses))
            output = stack.enter_context(patch.object(collector, "write_step_outputs"))
            stack.enter_context(patch("builtins.print"))
            self.assertEqual(collector.main(), 0)
            result = json.loads(files["STATUS"].read_text())
            prices = pd.read_csv(files["PRICES"])
            return result, prices, [c.args[0].symbol for c in fetch.call_args_list], sleep, output

    def test_persistent_token_outage_stops_and_preserves_completed_and_deferred(self):
        status, prices, fetched, sleep, output = self.run_snapshot([
            (self.bars("BBB"), "NAS"), KISError("KIS token request failed: network error."),
            KISError("KIS token request failed: refresh temporarily deferred."),
        ])
        self.assertEqual(fetched, ["BBB", "CCC", "CCC"])
        self.assertEqual(status["attempted_symbol_count"], 2)
        self.assertEqual(status["failed_symbols"], ["CCC"])
        self.assertEqual(status["errors"][0]["category"], "authentication_failed")
        self.assertEqual(status["deferred_symbols"], ["AAA"])
        self.assertEqual(status["stop_reason"], "kis_authentication_unavailable")
        self.assertEqual(status["scheduled_completed_symbols"], ["BBB"])
        self.assertNotIn("last_completed_scheduled_slot", status)
        self.assertEqual(set(zip(prices.symbol, prices.date)), {("AAA", "2026-12-18"), ("BBB", "2026-12-21")})
        sleep.assert_any_call(RESERVATION_SECONDS + 5)
        output.assert_called_once_with(incomplete="true")

    def test_transient_token_outage_recovers_and_completes_same_slot(self):
        status, _, fetched, sleep, output = self.run_snapshot([
            KISError("KIS token request failed: network error."),
            (self.bars("BBB"), "NAS"), (self.bars("CCC"), "NAS"), (self.bars("AAA"), "NAS"),
        ])
        self.assertEqual(fetched, ["BBB", "BBB", "CCC", "AAA"])
        self.assertTrue(status["refresh_complete"])
        self.assertEqual(status["last_completed_scheduled_slot"], status["scheduled_slot"])
        self.assertEqual(status["error_count"], 0)
        sleep.assert_any_call(RESERVATION_SECONDS + 5)
        output.assert_not_called()

    def test_retry_does_not_start_when_cooldown_exceeds_budget(self):
        status, _, fetched, sleep, output = self.run_snapshot([
            KISError("KIS token request failed: network error."),
        ], budget=60)
        self.assertEqual(fetched, ["BBB"])
        self.assertEqual(status["deferred_symbols"], ["CCC", "AAA"])
        sleep.assert_not_called()
        output.assert_called_once_with(incomplete="true")

    def test_permanent_token_rejection_is_not_retried(self):
        status, _, fetched, sleep, output = self.run_snapshot([
            KISError("KIS token request failed (HTTP 403, no error code)."),
        ])
        self.assertEqual(fetched, ["BBB"])
        self.assertEqual(status["deferred_symbols"], ["CCC", "AAA"])
        sleep.assert_not_called()
        output.assert_called_once_with(incomplete="true")

    def test_symbol_specific_error_does_not_stop_other_candidates(self):
        status, _, fetched, sleep, output = self.run_snapshot([
            ValueError("Unsupported symbol route"),
            (self.bars("CCC"), "NAS"), (self.bars("AAA"), "NAS"),
        ])
        self.assertEqual(fetched, ["BBB", "CCC", "AAA"])
        self.assertNotIn("stop_reason", status)
        self.assertEqual(status["errors"][0]["category"], "unsupported_symbol")
        self.assertEqual(status["deferred_symbols"], [])
        self.assertTrue(all(call.args[0] < 2 for call in sleep.call_args_list))
        output.assert_not_called()
