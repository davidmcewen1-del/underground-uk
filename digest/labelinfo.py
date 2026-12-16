"""More about each label for its page: a Discogs profile (bio, picture, links) for labels found
through Discogs, and the opening of its Wikipedia article when there is one under the label's
own name. A batch is filled in at each hourly rebuild, liked labels first."""
import logging
import re
import time
from datetime import date, timedelta
from urllib.parse import quote

from .discogs import clean_name, discogs_text
from .util import PoliteSession

log = logging.getLogger(__name__)
WIKI = "https://en.wikipedia.org"
LABEL_WORDS = r"\b(records|recordings|recording|music|label|records ltd|ltd|limited|uk)\b"


def _bare(name):
    """'Mr Bongo Records' and 'mr bongo' -> 'mrbongo'; 'Jazz re:freshed' -> 'jazzrefreshed'."""
    name = re.sub(r"\s*\(.*?\)\s*", " ", (name or "").lower())
    name = re.sub(LABEL_WORDS, " ", name)
    return re.sub(r"[^a-z0-9]", "", name)


def wikipedia(http, name):
    """{"extract", "url", "title"} for the article named after this label, or None. The article
    has to be about a record label (or a music company) and carry the label's own name."""
    bare = _bare(name)
    if len(bare) < 3:
        return None
    found = http.get(f"{WIKI}/w/api.php", params={"action": "query", "list": "search", "srlimit": 5,
                                                   "format": "json", "srsearch": f"{name} record label"}).json()
    for hit in found.get("query", {}).get("search", []):
        if _bare(hit["title"]) != bare:
            continue
        page = http.get(f"{WIKI}/api/rest_v1/page/summary/{quote(hit['title'].replace(' ', '_'), safe='')}").json()
        text = f"{page.get('description') or ''} {page.get('extract') or ''}".lower()
        if page.get("type") != "standard" or not re.search(r"\b(record label|label|records|music company|imprint)\b", text):
            continue
        return {"title": page.get("title"), "extract": (page.get("extract") or "")[:1500],
                "url": (page.get("content_urls") or {}).get("desktop", {}).get("page") or f"{WIKI}/wiki/{quote(hit['title'])}"}
    return None


def discogs_profile(dg, label_id):
    d = dg._get(f"/labels/{label_id}")
    images = d.get("images") or []
    return {"bio": discogs_text(d.get("profile"))[:1500], "image": images[0].get("uri") if images else None,
            "websites": [{"url": u, "text": re.sub(r"^https?://(www\.)?", "", u).rstrip("/")}
                         for u in (d.get("urls") or []) if u.startswith("http")][:6],
            "location": None, "parent": clean_name((d.get("parent_label") or {}).get("name")) or None}


def fill(cfg, labels, digests, all_votes, dg, minutes=4, recheck_days=90):
    """Fill in a batch of label pages, within `minutes`. Returns how many were done."""
    meta = {r["key"]: r for w in digests.values() for r in w}
    count, liked = {}, set()
    for rel in meta.values():
        if rel.get("label_key") in labels:
            count[rel["label_key"]] = count.get(rel["label_key"], 0) + 1
    for k, v in all_votes.items():
        if v.get("vote", 0) > 0 and (meta.get(k) or {}).get("label_key"):
            liked.add(meta[k]["label_key"])
    stale = (date.today() - timedelta(days=recheck_days)).isoformat()
    todo = [k for k in count if (labels[k].get("about_checked") or "") < stale]
    todo.sort(key=lambda k: (k not in liked, not labels[k].get("followed"), -count[k]))
    http = PoliteSession(1.5)
    http.session.headers["User-Agent"] = "CrateDigging/1.0 (personal music site)"
    end, done = time.monotonic() + minutes * 60, 0
    for key in todo:
        if time.monotonic() > end:
            break
        entry = labels[key]
        try:
            if dg and entry.get("discogs_id") and not (entry.get("profile") or {}).get("bio"):
                old = entry.get("profile") or {}
                new = discogs_profile(dg, entry["discogs_id"])
                entry["profile"] = {**new, **{k: v for k, v in old.items() if v}}
            wiki = wikipedia(http, clean_name(entry.get("name")) or "")
            entry.setdefault("profile", {})["wiki"] = wiki
            entry["about_checked"] = date.today().isoformat()
            done += 1
        except Exception as exc:
            log.warning("Label info for %s failed: %s", entry.get("name"), exc)
    log.info("Label info: filled in %d label pages; %d still to do", done, max(0, len(todo) - done))
    return done


def check_catalogue(labels, bc, minutes=3):
    """Back-catalogue records with no audio on Bandcamp (merch bundles, vinyl-only, streaming off):
    each Bandcamp item's page is read once and its playable track count kept as "streams"."""
    end, done, silent = time.monotonic() + minutes * 60, 0, 0
    for entry in labels.values():
        for item in entry.get("catalogue") or []:
            if "streams" in item or "bandcamp.com" not in (item.get("url") or ""):
                continue
            if time.monotonic() > end:
                log.info("Catalogue audio check: %d checked (%d with no audio); more next time", done, silent)
                return done
            try:
                d = bc.album_details(item["url"])
            except Exception as exc:
                log.warning("Catalogue item %s failed: %s", item["url"], exc)
                continue
            item["streams"] = (d or {}).get("streams", 0)
            done += 1
            silent += item["streams"] == 0
    log.info("Catalogue audio check: %d checked (%d with no audio); all done", done, silent)
    return done
