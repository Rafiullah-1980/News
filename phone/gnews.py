#!/usr/bin/env python3
"""Get headlines of blocked sites via Google News RSS, using THIS phone's connection,
then send them to your site (same key/site as tolo.py).  Run:  python ~/news/phone/gnews.py"""
import json, os, re, html, subprocess, urllib.request, urllib.error
from email.utils import parsedate_to_datetime

SITE = "https://true-news.pages.dev"
CONF = os.path.expanduser("~/.tolo.json")
UA = "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36"
SITES = [
    {"name": "Tolo news", "cat": "international", "domain": "tolonews.com", "count": 8,
     "junk": r"^TOLOnews\b|Breaking News, Sports and Politics"},
    {"name": "Bakhtar News", "cat": "country", "domain": "bakhtarnews.af", "count": 8,
     "junk": r"Bakhtar News Agency|True voice of|Admin Panel"},
]


def get(url, timeout=25):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read().decode("utf-8", "replace")
    except Exception as first:
        try:
            c = subprocess.run(["curl", "-sfL", "--max-time", str(timeout), "-A", UA, url], capture_output=True)
        except Exception:
            raise first
        if c.returncode != 0 or not c.stdout:
            raise first
        return c.stdout.decode("utf-8", "replace")


def clean(x):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", x or ""))).strip()


def tag(b, n):
    m = re.search(r"<%s[^>]*>([\s\S]*?)</%s>" % (n, n), b)
    return m.group(1) if m else ""


def headlines(s):
    url = "https://news.google.com/rss/search?q=site:%s&hl=en-US&gl=US&ceid=US:en" % s["domain"]
    xml = get(url)
    out = []
    for m in re.finditer(r"<item[\s>][\s\S]*?</item>", xml):
        b = m.group(0)
        title = re.sub(r"\s+-\s+[^-]+$", "", clean(tag(b, "title")))
        link = clean(tag(b, "link"))
        if not link.startswith("http") or len(title.split()) < 4:
            continue
        if re.match(r"(Tag|Category|RSS)\b|(new|news)\s+-\s", title, re.I):
            continue
        if s.get("junk") and re.search(s["junk"], title, re.I):
            continue
        try:
            ts = int(parsedate_to_datetime(clean(tag(b, "pubDate"))).timestamp() * 1000)
        except Exception:
            ts = 0
        out.append({"link": link, "title": title, "text": "", "img": "", "ts": ts})
    return out


def post(site, key, payload):
    req = urllib.request.Request(site + "/api/ingest", data=json.dumps(payload).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "x-key": key, "User-Agent": UA})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return {"error": "HTTP %d %s" % (e.code, e.read()[:150].decode("utf-8", "replace"))}
    except Exception as e:
        return {"error": str(e)}


def main():
    conf = json.load(open(CONF)) if os.path.exists(CONF) else {}
    if not conf.get("key"):
        conf["key"] = input("Paste your INGEST_KEY: ").strip()
        json.dump(conf, open(CONF, "w"))
        os.chmod(CONF, 0o600)
    site = conf.get("site", SITE)
    print("Posting to:", site)
    try:
        known = {x["link"] for x in json.loads(get(site + "/api/news?cat=latest")).get("items", [])}
    except Exception as e:
        known = set()
        print("  warning: cannot read", site, "-", e)
    for s in SITES:
        print(s["name"])
        try:
            items = [i for i in headlines(s) if i["link"] not in known][: s["count"]]
        except Exception as e:
            print("  Google News failed:", e)
            continue
        print("  new headlines:", len(items))
        for i in items:
            print("   +", i["title"][:70])
        added = 0
        for k in range(0, len(items), 4):
            r = post(site, conf["key"], {"src": s["name"], "cat": s["cat"], "items": items[k:k + 4]})
            if r.get("error"):
                print("  site said:", r["error"])
                if "403" in r["error"]:
                    print("  The key was refused. Delete ~/.tolo.json and run again.")
                break
            added += r.get("added", 0)
        print("  added to site:", added)


if __name__ == "__main__":
    main()
