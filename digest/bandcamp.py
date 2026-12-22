"""Bandcamp: the location-filtered Discover feed, label pages and album pages.

Bandcamp's robots.txt explicitly allows /api/discover/1/discover_web; album and
label pages are ordinary public pages. All requests go through PoliteSession.
"""
import html
import json
import re
from datetime import datetime
from urllib.parse import urljoin, urlsplit

import requests

from .util import PoliteSession, log, norm

DISCOVER = "https://bandcamp.com/api/discover/1/discover_web"
SEARCH = "https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic"
# Bandcamp's own app's data service: used only for labels on their own web address whose pages send a
# program round in a loop (bandcamp.com -> label.co.uk -> bandcamp.com ...), which a browser never sees.
APP_API = "https://bandcamp.com/api/mobile/24/"  # the site's own search box
GENRES = {
    1: "acoustic", 2: "alternative", 3: "ambient", 4: "blues", 5: "classical", 6: "comedy",
    7: "country", 9: "devotional", 10: "electronic", 11: "experimental", 12: "folk", 13: "funk",
    14: "hip-hop/rap", 15: "jazz", 16: "kids", 17: "latin", 18: "metal", 19: "pop", 20: "punk",
    21: "r&b/soul", 22: "reggae", 23: "rock", 24: "soundtrack", 25: "spoken word", 26: "world",
    27: "podcasts", 28: "audiobooks",
}
BANDCAMP_GENRES = set(GENRES.values())
SKIP_GENRES = {"podcasts", "audiobooks"}  # not music releases


def art_url(image_id, is_art=True):
    if not image_id:
        return None
    return f"https://f4.bcbits.com/img/{'a' if is_art else ''}{int(image_id):010d}_2.jpg"


FEAT_TAIL = re.compile(r"\s*[\(\[]?\b(?:feat\.?\s|ft\.|featuring\s).*$", re.I)


def _core(text):
    """A title for comparing: featured names, bracketed mix notes and edition words left out."""
    from .spotify import title_core
    return title_core(FEAT_TAIL.sub("", text or "") or text)


EDIT_WORDS = re.compile(r"[a-z]*(?:edit|mix|rmx|rework|bootleg|refix)\b|\b(?:intro|outro|clean|dirty|flip|blend)\b")


def _edit_words(text):
    """Words that mark a version (an edit, remix, DJ intro...): "original mix" doesn't count."""
    return set(EDIT_WORDS.findall(re.sub(r"original mix", "", (text or "").lower())))


def _title_ok(got, wanted, threshold):
    from .spotify import similar
    if not got or not wanted:
        return False
    return similar(got, wanted) >= threshold or got.replace(" ", "") == wanted.replace(" ", "")


def _artist_ok(band, wanted):
    """Same artist: alike, one inside the other, or one of several names ("A & B", "A, B")."""
    from .spotify import similar
    if not band or not wanted:
        return False
    if similar(band, wanted) >= 0.85 or band in wanted or wanted in band:
        return True
    if len(wanted) >= 5 and similar(band[:len(wanted)], wanted) >= 0.85:  # "A B" vs "A B and C D"
        return True
    split = re.compile(r"\s+(?:and|x|vs|with)\s+")
    return any(similar(a, b) >= 0.85 for a in split.split(band) for b in split.split(wanted))


def site_root(url):
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def label_key(url):
    """"bc:<subdomain>" for x.bandcamp.com, "bc:<host>" for labels on their own domain."""
    host = urlsplit(url if "://" in url else "https://" + url).netloc.lower()
    host = host[4:] if host.startswith("www.") else host
    return "bc:" + (host[:-len(".bandcamp.com")] if host.endswith(".bandcamp.com") else host)


def clean_url(url):
    return url.split("?")[0]


def _snake(obj):
    """{"itemUrl": .., "primaryImage": {"imageId": ..}} -> {"item_url": .., "primary_image": {"image_id": ..}}.
    Names already in snake_case are left as they are, so both feed formats work."""
    if isinstance(obj, dict):
        return {re.sub(r"(?<=[a-z0-9])([A-Z])", r"_\1", k).lower(): _snake(v) for k, v in obj.items()}
    return obj


def posted_by_label(account_name, album_artist):
    """A release posted by an account that isn't the artist is treated as a label release."""
    if not album_artist:
        return False
    a, b = norm(account_name), norm(album_artist)
    return bool(a and b) and a not in b and b not in a


