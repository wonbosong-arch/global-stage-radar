import unittest

import numpy as np
import pandas as pd

from tests.test_stage2_new_entry_regression import metrics
from tests.test_stage_engine import weekly_frame


class CryptoStageClassificationTests(unittest.TestCase):
    def test_btc_can_be_screened_on_its_own_trend_and_eth_requires_rs(self):
        prices = weekly_frame(np.linspace(100, 200, 60))
        prices["date"] += pd.Timedelta(days=2)
        btc = metrics(prices, asset_type="crypto_asset")
        benchmark = prices.assign(close=np.linspace(20, 200, 60))
        eth = metrics(prices, benchmark, asset_type="crypto_asset")
        self.assertEqual(btc["stage_label"], "Stage 2")
        self.assertEqual(eth["stage_label"], "Stage 2")
        self.assertTrue(btc["stage2_candidate"])
        self.assertFalse(eth["stage2_candidate"])
