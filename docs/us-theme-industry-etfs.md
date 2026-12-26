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
- **Collection.** The rows join the daily US collection. A symbol with fewer than
  250 saved bars gets the existing three-page initial history; others get one page.
- **KIS check.** `us_theme_etf_kis_check.py` reads the public KIS master and, with
  credentials, one bounded history request per fund. It saves nothing and logs
  counts and dates only. Its workflow runs when the list or the check changes.
- **Excluded.** IGN became IDGT (iShares U.S. Digital Infrastructure and Real
  Estate ETF) with a data center and tower REIT index, so it no longer represents
  networking equipment and overlaps DTCR.

## Holdings and stock links

Owner approval (2026-12-09, plan B first stage) links the stocks each fund holds.

- **Saved list.** [The holdings file](../data/us_theme_etf_constituents.csv) has one row per
  stock holding: the issuer's ticker and identifier, the listing it was read as
  (`listing_market`, `local_code`) and the GSR listing it links to (`gsr_market`,
  `gsr_symbol`). A foreign share links to a US line only through
  [the reviewed cross-listing table](../data/etf_constituent_cross_listings.csv);
  `link_basis` says `us_adr` or `us_same_shares`, so an ADR is never treated as
  the local listing. Other markets KIS cannot collect stay `non_kis_market`.
- **Links.** The Sites snapshot adds the fund to `theme_etfs` of every stock row
  it already built (US research, TOPIX500, CSI 800, HSCI). One stock can belong to
  several funds. Prices are not collected twice and Stage, benchmarks and sector
  relative strength are unchanged. Hong Kong holdings link only when the HSCI
  roster used by that snapshot contains them, so the published count is the
  confirmed one (`etf_constituent_hk_links`).
- **Counts.** `catalog.etf_constituents` gives each fund's holdings, linked count,
  linked weight and unlinked holdings with a reason: `non_kis_market`,
  `pending_price_history` (candidate without usable saved history),
  `below_1b` (saved secondary cap) or `outside_research_universe`. The coverage
  summary repeats the totals in the snapshot log.
- **Screen.** "종목 보기 →" on a fund lists its linked stocks with their Stage and
  26-week return. A global fund whose stocks span several countries opens with
  all markets.
- **Weekly refresh.** `etf_constituents.py refresh` reads the issuer files after
  the Saturday 09:15 KST crypto run (no new schedule). A fund whose file cannot be
  read, has under 60% stock weight, loses over half its holdings or is older than
  the saved list keeps its previous rows; the status file records the reason.
  The refresh never adds candidates or collects prices: adding new holdings to
  collection needs owner approval.
- **US additions.** [The review file](../data/us_theme_etf_us_candidate_review.csv)
  records the US-listed holdings checked on 2026-12-09 (KIS master stock row and
  a fresh Yahoo quote-page cap of at least USD 1B). 39 were added as
  `pending_review` candidates by `intake_theme_etf_us_candidates.py`, so the daily US
  collection stores their history; SID and VNET fell below USD 1B. ADRs are
  `adr_candidate` with the KIS listing ratio only, so the existing ADR rule holds
  their Stage until a primary-source ratio is recorded. Korean, Japanese and
  Chinese new holdings are out of scope.
