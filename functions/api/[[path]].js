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

// Phone bot settings (edited in Admin)
const BOTDEF = { on: 'yes', national: 3, international: 3, maxAge: 12, approval: 'no', topics: '', places: '', include: '', blockWords: '', trusted: '', blocked: '', telegram: '' };
function cleanBot(b) {
  const o = { ...BOTDEF, ...(b || {}) };
  const num = (v, d, lo, hi) => Number.isFinite(+v) && v !== '' ? Math.min(Math.max(Math.round(+v), lo), hi) : d;
  const r = { on: o.on === 'no' ? 'no' : 'yes', approval: o.approval === 'yes' ? 'yes' : 'no', national: num(o.national, 3, 0, 6), international: num(o.international, 3, 0, 6), maxAge: num(o.maxAge, 12, 1, 30) };
  for (const k of ['topics', 'places', 'include', 'blockWords', 'trusted', 'blocked', 'telegram']) r[k] = String(o[k] || '').slice(0, 600);
  return r;
}
// tell IndexNow search engines (Bing and others) about a new page; the key file is in /public
const INDEXNOW_KEY = '22953f509f2b5ed2d16d67493acdf458';
// optional Telegram sharing: works only when both secrets are set in Cloudflare
async function announce(env, origin, id, title) {
  const page = origin + '/s/' + id;
  const jobs = [page, page + '?l=ur'].map(u => fetch('https://api.indexnow.org/indexnow?url=' + encodeURIComponent(u) + '&key=' + INDEXNOW_KEY, { signal: AbortSignal.timeout(8000) }));
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT) jobs.push(fetch('https://api.telegram.org/bot' + env.TELEGRAM_BOT_TOKEN + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT, text: title + '\n' + page }), signal: AbortSignal.timeout(8000) }));
  await Promise.allSettled(jobs);
}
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
// list size limit: your own and pinned stories are never dropped; only bot stories make room
const cap = list => { let room = 400 - list.filter(x => x.own || x.pin).length; return list.filter(x => x.own || x.pin || room-- > 0); };
// Your own posts live in their own key ('mine'), written only by your Admin actions, so a slow bot run can never overwrite them
// bot stories go to Country or International by subject: the headline decides first, then the opening lines
const PAK = /\b(pakistan\w*|islamabad|rawalpindi|lahore|karachi|peshawar|quetta|punjab|sindh|balochistan|khyber|kp|gilgit|muzaffarabad|multan|faisalabad|hyderabad sindh|sukkur|gwadar|swat|mardan|sialkot|gujranwala|pti|pml-n|ppp|nadra|fbr|wapda)\b|پاکستان|اسلام آباد|راولپنڈی|لاہور|کراچی|پشاور|کوئٹہ|پنجاب|سندھ|بلوچستان|خیبر|گلگت|مظفرآباد|ملتان|فیصل آباد|گوادر|سوات|مردان/i;
const WORLD = /\b(india\w*|china|chinese|afghan\w*|iran\w*|israel\w*|gaza|palestin\w*|russia\w*|ukrain\w*|america\w*|washington|trump|britain|british|london|europe\w*|german\w*|france|french|turk\w*|saudi|uae|dubai|qatar|syria\w*|lebanon|iraq\w*|yemen|egypt|japan\w*|korea\w*|bangladesh\w*|cuba\w*|africa\w*|nigeria|mozambique|united nations|nato|vatican)\b|بھارت|انڈیا|چین|افغان|ایران|اسرائیل|غزہ|فلسطین|روس|یوکرین|امریک|ٹرمپ|برطانیہ|لندن|یورپ|جرمن|فرانس|ترکی|سعودی|قطر|شام میں|لبنان|عراق|یمن|مصر|جاپان|کوریا|بنگلہ دیش/i;
export function section(x) {
  const both = f => ((x.en && x.en[f]) || '') + ' ' + ((x.ur && x.ur[f]) || '');
  for (const t of [both('t'), both('s').slice(0, 500)]) {
    if (PAK.test(t)) return 'country';
    if (WORLD.test(t) || /\b(US|UK|EU|UN)\b/.test(t)) return 'international';
  }
  return x.cat; // no clue: keep the source's section
}
export async function getNews(env) {
  const all = (await env.NEWS.get('news', 'json')) || [], mine = await env.NEWS.get('mine', 'json');
  // approval was switched off: release bot stories that were held before that
  for (const x of all) if (x.hide && x.added < Date.UTC(2027, 0, 3) && / e-paper$| \(unverified\)$/.test(x.src)) delete x.hide;
  for (const x of all) if (!x.own) x.cat = section(x); // your own posts keep the section you chose
  return mine ? mine.concat(all.filter(x => !x.own)).sort((a, b) => b.ts - a.ts) : all;
}
async function saveNews(env, list) { // admin actions
  await env.NEWS.put('mine', JSON.stringify(list.filter(x => x.own)));
  await env.NEWS.put('news', JSON.stringify(list.filter(x => !x.own)));
}
// Archive: every bot story is also kept, one KV key per day; 'arcidx' maps story id -> day
async function archive(env, list) {
  const idx = (await env.NEWS.get('arcidx', 'json')) || {}, fresh = list.filter(x => !x.own && !x.hide && !idx[x.id]);
  if (!fresh.length) return;
  const day = new Date().toISOString().slice(0, 10), old = (await env.NEWS.get('arc:' + day, 'json')) || [];
  fresh.forEach(x => idx[x.id] = day);
  await env.NEWS.put('arc:' + day, JSON.stringify(old.concat(fresh)));
  await env.NEWS.put('arcidx', JSON.stringify(idx));
}
async function unarchive(env, id) {
  const idx = (await env.NEWS.get('arcidx', 'json')) || {}, day = idx[id];
  if (!day) return;
  delete idx[id];
  await env.NEWS.put('arc:' + day, JSON.stringify(((await env.NEWS.get('arc:' + day, 'json')) || []).filter(x => x.id !== id)));
  await env.NEWS.put('arcidx', JSON.stringify(idx));
}
export async function archived(env, id) {
  const day = ((await env.NEWS.get('arcidx', 'json')) || {})[id];
  return day ? ((await env.NEWS.get('arc:' + day, 'json')) || []).find(x => x.id === id) : undefined;
}
async function keepNews(env, list) { // bot and clean-up writes
  try { await archive(env, list); } catch (e) { } // never block the news list
  if ((await env.NEWS.get('mine', 'json')) === null) await env.NEWS.put('mine', JSON.stringify(list.filter(x => x.own)));
  await env.NEWS.put('news', JSON.stringify(list.filter(x => !x.own)));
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
const extract = t => t.split(/(?<=[.!?۔])\s+/).filter(x => !/(facebook|twitter|whatsapp|messenger|linkedin|-->)/i.test(x)).slice(0, 12).join(' ').slice(0, 2000);

async function summarize(env, title, text, lang) {
  if (env.AI && lang === 'en') {
    try {
      return await chat(env, [
        { role: 'system', content: 'You are a news editor. Write a clear, factual account of the news story in 10 to 14 sentences (about 220 to 300 words, or less if the source is short, never padded): who, what, when, where, why, background, reactions and the key details and numbers. Use only the text provided. Ignore menus and navigation text. Output only the summary, with no heading.' },
        { role: 'user', content: title + '\n' + text.slice(0, 4500) }
      ], 900);
    } catch (e) { }
  }
  return extract(text || title);
}
const bad = t => { const w = t.split(/\s+/); return w.length > 8 && new Set(w).size / w.length < 0.45; };
const lat = t => (t.match(/[A-Za-z]/g) || []).length, ara = t => (t.match(/[\u0600-\u06FF]/g) || []).length;
const okTr = (o, to) => o && !bad(o) && (to === 'urdu' ? lat(o) <= ara(o) * 0.3 : ara(o) <= lat(o) * 0.3);
async function gem(env, model, system, user) { // Gemini text call, used when Workers AI fails
  N++;
  const r = await withT(fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: user }] }] }) }), 20000, model);
  const j = await r.json();
  if (!r.ok) throw new Error(r.status + ' ' + (j.error?.message || ''));
  return (j.candidates?.[0]?.content?.parts || []).filter(x => !x.thought).map(x => x.text || '').join('').trim();
}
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
    if (env.GEMINI_API_KEY) try {
      const o = await gem(env, 'gemini-3.5-flash-lite', 'Translate the user text into ' + (to === 'urdu' ? 'Urdu' : 'English') + '. Output only the translation.', x.slice(0, 700));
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
    const meta = (raw.match(/<meta\b[^>]*(?:property|name)=["'](?:og:image(?::secure_url|:url)?|twitter:image(?::src)?)["'][^>]*>/i) || [])[0] || (raw.match(/<meta\b[^>]*content=["'][^"']+["'][^>]*(?:property|name)=["'](?:og|twitter):image["'][^>]*>/i) || [])[0] || '';
    let img = ((meta.match(/content=["']([^"']+)/i) || [])[1] || (raw.match(/"image"\s*:\s*(?:\[\s*)?(?:\{[^{}]*?"url"\s*:\s*)?"(https?:[^"]+)"/) || [])[1] || '').replace(/&amp;/g, '&').replace(/\\\//g, '/');
    if (img) try { img = new URL(img, link).href; } catch (e) { img = ''; }
    const h = raw.replace(/<(nav|header|footer|aside|script|style|noscript)[\s\S]*?<\/\1>/gi, ' ');
    const text = [...h.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map(m => clean(m[1]))
      .filter(x => x.length > 60 && /[.!?"”۔]$/.test(x) && !bad(x) && !/^(Image (source|caption)|By |Published|Share|Save)/i.test(x) && !/(facebook|twitter|whatsapp|messenger|linkedin|-->)/i.test(x)).join(' ').slice(0, 4500);
    return { text, img };
  } catch (e) { return { text: '', img: '' }; }
}

// Headline only? Look the story up in Bing News and read the publisher's page
const sameStory = (a, b) => { const w = t => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []); const x = w(a), y = w(b); return x.size > 2 && [...x].filter(k => y.has(k)).length >= x.size * 0.6; };
async function findDetails(title) {
  try {
    N++;
    const r = await fetch('https://www.bing.com/news/search?format=rss&q=' + encodeURIComponent(title), { headers: { 'user-agent': 'Mozilla/5.0 NewsBot' }, signal: AbortSignal.timeout(6000) });
    for (const m of (await r.text()).matchAll(/<item>([\s\S]*?)<\/item>/g)) {
      if (!sameStory(title, clean(tag(m[1], 'title')))) continue;
      let link = clean(tag(m[1], 'link'));
      const u = link.match(/[?&]url=([^&]+)/); if (u) link = decodeURIComponent(u[1]);
      const art = await articleText(link);
      return { text: art.text.length > 200 ? art.text : clean(tag(m[1], 'description')), img: art.img };
    }
  } catch (e) { }
  return { text: '', img: '' };
}
// summary translation with a second chance: one Gemini call for the whole text
async function trSum(env, text, from, to) {
  let o = await tr(env, text, from, to);
  if (!o && text && env.GEMINI_API_KEY) try {
    o = await gem(env, 'gemini-3.5-flash-lite', 'Translate the user text into ' + (to === 'urdu' ? 'Urdu, in Urdu script' : 'English') + '. Output only the translation.', text);
    if (to === 'urdu' && !/[\u0600-\u06FF]/.test(o)) o = '';
  } catch (e) { o = ''; }
  return o;
}
async function ingest(env, b, cfg) {
  const src = String(b.src || '').trim().slice(0, 40);
  if (!src) return { error: 'src is required' };
  let news = await getNews(env);
  const have = new Set(news.map(x => x.id));
  const out = [];
  N = 2;
  for (const it of (b.items || []).slice(0, 6)) {
    if (N > 38) break;
    const link = String(it.link || ''), title = clean(String(it.title || '')).slice(0, 300);
    if (!/^https?:\/\//.test(link) || !title) continue;
    const id = hash(link);
    if (have.has(id)) continue;
    // each item may carry its own publisher name and section
    const from_ = String(it.src || '').trim().slice(0, 40) || src;
    const cat = (it.cat || b.cat) === 'country' ? 'country' : 'international';
    const isUr = /[\u0600-\u06FF]/.test(title);
    const from = isUr ? 'urdu' : 'english', to = isUr ? 'english' : 'urdu';
    const body = clean(String(it.text || '')).slice(0, 4500);
    const [sum, tTitle] = await Promise.all([body.length < 120 ? Promise.resolve(body.startsWith(title.slice(0, 30)) ? '' : body) : summarize(env, title, body, isUr ? 'ur' : 'en'), tr(env, title, from, to)]);
    if (!sum) continue; // no headline-only stories, whichever copy of the phone bot sent them
    const other = { t: tTitle, s: await trSum(env, sum, from, to) };
    const mine = { t: title, s: sum };
    let img = String(it.img || '');
    if (!/^https?:\/\//.test(img)) img = '';
    const ts = Math.min(Number(it.ts) || Date.now(), Date.now());
    out.push({ ...(it.hide === true ? { hide: true } : {}), v: 5, ext: true, added: Date.now(), img, id, src: from_, cat, link, ts, en: isUr ? other : mine, ur: isUr ? mine : other });
  }
  // repair a few older stories whose summary never got translated
  let fixed = 0;
  for (const x of news) {
    if (fixed >= 3 || N > 36) break;
    if (x.own || !x.en || !x.ur || !x.en.s === !x.ur.s) continue;
    fixed++;
    if (x.en.s) x.ur.s = await trSum(env, x.en.s, 'english', 'urdu');
    else x.en.s = await trSum(env, x.ur.s, 'urdu', 'english');
  }
  news = news.concat(out).sort((a, b) => b.ts - a.ts);
  const per = {};
  news = cap(news.filter(x => x.own || x.pin || !x.ext || (per[x.src] = (per[x.src] || 0) + 1) <= 20));
  news = await purge(env, news, cfg);
  await keepNews(env, news);
  return { ok: true, added: out.length };
}

const TGRE = /^https?:\/\/(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?([A-Za-z0-9_]{4,})\/?(?:\?.*)?$/i;
function detectLang(t) { // guesses the language of a headline; 'english' when unsure
  t = String(t || '');
  const n = t.replace(/[\s\d.,;:!?'"()\-\u2013\u2014]/g, '').length || 1, c = re => (t.match(re) || []).length;
  if (c(/[\u0600-\u06FF]/g) > n * 0.3) {
    if (/[\u067C\u0681\u0685\u0689\u0693\u0696\u069A\u06BC\u06D0\u06CD]/.test(t)) return 'pashto';
    if (/[\u0679\u0688\u0691\u06BA\u06BE\u06C1\u06D2\u06D4]/.test(t)) return 'urdu';
    if (/[\u0629\u0643\u0649\u064A]/.test(t)) return 'arabic';
    if (/\u0647/.test(t)) return /[\u06CC\u06A9\u067E\u0686\u06AF\u0698]/.test(t) ? 'persian' : 'arabic';
    return 'urdu';
  }
  if (c(/[\u0400-\u04FF]/g) > n * 0.3) return /[\u0454\u0456\u0457\u0491]/.test(t) ? 'ukrainian' : 'russian';
  if (c(/[\u0900-\u097F]/g) > n * 0.3) return 'hindi';
  if (c(/[\u0980-\u09FF]/g) > n * 0.3) return 'bengali';
  if (c(/[\u0B80-\u0BFF]/g) > n * 0.3) return 'tamil';
  if (c(/[\u0E00-\u0E7F]/g) > n * 0.3) return 'thai';
  if (c(/[\u0370-\u03FF]/g) > n * 0.3) return 'greek';
  if (c(/[\u0590-\u05FF]/g) > n * 0.3) return 'hebrew';
  if (c(/[\uAC00-\uD7AF]/g) > n * 0.3) return 'korean';
  if (c(/[\u3040-\u30FF]/g) > 0) return 'japanese';
  if (c(/[\u4E00-\u9FFF]/g) > n * 0.3) return 'chinese';
  const w = t.toLowerCase().match(/[a-z\u00e0-\u00ff\u011f\u0131\u015f]+/g) || [];
  const words = {
    english: 'the and of to in is for on with as by at from that this are was has have will said',
    turkish: 've bir bu i\u00e7in ile da de olarak \u00e7ok gibi daha ancak olan son yeni',
    french: 'le la les des est une un du dans pour que qui sur avec par au aux et',
    spanish: 'el los las de que y en un una por con para del se su es',
    german: 'der die das und ist nicht mit den von zu auf ein eine f\u00fcr im',
    portuguese: 'o os de que em um uma com n\u00e3o para por do da dos',
    italian: 'il lo gli di che per con una del della sono',
    indonesian: 'yang dan di ini itu untuk dengan dari pada adalah'
  };
  let best = 'english', top = 0, en = 0;
  for (const k in words) {
    const set = new Set(words[k].split(' ')), sc = w.filter(x => set.has(x)).length;
    if (k === 'english') en = sc; else if (sc > top) { top = sc; best = k; }
  }
  if (top >= 2 && top > en) return best;
  if (top === 0 && en === 0) {
    if (/[\u011f\u015f\u0131]/.test(t)) return 'turkish';
    if (/[\u00f1\u00bf\u00a1]/.test(t)) return 'spanish';
    if (/\u00df/.test(t)) return 'german';
  }
  return 'english';
}
function tgFeed(html) { // public channel preview page (t.me/s/name) -> small RSS feed, newest first
  const E = t => String(t || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const items = [];
  for (const b of html.split('tgme_widget_message_wrap').slice(1)) {
    const post = (b.match(/data-post="([^"]+)"/) || [])[1];
    const tx = (b.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/) || [])[1];
    const dt = (b.match(/<time[^>]*datetime="([^"]+)"/) || [])[1];
    if (!post || !tx) continue;
    const lines = tx.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').split('\n').map(l => clean(l)).filter(Boolean);
    if (!lines.length) continue;
    let title = lines[0];
    if (title.length > 110) title = title.slice(0, 110).replace(/\s+\S*$/, '') + '\u2026';
    const ph = (b.match(/tgme_widget_message_(?:photo_wrap|video_thumb|roundvideo_thumb)[^>]*background-image:\s*url\(['"]?([^'")]+)/) || [])[1];
    const d = new Date(dt || Date.now());
    items.push('<item><title>' + E(title) + '</title><link>https://t.me/' + E(post) + '</link><pubDate>' + (isNaN(d) ? new Date() : d).toUTCString() + '</pubDate><description>' + E(lines.join(' ')) + '</description>' + (ph ? '<media:thumbnail url="' + E(ph) + '"/>' : '') + '</item>');
  }
  return items.length ? '<rss><channel>' + items.reverse().join('') + '</channel></rss>' : '';
}
let LLMERR = '';
const LLMS = ['@cf/google/gemma-3-12b-it', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/mistralai/mistral-small-3.1-24b-instruct'];
const numsOf = t => String(t || '').replace(/[\u0660-\u0669]/g, d => d.charCodeAt(0) - 0x660).replace(/[\u06F0-\u06F9]/g, d => d.charCodeAt(0) - 0x6F0).replace(/\u066B/g, '.').replace(/(\d)[,\u066C](?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?/g) || [];
async function llmTranslate(env, title, sum, L) { // one careful AI call per story: headline + summary into English and/or Urdu
  if (!env.AI) { LLMERR = 'no AI binding'; return null; }
  const names = { EN_TITLE: 'English headline', EN_SUMMARY: 'English summary', UR_TITLE: 'Urdu headline', UR_SUMMARY: 'Urdu summary' };
  const labels = (L === 'english' ? [] : ['EN_TITLE', 'EN_SUMMARY']).concat(L === 'urdu' ? [] : ['UR_TITLE', 'UR_SUMMARY']);
  const sys = [
    "You are a senior news editor and professional translator working for a news website.",
    "Translate the news item the user gives you.",
    "Rules:",
    "1. Translate the MEANING into natural, fluent, idiomatic news language, the way a native journalist would write it. Never translate word for word; rebuild sentences so they read naturally.",
    "2. Never add, remove or change any fact. Keep every number, date, time, amount, name, place, organisation, rank and quotation exactly as in the source.",
    "3. Write names of people and places in their standard form in the target language (for Urdu use the usual Urdu news spelling).",
    "4. The headline must stay short and headline-like. The summary must stay about as long as the source summary.",
    "5. If a part is empty, leave it empty. No explanations, notes, quotation marks or markdown.",
    "Reply with exactly these labelled lines and nothing else:"
  ].concat(labels.map(k => k + ": <" + names[k] + ">")).join("\n");
  const user = "Source language: " + L + " (detected automatically, it may be wrong)\nTITLE: " + title + "\nSUMMARY: " + (sum || "(empty)");
  const want = numsOf(title + ' ' + sum);
  const good = (o, isEn) => {
    if (!o.t || o.t.length > 300 || (sum && !o.s)) return false;
    const okScript = isEn ? (lat(o.t) > 0 && ara(o.t) <= lat(o.t) * 0.3 && ara(o.s) <= lat(o.s) * 0.3 + 3) : (ara(o.t) > 0 && lat(o.t) <= ara(o.t) * 0.3 && lat(o.s) <= ara(o.s) * 0.3 + 3);
    if (!okScript) return false;
    const have = new Set(numsOf(o.t + ' ' + o.s));
    return want.every(x => have.has(x)); // every number in the source must survive the translation
  };
  for (const model of env.GEMINI_API_KEY ? [...LLMS, 'gemini-3.5-flash-lite', 'gemini-3.5-flash'] : LLMS) {
    try {
      const isGem = model.startsWith('gemini');
      if (!isGem) N++;
      const r = isGem ? { response: await gem(env, model, sys, user) } : await Promise.race([env.AI.run(model, { messages: [{ role: 'system', content: sys }, { role: 'user', content: user }], max_tokens: 2500, temperature: 0.1 }), new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 25000))]);
      const txt = String((r && (r.response || (r.result && r.result.response) || (r.choices && r.choices[0] && r.choices[0].message && r.choices[0].message.content))) || '');
      const got = {};
      const marks = [...txt.matchAll(/^[\s*#>_-]*(EN_TITLE|EN_SUMMARY|UR_TITLE|UR_SUMMARY)[\s*_]*[:\uFF1A][\s*_]*/gm)];
      marks.forEach((m, k) => { got[m[1]] = txt.slice(m.index + m[0].length, k + 1 < marks.length ? marks[k + 1].index : txt.length).replace(/\s+/g, ' ').trim().replace(/^["'\u201C*_]+|["'\u201D*_]+$/g, '').trim(); });
      const en = { t: got.EN_TITLE || '', s: got.EN_SUMMARY || '' }, ur = { t: got.UR_TITLE || '', s: got.UR_SUMMARY || '' };
      if ((L === 'english' || good(en, true)) && (L === 'urdu' || good(ur, false))) return { en, ur, model };
      LLMERR = model.split('/').pop() + ': answer rejected (format, language or numbers)';
    } catch (e) { LLMERR = model.split('/').pop() + ': ' + String((e && e.message) || e).slice(0, 60); }
  }
  return null;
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
  const tgm = s.url.match(TGRE);
  try { const r = await fetch(tgm ? 'https://t.me/s/' + tgm[1] : s.url, tgm ? { headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36' }, signal: AbortSignal.timeout(8000) } : UAH()); code = r.status; if (r.ok) xml = await r.text(); } catch (e) { code = 'network error'; }
  if (tgm) {
    xml = tgFeed(xml);
    if (!xml) return { error: s.name + ': no posts found at t.me/s/' + tgm[1] + ' (status ' + code + '). The channel must be public with web preview on.' };
  }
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
  let news = await getNews(env);
  const old = new Map(news.filter(x => !x.own && !x.ext && x.src === s.name).map(x => [x.id, x]));
  const out = [];
  let partial = false, fresh = 0, llmModel = '', llmFail = 0;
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
    const prev = old.get(id);
    const translated = prev && prev.en?.t && prev.ur?.t && prev.en.t !== prev.ur.t;
    if (prev && prev.v >= 5 && ((translated && (prev.en.s || prev.ur.s)) || (prev.tries || 0) >= 3)) { // untranslated stories get retried
      const o = old.get(id);
      if (!o.img && viaB) { const mi = b.match(/<News:Image>\s*([^<\s]+)/i); if (mi) o.img = bingPic(mi[1]); }
      if (!o.added) o.added = Date.now();
      out.push(o); continue;
    }
    if (fresh >= 1 && Date.now() - t0 > budget) { partial = true; break; }
    const desc = clean(tag(b, 'description') || tag(b, 'summary') || tag(b, 'content'));
    const ts = Date.parse(tag(b, 'pubDate') || tag(b, 'published') || tag(b, 'updated')) || Date.now();
    const art = (tgm || viaB || link.includes('news.google.com')) ? { text: '', img: '' } : await articleText(link);
    let body = art.text;
    if (body.length < 200) body = desc;
    if (gn && !viaB) body = '';
    if (body.length < 120 && !tgm && N < 30) { const d = await findDetails(title); if (d.text) body = d.text; if (!art.img) art.img = d.img; }
    const rssImg = (b.match(/<media:(?:thumbnail|content)[^>]+url=["']([^"']+)/) || b.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]*type=["']image/) || b.match(/<img[^>]+src=["']([^"']+)/) || b.match(/<News:Image>\s*([^<\s]+)/i) || [])[1] || '';
    let img = viaB && !art.img ? bingPic(rssImg) : (art.img || rssImg).replace(/&amp;/g, '&');
    if (!/^https?:\/\//.test(img)) img = '';
    const L = detectLang(title + ' ' + body.slice(0, 200));
    const sum = body.length < 120 ? (body.startsWith(title.slice(0, 30)) ? '' : body) : await summarize(env, title, body, L === 'english' ? 'en' : 'ur');
    const mine = { t: title, s: sum };
    let enV, urV;
    const ai = await llmTranslate(env, title, sum, L);
    if (ai) { llmModel = ai.model; enV = L === 'english' ? mine : ai.en; urV = L === 'urdu' ? mine : ai.ur; }
    else { // AI translator unavailable or its answer was rejected: use the older translator
      llmFail++;
      const to = L === 'english' ? 'urdu' : 'english';
      const other = { t: await tr(env, title, L, to), s: await tr(env, sum, L, to) };
      if (L === 'english') { enV = mine; urV = other; }
      else if (L === 'urdu') { enV = other; urV = mine; }
      else {
        enV = other.t ? other : mine;
        urV = other.t ? { t: await tr(env, other.t, 'english', 'urdu'), s: await tr(env, other.s, 'english', 'urdu') } : mine;
        if (!urV.t) urV = mine;
      }
    }
    out.push({ v: 5, added: prev?.added || Date.now(), tries: (prev?.tries || 0) + 1, img, id, src: s.name, cat: s.cat, link, ts, ...(prev && prev.pin ? { pin: true } : {}), ...(prev && prev.hide ? { hide: true } : {}), en: enV, ur: urV });
    fresh++;
  }
  const outIds = new Set(out.map(x => x.id)); // keep this source's earlier stories on the site; they expire by the 30-hour rule
  const needStamp = news.some(x => !x.added && !x.own);
  const before = news.length;
  news = cap(news.filter(x => !outIds.has(x.id)).concat(out).sort((a, b) => b.ts - a.ts));
  news = await purge(env, news, cfg);
  if (fresh > 0 || needStamp || news.length !== before) await keepNews(env, news); // skip the KV write when nothing changed (free plan allows 1000 writes a day)
  return { ok: true, source: s.name + (tgm ? ' (Telegram channel)' : '') + (llmModel ? ' [translated by ' + llmModel.split('/').pop() + (llmFail ? ', ' + llmFail + ' used the old method' : '') + ']' : llmFail ? ' [AI translator failed: ' + LLMERR + '; old method used]' : '') + (feedUrl ? ' (feed found: ' + new URL(feedUrl).pathname + ')' : '') + (viaG ? ' (via Google News)' : viaB ? ' (via Bing News: ' + entries.length + ' in feed, ' + entries.filter(m => /<News:Image>/i.test(m[0])).length + ' with pictures)' : ''), count: fresh, partial };
}

export { prune, DEF };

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

  if (path === 'archive') { // search older stories, 14 saved days at a time
    const words = String(url.searchParams.get('q') || '').toLowerCase().split(/\s+/).filter(Boolean);
    const from = Math.max(0, +url.searchParams.get('from') || 0);
    const days = [...new Set(Object.values((await env.NEWS.get('arcidx', 'json')) || {}))].sort().reverse();
    const items = [];
    if (words.length) for (const d of days.slice(from, from + 14)) {
      for (const x of (await env.NEWS.get('arc:' + d, 'json')) || []) {
        const h = [x.src, x.en && x.en.t, x.en && x.en.s, x.ur && x.ur.t, x.ur && x.ur.s].join(' ').toLowerCase();
        if (items.length < 100 && words.every(w => h.includes(w))) items.push(x);
      }
    }
    return J({ items, next: from + 14 < days.length ? from + 14 : 0 });
  }
  if (path === 'news') {
    const cat = url.searchParams.get('cat') || 'latest';
    const t0k = (request.headers.get('authorization') || '').replace('Bearer ', '');
    const adm = t0k ? await okToken(env, t0k) : false;
    let list = prune(await getNews(env), cfg);
    if (cat !== 'latest') list = list.filter(x => x.cat === cat);
    if (!adm) list = list.filter(x => !x.hide);
    return J({ items: arrange(list, cfg) }); // everything not deleted; the page shows it in steps
  }

  if (path === 'login') {
    // basic limit: 5 wrong tries from one address, then wait 15 minutes
    const fk = 'fail:' + (request.headers.get('cf-connecting-ip') || 'unknown');
    const fails = +(await env.NEWS.get(fk)) || 0;
    if (fails >= 5) return J({ error: 'Too many wrong tries. Wait 15 minutes.' }, 429);
    const email = (env.ADMIN_EMAIL || 'drrafiullahtajazai@gmail.com').toLowerCase();
    if (env.ADMIN_PASSWORD && String(body.email || '').trim().toLowerCase() === email && body.password === env.ADMIN_PASSWORD)
      return J({ token: await mkToken(env) });
    await env.NEWS.put(fk, String(fails + 1), { expirationTtl: 900 });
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

  if (path === 'bot') { // settings and existing stories, for the phone bot
    if (!env.INGEST_KEY || request.headers.get('x-key') !== env.INGEST_KEY) return J({ error: 'forbidden' }, 403);
    const all = await getNews(env);
    return J({ bot: cleanBot(cfg.bot), titles: all.map(x => (x.en && x.en.t) || (x.ur && x.ur.t) || ''), links: all.map(x => x.link).filter(Boolean) });
  }

  if (!path.startsWith('admin/')) return J({ error: 'Not found' }, 404);
  const tok = (request.headers.get('authorization') || '').replace('Bearer ', '');
  if (!await okToken(env, tok)) return J({ error: 'Login required' }, 401);

  if (path === 'admin/cfg') { const cr = await env.NEWS.get('rot', 'json'); return J({ ...cfg, bot: cleanBot(cfg.bot), contact: contactOf(cfg, env), cron: cr && typeof cr === 'object' ? cr : null }); }
  if (path === 'admin/save') {
    const c = {
      settings: { siteName: String(body.settings?.siteName || 'Khabar Hub'), siteNameUr: String(body.settings?.siteNameUr || 'خبر ہب'), order: ['newest', 'random', 'shufsrc', 'mix', 'source'].includes(body.settings?.order) ? body.settings.order : 'newest', contactEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(body.settings?.contactEmail || '').trim()) ? String(body.settings.contactEmail).trim().slice(0, 120) : '' },
      sources: (body.sources || []).filter(x => x.name && x.url).map(x => ({ name: x.name, url: x.url, cat: x.cat === 'international' ? 'international' : 'country', lang: x.lang === 'ur' ? 'ur' : 'en', count: Math.min(Math.max(+x.count || 3, 1), 8) })),
      ads: (body.ads || []).filter(x => x.title || x.img),
      links: (body.links || []).filter(x => x.title && x.url),
      bot: cleanBot(body.bot || cfg.bot)
    };
    await env.NEWS.put('cfg', JSON.stringify(c));
    const all = await getNews(env);
    const kept = await purge(env, all, c);
    if (kept.length !== all.length) await keepNews(env, kept);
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
  if (path === 'admin/gemini') { // draft a story from a prompt, voice note and/or photo; publishes nothing
    if (!env.GEMINI_API_KEY) return J({ error: 'Add the GEMINI_API_KEY secret in Cloudflare, then redeploy' }, 500);
    const prompt = String(body.prompt || '').trim().slice(0, 6000);
    const media = [body.image, body.audio].map(d => /^data:((?:image\/jpeg|audio\/wav));base64,(.+)$/.exec(d || '')).filter(Boolean)
      .map(m => ({ inlineData: { mimeType: m[1], data: m[2] } }));
    if (!prompt && !media.length) return J({ error: 'Type, record or add a photo first' }, 400);
    const system = 'You are the writer for a news site. The editor\'s typed text and voice note are INSTRUCTIONS to you: carry them out and write the finished piece itself, ready to publish. Never report that someone asked, spoke or recorded, and never mention the voice note, audio, speaker, prompt or photo. Facts the editor states go straight into the story. An attached photo is illustration and context; do not describe it unless asked, and do not identify people from faces. For general topics (religion, health, history, explainers, greetings) you may write from well established knowledge. For current events use only facts the editor gives: never invent names, numbers, dates, places or quotes. Never invent Quran verses or hadith, and say so in "check" when a religious or health claim is disputed or weakly sourced. Return JSON with keys en_title, en_text, ur_title, ur_text, check, image_prompt. Follow the length and style the editor asks for. If none is asked, write 150 to 250 words. For a long, detailed or "article" request, write 600 to 900 words in each language, in 6 or more paragraphs separated by blank lines, with full explanation and background, without padding or invented facts. en_text and ur_text must be complete versions of each other. Urdu is in Urdu script. "check" lists in English what the editor should verify. "image_prompt" is an empty string unless the editor asks for a picture to be made; then it is a short English description of a generic illustration with no text or lettering, no real or identifiable people, no prophets or holy figures, and nothing that could pass as a photo of an actual event.';
    const req = JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: prompt || 'Follow the instructions in the voice note; if there is none, write a short story suited to the photo.' }, ...media] }], generationConfig: { responseMimeType: 'application/json', maxOutputTokens: 32768 } });
    let err = 'Gemini did not answer';
    const fails = [];
    const models = [env.GEMINI_MODEL, 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'].filter(Boolean);
    for (const [n, model] of [...models, ...models.slice(-2)].entries()) { // the last two get a second try after a pause
      if (n === models.length) await new Promise(ok => setTimeout(ok, 3000));
      try {
        const r = await withT(fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent', { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: req }), 90000, model);
        const j = await r.json();
        if (!r.ok) { err = j.error?.message || 'Gemini error ' + r.status; fails.push(model + ': ' + r.status); if ([404, 429, 500, 503].includes(r.status)) continue; break; }
        const d = JSON.parse((j.candidates?.[0]?.content?.parts || []).filter(x => !x.thought).map(x => x.text || '').join(''));
        if (d.en_title || d.ur_title) {
          let image = '', imageError = '';
          if (d.image_prompt) {
            const text = String(d.image_prompt).slice(0, 800);
            try {
              if (!env.AI) throw new Error('Workers AI binding (AI) is missing');
              const out = await withT(env.AI.run('@cf/black-forest-labs/flux-1-schnell', { prompt: text, steps: 4 }), 30000, 'picture');
              if (out.image) image = 'data:image/jpeg;base64,' + out.image; else imageError = 'no picture returned';
            } catch (e) { imageError = String(e.message || e); }
            if (!image && env.POLLINATIONS_KEY) { // backup when Cloudflare's daily allowance is used up
              try {
                const r = await withT(fetch('https://gen.pollinations.ai/image/' + encodeURIComponent(text) + '?model=flux&width=1024&height=768', { headers: { authorization: 'Bearer ' + env.POLLINATIONS_KEY } }), 45000, 'Pollinations');
                const type = (r.headers.get('content-type') || '').split(';')[0];
                if (!r.ok || !/^image\/(jpeg|png|webp)$/.test(type)) throw new Error('Pollinations ' + r.status);
                const bytes = new Uint8Array(await r.arrayBuffer());
                if (bytes.length > 1.5e6) throw new Error('Pollinations picture too large');
                let bin = '';
                for (let i = 0; i < bytes.length; i += 32768) bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
                image = 'data:' + type + ';base64,' + btoa(bin); imageError = '';
              } catch (e) { imageError += '; ' + String(e.message || e); }
            }
          }
          return J({ ok: true, draft: d, image, imageError });
        }
      } catch (e) { err = String(e.message || e); }
    }
    return J({ error: (fails.length ? '[' + fails.join(', ') + '] ' : '') + err }, 502);
  }
  if (path === 'admin/post') {
    const title = String(body.title || '').trim().slice(0, 300), text = String(body.text || '').trim().slice(0, 8000);
    if (!title) return J({ error: 'Title is required' }, 400);
    const isUr = /[\u0600-\u06FF]/.test(title);
    const from = isUr ? 'urdu' : 'english', to = isUr ? 'english' : 'urdu';
    N = 0;
    const given = body.other && String(body.other.t || '').trim(); // Gemini drafts arrive with both languages
    const other = given ? { t: given.slice(0, 300), s: String(body.other.s || '').trim().slice(0, 8000) } : { t: await tr(env, title, from, to), s: text ? await tr(env, text, from, to) : '' };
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
    const link = /^https?:\/\//.test(String(body.link || '').replace(/^www\./i, 'https://www.') || '') ? String(body.link).replace(/^www\./i, 'https://www.') : '';
    const item = { v: 5, own: true, img, id, src: String(body.src || 'Editor').slice(0, 40), cat: body.cat === 'international' ? 'international' : 'country', link, ts: Date.now(), en: isUr ? other : mine, ur: isUr ? mine : other };
    const news = cap([item, ...(await getNews(env))]);
    await saveNews(env, news);
    ctx.waitUntil(announce(env, url.origin, id, title).catch(() => { }));
    return J({ ok: true, translated: !!other.t });
  }
  if (path === 'admin/critique') {
    if (!env.AI) return J({ error: 'Workers AI binding (AI) is missing' }, 500);
    const news = await getNews(env);
    const it = news.find(x => x.id === body.id);
    if (!it) return J({ error: 'Story not found' }, 404);
    N = 0;
    let text = it.link ? (await articleText(it.link)).text : '';
    if (text.length < 200) text = ((it.en.t || it.ur.t) + '. ' + (it.en.s || it.ur.s)).trim();
    const en = await llm(env, 'You are a careful media critic. Using ONLY the news text provided, write a short critical analysis in plain English (max 90 words): which claims are unsupported or lack named sources, what context or opposing viewpoints are missing, and any one-sided wording. Do not invent facts, names, numbers or events. If the text is too short to judge, say so honestly.', (it.en.t || it.ur.t) + '\n' + text.slice(0, 2500), 260);
    if (!en) return J({ error: 'AI returned nothing, try again' }, 500);
    it.crit = { en, ur: await tr(env, en, 'english', 'urdu'), ts: Date.now() };
    const latest = await getNews(env), cur = latest.find(x => x.id === it.id); // re-read: the AI call takes a while
    if (cur) { cur.crit = it.crit; await saveNews(env, latest); }
    return J({ ok: true, crit: it.crit });
  }
  if (path === 'admin/review') {
    if (!env.AI) return J({ error: 'Workers AI binding (AI) is missing' }, 500);
    const news = await getNews(env);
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
    await unarchive(env, body.id); // re-archived by the next bot run with its new state
    const all = await getNews(env);
    const it = all.find(x => x.id === body.id);
    if (!it) return J({ error: 'Story not found' }, 404);
    for (const f of ['pin', 'hide']) if (typeof body[f] === 'boolean') { if (body[f]) it[f] = true; else delete it[f]; }
    await saveNews(env, all);
    return J({ ok: true });
  }
  if (path === 'admin/delete') {
    await unarchive(env, body.id);
    const all = await getNews(env);
    const it = all.find(x => x.id === body.id);
    if (it && it.img && it.img.startsWith('/api/img/')) await env.NEWS.delete('img:' + body.id);
    await saveNews(env, all.filter(x => x.id !== body.id));
    return J({ ok: true });
  }
  return J({ error: 'Not found' }, 404);
}
