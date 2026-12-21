// Khabar Hub API - Cloudflare Pages Function
// Needs: KV binding NEWS, Workers AI binding AI, secret ADMIN_PASSWORD
// Optional: ADMIN_EMAIL, SESSION_SECRET, CRON_KEY

const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const DEF = {
  settings: { siteName: 'Khabar Hub', siteNameUr: 'خبر ہب', order: 'newest' },
  sources: [
    { name: 'Dawn', url: 'https://www.dawn.com/feeds/home', cat: 'country', lang: 'en', count: 4 },
    { name: 'Express Tribune', url: 'https://tribune.com.pk/feed/home', cat: 'country', lang: 'en', count: 4 },
    { name: 'BBC Urdu', url: 'https://feeds.bbci.co.uk/urdu/rss.xml', cat: 'country', lang: 'ur', count: 3 },
    { name: 'BBC World', url: 'http://feeds.bbci.co.uk/news/world/rss.xml', cat: 'international', lang: 'en', count: 4 },
    { name: 'Al Jazeera', url: 'https://www.aljazeera.com/xml/rss/all.xml', cat: 'international', lang: 'en', count: 4 }
  ],
  ads: [{ title: 'Your ad here', text: 'Reach thousands of readers. Contact the admin.', link: '#', img: '' }],
  links: [
    { title: 'NADRA', url: 'https://www.nadra.gov.pk' },
    { title: 'Pakistan Met Department', url: 'https://www.pmd.gov.pk' },
    { title: 'State Bank of Pakistan', url: 'https://www.sbp.org.pk' },
    { title: 'Punjab Government', url: 'https://www.punjab.gov.pk' },
    { title: 'Pak Maweshi', url: 'https://pak-maweshi.pages.dev' }
  ]
};

