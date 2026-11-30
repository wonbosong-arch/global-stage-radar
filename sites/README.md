# Global Stage Radar on Sites

The GitHub integration branch is the source of code and policy. The checked-in
Sites manifest describes bindings and capabilities. The private Sites checkout
adds its own project ID. Its deployment archive contains the manifest, Worker
and D1 migration. It contains no market files, user identifiers or credentials.

## Data flow

The existing Python collectors, schedules, shared KIS queue and S3 collection
remain in service. The separate Sites publication workflow reads their saved
outputs after a successful run and uses the same production Stage functions.
A failed export or upload retains the last published generation. The workflow
does not call KIS, change collector queues, or write to the collection bucket.
The enabled GitHub environment and credentials must be in place before it runs.
The automated export requires validated chart histories from both Mainland China
and Hong Kong. A legacy or incomplete China/Hong Kong input without histories
from both markets stops the run before upload. A successful upload reads the
protected active snapshot ID back from the Site.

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
generation. D1 stores favorites. The Sites owner policy and verified owner
identity protect reads. The unattended writer requires the Sites service token
and the separate ingestion secret. Before the first publication the signed-in
owner can import a prepared snapshot from the private Site. The Worker checks
the same manifest and each file's digest, then atomically commits the snapshot.
This form requires the verified owner and same-origin requests, and it closes
after the first publication. MCP exposes snapshot status, asset search
and price history with a read-only schema.

## Verification and recovery

Run the following from the public repository root with the existing Python
dependencies. Keep generated bundles and original inputs in private directories
outside every checkout. Supply the existing validated China/Hong Kong private
snapshot directory with `--china-root` when available.

```bash
PYTHONPATH=. python sites/snapshot.py --output /path/to/private/bundle --backup /path/to/private/backup
PYTHONPATH=. python sites/parity.py /path/to/private/bundle
node sites/build.mjs
node sites/check.mjs /path/to/private/bundle
python sites/pack_snapshot.py /path/to/private/bundle /path/to/private/market.radar
# With Playwright and a local Chromium available, this runs only on loopback.
RADAR_CHROMIUM=/path/to/chromium node sites/browser-check.mjs /path/to/private/bundle /path/to/private/market.radar
```

Restore data by regenerating from the preserved inputs at their Git revision
or publishing a newly verified bundle containing the retained snapshot. The
original archive contains stored price histories and registries. The serving
bundle is a projection and retains its manifest in R2. The existing S3
delivery continues to own the original private China/Hong Kong generations.

The GitHub `radar-sites` environment supplies the site URL variable, the two
writer secrets, and the approved existing S3 read connection. The repository
variable `RADAR_SITES_SNAPSHOT_ENABLED` gates unattended publication. Current
collection workflows keep their own triggers and credentials.

Before cutover, compare full live source coverage against the existing app,
verify the protected browser flow at desktop and mobile widths, test the
deployed MCP from ChatGPT, and observe a normal unattended update and a
recovery. The parallel release does not designate a replacement production
system.
