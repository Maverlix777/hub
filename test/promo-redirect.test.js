import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import worker from '../src/worker.js';

const origin = 'https://hub.kolobovdjp.org';
const root = fileURLToPath(new URL('..', import.meta.url));
const stores = new Map([
  ['doktor', 'https://apps.apple.com/us/app/doktor-car-check/id6826712613'],
  ['mera', 'https://apps.apple.com/us/app/mera-ar-ruler-level/id6832837194'],
  ['detailscan', 'https://apps.apple.com/us/app/detail-scan-3d-part-scanner/id6832514572'],
  ['cozyblocks', 'https://play.google.com/store/apps/details?id=com.kolobovdjp.cozyblocks'],
]);
const channels = [
  'UCTKwUwXFQQcGc3dQJwAGfvg', 'UCJWVeploYUvilUpjeeOr4wA', 'UCL3rsbgrvEkvoNghNpSDQkA',
  'UCyvb2Wqx768BaGW1WspOjgg', 'UC4HeazwrgAbOPqVbWdWdFgg', 'UCSX9D4cwDHcnYcQVMpxz3yg',
  'UCGBxLQWdc_7fN48W0gQnguA', 'UCpL2Cu1MWxX7KG9W03EgPpQ', 'UC2E9uPkPUu_bWz2vWkKC8eQ',
  'UCj9chuSTZ_zvCSVqJtdHXDg', 'UChcAqTMXL9ckByQwBQGoApQ',
];
const browser = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
const day = '2026-11-30';
const fakeEnv = {
  get HUB_DB() { assert.fail('unexpected D1 access'); },
  get ASSETS() { assert.fail('unexpected asset access'); },
};

async function assertRedirect(response, target) {
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), target);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('cdn-cache-control'), 'no-store');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.has('set-cookie'), false);
  assert.equal(await response.text(), '');
}

function head(path, base = origin, env = fakeEnv) {
  return worker.fetch(new Request(base + path, { method: 'HEAD', redirect: 'manual' }), env);
}

test('HEAD resolves all four stores for site and all 11 case-sensitive YouTube IDs, without touching D1', async () => {
  for (const [app, target] of stores) {
    for (const source of ['site', ...channels.map(id => `yt-${id}`)]) {
      await assertRedirect(await head(`/go/${app}-${source}?url=https://example.invalid/&id=ignored`), target);
    }
  }
  await assertRedirect(await head('/go/doktor-test'), stores.get('doktor'));
});

test('unsupported paths and methods do not redirect, touch D1 or fall through to Hub auth', async () => {
  for (const path of [
    '/go', '/go/', '/go/doktor', '/go/vpn-site', '/go/cozyblocks-test', '/go/doktor-site/',
    '/go/Doktor-site', '/go/doktor-SITE', '/go/doktor-%73ite', '/go/doktor-site%2f',
    '/go/doktor-https://example.invalid', '/go/doktor-yt-@FactCheck60', '/go/doktor-site/extra',
    `/go/doktor-yt-${channels[0].toLowerCase()}`, '/go/doktor-yt-UCaaaaaaaaaaaaaaaaaaaaaa',
  ]) {
    const response = await head(path);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.has('location'), false);
  }
  for (const method of ['POST', 'OPTIONS', 'PUT']) {
    const response = await worker.fetch(new Request(`${origin}/go/doktor-site`, { method }), fakeEnv);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'GET, HEAD');
    assert.equal(response.headers.has('location'), false);
  }
});

test('noncanonical hosts and unrelated Hub paths keep existing behavior', async () => {
  const env = { HUB_DB: {}, RP_ID: 'kolobovdjp.org', ASSETS: {
    fetch: () => new Response('doktor', { status: 200 }),
  } };
  assert.notEqual((await head('/go/doktor-site', 'https://kolobovdjp.org', env)).headers.get('location'), stores.get('doktor'));
  assert.equal((await head('/go/doktor-site', 'https://example.invalid')).status, 404);
  assert.equal((await head('/hub/')).status, 500, 'Hub still uses the existing binding gate');
  assert.equal((await head('/', origin, env)).headers.get('location'), `${origin}/hub/`);
  assert.equal((await head('/doktor/', origin, env)).status, 200);
});

test('a missing binding or failed D1 write does not break a store redirect or reveal its error', async () => {
  let attempted = 0;
  const failing = { HUB_DB: { prepare: () => ({ bind: () => ({ run: async () => {
    attempted++;
    throw new Error('internal diagnostic');
  } }) }) } };
  for (const env of [{}, failing]) {
    const response = await worker.fetch(new Request(`${origin}/go/doktor-test`), env);
    await assertRedirect(response, stores.get('doktor'));
  }
  assert.equal(attempted, 1);
});

