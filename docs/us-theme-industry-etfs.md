# US theme and industry ETFs

Owner approval (2026-12-08) added US-listed theme and industry ETFs to the
operating universe as `sector_etf` rows. The evidence and decision for each fund
are in [the review file](../data/us_theme_industry_etf_review.csv).

- **Region.** The index's eligible universe decides the region, not current
  weights. A US index (S&P Select Industry, Dow Jones U.S., US-listed or North
  American) uses market `United States` and benchmark SPY. A global index uses
  market `Global` and benchmark ACWI, like the iShares global sector ETFs. Global
  rows have no country in the weekly dashboard, so they never enter a country's
  sector pool, leadership ranking or the global sector strength comparison.
  Global sector strength keeps its fixed `COMMON_SECTORS` mapping.
- **Sectors.** Each US row has its own sector name, so it never replaces an
  existing representative such as XLV or XLE. Stock sector benchmarks are unchanged.
- **Collection.** The rows join the 07:00 US collection. A symbol with fewer than
  250 saved bars gets the existing three-page initial history; others get one page.
- **KIS check.** `us_theme_etf_kis_check.py` reads the public KIS master and, with
  credentials, one bounded history request per fund. It saves nothing and logs
  counts and dates only. Its workflow runs when the list or the check changes.
- **Excluded.** IGN became IDGT (iShares U.S. Digital Infrastructure and Real
  Estate ETF) with a data center and tower REIT index, so it no longer represents
  networking equipment and overlaps DTCR.