def _text(fragment):
    text = re.sub(r"<br\s*/?>", "\n", re.sub(r"\s*\n\s*", " ", fragment or ""))
    text = html.unescape(re.sub(r"<[^>]+>", "", text))
    return re.sub(r"\n{3,}", "\n\n", "\n".join(line.strip() for line in text.splitlines())).strip()


def parse_label_page(page, base):
    """Everything useful on a Bandcamp /music page (or a release page, for single-release accounts)."""
    m = re.search(r'<meta property="og:site_name" content="([^"]*)"', page)
    name = html.unescape(m.group(1)) if m else None
    profile = {"bio": "", "websites": [], "image": None, "location": None}
    m = re.search(r'id="bio-text"[^>]*>(.*?)</p>', page, re.S)
    if m:
        profile["bio"] = _text(m.group(1))[:1500]
    m = re.search(r'<ol id="band-links">(.*?)</ol>', page, re.S)
    if m:
        profile["websites"] = [{"url": html.unescape(u), "text": _text(t)}
                               for u, t in re.findall(r'href="([^"]+)"[^>]*>(.*?)</a>', m.group(1), re.S)][:6]
    m = re.search(r'class="popupImage" href="([^"]+)"', page) or re.search(r'<img[^>]+class="band-photo"[^>]+src="([^"]+)"', page)
    if m:
        profile["image"] = m.group(1)
    m = re.search(r'<span class="location secondaryText">([^<]*)<', page)
    if m:
        profile["location"] = html.unescape(m.group(1)).strip() or None
    if re.search(r"/(album|track)/", urlsplit(base).path):
        return {"name": name, "urls": [clean_url(base)], "profile": profile, "catalogue": []}
    catalogue = []
    for item in re.findall(r'<li data-item-id="(?:album|track)-\d+".*?</li>', page, re.S):
        item_id = re.search(r'data-item-id="(album|track)-(\d+)"', item)
        href = re.search(r'<a href="([^"]+)"', item)
        if not item_id or not href:
            continue
        title = re.search(r'<p class="title">(.*?)(?:<br>|</p>)', item, re.S)
        artist = re.search(r'class="artist-override">(.*?)</span>', item, re.S)
        img = re.search(r'<img[^>]+(?:data-original|src)="([^"]+)"', item)
        art = img.group(1) if img and "/img/" in img.group(1) else None
        catalogue.append({"title": _text(title.group(1)) if title else "", "artist": _text(artist.group(1)) if artist else name,
                          "url": clean_url(urljoin(base, html.unescape(href.group(1)))), "art": art,
                          "player": f"bc:{item_id.group(1)}:{item_id.group(2)}"})
    extra = re.search(r'data-client-items="([^"]+)"', page)
    if extra:
        for it in json.loads(html.unescape(extra.group(1))):
            if it.get("page_url"):
                catalogue.append({"title": it.get("title") or "", "artist": it.get("artist") or name,
                                  "url": clean_url(urljoin(base, it["page_url"])), "art": art_url(it.get("art_id")),
                                  "player": f"bc:{it.get('type') or 'album'}:{it['id']}" if it.get("id") else None})
    urls = [urljoin(base, u) for u in re.findall(r'href="((?:https?://[^"/]+)?/(?:album|track)/[^"?#]+)', page)]
    urls += [c["url"] for c in catalogue]
    seen = set()
    catalogue = [c for c in catalogue if not (c["url"] in seen or seen.add(c["url"]))]
    return {"name": name, "urls": list(dict.fromkeys(clean_url(u) for u in urls)), "profile": profile,
            "catalogue": catalogue}


