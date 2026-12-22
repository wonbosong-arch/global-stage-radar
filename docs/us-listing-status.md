# US listing status and quote validity

Keeps ended US listings out of every current list, follows a stock that only
changes venue, and never treats a repeated close as a new one. Scope: all US
research stocks in `data/stock_universe_candidates.csv`. US operating stocks and
all non-US stocks are not covered and need a separate review.

## Sources

- **Exchange directory**: Nasdaq Trader `nasdaqtraded.txt`, the official daily
  list of every US-listed security with its listing exchange.
- **Reviewed evidence**: `data/us_listing_evidence.json`, SEC filings (8-K,
  Form 25) and exchange notices with the cause, first session without trading
  and successor. An entry never ends a listing by itself. A transfer entry also
  names the exact directory security (`directory_name`, which includes the share
  class) and its exchange code (`directory_venue`).
- **Saved prices**: `data/candidate_daily_prices.csv`, for the last real trade.

The KIS master keeps ended listings for some time, so it is not used to decide
that a listing is active. SEC filings are not downloaded automatically: SEC
requires a real declared contact for automated access, which is not configured; never
send a made-up one. A new
end without reviewed evidence is applied with the reason `unreviewed` and listed
under `end_reason_unreviewed`.

## Rules (`us_listing_status.py`)

| Directory | Saved trading | Result |
|---|---|---|
| Listed at the same venue | any | Active. No trades: recorded as `no_trade_while_listed`, never ended |
| Listed at another venue, same common stock, and reviewed evidence matches its name, class, exchange and successor | stopped at the old route | `listing_transferred` |
| Same, without that evidence | stopped at the old route | `transfer_evidence_required`: nothing is linked |
| Listed on an exchange with no confirmed KIS route | any | `unsupported_exchange`: nothing is linked |
| Listed at another venue, other name | any | `other_venue_identity_review` |
| Not listed | 3 or more market sessions without a trade | `listing_ended`, or `ticker_changed` when the same name is listed under one new symbol or the evidence says so |
| Not listed | 1–2 sessions without a trade | `listing_end_pending` |
| Not listed | still trading | `not_in_directory_but_trading` |

- KIS routes: Nasdaq `NAS`, NYSE `NYS`; NYSE American, Arca, Cboe BZX and TXSE
  `AMS` (collected candidates listed there trade on that route). Other exchange
  codes are never mapped.
- Events stay after detection. They are undone only when the directory lists the
  same issuer at the original venue again. If another issuer takes the ticker,
  the old listing stays ended and the ticker is recorded for review.
- A missing, truncated, unrecognized or more than 5-day-old directory, or more
  than 60 new events in one run, rejects the run and keeps the last result.

## Quotes

KIS keeps returning the last close with zero volume for a listing that stopped
trading. Analysis removes such rows at the end of a US stock's history
(`drop_carried_closes`), so the last real session is its latest date and the
existing stale-price rules apply. Halted and thinly traded stocks therefore show
no close for that day but keep their Stage. The saved CSV is not edited.

## Effect

- **Ended or renamed**: no longer collected, and absent from catalog `rows`,
  which the screener, rankings, RS Rating, MTT, new study candidates, MCP search
  and pivot alerts read. `ended_listings` in the same catalog keeps the row and
  its real price history for the favorites menu and open study-tracking records.
- **Transferred**: collected at the new venue. The asset ID, favorites, levels
  and tracking keep the first listing. New bars are saved only from the transfer
  date and only if a real trade (positive volume) continues the saved price (within
  0.6–1.6 times, within 10 days); otherwise the error is `listing_transfer_unverified`
  and nothing is saved. Until such a bar is saved (`listing_transfer_pending`), Stage,
  RS Rating and pivot alerts stay locked.
- **RS Rating**: only the ended exchange and ticker leaves the population. The new
  listing joins from the transfer date once confirmed; confirmed sessions never change.
- **Pivot alerts**: skipped while a transfer is pending or the last saved rows only
  repeat an old close (`quote_carried`). Stars and confirmed levels are kept.
- **Renamed**: the successor is shown, but histories are not joined.
- **Reused ticker** (`reused_tickers` in the evidence file): analysis uses only
  the bars of the current security, so it waits for enough history.

## Operation

The check runs in `candidate_prices_manual.yml` before each candidate price
refresh. It is limited to 3 minutes and cannot fail the collection. Result,
exceptions with reasons and counts are saved in `data/us_listing_status.json`,
the run summary, the Sites data status page and `market_data_status`.
`us_listing_transfer_kis_check.py` (read-only, run on pull requests that change the
evidence) confirms that KIS serves each transfer at its new venue.
