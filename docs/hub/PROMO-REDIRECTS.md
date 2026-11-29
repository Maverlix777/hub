# Promo redirects (candidate)

- `https://hub.kolobovdjp.org/go/<app>-site` for site buttons.
- `https://hub.kolobovdjp.org/go/<app>-yt-<channel-id>` for YouTube. Use the exact `UC…` ID from the public channel URL, not the handle. The 11 supported IDs are listed in `src/promo-redirect.js`.
- `<app>` is `doktor`, `mera`, `detailscan`, or `cozyblocks`. Store destinations are fixed; Cozy Blocks is Android-only. Query parameters are ignored and never forwarded. No other hosts or destinations are supported.
- GET and HEAD return an empty 302 with `no-store` and `no-referrer`; only GET writes. Unsupported slugs are 404, unsupported methods on known slugs are 405. `/go/doktor-test` is the only test slug.

The D1 table stores only UTC day, app, source and two integer counters: raw GETs and likely-human GETs. The latter is a browser UA and preview-header heuristic, **not** unique people, verified clicks, or installs. Requests are not logged by this handler, and no raw request data is stored or sent on. Check that the production platform does not retain request data for `/go/*` before releasing. The Worker uses `ctx.waitUntil` for the write so D1 latency does not block the redirect. A rejected or timed-out D1 write can undercount. No cookies, session lookup, outbound fetch, or public reporting endpoint.

## Local verification

`node --test test/promo-redirect.test.js` runs the route contracts and executes the migration and counter writes in local workerd/D1 with synthetic data. `npm test` runs the full Worker suite.

## Operator readback

Use an authorized D1 read session on the **actual active Worker binding**. `promo_click_report` excludes `test` by construction. Read only these aggregate objects, not Hub user tables:

```sql
SELECT day_utc, app, source, raw_count, likely_human_count
FROM promo_click_report ORDER BY day_utc, app, source;

SELECT COALESCE(SUM(raw_count), 0) AS test_raw,
       COALESCE(SUM(likely_human_count), 0) AS test_likely_human
FROM promo_click_counts WHERE app = 'doktor' AND source = 'test';
```

Before any promotion links are published, have one operator run the check in a quiet window. Snapshot both queries, issue exactly one test-only GET without following the redirect, then repeat the **reads only** until the background write is visible (up to 30 seconds). Require test raw +1, test likely-human unchanged at 0, and normal report unchanged. Treat concurrent traffic or an ambiguous delta as inconclusive; do not retry the GET in the same window. Use HEAD to check real destinations without incrementing them. Do not use `curl -I` to prove the test increment.

```sh
curl -sS --max-time 20 -o /dev/null -D - https://hub.kolobovdjp.org/go/doktor-test
```

Require HTTP 302, the exact Doktor App Store URL, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and no `Set-Cookie`. This check is only valid **after** an approved release. The checked-in `deploy-worker.yml` is **not** the publication path for this candidate; it targets a different Worker and guards against overwriting a private runtime. Do not use it, change routes, or apply the whole migration queue. The active Worker build and actual D1 binding must be captured and reconciled by the production release owner first; then stage only the additive promo schema on the verified binding, and use the approved exact-current release procedure.
