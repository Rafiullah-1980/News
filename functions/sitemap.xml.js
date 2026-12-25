// Automatic sitemap: homepage plus your own posts
import { prune, DEF } from './api/[[path]].js';

export async function onRequestGet({ request, env }) {
  const origin = new URL(request.url).origin;
  const cfg = (await env.NEWS.get('cfg', 'json')) || DEF;
  const own = prune((await env.NEWS.get('news', 'json')) || [], cfg).filter(x => x.own && !x.hide);
  const row = (loc, ts) => `  <url><loc>${loc}</loc>${ts ? `<lastmod>${new Date(ts).toISOString().slice(0, 10)}</lastmod>` : ''}</url>`;
  const rows = [row(origin + '/'), row(origin + '/about'), row(origin + '/privacy')];
  for (const x of own) {
    rows.push(row(`${origin}/s/${encodeURIComponent(x.id)}`, x.ts));
    rows.push(row(`${origin}/s/${encodeURIComponent(x.id)}?l=ur`, x.ts));
  }
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows.join('\n')}\n</urlset>\n`, { headers: { 'content-type': 'application/xml; charset=utf-8' } });
}
