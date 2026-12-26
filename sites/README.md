# Global Stage Radar on Sites

The GitHub integration branch is the source of code and policy. The checked-in
Sites manifest describes bindings and capabilities. The private Sites checkout
adds its own project ID. Its deployment archive contains the manifest, Worker
and D1 migration. It contains no market files, user identifiers or credentials.

## Market navigation

Radar Sites shares the same asset filters across the country and commodity
list and 3×3 charts. The top strip shows world, developed and emerging market
proxies with Stage and 26-week returns. The list shows countries, commodities
and cryptocurrencies, with one-year returns available by scrolling horizontally.
Sector and industry ETFs remain in the sector menu, and individual stocks
remain in the stock menu.

The stock workspace keeps its page controls below the list. Its initial columns
show the ticker, Stage and 26-week return. Market capitalization, one-year
returns and available relative-strength columns stay available on horizontal
scroll. The Stage cell shows the full classification through `Stage 4B-` and
uses a short label with a tooltip for deferred classifications.

In chart comparison, use the search button in each chart header to replace
that asset by ticker or name. The charts share the period and log controls,
visible date range, and crosshair. Saved comparison links retain both assets.

The sector workspace uses list and 3×3 charts, with a compact pager below the
list. Its label for mainland sectors is `중국 · 업종명`, and the country menu
keeps `중국 본토`. The CSI Banks ETF comparison is recorded in the [China sector
representative review](../data/china_sector_representative_review.csv). The
sector list uses `512800` as the representative when available, preferring the
current price series for that ticker. The sector workspace also selects one
price series when the same mainland listing appears in the operating and
research scopes. The alternative `512700` remains
searchable and its chart remains available. Confirmed distinct indexes within
the same sector use a short index qualifier in the table label.

Mainland China uses CSI 300 ETF `510300` and Hong Kong uses Hang Seng Index ETF
`02800` (shown as 2800). MCHI, 02828 and EWH remain in the catalog and can
be found through asset search. Country-to-sector navigation uses the existing
510300 and 02800 relative-strength series for their respective markets. Hong
Kong index returns use the saved HKD series. The existing Mainland China return
calculation still requires valid saved exchange rates for USD conversion.

## Weekly dashboard

The dashboard answers the weekly environment questions from one small `dashboard`
object in the catalog. The snapshot builds it from the completed weekly Stage
histories (`sites/dashboard.py`); the browser never downloads charts to compute it.
Past weeks come from the shared Stage engine, which never reads later bars, and the
current partial week is excluded, so a mid-week republication changes nothing.

- Stage 2 ratio (markets, sectors, stocks) counts every Stage 2 subclass. The change
  compares the same listings observed in both weeks. The 12-week trend uses one fixed
  set observed in all 12 weeks, so its last value can differ slightly from the current
  ratio (listings newer than 12 weeks are only in the current set). A missing history is
  shown as unavailable, never as 0. A listing counts when it has the completed weekly
  bar; a daily close not yet collected for a market's newest session does not remove it.
- Markets are the country representative ETFs listed in the US (USD; QQQ and global
  ETFs excluded). Sectors are one representative ETF per country and sector, chosen
  by the fixed priority in `COMMON_SECTORS`, never by return. Stocks follow the
  operating or Stage-comparable research rule and are deduplicated by listing.
- Sector ETFs with a global index (market `Global`) have no country here, including
  US-listed theme ETFs such as URA or GDX; see [the region rule](../docs/us-theme-industry-etfs.md).
- Global sector strength lists every `COMMON_SECTORS` sector with at least two comparable
  markets, including those with no Stage 2 market. Country cells show the 1, 4 or 26-week
  return of the representative ETF in its own currency. The leading market takes the
  highest 26-week return only inside the largest group sharing one currency, and is shown
  as not comparable otherwise. No exchange rates are stored, so USD conversion for Korea,
  Japan and China remains a separate task.
