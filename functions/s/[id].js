// One page per story: /s/<id>  (add ?l=ur for Urdu)
// Your own posts can be indexed; stories from other outlets are shareable but marked noindex.
import { prune, DEF, getNews, archived } from '../api/[[path]].js';

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// related stories: at least two shared headline keywords, rarer words count more
const STOP = new Set('this that with from after over into about says said will have has been their amid more than what when where were they news today year pakistan pakistani کے لیے کرنے میں اور سے پاکستان پاکستانی خبر بعد ساتھ گیا گئی ہوئے'.split(' '));
const COMMON = new Set('government govt police minister prime president court chief officials official people killed dead report reports new year world country orders amid over first last day city national international attack attacks case plan talks meet meeting says calls حکومت پولیس وزیر اعظم صدر عدالت لوگ ہلاک رپورٹ نیا سال دنیا ملک حکم'.split(' '));
const keys = x => new Set((((x.en && x.en.t) || (x.ur && x.ur.t) || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter(w => !STOP.has(w) && !COMMON.has(w) && !/^\d+$/.test(w))); // one language only
function related(x, all) {
  const freq = new Map(), sets = all.map(y => { const k = keys(y); k.forEach(w => freq.set(w, (freq.get(w) || 0) + 1)); return [y, k]; });
  const mine = keys(x);
  return sets.filter(([y]) => y.id !== x.id && !y.hide).map(([y, k]) => {
    const both = [...mine].filter(w => k.has(w));
    // two distinctive shared words, making up a good part of the shorter headline
    const rare = both.filter(w => freq.get(w) <= Math.max(6, all.length * 0.03));
    const ok = rare.length >= 2 && both.length >= 0.35 * Math.min(mine.size, k.size);
    return [y, ok ? rare.reduce((n, w) => n + 1 / freq.get(w), 0) : 0];
  }).filter(p => p[1]).sort((a, b) => b[1] - a[1]).slice(0, 3).map(p => p[0]);
}
// web addresses inside story text become tappable (the text is escaped first)
const linkify = s => esc(s).replace(/(^|[^\w@\/.-])((?:https?:\/\/|www\.)(?:(?!&quot;|&lt;|&gt;)[^\s])+|(?:[a-z0-9-]+\.)+(?:com|pk|org|net|edu|gov)(?![\w.-]*@)(?:\/(?:(?!&quot;|&lt;|&gt;)[^\s])*)?)/gi, (m, pre, u) => {
  const tail = (u.match(/[.,:!?)\]۔،]+$/) || [''])[0];
  u = u.slice(0, u.length - tail.length);
  return `${pre}<a href="${/^https?:/i.test(u) ? u : 'https://' + u}" target="_blank" rel="noopener nofollow" dir="ltr" style="overflow-wrap:anywhere">${u}</a>${tail}`;
});

export async function onRequestGet({ request, env, params }) {
  const url = new URL(request.url);
  const cfg = (await env.NEWS.get('cfg', 'json')) || DEF;
  const all = prune(await getNews(env), cfg), live = all.find(n => n.id === params.id), x = live ? (live.hide ? undefined : live) : await archived(env, params.id);
  const ur = url.searchParams.get('l') === 'ur';
  const site = (ur ? cfg.settings.siteNameUr : cfg.settings.siteName) || 'True and Solid News';
  const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' };
  const page = (head, body) => `<!doctype html><html lang="${ur ? 'ur' : 'en'}" dir="${ur ? 'rtl' : 'ltr'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${head}
<style>body{max-width:720px;margin:0 auto;padding:16px;font:17px/${ur ? '2.1' : '1.6'} system-ui,sans-serif}img{width:100%;height:auto}h1{line-height:${ur ? '2' : '1.3'}}a{color:#0b5d3b}@media(prefers-color-scheme:dark){body{background:#0f1713;color:#e8efe9}a{color:#4cc38a}}</style></head><body><p><a href="/">← ${esc(site)}</a></p>${body}</body></html>`;

  if (!x) return new Response(page('<title>Story not found</title><meta name="robots" content="noindex">', '<h1>This story is no longer available.</h1>'), { status: 404, headers });

  const d = { t: (ur && x.ur && x.ur.t) || x.en.t, s: (ur && x.ur && x.ur.s) || x.en.s || '' };
  const base = url.origin + '/s/' + x.id;
  const self = base + (ur ? '?l=ur' : '');
  const desc = (d.s || d.t).slice(0, 160);
  let img = '';
  if (/^\/api\/img\//.test(x.img || '')) img = url.origin + x.img;
  else if (/^https?:\/\//.test(x.img || '')) img = x.img;
  const link = /^https?:\/\//i.test(x.link || '') ? x.link : '';

  const head = `<title>${esc(d.t)} | ${esc(site)}</title>
<meta name="description" content="${esc(desc)}">
${x.own ? '' : '<meta name="robots" content="noindex">'}
<link rel="canonical" href="${esc(self)}">
<link rel="alternate" hreflang="en" href="${esc(base)}"><link rel="alternate" hreflang="ur" href="${esc(base)}?l=ur">
<meta property="og:type" content="article"><meta property="og:title" content="${esc(d.t)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${esc(self)}">
${img ? `<meta property="og:image" content="${esc(img)}"><meta name="twitter:card" content="summary_large_image">` : ''}`;

  const body = `<article><h1>${esc(d.t)}</h1><p><small>${esc(x.src)} · ${new Date(x.ts).toISOString().slice(0, 10)}</small></p>
${img ? `<img src="${esc(img)}" alt="" referrerpolicy="no-referrer">` : ''}<p>${linkify(d.s)}</p>
${x.own ? '' : `<p><small>${ur ? 'یہ خلاصہ مصنوعی ذہانت سے تیار کیا گیا ہو سکتا ہے۔' : 'This summary may be AI-generated.'}</small></p>`}
${link ? `<p><a href="${esc(link)}" rel="noopener">${ur ? 'مکمل خبر پڑھیں' : 'Read full story at the source'}</a></p>` : ''}
<p><a href="https://wa.me/?text=${encodeURIComponent(d.t + '\n' + self)}" rel="noopener" style="display:inline-block;background:#0b5d3b;color:#fff;padding:8px 18px;border-radius:4px;text-decoration:none">${ur ? 'واٹس ایپ پر شیئر کریں' : 'Share on WhatsApp'}</a></p>
<p><a href="${esc(base + (ur ? '' : '?l=ur'))}">${ur ? 'English' : 'اردو'}</a></p></article>${(r => r.length ? `<h3>${ur ? 'متعلقہ خبریں' : 'Related stories'}</h3>` + r.map(y => `<p><a href="/s/${encodeURIComponent(y.id)}${ur ? '?l=ur' : ''}">${esc((ur && y.ur && y.ur.t) || y.en.t)}</a></p>`).join('') : '')(related(x, all))}`;
  return new Response(page(head, body), { headers });
}
