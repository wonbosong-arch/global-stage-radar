# Pension ETF menu (retirement-account ETFs listed in Korea)

Radar Sites menu `연금 ETF`. It reuses the shared Stage engine, 26-week return, charts,
favorites and comparison. No ETF-specific Stage rules and no benchmark are assigned:
relative strength stays blank until an appropriate benchmark per ETF type is approved.

## Source and storage

- Official list: the Korea Investment & Securities retirement-pension ETF notice
  (`ETF_REITs_LIST_RP_*.xlsx`, base date shown in the file). It gives category, ETF name,
  code, manager, listing date and the retirement-pension limit (70% risk-asset
  combined limit, or 100%). The list is third-party material of uncertain
  redistribution rights, so only the parser and rules are in Git
  (`pension_etf.py`); the parsed list and prices live in the owner-private Site
  store (`pension-source/`). Nothing is written to `data/`.
- ETNs are not in the sheet, and REITs sit on a separate sheet that is ignored.
- The list is refreshed at most weekly. A failed or shrunken download keeps the
  previous list. The notice URL is configurable with `PENSION_ETF_NOTICE_URL`; a
  newer quarterly file needs that URL until automatic discovery is added.
- Limit comes only from the official file. A missing value is reported as unconfirmed.
- Country means the investment target country from the official category and ETF
  name rules in `pension_etf.classify`; anything not determinable is `미분류`.

## Prices

`refresh_pension_etf_prices.py` runs after the daily closing-price collection
(`pension_etf_prices.yml`), in the same KIS queue. ETFs whose history is already in
`data/daily_prices.csv` are reused, never collected again. New ETFs are backfilled
with four KIS daily pages per symbol within a per-run page budget; later runs
add one page per stale ETF. Collection failures are counted by cause in the private
status file, and never block publication of the other menus.
The snapshot shows only completed bars and the existing stale-price protection applies.
