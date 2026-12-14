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

## Duplicate cleanup (approved 2026-12-14)

`data/pension_etf_exclusions.csv` lists the ETFs removed from the menu as duplicates
(symbol, representative, group, basis, source, other_menu_use). It holds codes and
rationale only, read as text so leading zeros and letters survive. Applying it:

- Excluded ETFs are not shown or analysed in the pension menu and leave the regular
  price collection. Stored prices are never deleted. The official list in the private
  store stays complete, and favorites or other menus are untouched.
- An exclusion is held back automatically (the ETF stays) when its representative is
  not in the current official list or its retirement-pension limit differs. Nothing
  else changes the targets silently: the status file reports `menu_total`,
  `excluded_applied` and `excluded_held`.
- An ETF that other menus use (`other_menu_use`, currently KODEX 헬스케어 266420) is
  only removed from this menu; other menus keep collecting and analysing it.
- 160 exclusions: 105 non-bond (same underlying index and structure, passive, same
  limit/hedge/synthetic) and 55 bond (exposure groups from the bond review of the same day).
  Result: 1,030 → 870 menu ETFs, bonds 223 → 168.

### Policy for new or changed ETFs

Stock ETFs: duplicate = same underlying index and product structure. Keep active and
passive separate and keep different underlying indexes. Choose the representative by
net assets, trading value, price history, cost and tracking error.

Bond ETFs: same real exposure and structure forms a group. Order: passive first, then
estimated six-month total cost, net assets, average trading value, price history and
tracking error. Six-month cost (%) = annual cost (%) x 0.5 + 5 won / ETF price x 100;
the 5 won is an assumed round-trip one-tick cost, not an observed spread. Without a
passive substitute the lowest-cost active ETF with the same exposure is the
representative. Differences in country, currency, hedge, credit rating, duration,
maturity, synthetic structure or pension limit keep products separate.
New listings are checked against these rules and added to the exclusions file when approved.
