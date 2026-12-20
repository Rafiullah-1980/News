// Khabar Hub API - Cloudflare Pages Function
// Needs: KV binding NEWS, Workers AI binding AI, secret ADMIN_PASSWORD
// Optional: ADMIN_EMAIL, SESSION_SECRET, CRON_KEY

const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const DEF = {
  settings: { siteName: 'Khabar Hub', siteNameUr: 'خبر ہب' },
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
const extract = t => t.split(/(?<=[.!?۔])\s+/).slice(0, 2).join(' ').slice(0, 350);

async function summarize(env, title, text, lang) {
  if (env.AI && lang === 'en') {
    try {
      const r = await env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
        messages: [
          { role: 'system', content: 'You are a news editor. Summarize the news story in at most 2 clear, factual sentences (max 45 words). Ignore menus and navigation text. Output only the summary.' },
          { role: 'user', content: title + '\n' + text.slice(0, 2500) }
        ], max_tokens: 140
      });
      if (r && r.response) return r.response.trim();
    } catch (e) { }
  }
  return extract(text || title);
}
const bad = t => { const w = t.split(/\s+/); return w.length > 8 && new Set(w).size / w.length < 0.45; };
async function tr(env, text, from, to) {
  if (!env.AI || !text) return '';
  const one = async x => {
    try {
      const r = await env.AI.run('@cf/meta/m2m100-1.2b', { text: x.slice(0, 500), source_lang: from, target_lang: to });
      const o = (r && r.translated_text) || '';
      return o && !bad(o) ? o : '';
    } catch (e) { return ''; }
  };
  let parts = text.split(/(?<=[.!?۔])\s+/);
  if (parts.length > 2) parts = [parts[0], parts.slice(1).join(' ')];
  const out = [];
  for (const p of parts) { const o = await one(p); if (!o) return ''; out.push(o); }
  return out.join(' ');
}
async function articleText(link) {
  try {
    const r = await fetch(link, { headers: { 'user-agent': 'Mozilla/5.0 NewsBot' }, signal: AbortSignal.timeout(6000) });
    const raw = await r.text();
    const img = (raw.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)/i) || raw.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image/i) || [])[1] || '';
    const h = raw.replace(/<(nav|header|footer|aside|script|style|noscript)[\s\S]*?<\/\1>/gi, ' ');
    const text = [...h.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map(m => clean(m[1]))
      .filter(x => x.length > 60 && /[.!?"”۔]$/.test(x) && !bad(x) && !/^(Image (source|caption)|By |Published|Share|Save)/i.test(x)).join(' ').slice(0, 2500);
    return { text, img };
  } catch (e) { return { text: '', img: '' }; }
}

async function refresh(env, cfg, i) {
  const s = cfg.sources[i];
  if (!s) return { error: 'No such source' };
  const n = Math.min(Math.max(+s.count || 3, 1), 8);
  const r = await fetch(s.url, { headers: { 'user-agent': 'Mozilla/5.0 NewsBot' } });
  if (!r.ok) return { error: s.name + ': feed error ' + r.status };
  const xml = await r.text();
  const entries = [...xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/g)].slice(0, n);
  let news = (await env.NEWS.get('news', 'json')) || [];
  const old = new Map(news.filter(x => x.src === s.name).map(x => [x.id, x]));
  const out = [];
  for (const m of entries) {
    const b = m[0];
    const title = clean(tag(b, 'title'));
    const link = clean(tag(b, 'link') || (b.match(/<link[^>]*href="([^"]+)"/) || [])[1] || '');
    if (!title || !link) continue;
    const id = hash(link);
    const isUr = /[\u0600-\u06FF]/.test(title);
    const from = isUr ? 'urdu' : 'english', to = isUr ? 'english' : 'urdu';
    if (old.has(id) && old.get(id).v === 4) { out.push(old.get(id)); continue; }
    const desc = clean(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'));
    const ts = Date.parse(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated')) || Date.now();
    const art = await articleText(link);
    let body = art.text;
    if (body.length < 200) body = desc;
    const rssImg = (b.match(/<media:(?:thumbnail|content)[^>]+url=["']([^"']+)/) || b.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]*type=["']image/) || b.match(/<img[^>]+src=["']([^"']+)/) || [])[1] || '';
    let img = (art.img || rssImg).replace(/&amp;/g, '&');
    if (!/^https?:\/\//.test(img)) img = '';
    const sum = await summarize(env, title, body, isUr ? 'ur' : 'en');
    const other = { t: await tr(env, title, from, to), s: await tr(env, sum, from, to) };
    const mine = { t: title, s: sum };
    out.push({ v: 4, img, id, src: s.name, cat: s.cat, link, ts, en: isUr ? other : mine, ur: isUr ? mine : other });
  }
  news = news.filter(x => x.src !== s.name).concat(out).sort((a, b) => b.ts - a.ts).slice(0, 400);
  await env.NEWS.put('news', JSON.stringify(news));
  return { ok: true, source: s.name, count: out.length };
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, '').replace(/\/$/, '');
  if (!env.NEWS) return J({ error: 'KV binding NEWS is missing. See setup steps.' }, 500);
  const cfg = (await env.NEWS.get('cfg', 'json')) || DEF;
  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};

  if (path === 'config') return J({ settings: cfg.settings, ads: cfg.ads, links: cfg.links });

  if (path === 'news') {
    const cat = url.searchParams.get('cat') || 'latest';
    let list = (await env.NEWS.get('news', 'json')) || [];
    if (cat !== 'latest') list = list.filter(x => x.cat === cat);
    return J({ items: list.slice(0, 60) });
  }

  if (path === 'login') {
    const email = (env.ADMIN_EMAIL || 'drrafiullahtajazai@gmail.com').toLowerCase();
    if (env.ADMIN_PASSWORD && String(body.email || '').trim().toLowerCase() === email && body.password === env.ADMIN_PASSWORD)
      return J({ token: await mkToken(env) });
    await new Promise(r => setTimeout(r, 800));
    return J({ error: 'Wrong email or password' }, 401);
  }

  if (path === 'cron') { // rotates through sources, one per call
    if (!env.CRON_KEY || url.searchParams.get('key') !== env.CRON_KEY) return J({ error: 'forbidden' }, 403);
    let i = +(await env.NEWS.get('rot')) || 0;
    if (i >= cfg.sources.length) i = 0;
    await env.NEWS.put('rot', String(i + 1));
    return J(await refresh(env, cfg, i));
  }

  if (!path.startsWith('admin/')) return J({ error: 'Not found' }, 404);
  const tok = (request.headers.get('authorization') || '').replace('Bearer ', '');
  if (!await okToken(env, tok)) return J({ error: 'Login required' }, 401);

  if (path === 'admin/cfg') return J(cfg);
  if (path === 'admin/save') {
    const c = {
      settings: { siteName: String(body.settings?.siteName || 'Khabar Hub'), siteNameUr: String(body.settings?.siteNameUr || 'خبر ہب') },
      sources: (body.sources || []).filter(x => x.name && x.url).map(x => ({ name: x.name, url: x.url, cat: x.cat === 'international' ? 'international' : 'country', lang: x.lang === 'ur' ? 'ur' : 'en', count: Math.min(Math.max(+x.count || 3, 1), 8) })),
      ads: (body.ads || []).filter(x => x.title || x.img),
      links: (body.links || []).filter(x => x.title && x.url)
    };
    await env.NEWS.put('cfg', JSON.stringify(c));
    return J({ ok: true });
  }
  if (path === 'admin/refresh') {
    try { return J(await refresh(env, cfg, +body.i)); } catch (e) { return J({ error: String(e.message || e) }, 500); }
  }
  if (path === 'admin/delete') {
    const news = ((await env.NEWS.get('news', 'json')) || []).filter(x => x.id !== body.id);
    await env.NEWS.put('news', JSON.stringify(news));
    return J({ ok: true });
  }
  return J({ error: 'Not found' }, 404);
}