- Leadership change ranks sector ETFs by 26-week return percentile inside one country and
  currency (at least five sectors, so pool size cannot bias the ranking). Strengthening
  needs Stage 2 now and a higher percentile; weakening needs Stage 2 in the prior week and
  a lower percentile. The page offers a shared country filter.
- Entries and exits count Stage 2 vs not Stage 2 between two observed weeks only.

## Strategy menu

The `전략` menu shows one 「하락장」 screen ([layout and past record](../docs/strategy-bear-market.md))
that joins two rule strategies from the catalog's `strategies` list: 「하락장 반등」
([rules and data](../docs/strategy-bear-rebound.md)) and 「폭락 매수」 ([rules](../docs/strategy-crash-buy.md)).
`Strategy index bars (on demand)` collects only those index files by hand when waiting for the next
scheduled collection would leave the screen empty.

## Pension ETF menu

The `연금` menu lists the retirement-pension ETFs from the official KIS list with
one filter row (search, country, sector, Stage, limit, new entry, favorites, list/3×3),
a four-column table and the shared chart. Its data is private, collected after the
daily close and published with the other menus; see [the pension ETF note](../docs/pension-etf.md).

## Data flow

The existing Python collectors and their schedules remain independent of Sites
publication. The Sites workflow reads the integration branch's saved inputs
and uses the production Stage functions. The snapshot carries the common price
Stage label, established trend age, Stage 2 entry and RS qualification flags
for both the dashboard and ChatGPT lookup. The candidate view uses the RS
eligibility flag and supports each advancing sub-stage. The same menu offers
`돌파 대기` with the distance in the list and expected breakout line in the chart from the
[weekly watch rules](../docs/stage-analysis.md#stage-2a-breakout-watch).
The discovery selector also offers `스터디 후보`, which displays the earlier
[prior-swing recovery signal](../docs/stage-analysis.md#leading-study-candidates)
within 10% of the expected breakout. For stocks the snapshot applies the
market-wide top 20% completed 26-week return rule to both modes before any
UI filters. A saved daily high above the line in the forming week removes the
row from either mode.
The snapshot records the study count and asset-type breakdown. The shared
`신규` filter (`신규 진입만` in the pension menu) uses the selected mode's
[completed-week entry rule](../docs/stage-analysis.md#new-entries-in-radar-sites).
Study candidates additionally carry the base-aware `study_entry` field (`new`, `reentry`,
`continued`), which the screener's filter and `재진입` badge use; the stored flags and the
search API are unchanged. The publisher reports total and new-entry counts for all three modes.
The workflow also accepts an incomplete scheduled
close when the collection and saved-data verification steps succeeded and the only
failed step reported missing closes. Other job failures block automatic
publication. An unfinished price checkpoint, mismatched research CSV digest,
or invalid saved prices blocks the export, including on manual runs. Preserved
charts keep their original dates. A close older than the latest completed market
session is flagged as stale and cannot show a new Stage 2 entry. Re-run the
failed collection or dispatch it with the original schedule slot. Research
retries with verified progress skip completed symbols and the benchmark batch.
A failed export or upload retains the last published generation. The workflow
does not call KIS, change collector queues, or write to the collection bucket.
The enabled GitHub environment and credentials must be in place before it runs.
The Mainland China and Hong Kong collector uses the same private Site writer
credentials and R2 binding as the snapshot publisher. It stores original KIS
inputs in immutable generations under a dedicated prefix and updates a separate
conditional pointer. The same publication check verifies the collector saved or
reused a private generation and left tracked prices untouched before accepting a
scheduled run with missing closes. The exporter validates and pins one private generation. The
standard market export continues if the private input is unavailable; prior Sites
charts and original dates remain available as retained history, with current
Stage signals withheld. US-listed proxies continue to use their saved US prices.
A successful upload reads the protected active snapshot ID back from the Site.

Pull request CI runs `node sites/build.mjs` followed by `node sites/check.mjs`
with a synthetic snapshot and an in-memory R2 binding. It verifies a new
generation, retention of the active catalog after a rejected upload, and
rejection of stale publications. `sites_snapshot_hosted_check.yml` runs the
same uploader against the owner-private refresh verification Site. Set the
`RADAR_SITES_SMOKE_ENABLED` repository variable to `true` only after the
`radar-sites-smoke` environment allows `sites/parallel-migration` and has the
test Site's `RADAR_SITE_URL` variable and its two writer secrets. The test
publishes two synthetic snapshots and checks the protected active snapshot ID
before and after a rejected write. A push to the migration branch triggers it.

The Sites Worker serves a catalog and per-asset chart shards from private R2.
The writer checks sizes and SHA-256 digests before atomically publishing a
generation. D1 stores favorites and confirmed [watchlist levels](../docs/watchlist-levels.md) per account. D1 also keeps the [US pivot alert](../docs/us-pivot-alerts.md) claims and stored turnover, read and written only with the writer credentials. Reads follow the [access roles](#access-and-roles). The unattended writer requires the Sites service token
and the separate ingestion secret. Before the first publication the signed-in
owner can import a prepared snapshot from the private Site. The Worker checks
the same manifest and each file's digest, then atomically commits the snapshot.
This form requires the verified owner and same-origin requests, and it closes
after the first publication. MCP exposes snapshot status, asset search,
price history and [study-candidate tracking](../docs/study-tracking.md) with a read-only schema. The signed-in page also makes those
same four tools available to a supported ChatGPT browser while it is open.
Both routes use the same read-only handlers.

`search_market_assets` also filters by `asset_type` and by the
`study_new_entry`, `stage2_new_entry` and `breakout_watch_new_entry` flags
(`true` keeps only new entries, `false` keeps the rest). `sort_by: "ret26_pct"`
with `sort_order` (`desc` default, or `asc`) ranks the whole filtered result;
rows without a 26-week return always come last. The Worker filters, removes
duplicates (same asset type, exchange and symbol, so other venues and share
classes stay separate; a copy with prices, then the operating copy, is kept),
sorts, and only then applies `limit` (at most 100 per page). Every answer carries
`snapshot_id`, `as_of`, `latest_daily`, `latest_week`, `source_commit`, `total`,
`returned`, `has_more` and `next_cursor`. Pass `next_cursor` as `cursor` with
the same filters to read the next page. If a new snapshot is published in
between, the cursor is refused with a message to restart. Omitting every
option keeps the earlier behavior. A changed tool schema needs a Sites
redeploy and a refresh of the MCP connection in ChatGPT. The browser route requires the
same signed-in owner as the dashboard.

## Access and roles

Keep Radar Sites private with a custom invitation policy. Add and remove viewers
in Sites sharing settings. Sites admits invited accounts before the Worker runs.
The Worker reads the email that Sites sets after ChatGPT sign-in and uses
`RADAR_OWNER_EMAIL` to grant the owner role.

| Account | Dashboard, menus, charts | Favorites | MCP, page tools, diagnostics, uploads |
| --- | --- | --- | --- |
| Owner | Yes | Own list (existing key `owner`) | Yes |
| Invited viewer | Yes | Own list (existing SHA-256 address digest) | No (403) |
| Uninvited account | Blocked by Sites | No | No |
| Missing or malformed identity at the Worker | No (401) | No | No |

The owner's separate private portfolio Site reads the owner's watchlist and confirmed
levels through a read-only route with its own secret ([owner watchlist read](../docs/owner-watchlist-read.md)).

Without `RADAR_OWNER_EMAIL`, the dashboard answers 503. The unattended writer
still uses the Sites bypass token and `RADAR_INGEST_SECRET` with no user identity.
Keep client-supplied identity headers outside the trusted Sites identity boundary.
Data-rights uncertainty does not gate the audience or new data sources
([owner decision](../DATA_PROVIDER_VALIDATION.md#sharing-with-invited-viewers)).

## Production Worker releases

The Work automation receives new top-level comments on the
[deployment signal PR](https://github.com/wonbosong-arch/global-stage-radar/pull/399).
An authenticated account with repository write access posts one of these exact
comment bodies. Replace the placeholder with the full 40-character lowercase
hexadecimal integration SHA.

```text
deploy-ready <full integration SHA>
```

Claude Code can append its automatic signature in this exact form.

```text
deploy-ready <full integration SHA>

---
_Generated by [Claude Code](https://claude.ai/code)_
```

Both forms require a new, unedited top-level comment. The automation checks
the entire body and rejects extra text or whitespace, other signatures and
multiple SHAs. Agents send the signal at task completion under
[the shared policy](../AGENTS.md#production-sites-deployment-signal).

Verify the signaled SHA is on `data-validation-mvp` and has passed the applicable
required GitHub checks. Use pull-request checks for path-filtered workflows and
integration checks where configured. Pending checks delay publication. A failed or
unverifiable required check blocks it. Use the signaled revision for all release
inputs and never substitute a newer branch head. A newer successful production
release supersedes an older signal. The operating Site's source history records
the integration SHA separately from the Site source commit SHA.

Compare with the last successfully published integration revision. Build and
publish the Worker when its source or build inputs change. Reuse an existing
matching saved version or in-flight deployment. Recheck the integration head
and operating version immediately before publication and use fast-forward Site
source updates. If a snapshot refresh is required, the Work automation posts
`deploy-snapshot <SHA> <deploy-ready comment ID>` in the signal PR using the
repository owner's GitHub connection. The existing snapshot publisher checks
the entire original signal against the same two formats and verifies integration
ancestry before checking out that SHA.
For manual recovery, the publisher accepts the same SHA as its optional
`integration_sha` input. Scheduled collection and the corresponding automatic snapshot refresh continue
independently. Never run a price collector for a Worker release.

After publication, match the successful production deployment and saved
version to the intended integration SHA. Keep successful runs in Work
history and notify the owner only for failure or when owner action is needed.

## Verification and recovery

Run the following from the public repository root with the existing Python
dependencies. Keep generated bundles and original inputs in private directories
outside every checkout. Supply the existing validated China/Hong Kong private
snapshot directory with `--china-root` when available.

```bash
PYTHONPATH=. python sites/snapshot.py --output /path/to/private/bundle --backup /path/to/private/backup
PYTHONPATH=. python sites/parity.py /path/to/private/bundle
node sites/build.mjs
node sites/levels-check.mjs
node sites/pivot-alerts-check.mjs
node sites/check.mjs /path/to/private/bundle
python sites/pack_snapshot.py /path/to/private/bundle /path/to/private/market.radar
# With Playwright and a local Chromium available, this runs only on loopback.
RADAR_CHROMIUM=/path/to/chromium node sites/browser-check.mjs /path/to/private/bundle /path/to/private/market.radar
```

Restore data by regenerating from the preserved inputs at their Git revision
or publishing a newly verified bundle containing the retained snapshot. The
original archive contains stored price histories and registries. The serving
bundle is a projection and retains its manifest in R2. The collector's separate,
private R2 generations retain their original files and hashes. The [private
delivery guide](../docs/china-private-delivery.md) describes the collector and
the legacy Streamlit input routes.

The GitHub `radar-sites` environment supplies the site URL variable and the two
writer secrets. Set the repository variable `RADAR_SITES_SNAPSHOT_ENABLED` to
`false` to pause unattended publication. Current collection workflows keep
their own triggers and credentials. `--china-from-site` uses the same writer
credentials to load private input. For a separate verified China/Hong Kong copy
use `--china-root`. Add `--require-china-hk` for a verification run that must
contain both markets.

Before cutover, compare full live source coverage against the existing app,
verify the protected browser flow at desktop and mobile widths, test the
deployed MCP from ChatGPT, and observe a normal unattended update and a
recovery. The parallel release does not designate a replacement production
system.
