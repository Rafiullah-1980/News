"""Reads free e-paper page images with Gemini. Stories are sent hidden, for approval in Admin.
Papers are listed in phone/epapers.txt as: name | e-paper address | pages"""
import base64, hashlib, html, json, os, re, sys, time, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone
import autonews as a

SEEN = os.path.expanduser("~/.epaper_seen.json")
MAX_PAGES = 12  # per run, to stay inside Gemini's free limit
ASK = ("This is a newspaper page. Pick up to 3 important news stories (no adverts, opinion or notices). For each, "
       "write the headline and a summary of 4 to 7 sentences IN YOUR OWN WORDS, in the page's language. Use only "
       "text you can read clearly; skip a story if names or numbers are unclear. Return a JSON list with keys "
       "title, summary, cat ('country' for Pakistan, otherwise 'international'), date (the issue date printed "
       "on the page as YYYY-MM-DD, or empty). Return [] if this is not a newspaper page.")


def read_page(image, mime):
    body = json.dumps({"contents": [{"parts": [{"text": ASK}, {"inlineData": {
        "mimeType": mime, "data": base64.b64encode(image).decode()}}]}],
        "generationConfig": {"responseMimeType": "application/json", "maxOutputTokens": 16384}}).encode()
    for model in ("gemini-3.5-flash", "gemini-3.5-flash-lite"):
        try:
            req = urllib.request.Request(
                "https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent" % model, data=body,
                headers={"Content-Type": "application/json", "x-goog-api-key": os.environ["GEMINI_API_KEY"]})
            with urllib.request.urlopen(req, timeout=120) as r:
                parts = json.load(r)["candidates"][0]["content"]["parts"]
            return json.loads("".join(p.get("text", "") for p in parts if not p.get("thought")))
        except Exception as e:
            print("  ", model, "could not read the page:", e)
            time.sleep(20)
    return None


def links(url, page):
    found = re.findall(r"""(?:src|href|data-src|data-original|data-large|data-zoom-image)\s*=\s*["']([^"']+)""", page)
    found += [x.split()[0] for v in re.findall(r"""srcset\s*=\s*["']([^"']+)""", page) for x in v.split(",") if x.split()]
    return list(dict.fromkeys(urllib.parse.urljoin(url, urllib.parse.quote(html.unescape(u), safe=":/%?=&#,+")) for u in found))


def page_files(url, page, today):
    """Likely newspaper pages: PDFs and large pictures, today's date first."""
    dates = [today.strftime(f) for f in ("%d-%m-%Y", "%Y-%m-%d", "%d%m%Y", "%Y%m%d", "/%Y/%m/%d", "%d_%m_%Y")]
    files = [u for u in links(url, page) if re.search(r"(?i)\.(jpe?g|png|webp|pdf)($|\?)", u)
             and not re.search(r"(?i)logo|icon|avatar|banner|advert|thumb|\d{2,3}x\d{2,3}\.", u)]
    return sorted(files, key=lambda u: not any(d in u for d in dates))[:8]


def find_papers(cfg, known):
    """E-paper links on the home pages of publishers that Google News names."""
    out = []
    for cat, feed in a.feeds(cfg).items():
        try:
            for i in a.from_google(a.get(feed), cat, cfg):
                home = i.get("home")
                if not home or home in known or len(out) >= 4 or len(known) > 40:
                    continue
                known.add(home)
                try:
                    for u in links(home, a.get(home).decode("utf-8", "replace")):
                        if re.search(r"(?i)e-?paper", u) and not re.search(r"(?i)\.(jpe?g|png|css|js)", u):
                            out.append([i["src"], u, "3"])
                            break
                except Exception:
                    pass
        except Exception as e:
            print("Could not look for more e-papers:", e)
    return out


def main(test):
    conf = a.load(a.CONF, {})
    cfg = a.api(conf, "bot").get("bot")
    if not cfg or cfg["on"] != "yes":
        print("Bot is off, or settings could not be read.")
        return
    seen = a.load(SEEN, [])
    today = datetime.now(timezone(timedelta(hours=5)))
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "epapers.txt"), encoding="utf-8") as f:
        papers = [[x.strip() for x in line.split("|")] for line in f if "|" in line and not line.startswith("#")]
    papers += find_papers(cfg, {p[1] for p in papers})
    used, this_run = 0, set()
    for name, base, pages in papers:
        queue, visited, done = [base], set(), 0
        while queue and done < int(pages) and len(visited) < 12 and used < MAX_PAGES:
            url = queue.pop(0)
            if url in visited:
                continue
            visited.add(url)
            try:
                page = a.get(url).decode("utf-8", "replace")
            except Exception as e:
                print(name, "- cannot open:", e)
                continue
            # other pages of the same issue
            queue += [u for u in links(url, page) if u.startswith(base.rstrip("/"))
                      and re.search(r"(?i)(page(no)?[=/_-]\d+)", u)]
            image = None
            for u in page_files(url, page, today):
                try:
                    data = a.get(u)
                except Exception:
                    continue
                if 120000 < len(data) < 14000000:  # smaller files are not readable pages
                    image, mime = data, ("application/pdf" if data[:4] == b"%PDF" else
                                         "image/png" if data[:4] == b"\x89PNG" else
                                         "image/webp" if data[8:12] == b"WEBP" else "image/jpeg")
                    break
            if image is None:
                continue
            key = hashlib.sha1(image).hexdigest()
            if key in this_run:
                continue
            this_run.add(key)
            done += 1
            if key in seen:
                continue
            used += 1
            stories = read_page(image, mime)
            if stories is None:
                continue
            items = [{"title": s["title"], "text": s["summary"], "link": "%s%sstory=%d-%s" % (url, "&" if "?" in url else "?", k, key[:8]), "img": "",
                      "src": (name + " e-paper")[:40], "ts": int(time.time() * 1000), "hide": True,
                      "cat": "international" if s.get("cat") == "international" else "country"}
                     for k, s in enumerate(stories[:3], 1)
                     if s.get("title") and (not s.get("date") or str(s["date"])[:10] >= (today - timedelta(days=2)).strftime("%Y-%m-%d"))
                     and len(s.get("summary", "")) >= 150
                     and not a.has(s["title"] + " " + s["summary"], a.listed(cfg["blockWords"]))]
            for i in items:
                print(" +", name, "|", i["title"][:70])
            if test:
                continue
            ok = True
            for k in range(0, len(items), 2):
                res = a.api(conf, "ingest", {"src": name, "items": items[k:k + 2]})
                if res.get("error"):
                    print("Site said:", res["error"])
                    ok = False
                    break
                print("Added (hidden):", res.get("added"))
            if ok:
                seen.append(key)
                with open(SEEN, "w") as f:
                    json.dump(seen[-200:], f)


if __name__ == "__main__":
    main("--test" in sys.argv)