class Bandcamp:
    def __init__(self, cfg):
        self.cfg = cfg
        self.http = PoliteSession(cfg["delay_seconds"], {"Content-Type": "application/json"})
        self._bands = {}      # web address host -> Bandcamp band id (for the looping ones)
        self._tralbums = {}   # release URL -> its details from the app's data service

    # --- Labels on their own web address that loop: the app's data service instead -------
    def _band_id(self, url, name=None):
        host = (urlsplit(url).hostname or "").lower()
        if host in self._bands:
            return self._bands[host]
        found = None
        parts = [p for p in host.split(".") if p not in ("www", "music", "shop", "store", "records", "co", "uk", "com", "net", "org", "xyz", "io")]
        for q in [n for n in (name, max(parts, key=len) if parts else None, host.split(".")[0]) if n]:
            try:
                res = self.http.post(SEARCH, json={"search_text": q, "search_filter": "b", "full_page": False}).json()
            except Exception:
                continue
            for r in (res.get("auto") or {}).get("results") or []:
                if (urlsplit(r.get("item_url_root") or "").hostname or "").lower() == host:
                    found = r.get("id")
                    break
            if found:
                break
        self._bands[host] = found
        return found

    def _tralbum(self, band_id, item):
        d = self.http.post(APP_API + "tralbum_details", json={
            "band_id": band_id, "tralbum_type": "t" if item.get("item_type") == "track" else "a", "tralbum_id": item["item_id"]}).json()
        if d.get("bandcamp_url"):
            self._tralbums[clean_url(d["bandcamp_url"])] = d
        return d

    def _label_music_app(self, label_url, newest=6):
        """A looping label's name and newest releases, from the app's data service (the same shape as its page)."""
        band_id = self._band_id(label_url)
        if not band_id:
            raise RuntimeError(f"{label_url} loops and isn't found on Bandcamp's search")
        band = self.http.post(APP_API + "band_details", json={"band_id": band_id}).json()
        items = sorted(band.get("discography") or [], key=lambda i: _app_date(i.get("release_date")) or "", reverse=True)
        urls, catalogue = [], []
        for it in items[:newest]:
            d = self._tralbum(band_id, it)
            if d.get("bandcamp_url"):
                urls.append(clean_url(d["bandcamp_url"]))
                catalogue.append({"title": it.get("title") or "", "artist": it.get("artist_name") or band.get("name") or "",
                                  "url": clean_url(d["bandcamp_url"]), "art": art_url(it.get("art_id")),
                                  "player": f"bc:{it.get('item_type') or 'album'}:{it['item_id']}"})
        log.info("Bandcamp label %s: read through the app's data service (its page loops)", band.get("name"))
        profile = {"bio": band.get("bio") or "", "websites": [], "image": None, "location": band.get("location")}
        return {"name": band.get("name") or "", "urls": urls, "profile": profile, "catalogue": catalogue}

    def _album_app(self, url):
        """A looping release page's details, from the app's data service."""
        d = self._tralbums.get(clean_url(url))
        if not d:
            band_id = self._band_id(url)
            if not band_id:
                return None
            band = self.http.post(APP_API + "band_details", json={"band_id": band_id}).json()
            slug = urlsplit(url).path.rstrip("/").split("/")[-1]
            match = next((it for it in band.get("discography") or [] if _slugify(it.get("title")) == slug), None)
            if not match:
                return None
            d = self._tralbum(band_id, match)
        band = d.get("band") or {}
        when = d.get("release_date")
        return {
            "item_id": d.get("id"),
            "title": d.get("title") or "",
            "artist": d.get("tralbum_artist") or band.get("name") or "",
            "account": band.get("name") or "",
            "account_url": None,
            "record_label": d.get("label"),
            "city": next(((t.get("geoname") or {}).get("fullname") for t in d.get("tags") or [] if t.get("isloc")), None),
            "tags": [t["name"].lower() for t in d.get("tags") or [] if t.get("name")],
            "artwork": art_url(d.get("art_id")),
            "release_date": datetime.utcfromtimestamp(when).date().isoformat() if isinstance(when, (int, float)) else None,
            "streams": sum(1 for t in d.get("tracks") or [] if t.get("streaming_url")),
        }

    # --- Search: find a Discogs release on Bandcamp ------------------------
    def search_release(self, artist, title):
        """{"url", "kind", "id"} for the Bandcamp album or track matching artist and title, or None."""
        from .spotify import VARIOUS, title_core  # same matching rules as Spotify
        various = norm(artist) in VARIOUS
        queries = [title] if various else [f"{artist} {title}", title]  # title alone finds label-posted reissues
        page_checks = [2]  # albums opened to read their artist (label-posted reissues): at most 2 a search
        for n, query in enumerate(queries):
            data = self.http.post(SEARCH, json={"search_text": query, "search_filter": "", "full_page": False,
                                                "fan_id": None}).json()
            results = data.get("auto", {}).get("results", [])
            found = self._pick(results, artist, title, various, page_checks)
            if not found and not various and n == 0:  # radio listings sometimes swap artist and title
                found = self._pick(results, title, artist, False, [0])
            if found:
                return found
        return None

    def _pick(self, results, artist, title, various, page_checks):
        """The first search result that is this artist's track or album. A result's name may be
        "Artist - Title" (posted by a label), and its account may be a label: then the page
        itself is read for the artist."""
        wanted_title, wanted_artist = _core(title), norm(artist)
        for item in results:
            if item.get("type") not in ("a", "t") or not item.get("id") or not item.get("item_url_path"):
                continue
            name = item.get("name", "")
            names = [(name, "")]
            if " - " in name:  # "Artist - Title" or "Title - Some Remix"
                left, right = name.split(" - ", 1)
                names += [(right, left), (left, "")]
            match = next((who for n, who in names
                          if _title_ok(_core(n), wanted_title, 0.9 if various else 0.85)), None)
            if match is None:
                continue
            if _edit_words(name) - _edit_words(title):  # someone's edit or remix, not the record played
                continue
            ok = various or _artist_ok(norm(item.get("band_name", "")), wanted_artist) \
                or (match and _artist_ok(norm(match), wanted_artist))
            if not ok and page_checks[0] > 0:
                page_checks[0] -= 1
                try:
                    d = self.album_details(clean_url(item["item_url_path"]))
                    ok = bool(d) and (_artist_ok(norm(d["artist"]), wanted_artist) or any(
                        _artist_ok(norm(t.split(" - ", 1)[0]), wanted_artist)
                        for t in (d["title"], d.get("in_album") or "") if " - " in t))
                except Exception as exc:
                    log.warning("Bandcamp page %s failed: %s", item["item_url_path"], exc)
            if ok:
                return {"url": clean_url(item["item_url_path"]),
                        "kind": "album" if item["type"] == "a" else "track", "id": int(item["id"])}
        return None

    # --- Discover feed -------------------------------------------------
    def discover_city(self, city, since, today, tag=None, pages=None):
        """Releases from one place dated since `since`, plus upcoming ones (flagged). With `tag`,
        only releases with that style tag (e.g. "soul" across the whole UK)."""
        found, cursor, quiet_pages = [], "*", 0
        for _ in range(pages or self.cfg["pages_per_city"]):
            body = {"category_id": 0, "tag_norm_names": [tag] if tag else [], "geoname_id": city["geoname_id"],
                    "slice": "new", "time_facet_id": None, "cursor": cursor, "size": 60,
                    "include_result_types": ["a"]}
            data = self.http.post(DISCOVER, data=json.dumps(body)).json()
            hits = 0
            for item in data.get("results", []):
                rel = self._from_discover(item, city["name"])
                if not rel or rel["release_date"] < since:
                    continue
                rel["upcoming"] = rel["release_date"] > today
                found.append(rel)
                hits += 1
            quiet_pages = 0 if hits else quiet_pages + 1
            cursor = data.get("cursor")
            if not cursor or quiet_pages >= 2:
                break
        return found

    def _from_discover(self, item, city_name):
        item = _snake(item)  # Bandcamp switched the feed to camelCase names (itemUrl...) in late 2026
        if not item.get("item_url") or not item.get("release_date"):
            return None
        genre = GENRES.get(item.get("band_genre_id"))
        if genre in SKIP_GENRES:
            return None
        account = item.get("band_name") or ""
        album_artist = item.get("album_artist")
        is_label = posted_by_label(account, album_artist)
        image = item.get("primary_image") or {}
        return {
            "key": f"bc:{item['item_id']}",
            "source": "bandcamp",
            "title": item.get("title") or "",
            "artist": album_artist or account,
            "label": account if is_label else None,
            "label_url": site_root(item["band_url"]) if is_label and item.get("band_url") else None,
            "self_released": not is_label,
            "city": item.get("band_location") or city_name,
            "genre": genre,
            "tags": [genre] if genre else [],
            "artwork": art_url(image.get("image_id"), image.get("is_art", True)),
            "release_date": item["release_date"][:10],
            "bandcamp_url": clean_url(item["item_url"]),
            "discogs_url": None,
            "spotify_url": None,
            "enriched": False,
        }

    # --- Label pages ----------------------------------------------------
    def label_page(self, label_url):
        """(label name, album/track URLs on its /music page in page order, newest first)."""
        page = self.label_music(label_url)
        return page["name"], page["urls"]

    def label_music(self, label_url):
        """A label's /music page: name, release URLs, and a profile (bio, links, picture, catalogue)."""
        try:
            resp = self.http.get(label_url.rstrip("/") + "/music")
        except requests.TooManyRedirects:
            return self._label_music_app(label_url)
        return parse_label_page(resp.text, resp.url)

    # --- Album pages ----------------------------------------------------
    def album_details(self, url):
        """Metadata from an album/track page's JSON-LD block."""
        if clean_url(url) in self._tralbums:
            return self._album_app(url)
        try:
            page = self.http.get(url).text
        except requests.TooManyRedirects:
            return self._album_app(url)
        m = re.search(r'<script type="application/ld\+json">\s*(.*?)\s*</script>', page, re.S)
        if not m:
            return None
        ld = json.loads(m.group(1))
        publisher = ld.get("publisher") or {}
        by_artist = ld.get("byArtist") or {}
        record_label = ld.get("recordLabel")
        if isinstance(record_label, dict):
            record_label = record_label.get("name")
        item_id = None
        for rel in ld.get("albumRelease") or []:
            for prop in rel.get("additionalProperty") or []:
                if prop.get("name") == "item_id":
                    item_id = prop.get("value")
            if item_id:
                break
        if not item_id:
            for prop in ld.get("additionalProperty") or []:
                if prop.get("name") == "track_id":
                    item_id = prop.get("value")
        released = None
        if ld.get("datePublished"):
            try:
                released = datetime.strptime(ld["datePublished"][:11], "%d %b %Y").date().isoformat()
            except ValueError:
                pass
        keywords = ld.get("keywords") or []
        if isinstance(keywords, str):
            keywords = [k.strip() for k in keywords.split(",")]
        return {
            "item_id": item_id,
            "title": ld.get("name") or "",
            "artist": by_artist.get("name") or publisher.get("name") or "",
            "account": publisher.get("name") or "",
            "in_album": (ld.get("inAlbum") or {}).get("name") or "",  # a track's album: "Artist - Album" on label pages
            "account_url": publisher.get("@id"),
            "record_label": record_label,
            "city": (publisher.get("foundingLocation") or {}).get("name"),
            "tags": [k.lower() for k in keywords if k],
            "artwork": ld.get("image").replace("_10.jpg", "_2.jpg") if isinstance(ld.get("image"), str) else None,
            "release_date": released,
            # Tracks with audio to play: none on a pre-order before its previews go up, or when
            # the artist has turned streaming off
            "streams": len(re.findall(r'(?:"|&quot;)file(?:"|&quot;):\{', page)),
        }

    def release_from_page(self, url, label=None, label_url=None):
        """Build a release dict straight from an album page (used for label-page finds)."""
        d = self.album_details(url)
        if not d or not d["item_id"] or not d["release_date"]:
            return None
        place = norm((d["city"] or "").split(",")[0])
        tags = [t for t in d["tags"] if norm(t) != place]
        genre = next((t for t in tags if t in BANDCAMP_GENRES), None)
        return {
            "key": f"bc:{d['item_id']}",
            "source": "bandcamp",
            "title": d["title"],
            "artist": d["artist"],
            "label": label or d["account"],
            "label_url": label_url,
            "self_released": False,
            "city": d["city"] or "UK",
            "genre": genre,
            "tags": tags[:15],
            "artwork": d["artwork"],
            "release_date": d["release_date"],
            "bandcamp_url": url,
            "discogs_url": None,
            "spotify_url": None,
            "enriched": True,
            "streams": d["streams"],
        }

    def enrich(self, rel):
        """Add tags and any declared record label to a Discover-feed release."""
        if rel.get("enriched"):
            return rel
        try:
            d = self.album_details(rel["bandcamp_url"])
        except Exception as exc:  # keep the release with what we already know
            log.warning("Could not read %s: %s", rel["bandcamp_url"], exc)
            return rel
        if d:
            place = norm((rel["city"] or "").split(",")[0])
            tags = rel["tags"] + [t for t in d["tags"] if t not in rel["tags"] and norm(t) != place]
            rel["tags"] = tags[:15]
            if rel["self_released"] and d["record_label"] and norm(d["record_label"]) != norm(rel["artist"]):
                rel["label"] = d["record_label"]
                rel["self_released"] = False
            if d["artwork"] and not rel.get("artwork"):
                rel["artwork"] = d["artwork"]
            rel["streams"] = d["streams"]  # 0: nothing to play here (vinyl/CD only, or streaming off)
        rel["enriched"] = True
        return rel


def _slugify(title):
    """Bandcamp's address for a release title: lower case, runs of other characters as one hyphen."""
    return re.sub(r"[^a-z0-9]+", "-", (title or "").lower()).strip("-")


def _app_date(text):
    """'14 Dec 2026 00:00:00 GMT' (the app's data service) -> '2026-12-14'."""
    try:
        return datetime.strptime((text or "")[:11], "%d %b %Y").date().isoformat()
    except ValueError:
        return None