test('Worker context keeps the write alive without blocking the 302 on D1', async () => {
  const pending = Promise.withResolvers();
  const registered = [];
  const env = { HUB_DB: { prepare: () => ({ bind: () => ({ run: () => pending.promise }) }) } };
  let deadline;
  try {
    const result = await Promise.race([
      worker.fetch(new Request(`${origin}/go/doktor-test`), env, { waitUntil: p => registered.push(p) }),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('redirect blocked on D1')), 500); }),
    ]);
    await assertRedirect(result, stores.get('doktor'));
    assert.equal(registered.length, 1);
  } finally {
    clearTimeout(deadline);
    pending.resolve();
    await Promise.all(registered);
  }
});

test('workerd + local D1: atomic aggregate writes, UTC bucket and isolated test readback', async () => {
  const bundle = await build({
    stdin: { contents: `import {promoRedirect} from './src/promo-redirect.js';
      export default {async fetch(req, env, ctx) {
        const pending = [];
        const response = await promoRedirect(req, env, {waitUntil(p) { ctx.waitUntil(p); pending.push(p); }},
          Date.parse('2026-11-30T00:00:00Z'));
        // Join the recorded background write in this fixture for deterministic readback.
        await Promise.all(pending);
        return response;
      }};`,
    resolveDir: root },
    bundle: true, write: false, format: 'esm', platform: 'neutral',
  });
  const persist = await mkdtemp(join(tmpdir(), 'hub-promo-d1-'));
  const start = () => new Miniflare({ cf: false, logRequests: false, enableDevRegistry: false,
    resourcePersistencePath: persist, workers: [{ config: {
      name: 'promo-redirect', compatibilityDate: '2026-10-17', env: { HUB_DB: { type: 'd1', id: 'promo-redirect-test' } },
      manifest: { mainModule: 'promo.js', modulesRoot: root,
        modules: { 'promo.js': { type: 'esm', contents: bundle.outputFiles[0].text } } },
    } }] });
  let mf;
  try {
    mf = start();
    let db = await mf.getD1Database('HUB_DB');
    const migration = await readFile(new URL('../migrations/0007_promo_clicks.sql', import.meta.url), 'utf8');
    await db.batch(migration.split(';').map(sql => sql.trim()).filter(Boolean).map(sql => db.prepare(sql)));
    const read = async table => (await db.prepare(`SELECT * FROM ${table} ORDER BY day_utc, app, source`).all()).results;
    const get = (slug, headers, method = 'GET') => mf.dispatchFetch(`${origin}/go/${slug}`, { headers, method, redirect: 'manual' });
    await assertRedirect(await get('doktor-site?source=test', { 'user-agent': browser, referer: 'https://example.invalid/pii', cookie: 'never-stored=1' }), stores.get('doktor'));
    for (const headers of [{ 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' },
      { 'user-agent': 'facebookexternalhit/1.1' }, { 'user-agent': browser, 'sec-purpose': 'prefetch;prerender' },
      { 'user-agent': 'curl/8.4.0' }, {}]) await assertRedirect(await get('doktor-site', headers), stores.get('doktor'));
    const yt = `yt-${channels[7]}`;
    const burst = await Promise.all(Array.from({ length: 12 }, () => get(`cozyblocks-${yt}`, { 'user-agent': browser })));
    await Promise.all(burst.map(response => assertRedirect(response, stores.get('cozyblocks'))));
    const before = await read('promo_click_report');
    assert.deepEqual(before, [
      { day_utc: day, app: 'cozyblocks', source: yt, raw_count: 12, likely_human_count: 12 },
      { day_utc: day, app: 'doktor', source: 'site', raw_count: 6, likely_human_count: 1 },
    ]);
    await assertRedirect(await get('doktor-site', { 'user-agent': browser }, 'HEAD'), stores.get('doktor'));
    await assertRedirect(await get('doktor-test', { 'user-agent': browser }), stores.get('doktor'));
    const all = await read('promo_click_counts');
    assert.deepEqual(all, [...before, { day_utc: day, app: 'doktor', source: 'test', raw_count: 1, likely_human_count: 0 }]);
    assert.deepEqual(await read('promo_click_report'), before, 'test GET and real-source HEAD leave normal report unchanged');
    await mf.dispose();
    mf = undefined;
    mf = start();
    db = await mf.getD1Database('HUB_DB');
    assert.deepEqual(await read('promo_click_counts'), all, 'aggregate rows survive runtime restart');
    assert.deepEqual(await read('promo_click_report'), before);
  } finally {
    try { await mf?.dispose(); } finally { await rm(persist, { recursive: true, force: true }); }
  }
});
