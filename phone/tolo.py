#!/usr/bin/env python3
"""Fetch news from sites that block Cloudflare, using THIS phone's own connection,
then send them to your site, which summarizes and translates them.

Run in Termux:   python ~/news/phone/tolo.py
Add more blocked sites by copying the block inside SITES below.
"""
import json, os, re, sys, time, html, urllib.request, urllib.error
from datetime import datetime

SITE = "https://true-news.pages.dev"
CONF = os.path.expanduser("~/.tolo.json")   # holds your key; never pushed to GitHub
UA = "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36"

SITES = [
    {
        "name": "Tolo news",
        "cat": "international",          # country or international
        "count": 8,                      # newest stories per run
        "base": "https://tolonews.com",
        "pages": ["https://tolonews.com/", "https://tolonews.com/afghanistan", "https://tolonews.com/world"],
        # finds article links such as /afghanistan-185214
        "pattern": r'href=["\'](?:https?://(?:www\.)?tolonews\.com)?(/[a-z]+(?:-[a-z]+)*-\d{5,7})["\']',
    },
    {
        "name": "Bakhtar News",
        "cat": "country",
        "count": 8,
        "base": "https://www.bakhtarnews.af",
        "pages": ["https://www.bakhtarnews.af/en"],
        # GUESS: adjust after checking real article links
        "pattern": r'href=["\'](?:https?://(?:www\.)?bakhtarnews\.af)?(/en/[^"\'#?]+)["\']',
    },
]

JUNK = re.compile(r"(facebook|twitter|whatsapp|messenger|linkedin|-->|cookie|subscribe)", re.I)


def get(url, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read().decode(r.headers.get_content_charset() or "utf-8", "replace")
    except Exception as first:
        import subprocess
        try:
            c = subprocess.run(["curl", "-sfL", "--max-time", str(timeout), "-A", UA,
                                "-H", "Accept-Language: en", url], capture_output=True)
        except Exception:
            raise first
        if c.returncode != 0 or not c.stdout:
            raise first
        return c.stdout.decode("utf-8", "replace")



def clean(x):
    x = re.sub(r"<[^>]+>", " ", x)
    return re.sub(r"\s+", " ", html.unescape(x)).strip()


def meta(h, prop):
    p = re.escape(prop)
    m = (re.search(r'<meta[^>]+(?:property|name)=["\']%s["\'][^>]+content=["\']([^"\']*)' % p, h, re.I)
         or re.search(r'<meta[^>]+content=["\']([^"\']*)["\'][^>]+(?:property|name)=["\']%s["\']' % p, h, re.I))
    return html.unescape(m.group(1)).strip() if m else ""


def ts_of(h):
    m = re.search(r'<time[^>]+datetime=["\']([^"\']+)', h)
    v = meta(h, "article:published_time") or (m.group(1) if m else "")
    try:
        return int(datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp() * 1000)
    except Exception:
        return 0


def article(url):
    h = get(url)
    m = re.search(r"<title[^>]*>(.*?)</title>", h, re.S | re.I)
    title = meta(h, "og:title") or (clean(m.group(1)) if m else "")
    body = re.sub(r"<(nav|header|footer|aside|script|style|noscript)[\s\S]*?</\1>", " ", h, flags=re.I)
    paras = [clean(p) for p in re.findall(r"<p[^>]*>([\s\S]*?)</p>", body, re.I)]
    paras = [p for p in paras if len(p) > 60 and re.search(r'[.!?"”۔]$', p) and not JUNK.search(p)]
    text = " ".join(paras)[:2500]
    d = meta(h, "og:description")
    if len(text) < 120 and len(d) > len(text):
        text = d
    return {"link": url, "title": title, "text": text, "img": meta(h, "og:image"), "ts": ts_of(h)}


def find_links(site):
    seen, out = set(), []
    for page in site["pages"]:
        try:
            h = get(page)
        except Exception as e:
            print("  cannot open", page, "-", e)
            continue
        found = re.findall(site["pattern"], h)
        print("  %s -> %d links" % (page, len(found)))
        for p in found:
            u = p if p.startswith("http") else site["base"] + p
            if u not in seen:
                seen.add(u)
                out.append(u)
    return out


def post(site, key, payload):
    req = urllib.request.Request(
        site + "/api/ingest", data=json.dumps(payload).encode(), method="POST",
        headers={"Content-Type": "application/json", "x-key": key, "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"error": "HTTP %d %s" % (e.code, e.read()[:150].decode("utf-8", "replace"))}
    except Exception as e:
        return {"error": str(e)}


def main():
    conf = {}
    if os.path.exists(CONF):
        conf = json.load(open(CONF))
    if not conf.get("key"):
        conf["key"] = input("Paste your INGEST_KEY: ").strip()
        json.dump(conf, open(CONF, "w"))
        os.chmod(CONF, 0o600)
    site = conf.get("site", SITE)
    try:
        known = {x["link"] for x in json.loads(get(site + "/api/news?cat=latest")).get("items", [])}
    except Exception:
        known = set()

    for s in SITES:
        print(s["name"])
        links = [u for u in find_links(s) if u not in known][: s["count"]]
        print("  new stories to fetch:", len(links))
        items = []
        for u in links:
            try:
                a = article(u)
                if a["title"]:
                    items.append(a)
                    print("   +", a["title"][:70])
            except Exception as e:
                print("   x", u, "-", e)
            time.sleep(1)
        added = 0
        for i in range(0, len(items), 4):
            r = post(site, conf["key"], {"src": s["name"], "cat": s["cat"], "items": items[i:i + 4]})
            if r.get("error"):
                print("  site said:", r["error"])
                if "403" in r["error"]:
                    print("  The key was refused. Delete ~/.tolo.json and run again.")
                break
            added += r.get("added", 0)
        print("  added to site:", added)


if __name__ == "__main__":
    main()
