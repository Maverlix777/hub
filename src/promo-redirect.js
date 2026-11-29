const ORIGIN = 'https://hub.kolobovdjp.org';
const stores = new Map([
  ['doktor', 'https://apps.apple.com/us/app/doktor-car-check/id6826712613'],
  ['mera', 'https://apps.apple.com/us/app/mera-ar-ruler-level/id6832837194'],
  ['detailscan', 'https://apps.apple.com/us/app/detail-scan-3d-part-scanner/id6832514572'],
  ['cozyblocks', 'https://play.google.com/store/apps/details?id=com.kolobovdjp.cozyblocks'],
]);
const youtubeIds = new Set([
  'UCTKwUwXFQQcGc3dQJwAGfvg', // Нарезка Дня
  'UCJWVeploYUvilUpjeeOr4wA', // meowcat322
  'UCL3rsbgrvEkvoNghNpSDQkA', // Laugh Cuts (hi-IN)
  'UCyvb2Wqx768BaGW1WspOjgg', // Laugh Cuts (zh-TW)
  'UC4HeazwrgAbOPqVbWdWdFgg', // Laugh Cuts (es-MX)
  'UCSX9D4cwDHcnYcQVMpxz3yg', // Fact Check 60
  'UCGBxLQWdc_7fN48W0gQnguA', // Факт за минуту
  'UCpL2Cu1MWxX7KG9W03EgPpQ', // तथ्य एक मिनट
  'UC2E9uPkPUu_bWz2vWkKC8eQ', // 一分鐘冷知識
  'UCj9chuSTZ_zvCSVqJtdHXDg', // Dato en un Minuto
  'UChcAqTMXL9ckByQwBQGoApQ', // Gaming Secrets Daily
]);
const pathPattern = /^\/go\/(doktor|mera|detailscan|cozyblocks)-(site|test|yt-(UC[A-Za-z0-9_-]{22}))$/;
const responseHeaders = {
  'cache-control': 'no-store',
  'cdn-cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex, nofollow',
};
const increment = `INSERT INTO promo_click_counts (day_utc, app, source, raw_count, likely_human_count)
VALUES (?, ?, ?, 1, ?)
ON CONFLICT (day_utc, app, source) DO UPDATE SET
  raw_count = promo_click_counts.raw_count + 1,
  likely_human_count = promo_click_counts.likely_human_count + excluded.likely_human_count`;

function likelyHuman(headers) {
  const ua = headers.get('user-agent') || '';
  return /^Mozilla\/5\.0\s/i.test(ua)
    && /(?:Chrome|CriOS|Firefox|FxiOS|Safari|Edg|EdgA|EdgiOS)\//i.test(ua)
    && !/(?:bot|spider|crawler|preview|headless|facebookexternalhit|facebookcatalog)/i.test(ua)
    && !['sec-purpose', 'purpose', 'x-purpose'].some(name => /prefetch|prerender|preview/i.test(headers.get(name) || ''));
}

async function recordClick(db, day, app, source, human) {
  try {
    await db.prepare(increment).bind(day, app, source, human).run();
  } catch {
    // Preserve the link during a D1 failure; never log request fields or D1 errors.
  }
}

// Return null outside the reserved namespace so a private entry can delegate unchanged.
export async function promoRedirect(request, env, ctx, now = Date.now()) {
  const { origin, pathname } = new URL(request.url);
  if (origin !== ORIGIN || (pathname !== '/go' && !pathname.startsWith('/go/'))) return null;
  const match = pathPattern.exec(pathname);
  if (!match || (match[2] === 'test' && match[1] !== 'doktor') || (match[3] && !youtubeIds.has(match[3]))) {
    return new Response(null, { status: 404, headers: responseHeaders });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { ...responseHeaders, allow: 'GET, HEAD' } });
  }
  const [, app, source] = match;
  if (request.method === 'GET') {
    const day = new Date(now).toISOString().slice(0, 10);
    const write = recordClick(env.HUB_DB, day, app, source, Number(source !== 'test' && likelyHuman(request.headers)));
    if (ctx?.waitUntil) ctx.waitUntil(write);
    else await write;
  }
  return new Response(null, { status: 302, headers: { ...responseHeaders, location: stores.get(app) } });
}
