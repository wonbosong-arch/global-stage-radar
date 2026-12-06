import unittest

from krx_etf_survey import theme_key


class ThemeKeyTests(unittest.TestCase):
    def test_same_theme_across_brands_groups_together(self):
        self.assertEqual(theme_key("KODEX 200"), theme_key("TIGER 200"))
        self.assertEqual(theme_key("KODEX 미국S&P500"), theme_key("TIGER 미국S&P500"))

    def test_hedged_variant_stays_separate(self):
        self.assertNotEqual(theme_key("KODEX 미국S&P500(H)"), theme_key("KODEX 미국S&P500"))


if __name__ == "__main__":
    unittest.main()