let N = 0; // subrequest counter (free plan limit is 50)
let BUSY = 0; // time the current background run started (stops two timer calls overlapping)
const withT = (p, ms, label) => Promise.race([p, new Promise((_, rj) => setTimeout(() => rj(new Error((label || 'call') + ' timed out')), ms))]);
const contactOf = (cfg, env) => (cfg.settings && cfg.settings.contactEmail) || env.ADMIN_EMAIL || 'drrafiullahtajazai@gmail.com';
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
// Story order shown on the site: pinned stories first, then newest / random / mixed sources / source order
function arrange(list, cfg) {
  const mode = (cfg.settings && cfg.settings.order) || 'newest';
  const byTs = (a, b) => (b.ts || 0) - (a.ts || 0);
  const pins = list.filter(x => x.pin).sort(byTs), rest = list.filter(x => !x.pin);
  const names = (cfg.sources || []).map(s => s.name);
  const rank = s => { const k = names.indexOf(s); return k < 0 ? 999 : k; };
  let r;
  if (mode === 'random') r = shuffle(rest);
  else if (mode === 'source') r = rest.slice().sort((a, b) => rank(a.src) - rank(b.src) || byTs(a, b));
  else if (mode === 'shufsrc') { // sources in a random order on every visit, each source's stories together
    const g = {};
    for (const x of rest.slice().sort(byTs)) (g[x.src] = g[x.src] || []).push(x);
    r = shuffle(Object.keys(g)).flatMap(n => g[n]);
  } else if (mode === 'mix') {
    const g = {};
    for (const x of rest.slice().sort(byTs)) (g[x.src] = g[x.src] || []).push(x);
    const keys = Object.keys(g).sort((a, b) => rank(a) - rank(b));
    r = [];
    for (let k = 0; keys.some(n => g[n].length > k); k++) for (const n of keys) if (g[n][k]) r.push(g[n][k]);
  } else r = rest.slice().sort(byTs);
  return pins.concat(r);
}
const MAX_AGE_H = 30; // a story is removed after this many hours ON YOUR SITE (counted from when it was added)
const MAX_AGE_MS = MAX_AGE_H * 3600e3;
// Rules:
//  - your own posts (written in Admin) never expire
//  - stories of an Admin source expire MAX_AGE_H after being added, BUT the newest "count" stories of that source are always kept
//  - stories from a source you removed in Admin are deleted
//  - phone-script stories expire MAX_AGE_H after being added
const prune = (news, cfg) => {
  const lim = Date.now() - MAX_AGE_MS;
  const age = x => x.added || Date.now(); // not yet stamped = counts as new
  const want = new Map((cfg.sources || []).map(s => [s.name, Math.min(Math.max(+s.count || 3, 1), 8)]));
  const keep = new Set(), by = {};
  for (const x of news) {
    if (x.own || x.pin) { keep.add(x.id); continue; }
    if (x.ext) { if (age(x) >= lim) keep.add(x.id); continue; }
    if (!want.has(x.src)) continue;
    (by[x.src] = by[x.src] || []).push(x);
  }
  for (const [src, list] of Object.entries(by)) {
    list.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    list.forEach((x, i) => { if (age(x) >= lim || i < want.get(src)) keep.add(x.id); });
  }
  return news.filter(x => keep.has(x.id));
};
async function purge(env, news, cfg) {
  for (const x of news) if (!x.added && !x.own) x.added = Date.now(); // stamp older stories so their clock starts now
  return prune(news, cfg);
}
const MODELS = ['@cf/meta/llama-3.1-8b-instruct-fast', '@cf/google/gemma-4-26b-a4b-it', '@cf/zai-org/glm-4.7-flash', '@cf/meta/llama-3.3-70b-instruct-fp8-fast'];
let GOOD = '', DEAD = 0, LASTERR = '';
async function chat(env, messages, max) {
  if (Date.now() < DEAD) throw new Error(LASTERR);
  const list = [env.AI_MODEL, GOOD, ...MODELS].filter((m, i, a) => m && a.indexOf(m) === i);
  for (const m of list) {
    try {
      N++;
      const r = await withT(env.AI.run(m, { messages, max_tokens: max }), 15000, m);
      const t = (typeof r === 'string' ? r : r && (r.response || (r.result && r.result.response) || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || '';
      if (String(t).trim()) { GOOD = m; return String(t).trim(); }
      LASTERR = m + ': empty reply';
    } catch (e) { LASTERR = m + ': ' + String((e && e.message) || e).slice(0, 160); }
  }
  DEAD = Date.now() + 60000;
  throw new Error('No AI model worked. Last error: ' + LASTERR);
}
const enc = new TextEncoder();
async function sign(env, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(env.SESSION_SECRET || env.ADMIN_PASSWORD || 'x'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function mkToken(env) { const p = btoa(JSON.stringify({ e: Date.now() + 7 * 864e5 })); return p + '.' + await sign(env, p); }
async function okToken(env, t) {
  if (!t || !env.ADMIN_PASSWORD) return false;
  const [p, s] = t.split('.');
  if (!p || s !== await sign(env, p)) return false;
  try { return JSON.parse(atob(p)).e > Date.now(); } catch { return false; }
}

const clean = x => (x || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d)).replace(/&apos;/g, "'").replace(/&amp;/g, '&')
  .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const tag = (b, n) => { const m = b.match(new RegExp('<' + n + '[^>]*>([\\s\\S]*?)</' + n + '>')); return m ? m[1] : ''; };
const hash = s => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return (h >>> 0).toString(36); };
const extract = t => t.split(/(?<=[.!?۔])\s+/).filter(x => !/(facebook|twitter|whatsapp|messenger|linkedin|-->)/i.test(x)).slice(0, 6).join(' ').slice(0, 900);

async function summarize(env, title, text, lang) {
  if (env.AI && lang === 'en') {
    try {
      return await chat(env, [
        { role: 'system', content: 'You are a news editor. Write a clear, factual summary of the news story in 5 to 7 sentences (about 110 to 150 words): who, what, when, where, why, and the key details or numbers. Use only the text provided. Ignore menus and navigation text. Output only the summary, with no heading.' },
        { role: 'user', content: title + '\n' + text.slice(0, 4500) }
      ], 420);
    } catch (e) { }
  }
  return extract(text || title);
}
const bad = t => { const w = t.split(/\s+/); return w.length > 8 && new Set(w).size / w.length < 0.45; };
const lat = t => (t.match(/[A-Za-z]/g) || []).length, ara = t => (t.match(/[\u0600-\u06FF]/g) || []).length;
const okTr = (o, to) => o && !bad(o) && (to === 'urdu' ? lat(o) <= ara(o) * 0.3 : ara(o) <= lat(o) * 0.3);
async function tr(env, text, from, to) {
  if (!env.AI || !text) return '';
  const one = async x => {
    try {
      N++;
      const r = await withT(env.AI.run('@cf/meta/m2m100-1.2b', { text: x.slice(0, 700), source_lang: from, target_lang: to }), 12000, 'm2m100');
      const o = (r && r.translated_text) || '';
      if (okTr(o, to)) return o;
    } catch (e) { }
    try {
      const o = await chat(env, [
        { role: 'system', content: 'Translate the user text into ' + (to === 'urdu' ? 'Urdu' : 'English') + '. Output only the translation.' },
        { role: 'user', content: x.slice(0, 700) }
      ], 400);
      if (okTr(o, to)) return o;
    } catch (e) { }
    return '';
  };
  const parts = [];
  let cur = '';
  for (let sn of text.split(/(?<=[.!?۔])\s+/)) {
    while (sn.length > 650) { let c = sn.lastIndexOf(' ', 600); if (c < 200) c = 600; if (cur) { parts.push(cur); cur = ''; } parts.push(sn.slice(0, c)); sn = sn.slice(c).trim(); }
    if (cur && (cur + ' ' + sn).length > 600) { parts.push(cur); cur = sn; } else cur = cur ? cur + ' ' + sn : sn;
  }
  if (cur) parts.push(cur);
  const out = await Promise.all(parts.slice(0, 5).map(one));
  if (out.some(o => !o)) return '';
  return out.join(' ');
}
async function llm(env, system, user, max) {
  return chat(env, [{ role: 'system', content: system }, { role: 'user', content: user }], max);
}
async function articleText(link) {
  try {
    N++;
    const r = await fetch(link, { headers: { 'user-agent': 'Mozilla/5.0 NewsBot' }, signal: AbortSignal.timeout(6000) });
    const raw = await r.text();
    const img = (raw.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i) || raw.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image/i) || [])[1] || '';
    const h = raw.replace(/<(nav|header|footer|aside|script|style|noscript)[\s\S]*?<\/\1>/gi, ' ');
    const text = [...h.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map(m => clean(m[1]))
      .filter(x => x.length > 60 && /[.!?"”۔]$/.test(x) && !bad(x) && !/^(Image (source|caption)|By |Published|Share|Save)/i.test(x) && !/(facebook|twitter|whatsapp|messenger|linkedin|-->)/i.test(x)).join(' ').slice(0, 4500);
    return { text, img };
  } catch (e) { return { text: '', img: '' }; }
}

async function ingest(env, b, cfg) {
  const src = String(b.src || '').trim().slice(0, 40);
  if (!src) return { error: 'src is required' };
  const cat = b.cat === 'country' ? 'country' : 'international';
  let news = (await env.NEWS.get('news', 'json')) || [];
  const have = new Set(news.map(x => x.id));
  const out = [];
  N = 2;
  for (const it of (b.items || []).slice(0, 6)) {
    if (N > 38) break;
    const link = String(it.link || ''), title = clean(String(it.title || '')).slice(0, 300);
    if (!/^https?:\/\//.test(link) || !title) continue;
    const id = hash(link);
    if (have.has(id)) continue;
    const isUr = /[\u0600-\u06FF]/.test(title);
    const from = isUr ? 'urdu' : 'english', to = isUr ? 'english' : 'urdu';
    const body = clean(String(it.text || '')).slice(0, 4500);
    const [sum, tTitle] = await Promise.all([body.length < 120 ? Promise.resolve(body.startsWith(title.slice(0, 30)) ? '' : body) : summarize(env, title, body, isUr ? 'ur' : 'en'), tr(env, title, from, to)]);
    const other = { t: tTitle, s: await tr(env, sum, from, to) };
    const mine = { t: title, s: sum };
    let img = String(it.img || '');
    if (!/^https?:\/\//.test(img)) img = '';
    const ts = Math.min(Number(it.ts) || Date.now(), Date.now());
    out.push({ v: 5, ext: true, added: Date.now(), img, id, src, cat, link, ts, en: isUr ? other : mine, ur: isUr ? mine : other });
  }
  news = news.concat(out).sort((a, b) => b.ts - a.ts);
  let k = 0;
  news = news.filter(x => !(x.src === src && !x.own && ++k > 20)).slice(0, 400);
  news = await purge(env, news, cfg);
  await env.NEWS.put('news', JSON.stringify(news));
  return { ok: true, added: out.length };
}

async function refresh(env, cfg, i, opt = {}) {
  const s = cfg.sources[i];
  if (!s) return { error: 'No such source' };
  N = 3;
  const n = Math.min(Math.max(+s.count || 3, 1), 8);
  const UAH = () => ({ headers: { 'user-agent': 'Mozilla/5.0 NewsBot' }, signal: AbortSignal.timeout(8000) }); // each fetch gets its own 8 s limit
  const isFeed = t => /<(item|entry)[\s>]/.test(t);
  const bingPic = u => u.replace(/&amp;/g, '&').replace(/^http:\/\//, 'https://') + (/bing\.com\/th/.test(u) ? '&w=800&h=450&c=14' : '');
  let xml = '', code = 0, gerr = '', derr = '', feedUrl = '', viaG = false, viaB = false, gn = s.url.includes('news.google.com');
  try { const r = await fetch(s.url, UAH()); code = r.status; if (r.ok) xml = await r.text(); } catch (e) { code = 'network error'; }
  if (!isFeed(xml) && !gn && code === 200) { // got a web page, not a feed: look for the site's RSS feed
    const cands = [];
    for (const m of xml.matchAll(/<link[^>]+>/gi)) {
      if (!/(rss|atom)\+xml/i.test(m[0])) continue;
      const h = (m[0].match(/href=["']([^"']+)["']/i) || [])[1];
      if (h && !/comment/i.test(h)) cands.push(h);
    }
    for (const pth of ['/feed', '/feed/', '/rss', '/rss.xml', '/feed.xml', '/atom.xml']) cands.push(pth);
    let tried = 0;
    for (const c of cands) {
      if (tried >= 4) break;
      let u;
      try { u = new URL(c.replace(/&amp;/g, '&'), s.url).href; } catch (e) { continue; }
      tried++; N++;
      try { const fr = await fetch(u, UAH()); if (fr.ok) { const ft = await fr.text(); if (isFeed(ft)) { xml = ft; feedUrl = u; break; } } } catch (e) { }
    }
    if (!feedUrl) derr = 'no RSS feed found on the page';
  }
  if (!isFeed(xml) && !gn) { // blocked (403 etc.) or not a feed: fall back to Google News for this site
    let host = '';
    try { host = new URL(s.url).hostname.replace(/^www\./, ''); } catch (e) { }
    if (host) {
      try {
        N++;
        const g = await fetch('https://news.google.com/rss/search?q=site:' + host + '&hl=en-US&gl=US&ceid=US:en', UAH());
        const gt = g.ok ? await g.text() : '';
        if (isFeed(gt)) { xml = gt; gn = viaG = true; }
        else gerr = 'Google status ' + g.status + (g.ok ? ', not a feed: ' + gt.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 70) : '');
      } catch (e) { gerr = 'Google request failed: ' + String((e && e.message) || e).slice(0, 80); }
      if (!isFeed(xml)) {
        try {
          N++;
          const bg = await fetch('https://www.bing.com/news/search?q=site%3A' + host + '&format=rss', UAH());
          const bt = bg.ok ? await bg.text() : '';
          if (isFeed(bt)) { xml = bt; gn = viaB = true; }
          else gerr += '; Bing status ' + bg.status + (bg.ok ? ', no stories' : '');
        } catch (e) { gerr += '; Bing request failed'; }
      }
    }
  }
  if (!isFeed(xml)) return { error: s.name + ': feed error ' + code + ' (' + (derr ? derr + '; ' : '') + (gerr || 'no fallback tried') + ')' };
  const entries = [...xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)]
    .filter(m => { if (!gn) return true; const t = clean(tag(m[0], 'title')).replace(/\s+-\s+[^-]+$/, ''); return t.split(/\s+/).length >= 4 && !/^(Tag|Category|RSS)\b|^(new|news)\s+-\s/i.test(t); })
    .slice(0, n);
  let news = (await env.NEWS.get('news', 'json')) || [];
  const old = new Map(news.filter(x => !x.own && !x.ext && x.src === s.name).map(x => [x.id, x]));
  const out = [];
  let partial = false, fresh = 0;
  const t0 = Date.now(), budget = opt.budget || 20000; // stop starting new stories after this many ms; the next call continues
  for (const m of entries) {
    if (N > 38) { partial = true; break; }
    const b = m[0];
    let title = clean(tag(b, 'title'));
    if (gn && !viaB) title = title.replace(/\s+-\s+[^-]+$/, '');
    let link = clean(tag(b, 'link') || (b.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '');
    if (viaB) { const mm = link.match(/[?&]url=([^&]+)/); if (mm) { try { link = decodeURIComponent(mm[1]); } catch (e) { } } }
    if (!title || !link) continue;
    const id = hash(link);
    const isUr = ara(title) > lat(title);
    const from = isUr ? 'urdu' : 'english', to = isUr ? 'english' : 'urdu';
    const prev = old.get(id);
    if (prev && prev.v >= 5) {
      const o = old.get(id);
      if (!o.img && viaB) { const mi = b.match(/<News:Image>\s*([^<\s]+)/i); if (mi) o.img = bingPic(mi[1]); }
      if (!o.added) o.added = Date.now();
      out.push(o); continue;
    }
    if (fresh >= 1 && Date.now() - t0 > budget) { partial = true; break; }
    const desc = clean(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'));
    const ts = Date.parse(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated')) || Date.now();
    const art = (viaB || link.includes('news.google.com')) ? { text: '', img: '' } : await articleText(link);
    let body = art.text;
    if (body.length < 200) body = desc;
    if (gn && !viaB) body = '';
    const rssImg = (b.match(/<media:(?:thumbnail|content)[^>]+url=["']([^"']+)/) || b.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]*type=["']image/) || b.match(/<img[^>]+src=["']([^"']+)/) || b.match(/<News:Image>\s*([^<\s]+)/i) || [])[1] || '';
    let img = viaB && !art.img ? bingPic(rssImg) : (art.img || rssImg).replace(/&amp;/g, '&');
    if (!/^https?:\/\//.test(img)) img = '';
    const [sum, tTitle] = await Promise.all([body.length < 120 ? Promise.resolve(body.startsWith(title.slice(0, 30)) ? '' : body) : summarize(env, title, body, isUr ? 'ur' : 'en'), tr(env, title, from, to)]);
    const other = { t: tTitle, s: await tr(env, sum, from, to) };
    const mine = { t: title, s: sum };
    out.push({ v: 5, added: Date.now(), img, id, src: s.name, cat: s.cat, link, ts, ...(prev && prev.pin ? { pin: true } : {}), ...(prev && prev.hide ? { hide: true } : {}), en: isUr ? other : mine, ur: isUr ? mine : other });
    fresh++;
  }
  const outIds = new Set(out.map(x => x.id)); // keep this source's earlier stories on the site; they expire by the 30-hour rule
  const needStamp = news.some(x => !x.added && !x.own);
  const before = news.length;
  news = news.filter(x => !outIds.has(x.id)).concat(out).sort((a, b) => b.ts - a.ts).slice(0, 400);
  news = await purge(env, news, cfg);
  if (fresh > 0 || needStamp || news.length !== before) await env.NEWS.put('news', JSON.stringify(news)); // skip the KV write when nothing changed (free plan allows 1000 writes a day)
  return { ok: true, source: s.name + (feedUrl ? ' (feed found: ' + new URL(feedUrl).pathname + ')' : '') + (viaG ? ' (via Google News)' : viaB ? ' (via Bing News: ' + entries.length + ' in feed, ' + entries.filter(m => /<News:Image>/i.test(m[0])).length + ' with pictures)' : ''), count: fresh, partial };
}

export async function onRequest(ctx) {
  try { return await handle(ctx); } catch (e) { return J({ error: String((e && e.message) || e).slice(0, 300) }, 500); }
}
async function handle(ctx) {
  const { request, env } = ctx;
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  if (!env.NEWS) return J({ error: 'KV binding NEWS is missing. See setup steps.' }, 500);
  if (path.startsWith('img/')) {
    const { value, metadata } = await env.NEWS.getWithMetadata('img:' + path.slice(4), 'arrayBuffer');
    if (!value) return new Response('not found', { status: 404 });
    return new Response(value, { headers: { 'content-type': (metadata && metadata.ct) || 'image/jpeg', 'cache-control': 'public, max-age=86400' } });
  }
  const cfg = (await env.NEWS.get('cfg', 'json')) || DEF;
  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};

  if (path === 'config') return J({ settings: cfg.settings, contact: contactOf(cfg, env), ads: cfg.ads, links: cfg.links, reviews: (await env.NEWS.get('reviews', 'json')) || {} });

  if (path === 'news') {
    const cat = url.searchParams.get('cat') || 'latest';
    const t0k = (request.headers.get('authorization') || '').replace('Bearer ', '');
    const adm = t0k ? await okToken(env, t0k) : false;
    let list = prune((await env.NEWS.get('news', 'json')) || [], cfg);
    if (cat !== 'latest') list = list.filter(x => x.cat === cat);
    if (!adm) list = list.filter(x => !x.hide);
    return J({ items: arrange(list, cfg).slice(0, 60) });
  }

  if (path === 'login') {
    const email = (env.ADMIN_EMAIL || 'drrafiullahtajazai@gmail.com').toLowerCase();
    if (env.ADMIN_PASSWORD && String(body.email || '').trim().toLowerCase() === email && body.password === env.ADMIN_PASSWORD)
      return J({ token: await mkToken(env) });
    await new Promise(r => setTimeout(r, 800));
    return J({ error: 'Wrong email or password' }, 401);
  }

  if (path === 'cron') { // rotates through sources, one per call; answers at once and works in the background
    if (!env.CRON_KEY || url.searchParams.get('key') !== env.CRON_KEY) return J({ error: 'forbidden' }, 403);
    const work = async () => {
      if (Date.now() - BUSY < 35000) return { skipped: 'previous run still working' };
      BUSY = Date.now();
      try {
        const st = await env.NEWS.get('rot', 'json');
        let i = (st && typeof st === 'object' ? +st.next : +st) || 0;
        if (i >= cfg.sources.length) i = 0;
        let r;
        try { r = await refresh(env, cfg, i, { budget: 12000 }); } catch (e) { r = { error: String((e && e.message) || e).slice(0, 150) }; }
        const next = r.partial && !r.error ? i : i + 1; // more stories left in this source: come back to it
        await env.NEWS.put('rot', JSON.stringify({ next, ts: Date.now(), source: (cfg.sources[i] || {}).name || '', ok: !r.error, count: r.count || 0, partial: !!r.partial, error: r.error || '' }));
        return r;
      } finally { BUSY = 0; }
    };
    if (url.searchParams.get('wait') === '1') return J(await work()); // for testing: waits and shows the result
    ctx.waitUntil(work().catch(() => { }));
    return J({ ok: true, started: true });
  }

  if (path === 'ingest') {
    if (!env.INGEST_KEY || request.headers.get('x-key') !== env.INGEST_KEY) return J({ error: 'forbidden' }, 403);
    return J(await ingest(env, body, cfg));
  }

  if (!path.startsWith('admin/')) return J({ error: 'Not found' }, 404);
  const tok = (request.headers.get('authorization') || '').replace('Bearer ', '');
  if (!await okToken(env, tok)) return J({ error: 'Login required' }, 401);

  if (path === 'admin/cfg') { const cr = await env.NEWS.get('rot', 'json'); return J({ ...cfg, contact: contactOf(cfg, env), cron: cr && typeof cr === 'object' ? cr : null }); }
  if (path === 'admin/save') {
    const c = {
      settings: { siteName: String(body.settings?.siteName || 'Khabar Hub'), siteNameUr: String(body.settings?.siteNameUr || 'خبر ہب'), order: ['newest', 'random', 'shufsrc', 'mix', 'source'].includes(body.settings?.order) ? body.settings.order : 'newest', contactEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.settings?.contactEmail || '').trim()) ? String(body.settings.contactEmail).trim().slice(0, 120) : '' },
      sources: (body.sources || []).filter(x => x.name && x.url).map(x => ({ name: x.name, url: x.url, cat: x.cat === 'international' ? 'international' : 'country', lang: x.lang === 'ur' ? 'ur' : 'en', count: Math.min(Math.max(+x.count || 3, 1), 8) })),
      ads: (body.ads || []).filter(x => x.title || x.img),
      links: (body.links || []).filter(x => x.title && x.url)
    };
    await env.NEWS.put('cfg', JSON.stringify(c));
    const all = (await env.NEWS.get('news', 'json')) || [];
    const kept = await purge(env, all, c);
    if (kept.length !== all.length) await env.NEWS.put('news', JSON.stringify(kept));
    const rev = (await env.NEWS.get('reviews', 'json')) || {};
    const names = new Set(c.sources.map(x => x.name));
    let rc = false;
    for (const k of Object.keys(rev)) if (!names.has(k)) { delete rev[k]; rc = true; }
    if (rc) await env.NEWS.put('reviews', JSON.stringify(rev));
    return J({ ok: true, saved: c.sources.length, removed: all.length - kept.length });
  }
  if (path === 'admin/refresh') {
    try { return J(await refresh(env, cfg, +body.i, { budget: 15000 })); } catch (e) { return J({ error: String(e.message || e) }, 500); }
  }
  if (path === 'admin/post') {
    const title = String(body.title || '').trim().slice(0, 300), text = String(body.text || '').trim().slice(0, 1500);
    if (!title) return J({ error: 'Title is required' }, 400);
    const isUr = /[\u0600-\u06FF]/.test(title);
    const from = isUr ? 'urdu' : 'english', to = isUr ? 'english' : 'urdu';
    N = 0;
    const other = { t: await tr(env, title, from, to), s: text ? await tr(env, text, from, to) : '' };
    const mine = { t: title, s: text };
    const id = 'o' + Date.now().toString(36);
    let img = '';
    const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(body.imgData || '');
    if (m) {
      const bin = atob(m[2]);
      if (bin.length > 1.5e6) return J({ error: 'Image too large' }, 400);
      await env.NEWS.put('img:' + id, Uint8Array.from(bin, c => c.charCodeAt(0)), { metadata: { ct: m[1] } });
      img = '/api/img/' + id;
    } else if (/^https?:\/\//.test(body.imgUrl || '')) img = body.imgUrl;
    const link = /^https?:\/\//.test(body.link || '') ? body.link : '';
    const item = { v: 5, own: true, img, id, src: String(body.src || 'Editor').slice(0, 40), cat: body.cat === 'international' ? 'international' : 'country', link, ts: Date.now(), en: isUr ? other : mine, ur: isUr ? mine : other };
    const news = [item, ...((await env.NEWS.get('news', 'json')) || [])].slice(0, 400);
    await env.NEWS.put('news', JSON.stringify(news));
    return J({ ok: true, translated: !!other.t });
  }
  if (path === 'admin/critique') {
    if (!env.AI) return J({ error: 'Workers AI binding (AI) is missing' }, 500);
    const news = (await env.NEWS.get('news', 'json')) || [];
    const it = news.find(x => x.id === body.id);
    if (!it) return J({ error: 'Story not found' }, 404);
    N = 0;
    let text = it.link ? (await articleText(it.link)).text : '';
    if (text.length < 200) text = ((it.en.t || it.ur.t) + '. ' + (it.en.s || it.ur.s)).trim();
    const en = await llm(env, 'You are a careful media critic. Using ONLY the news text provided, write a short critical analysis in plain English (max 90 words): which claims are unsupported or lack named sources, what context or opposing viewpoints are missing, and any one-sided wording. Do not invent facts, names, numbers or events. If the text is too short to judge, say so honestly.', (it.en.t || it.ur.t) + '\n' + text.slice(0, 2500), 260);
    if (!en) return J({ error: 'AI returned nothing, try again' }, 500);
    it.crit = { en, ur: await tr(env, en, 'english', 'urdu'), ts: Date.now() };
    await env.NEWS.put('news', JSON.stringify(news));
    return J({ ok: true, crit: it.crit });
  }
  if (path === 'admin/review') {
    if (!env.AI) return J({ error: 'Workers AI binding (AI) is missing' }, 500);
    const news = (await env.NEWS.get('news', 'json')) || [];
    const mine = news.filter(x => !x.own && x.src === body.src).slice(0, 8);
    if (mine.length < 3) return J({ error: 'Fetch at least 3 stories from this source first' }, 400);
    N = 0;
    const en = await llm(env, 'You are a careful media critic. Below are headlines and summaries from one news outlet. In at most 90 words describe which topics it emphasizes, the tone or wording it uses, and what perspectives appear to be missing. Base it ONLY on the text. This is a small sample, so avoid sweeping claims about the outlet. Do not invent facts.', mine.map(x => '- ' + (x.en.t || x.ur.t) + ': ' + (x.en.s || x.ur.s)).join('\n').slice(0, 3500), 260);
    if (!en) return J({ error: 'AI returned nothing, try again' }, 500);
    const rev = (await env.NEWS.get('reviews', 'json')) || {};
    rev[body.src] = { en, ur: await tr(env, en, 'english', 'urdu'), n: mine.length, ts: Date.now() };
    await env.NEWS.put('reviews', JSON.stringify(rev));
    return J({ ok: true });
  }
  if (path === 'admin/flag') { // pin to top / hide from the site
    const all = (await env.NEWS.get('news', 'json')) || [];
    const it = all.find(x => x.id === body.id);
    if (!it) return J({ error: 'Story not found' }, 404);
    for (const f of ['pin', 'hide']) if (typeof body[f] === 'boolean') { if (body[f]) it[f] = true; else delete it[f]; }
    await env.NEWS.put('news', JSON.stringify(all));
    return J({ ok: true });
  }
  if (path === 'admin/delete') {
    const all = (await env.NEWS.get('news', 'json')) || [];
    const it = all.find(x => x.id === body.id);
    if (it && it.img && it.img.startsWith('/api/img/')) await env.NEWS.delete('img:' + body.id);
    await env.NEWS.put('news', JSON.stringify(all.filter(x => x.id !== body.id)));
    return J({ ok: true });
  }
  return J({ error: 'Not found' }, 404);
}
