# US regular-session close

The US collection starts 30 minutes after the official close (16:30 New York time, 13:30 on early-close
days). After-hours trading is open until 20:00, and until then the KIS daily bar follows it: `close`, `high` and `low` can be an
after-hours print. Example: XMTR 2026-12-22 was saved at 87.31; its regular close was 119.18.
Comparing first saved closes with the later settled ones (2026-12-16 to 12-18, 2,404 research stocks),
511–757 a day were off by more than 0.5% and 70–137 by more than 2%.

Owner decision 2026-12-23: confirm the close during collection. Owner decision 2026-12-26 (#483) moved
the collection from 07:00 KST to close + 30 minutes. Friday's settled bar is now stored by the next US
session's collection; the Sunday weekly discovery no longer re-reads prices.

- `us_regular_close.py` runs in both US collections (operating universe and research stocks), only for the
  latest session and only between its close and 20:45 New York time. Later runs save the settled daily bar.
- One KIS call per listing returns five-minute bars up to the bar that starts at the close (13:00 on
  early-close days). If the daily close equals that bar's first or last price it is kept; otherwise its last
  price is saved. Without a trade at the close, the last regular trade is used.
- A daily high or low more than 0.5% outside the regular session's range is cut back to it. Open and volume
  stay as KIS reports them.
- If KIS cannot confirm a close, the daily bar is saved as before and the symbol is listed in
  `us_regular_close_unconfirmed` of the price status file; `us_regular_close` holds the counts.
- The value is still provisional: small differences from the official close remain possible until the next
  collection stores the settled bar.

`us_regular_close_kis_check.py` (pull requests touching the rule, or manual) tests the rule read-only on
stocks whose close has settled.
