"""Reads newspaper sites directly and discovers new ones. Site list: ~/.news_sites.json (editable)."""
import os, re, json, html, urllib.parse
from datetime import datetime
from email.utils import parsedate_to_datetime

FILE = os.path.expanduser("~/.news_found.json")
NOT_NEWS = r"(google|facebook|twitter|x\.com|youtube|instagram|whatsapp|linkedin|tiktok|apple|amazon|wikipedia|doubleclick|wordpress|gravatar|pinterest|reddit|t\.me|bit\.ly)"


def host(url):
    return urllib.parse.urlparse(url).netloc.lower().replace("www.", "")


def when(text):
    try:
        return parsedate_to_datetime(text).timestamp()
    except Exception:
        try:
            return datetime.fromisoformat(text.strip().replace("Z", "+00:00")).timestamp()
        except Exception:
            return 0


def latest(a, base):
    """(title, link, time) from a site's feed, else its news sitemap."""
    def read(url):
        try:
            return a.get(url).decode("utf-8", "replace")
        except Exception:
            return ""

    urls = []
    for tag in re.findall(r"(?i)<link\b[^>]*>", read(base)):
        m = re.search(r"""href=["']([^"']+)""", tag)
        if m and re.search(r"(?i)application/(rss|atom)\+xml", tag):
            urls.append(urllib.parse.urljoin(base + "/", html.unescape(m.group(1))))
    root = "{0.scheme}://{0.netloc}".format(urllib.parse.urlparse(base))
    urls = urls[:2] + [base + "/feed", base + "/rss", root + "/feeds/home", root + "/news-sitemap.xml"]
    for url in urls:
        out = []
        for block in re.findall(r"(?s)<(?:item|entry|url)\b[^>]*>(.*?)</(?:item|entry|url)>", read(url)):
            def tag(names):
                m = re.search(r"(?s)<(?:%s)\b[^>]*>(.*?)</(?:%s)>" % (names, names), block)
                return a.plain_text(m.group(1)) if m else ""
            link = tag("link|loc")
            if not link:
                m = re.search(r"""<link\b[^>]*href=["']([^"']+)""", block)
                link = html.unescape(m.group(1)) if m else ""
            title, ts = tag("title|news:title"), when(tag("pubDate|dc:date|published|updated|news:publication_date"))
            if title and link.startswith("http") and ts:
                out.append((title, link, ts))
        if out:
            return sorted(out, key=lambda x: -x[2])[:15]
    return []


def find(a, cfg, known_links, known_titles, now):
    data = a.load(FILE, {})
    sites = data.get("sites") or []
    # no built-in list: start from whichever publishers Google News names today
    have = {host(s["url"]) for s in sites}
    for cat, url in a.feeds(cfg).items():
        try:
            for i in a.from_google(a.get(url), cat, cfg):
                h = host(i.get("home") or "")
                if h and h not in have and len(sites) < 60:
                    have.add(h)
                    sites.append({"name": i["src"], "url": i["home"].rstrip("/"), "cat": cat})
        except Exception as e:
            print("  could not read publisher names:", e)
    if not sites:
        return []
    start = data.get("next", 0) % len(sites)
    turn = (sites[start:] + sites[:start])[:8]  # a few sites per check
    include, block = a.listed(cfg["include"]), a.listed(cfg["blockWords"])
    trusted, blocked = a.listed(cfg["trusted"]), a.listed(cfg["blocked"])
    pool = []
    for s in turn:
        if a.has(s["name"], blocked) or (trusted and not a.has(s["name"], trusted)):
            continue
        pool += [(s, t, l, ts) for t, l, ts in latest(a, s["url"])[:5]]
    out, titles, used = [], list(known_titles), set()
    topics, places = a.listed(cfg["topics"]), a.listed(cfg["places"])
    left = {"country": cfg["national"], "international": cfg["international"]}
    for s, title, link, ts in sorted(pool, key=lambda x: -x[3]):
        if len(out) >= 3 or not left[s["cat"]] or s["url"] in used or now - ts > cfg["maxAge"] * 3600:
            continue
        if link in known_links or any(a.similar(title, t) for t in titles):
            continue
        if (include and not a.has(title, include)) or a.has(title, block):
            continue
        text, img = a.read_article(link)
        if not text or a.has(text, block):
            continue
        both = title + " " + text
        if (topics and not a.has(both, topics)) or (s["cat"] == "country" and places and not a.has(both, places)):
            continue
        left[s["cat"]] -= 1
        name = s["name"]
        # a discovered site's story needs a second site reporting it, else you approve it
        alone = s.get("found") and not any(o is not s and a.similar(title, t) for o, t, _, _ in pool)
        if alone:
            name = name[:27] + " (unverified)"
        used.add(s["url"])
        titles.append(title)
        out.append({"title": title, "link": link, "key": [link, title], "src": name[:40], "cat": s["cat"],
                    "text": text, "img": img, "ts": int(ts * 1000), "hide": bool(alone)})
    # discovery: sites that established papers link to, kept only if they publish fresh news
    known = {host(s["url"]) for s in sites}
    trying = 0
    for item in [i for i in out if not i["src"].endswith("(unverified)")][:2]:
        try:
            page = a.get(item["link"]).decode("utf-8", "replace")
        except Exception:
            continue
        for url in re.findall(r"""<a\b[^>]*href=["'](https?://[^"']+)""", page):
            h = host(url)
            if trying >= 3 or len(sites) >= 60:
                break
            if h in known or h == host(item["link"]) or re.search(NOT_NEWS, h):
                continue
            known.add(h)
            trying += 1
            if sum(now - x[2] < 172800 for x in latest(a, "https://" + h)) >= 3:
                sites.append({"name": h, "url": "https://" + h, "found": True,
                              "cat": "country" if h.endswith(".pk") else "international"})
                print("  new site found:", h)
    with open(FILE, "w") as f:
        json.dump({"sites": sites, "next": start + 8}, f, indent=1)
    return out
