# Market Data Provider Validation Checklist

Status: **in progress**. No provider is approved for live public display.

## Why the license gate comes first

[The operating dashboard](README.md) serves personal, non-commercial research
through private access. GitHub and public CI artifacts are public distribution
surfaces. API access alone grants no display or redistribution rights.

Decide whether each action is personal consultation, private collection and
processing, or third-party display and distribution. A commercial-use warning
alone does not block public-source research, metadata investigation, index or
sector mapping, local validation or synthetic tests. Check the terms for the
specific source, use and technical access method. Keep unresolved restricted
inputs and outputs within the boundaries in the [data operating policy](README.md#data-operating-policy).
If a specific action is blocked, document it and continue permissible work.
Revisit the terms when the audience, distribution, intended use or separately
licensed data product changes.

[JPX's terms](https://www.jpx.co.jp/english/term-of-use/) distinguish own-use
consultation of TOPIX or other indices from dissemination, display or provision
to third parties under JPXI licensing rules. Check any product-specific terms
before accessing protected files or storing, displaying or redistributing data.
Research code, synthetic fixtures, source links and original non-infringing
summaries can be committed.

- **Yahoo Finance**: Yahoo Help explicitly says not to redistribute information displayed or provided by Yahoo Finance. This blocks using it as the default source for a public-facing dashboard unless a separate right is confirmed. Source: [Yahoo Finance data providers and exchanges](https://help.yahoo.com/kb/finance/article-exchanges-data-delays-sln2310.html).
- **Twelve Data**: its individual plans are described as personal/internal/non-commercial; its support page says those plans do not permit redistribution or commercial display to third parties. Business plans may allow commercial display subject to exchange licenses, and redistribution requires a separate agreement. Sources: [usage policy](https://support.twelvedata.com/en/articles/5332349-commercial-and-personal-usage), [pricing](https://twelvedata.com/pricing).
- **Financial Modeling Prep (FMP)**: its current pricing page says displaying or redistributing sourced data requires a specific Data Display and Licensing Agreement. Source: [FMP pricing and licensing](https://site.financialmodelingprep.com/developer/docs/pricing?planType=commercial).
- **Alpha Vantage**: its official support page states the free service covers most datasets at 25 requests/day, with unlimited requests for verified open-source or educational projects. That quota alone does not grant public display rights; terms must be checked for the specific use. Source: [Alpha Vantage support](https://www.alphavantage.co/support/).

These sources make the practical result clear: none of the above is automatically approved for a public production dashboard on the basis of a free API key. Confirm the applicable terms for private personal use as well.


## Sharing with invited viewers

Letting invited ChatGPT accounts open Radar Sites ([access roles](sites/README.md#access-and-roles))
is third-party display, not personal consultation. As of 2026-12-08 no source in the
published catalog has confirmed rights for it: KIS Open API prices and the Stage,
return and RS values derived from them (KIS offers a separate partner program for
serving others), Yahoo-based market-cap estimates (redistribution prohibited), the KIS
pension ETF list, JPX/TOPIX lists and Coinbase candles (terms unreviewed). Viewer access
therefore stays inactive (`RADAR_VIEWER_EMAILS` empty) until the owner confirms the
applicable terms or accepts the decision explicitly, and that decision is recorded here.

## Gate 1 — rights and intended use
- Confirm terms allow the exact purpose, audience, hosted dashboard, derived metrics, storage/cache, and CSV export.
- Confirm whether public or private access changes the license requirements.
- Confirm attribution requirements and exchange-level licensing.
- Never commit API keys to GitHub. Use hosting secrets only after a provider is approved.

## Gate 2 — data requirements
- Daily adjusted OHLCV, preferably 5+ years of history.
- Document splits, dividends, delistings, symbol changes, timezone and market holidays.
- Market capitalization with currency, as-of date, and clear definition (latest vs historical).
- Country/market and sector classification with provenance.
- Market and sector benchmarks for relative-strength comparisons.
- Commodity spot/futures series kept distinct from commodity ETFs and related companies.
- Record request limits, history depth, endpoints available on free tiers, and rate limits.

## Candidate provider assessment

| Provider | What looks useful | Blocking question / current posture |
|---|---|---|
| Yahoo Finance / yfinance | Broad ticker coverage and convenient historical series | Redistribution is prohibited in Yahoo's help text; do not use for public live display without explicit rights. Unofficial access adds reliability risk. |
| Alpha Vantage | Official API; free access to selected datasets | 25 requests/day is too low for broad daily screening unless eligible for its open-source/educational exception; verify terms and market-cap/sector coverage. |
| Twelve Data | Structured API, multiple markets, market and commodity endpoints | Individual free plan is not a public-display license; paid business/display terms and exchange licenses may be needed. |
| FMP | Stocks, company profiles, market cap and fundamentals | Public display/redistribution requires a specific agreement; free quota does not solve licensing. |
| Stooq | Potential exploratory historical data | Coverage, corporate-action adjustment, service stability, and redistribution permissions remain unverified; not approved yet. |
| Coinbase Exchange public candles | Implemented for BTC-USD and ETH-USD daily OHLCV; separate from KIS and scheduled after UTC daily close | Technical fetch is working, but current API terms, hosted display, retention, and redistribution rights still need review; not approved for public production. |
| Official exchange/vendor feeds | Best route to clear source and data-quality documentation | Likely requires licensing and/or payment; evaluate only after a small universe and usage model are agreed. |
| FRED | Selected macroeconomic series | Not a replacement for global daily equity OHLCV, market cap, or traded commodity series. |

## Data validation protocol

For new sources, use the evaluation protocol below where applicable. Existing
KIS prices and adjusted prices, and accepted fallbacks, follow the
[price provider trust policy](docs/provider-trust-policy.md). Independent price
reconciliation and reconstruction of adjustment formulas are optional diagnostics
for those accepted inputs.

1. Start with 20 US stocks, two broad-market ETFs, two sector ETFs, and two commodity series.
2. Compare at least 20 randomly selected dates per symbol with a trusted/authorized reference.
3. Check adjusted vs unadjusted closes, splits/dividends, missing days, duplicate rows, timezone handling, and weekly aggregation around holidays.
4. Check market-cap currency and timestamp, sector mappings, delisted symbols, and ticker changes.
5. Verify the license covers the exact deployment and whether derived values, screenshots, exports, and downloads are permitted.
6. Only then add automated daily refresh and broaden to Korea, Japan, and other markets.

## Decision rule

Before enabling a new source, verify quality and rights for the exact use.
Keep unapproved sources in approved local research, synthetic or user-supplied
CSV workflows as applicable. [Existing private operation](README.md#data-operating-policy)
continues within its approved scope. The [US market-cap policy](README.md#us-market-cap-sources)
describes the existing Yahoo supplement. Its implementation does not establish
rights to publish or redistribute its outputs.
