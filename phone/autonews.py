#!/usr/bin/env python3
"""Find national and international headlines automatically and Telegram and send them to your site.
All filters are set on your site: Admin > Bot filter. Uses the same INGEST_KEY as tolo.py and gnews.py.

Once:              python ~/news/phone/autonews.py
Every 30 minutes:  python ~/news/phone/autonews.py --every 30     (stop with Ctrl+C)
Preview only:      python ~/news/phone/autonews.py --test
"""
import json, os, re, sys, time, html, urllib.request, urllib.error, urllib.parse
from datetime import datetime
import xml.etree.ElementTree as ET
from email.utils import parsedate_to_datetime

SITE = "https://true-news.pages.dev"
CONF = os.path.expanduser("~/.tolo.json")
SEEN = os.path.expanduser("~/.autonews_seen.json")
UA = "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36"
GN = "https://news.google.com/rss/"
PK = "hl=en-PK&gl=PK&ceid=PK:en"
US = "hl=en-US&gl=US&ceid=US:en"


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=25) as r:
        return r.read()


def api(conf, path, payload=None):
    req = urllib.request.Request(
        conf.get("site", SITE) + "/api/" + path,
        data=json.dumps(payload).encode() if payload else None,
        headers={"Content-Type": "application/json", "x-key": conf["key"], "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=150) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"error": "HTTP %d %s" % (e.code, e.read()[:150].decode("utf-8", "replace"))}
    except Exception as e:
        return {"error": str(e)}


def listed(text):
    return [x.strip() for x in re.split(r"[,\u060c\n]", text or "") if x.strip()]


def has(text, terms):
    return any(re.search(r"(?<!\w)%s(?!\w)" % re.escape(t), text, re.I) for t in terms)


def words(t):
    return set(re.findall(r"\w{4,}", t.lower()))


def similar(a, b):
    x, y = words(a), words(b)
    return bool(x and y) and len(x & y) / min(len(x), len(y)) >= 0.6


def feeds(cfg):
    def any_of(items):
        return "(" + " OR ".join('"%s"' % i for i in items) + ")"

    def search(q, region):
        return GN + "search?q=" + urllib.parse.quote(q + " when:2d") + "&" + region

    topics, places = listed(cfg["topics"]), listed(cfg["places"])
    out = {}
    if topics or places:
        q = [any_of(places or ["Pakistan"])] + ([any_of(topics)] if topics else [])
        out["country"] = search(" ".join(q), PK)
    else:
        out["country"] = GN + "headlines/section/geo/Pakistan?" + PK
    out["international"] = search(any_of(topics), US) if topics else GN + "headlines/section/topic/WORLD?" + US
    return out


def from_google(xml, cat, cfg):
    trusted, blocked = listed(cfg["trusted"]), listed(cfg["blocked"])
    out = []
    for it in ET.fromstring(xml).iter("item"):
        title = html.unescape(it.findtext("title") or "").strip()
        link = (it.findtext("link") or "").strip()
        src = (it.findtext("source") or "").strip()
        if not src and " - " in title:
            src = title.rsplit(" - ", 1)[1]
        if src and title.endswith(" - " + src):
            title = title[: -len(src) - 3].strip()
        try:
            ts = parsedate_to_datetime(it.findtext("pubDate")).timestamp()
        except Exception:
            continue
        if not src or len(title.split()) < 4:
            continue
        if has(src, blocked) or (trusted and not has(src, trusted)):
            continue
        out.append({"title": title, "link": link, "src": src[:40], "cat": cat,
                    "text": "", "img": "", "ts": int(ts * 1000),
                    "home": (it.find("source").get("url") if it.find("source") is not None else "")})
    return out


PAYWALL = r"(?i)subscribe to (continue|read)|to continue reading|subscribers only|already a subscriber|sign in to (continue|read)"


def picture(page, url):
    """The article's main picture: social-media tags first, then the page's hidden data."""
    found = ""
    for tag in re.findall(r"(?i)<meta\b[^>]*>", page):
        if re.search(r"""(?i)(property|name)=["'](og:image(:url|:secure_url)?|twitter:image(:src)?)["']""", tag):
            m = re.search(r"""(?i)content=["']([^"']+)""", tag)
            if m:
                found = m.group(1)
                break
    if not found:
        m = re.search(r'"image"\s*:\s*(?:\[\s*)?(?:\{[^{}]*?"url"\s*:\s*)?"(https?:[^"]+)"', page)
        found = m.group(1).replace("\\/", "/") if m else ""
    return urllib.parse.urljoin(url, html.unescape(found)) if found else ""


def read_article(url):
    """(text, picture) of the publisher's page; text is empty if it is closed or too thin."""
    tidy = lambda t: " ".join(html.unescape(re.sub(r"<[^>]+>", " ", t)).split())
    try:
        page = get(url).decode("utf-8", "replace")
    except Exception as e:
        print("  cannot open:", e)
        return "", ""
    clean_page = re.sub(r"(?is)<(script|style|nav|header|footer|aside)\b.*?</\1>", " ", page)
    paras = [tidy(p) for p in re.findall(r"(?is)<p\b[^>]*>(.*?)</p>", clean_page)]
    body = " ".join(p for p in paras if len(p) > 60 and p[-1] in '.!?"\u201d\u06d4')
    for raw in re.findall(r'"articleBody"\s*:\s*("(?:\\.|[^"\\])*")', page):  # many sites keep the text here
        try:
            full = " ".join(html.unescape(json.loads(raw, strict=False)).split())
            if len(full) > len(body):
                body = full
        except Exception:
            pass
    if len(body) < 800 or (len(body) < 2000 and re.search(PAYWALL, clean_page)):
        return "", ""
    return body[:4500], picture(page, url)


def plain_text(x):
    x = html.unescape((x or "").replace("<![CDATA[", "").replace("]]>", ""))
    return " ".join(html.unescape(re.sub(r"<[^>]+>", " ", x)).split())


SITES = {}  # publisher home page -> [(title, link)], read once per check


def page_links(base):
    """(title, link) pairs from a publisher's own feed and home page."""
    if base in SITES:
        return SITES[base]
    found = []

    def read(url):
        try:
            return get(url).decode("utf-8", "replace")
        except Exception:
            return ""

    home = read(base)
    feed_urls = []
    for tag in re.findall(r"(?i)<link\b[^>]*>", home):
        href = re.search(r"""href=["']([^"']+)""", tag)
        if href and re.search(r"(?i)application/(rss|atom)\+xml", tag):
            feed_urls.append(urllib.parse.urljoin(base, html.unescape(href.group(1))))
    feed_urls += [urllib.parse.urljoin(base, x) for x in ("/feed", "/rss", "/feeds/home", "/rss.xml")]
    for url in feed_urls[:6]:
        for block in re.findall(r"(?s)<(?:item|entry)\b[^>]*>(.*?)</(?:item|entry)>", read(url)):
            title = re.search(r"(?s)<title\b[^>]*>(.*?)</title>", block)
            link = re.search(r"(?s)<link\b[^>]*>(.*?)</link>", block)
            href = re.search(r"""<link\b[^>]*href=["']([^"']+)""", block)
            url2 = plain_text(link.group(1)) if link else (html.unescape(href.group(1)) if href else "")
            if title and url2:
                found.append((plain_text(title.group(1)), url2))
        if found:
            break
    found += anchors(base, home)
    SITES[base] = found
    return found


def anchors(base, page):
    pairs = re.findall(r"""(?is)<a\b[^>]*href=["']([^"'#]+)["'][^>]*>(.*?)</a>""", page)
    return [(plain_text(t), urllib.parse.urljoin(base, html.unescape(u))) for u, t in pairs]


def real_link(link):
    """The publisher's address behind a Google News link (unofficial method, may stop working)."""
    try:
        art = urllib.parse.urlparse(link).path.rsplit("/", 1)[-1]
        page = get("https://news.google.com/rss/articles/" + art).decode("utf-8", "replace")
        sg = re.search(r'data-n-a-sg="([^"]+)"', page).group(1)
        ts = re.search(r'data-n-a-ts="([^"]+)"', page).group(1)
        inner = ('["garturlreq",[["X","X",["X","X"],null,null,1,1,"US:en",null,1,null,null,null,null,null,0,1],'
                 '"X","X",1,[1,1,1],1,1,null,0,0,null,0],"%s",%s,"%s"]' % (art, ts, sg))
        body = "f.req=" + urllib.parse.quote(json.dumps([[["Fbv4je", inner]]]))
        req = urllib.request.Request(
            "https://news.google.com/_/DotsSplashUi/data/batchexecute", data=body.encode(),
            headers={"Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "User-Agent": UA})
        with urllib.request.urlopen(req, timeout=25) as r:
            reply = r.read().decode("utf-8", "replace")
        for line in reply.splitlines():
            if line.startswith('[["wrb.fr"'):
                return json.loads(json.loads(line)[0][2])[1]
    except Exception as e:
        print("  could not open the Google link:", e)
    return ""


def details(item):
    """Find the headline on the publisher's own site and read the article there."""
    if "news.google" not in item["link"]:
        item["text"], img = read_article(item["link"])
        item["img"] = item["img"] or img
        return bool(item["text"])
    url = real_link(item["link"])
    if url:
        text, img = read_article(url)
        if text:
            item.update(text=text, img=item["img"] or img, link=url)
            return True
    base = item.get("home")  # otherwise search the publisher's site
    if not base:
        return False

    def matches(pairs):
        return [u for t, u in pairs if len(words(t)) >= 4 and similar(item["title"], t)]

    urls = matches(page_links(base))
    if not urls:  # many sites have their own search page
        query = " ".join(item["title"].split()[:8])
        try:
            url = urllib.parse.urljoin(base, "/?s=" + urllib.parse.quote(query))
            urls = matches(anchors(base, get(url).decode("utf-8", "replace")))
        except Exception:
            pass
    for url in list(dict.fromkeys(urls))[:2]:
        text, img = read_article(url)
        if text:
            item.update(text=text, img=item["img"] or img, link=url)
            return True
    return False


def from_telegram(page, name, cat):
    def plain(x):
        return re.sub(r"[ \t]+", " ", html.unescape(re.sub(r"<[^>]+>", "", re.sub(r"<br\s*/?>", "\n", x)))).strip()

    out = []
    for b in page.split("tgme_widget_message_wrap")[1:]:
        post = re.search(r'data-post="([^"]+)"', b)
        text = re.search(r'class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)</div>', b)
        when = re.search(r'<time[^>]*datetime="([^"]+)"', b)
        if not (post and text and when):
            continue
        lines = [l.strip() for l in plain(text.group(1)).split("\n") if l.strip()]
        if not lines or len(lines[0].split()) < 4:
            continue
        title = lines[0] if len(lines[0]) <= 110 else lines[0][:110].rsplit(" ", 1)[0] + "..."
        ts = datetime.fromisoformat(when.group(1).replace("Z", "+00:00")).timestamp()
        out.append({"title": title, "link": "https://t.me/" + post.group(1), "src": (name + " (Telegram)")[:40],
                    "cat": cat, "text": " ".join(lines)[:4000], "img": "", "ts": int(ts * 1000)})
    return out[::-1]   # newest first


def collect(cfg, known_links, known_titles, now):
    include, block = listed(cfg["include"]), listed(cfg["blockWords"])
    left = {"country": cfg["national"], "international": cfg["international"]}
    pools = []   # Telegram channels first, then Google News
    for entry in listed(cfg["telegram"]):
        entry = re.sub(r"^(https?://)?(www\.)?(t|telegram)\.me/(s/)?|^@", "", entry)
        name, _, sec = entry.partition(":")
        name = name.strip("/ ")
        if not re.fullmatch(r"\w{4,}", name):
            continue
        cat = "international" if sec.strip().lower().startswith("int") else "country"
        try:
            page = get("https://t.me/s/" + name).decode("utf-8", "replace")
            pools.append((from_telegram(page, name, cat), 2))
        except Exception as e:
            print("Telegram", name, "- could not read:", e)
    for cat, url in feeds(cfg).items():
        if not left[cat]:
            continue
        try:
            pools.append((from_google(get(url), cat, cfg), 20))
        except Exception as e:
            print(cat, "- could not read Google News:", e)
    batch, titles, used = [], list(known_titles), set()
    for found, limit in pools:
        taken = 0
        for i in found:
            text = i["title"] + " " + i.get("desc", "") + " " + i["text"]
            if taken >= limit or not left[i["cat"]]:
                continue
            if now - i["ts"] / 1000 > cfg["maxAge"] * 3600 or not i["link"].startswith("http"):
                continue
            if (include and not has(text, include)) or has(text, block):
                continue
            if i["link"] in known_links or any(similar(i["title"], t) for t in titles):
                continue
            if "news.google" in i["link"] and (i["cat"], i["src"]) in used:
                continue   # one story per publisher in each section
            used.add((i["cat"], i["src"]))
            titles.append(i["title"])
            batch.append(i)
            left[i["cat"]] -= 1
            taken += 1
    return batch


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def run(test):
    conf = load(CONF, {})
    if not conf.get("key"):
        conf["key"] = input("Paste your INGEST_KEY: ").strip()
        with open(CONF, "w") as f:
            json.dump(conf, f)
        os.chmod(CONF, 0o600)
    site = api(conf, "bot")
    if site.get("error") or "bot" not in site:
        print("Cannot read bot settings:", site.get("error", "unexpected reply"))
        return
    cfg = site["bot"]
    if cfg["on"] != "yes":
        print("Bot is switched off in Admin.")
        return
    seen = load(SEEN, [])
    many = dict(cfg, national=cfg["national"] * 5, international=cfg["international"] * 5)  # spares: not every site is readable
    batch = collect(many, {s[0] for s in seen} | set(site["links"]),
                    [s[1] for s in seen] + site["titles"], time.time())
    full, skipped = [], []
    left = {"country": cfg["national"], "international": cfg["international"]}
    SITES.clear()
    for i in batch:
        if not left[i["cat"]] or len(full) >= 6:
            continue
        key = [i["link"], i["title"]]  # remember the original link, not the article's
        if len(i["text"]) >= 300 or details(i):
            i["key"] = key
            full.append(i)
            left[i["cat"]] -= 1
            print(" +", i["cat"], "|", i["src"], "|", i["title"][:70], "|", len(i["text"]), "characters |", "picture" if i["img"] else "no picture")
        else:
            skipped.append(key)
            print(" - skipped, no readable article |", i["title"][:70])
    try:
        import crawler
        links = {s[0] for s in seen} | set(site["links"]) | {i["link"] for i in full}
        titles = [s[1] for s in seen] + site["titles"] + [i["title"] for i in full]
        room = dict(cfg, national=max(0, cfg["national"] - sum(i["cat"] == "country" for i in full)),
                    international=max(0, cfg["international"] - sum(i["cat"] == "international" for i in full)))
        for i in crawler.find(sys.modules[__name__], room, links, titles, time.time()):
            full.append(i)
            print(" + direct |", i["src"], "|", i["title"][:70], "| held for approval" if i.get("hide") else "")
    except Exception as e:
        print("  site crawl failed:", e)
    if not full and not skipped:
        print("Nothing new.")
        return
    if test:
        print("Test only, nothing sent.")
        return
    seen += skipped
    with open(SEEN, "w") as f:
        json.dump(seen[-400:], f)
    batch = full
    if cfg["approval"] == "yes":
        for i in batch:
            i["hide"] = True
    added = 0
    for k in range(0, len(batch), 2):  # small groups, so the site can finish each one
        part = batch[k:k + 2]
        res = api(conf, "ingest", {"src": "Google News", "items": part})
        if res.get("error"):
            print("Site said:", res["error"])
            break
        added += res.get("added") or 0
        seen += [i["key"] for i in part]
        with open(SEEN, "w") as f:
            json.dump(seen[-400:], f)
    print("Added to site:", added, "(hidden, approve in Admin)" if cfg["approval"] == "yes" else "")


if __name__ == "__main__":
    test = "--test" in sys.argv
    mins = 0
    if "--every" in sys.argv:
        k = sys.argv.index("--every") + 1
        mins = max(15, int(sys.argv[k])) if k < len(sys.argv) else 30
    while True:
        print(time.strftime("%H:%M"), "checking... (bot v20)")
        run(test)
        if not mins:
            break
        time.sleep(mins * 60)
