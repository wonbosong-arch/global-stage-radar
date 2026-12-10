"""Price-axis ticks must be round prices and the chart must draw a price crosshair."""
import json
import shutil
import subprocess
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parents[1] / "sites" / "worker" / "app.js"
SCRIPT = """
const s = require('fs').readFileSync(process.argv[1], 'utf8');
const a = s.indexOf('function priceTicks'), b = s.indexOf('function breakoutPrice');
const f = new Function(s.slice(a, b) + ';return {priceTicks, formatPrice}')();
const cases = JSON.parse(process.argv[2]);
console.log(JSON.stringify(cases.map(([l, h, sc]) => {
  const r = f.priceTicks(l, h, sc, 200);
  return r.values.map(v => f.formatPrice(v, r.digits));
})));
"""


@unittest.skipUnless(shutil.which("node"), "node required")
class ChartPriceTickTests(unittest.TestCase):
    def ticks(self, *cases):
        out = subprocess.run(["node", "-e", SCRIPT, str(APP), json.dumps(cases)],
                             capture_output=True, text=True, check=True).stdout
        return json.loads(out)

    def test_round_ticks_across_ranges_and_currencies(self):
        log_us, lin_us, wide, krw, small = self.ticks(
            [12.37, 90.87, "log"], [12.37, 90.87, "linear"], [1.2, 950, "log"],
            [48000, 96000, "log"], [0.0012, 0.0045, "linear"])
        self.assertTrue({"20", "30", "40", "50"} <= set(log_us))
        self.assertEqual(lin_us, ["20", "30", "40", "50", "60", "70", "80", "90"])
        self.assertEqual(wide, ["2", "5", "10", "20", "50", "100", "200", "500"])
        self.assertTrue(all(v.replace(",", "").rstrip("0") for v in krw))
        self.assertIn("50,000", krw)
        self.assertEqual(small[0], "0.0015")

    def test_crosshair_draws_price_line_and_label(self):
        source = APP.read_text(encoding="utf-8")
        self.assertIn("cursorY", source)
        self.assertIn("priceTicks(priceLow, priceHigh, scale", source)
        self.assertNotIn("priceTickLabels", source)


if __name__ == "__main__":
    unittest.main()
