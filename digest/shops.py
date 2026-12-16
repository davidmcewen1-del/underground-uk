"""Record shops' new releases: what the staff of chosen shops put in this week, worldwide.

Each shop's own new-in page, read as the shop publishes it (all their robots.txt rules allow
it). Every record comes back as {artist, title, label, review, pick, url, styles}; the run
ranks them by your taste, then looks them up on Bandcamp, as it does with the radio plays.

- Piccadilly Records (Manchester): counter/catalogue.php?weekno=0&genre=<n>, a staff review on
  every record and a "Genre pick of the week".
- Hard Wax (Berlin): /this-week/, with its famously short reviews.
- Rush Hour (Amsterdam): /new-this-week.
- Clone (Rotterdam): /all/new, with a description and style tags.
- Redeye Records (Sheffield): /<section>/new-releases, one page per section.
- Juno (London): /<style>/this-week/, the first page (50 records) of each style, read 5 seconds
  apart as its robots.txt asks. No reviews, so it relies on your taste for the order.
(Phonica, Norman Records and Bleep block automated readers, so they're left out.)
"""
import html
import re
from urllib.parse import unquote_plus

from .util import PoliteSession, norm

PICCADILLY = "https://www.piccadillyrecords.com/counter/catalogue.php"
PICCADILLY_STYLES = {
    6: ["house", "techno", "electronic", "ambient"], 8: ["funk", "soul", "jazz", "broken beat"],
    9: ["drum & bass", "jungle", "uk garage", "bass"], 10: ["hip-hop", "rap", "r&b"],
    22: ["disco", "boogie", "italo"], 23: ["reggae", "dub", "dancehall"], 24: ["balearic", "downtempo", "ambient"],
    26: ["world", "afro", "latin"],
}
REDEYE_STYLES = {
    "drum-and-bass": ["drum & bass", "jungle"], "bass-music": ["bass", "uk garage", "dubstep"],
    "house-disco": ["house", "disco"], "funk-hip-hop-soul": ["funk", "soul", "hip-hop"],
    "balearic-and-downtempo": ["balearic", "downtempo"], "reggae": ["reggae", "dub"],
    "techno-electro": ["techno", "electro"], "experimental": ["experimental", "ambient"],
}
JUNO_STYLES = {
    "house": ["house"], "deep-house": ["deep house", "house"], "techno-music": ["techno"],
    "drumandbass": ["drum & bass", "jungle"], "garage": ["uk garage"], "bass": ["bass"],
    "disco": ["disco"], "broken-beat": ["broken beat"], "jazz": ["jazz"], "soul": ["soul"],
    "hip-hop": ["hip-hop"], "electro": ["electro"], "leftfield": ["leftfield", "electronic"],
    "downtempo": ["downtempo", "balearic"],
}
JUNO_COUNTRY = re.compile(r"\s+(US|UK|Germany|France|Italy|Netherlands|Holland|Japan|Spain|Belgium|Sweden|"
                          r"Canada|Australia|Switzerland|Austria|Denmark|Norway|Portugal|Greece|Poland|Europe)$")
# "Hip Harp - 2026 Reissue" -> "Hip Harp", for the Bandcamp search
EDITION = re.compile(r"\s+[-(\[][^()\[\]]*?\b(reissue|repress|remaster(ed)?|edition|deluxe|limited|anniversary)\b.*$", re.I)


def _text(fragment):
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", fragment or ""))).strip()


def _find(pattern, text):
    m = re.search(pattern, text, re.S)
    return _text(m.group(1)) if m else ""


SAME_STYLE = {"drum and bass": "drum & bass", "dnb": "drum & bass", "electronix": "electronic",
              "electronica": "electronic", "hip hop": "hip-hop", "nu disco": "disco"}


def _record(artist, title, label="", review="", pick=False, url="", styles=()):
    title = EDITION.sub("", title).strip() or title
    styles = list(dict.fromkeys(SAME_STYLE.get(s.strip().lower(), s.strip().lower()) for s in styles))
    return {"artist": artist, "title": title, "label": label, "review": review[:400], "pick": pick,
            "url": url, "styles": list(styles)}


class Shops:
    def __init__(self, cfg):
        self.cfg = cfg
        self.http = PoliteSession(cfg.get("delay_seconds", 1.5))
        self.slow = PoliteSession(5)  # for Juno: its robots.txt asks for 5 seconds between pages

    def new_releases(self, shop):
        """This week's records at one shop in config, without repeats."""
        for kind in ("piccadilly", "hardwax", "rushhour", "clone", "redeye", "juno", "shopify"):
            if kind in shop:
                records = getattr(self, "_" + kind)(shop[kind])
                break
        else:
            return []
        seen, out = set(), []
        for r in records:
            sig = (r["artist"].lower(), r["title"].lower())
            if r["artist"] and r["title"] and sig not in seen:
                seen.add(sig)
                out.append(r)
        return out

    def _shopify(self, url):
        """A shop on Shopify (its public product list): records added in the last fortnight.
        The artist is the product's vendor, its tags are the styles."""
        from datetime import datetime, timedelta, timezone
        since = (datetime.now(timezone.utc) - timedelta(days=14)).isoformat()
        data = self.http.get(url.rstrip("/") + "/products.json", params={"limit": 250}).json()
        records = []
        for p in data.get("products", []):
            if (p.get("published_at") or "") < since[:10] or (p.get("product_type") or "Music") not in ("Music", "Album", "Vinyl", ""):
                continue
            title = re.split(r"\s+[–—-]\s+(?:Vinyl|CD|Cassette|LP|12|7|10|2LP|3LP)\b", p.get("title") or "")[0].strip()
            artist = (p.get("vendor") or "").replace("\u200e", "").strip()
            if " - " in title and norm(artist) in ("", "various artists", "various"):
                artist, title = title.split(" - ", 1)
            tags = p.get("tags") or []
            if isinstance(tags, str):
                tags = [t.strip() for t in tags.split(",")]
            records.append(_record(artist, title, styles=[t for t in tags if t and not re.match(r"^[A-Z0-9]+\d", t)],
                                   url=f"{url.rstrip('/')}/products/{p.get('handle')}"))
        return records

    def _piccadilly(self, genres):
        records = []
        for genre in genres:
            page = self.http.get(PICCADILLY, params={"weekno": 0, "genre": genre}).text
            page = re.split(r"<h2[^>]*>\s*Just In\s*</h2>", page)[0]  # then come "Just In" and pre-sales
            for item in page.split('<article class="stock-item"')[1:]:
                link = re.search(r'href="(https://www\.piccadillyrecords\.com/\d+/[^"]+)"', item)
                records.append(_record(
                    _find(r'stock-item-artist">(.*?)</h3>', item), _find(r'class="stock-item-title">(.*?)</h4>', item),
                    _find(r'label=1">(.*?)</a>', item),
                    _find(r'class="stock-item-description-text-inner[^"]*">(.*?)</div>', item),
                    "stock-item-overlay_newpick" in item, html.unescape(link.group(1)) if link else "",
                    PICCADILLY_STYLES.get(genre, [])))
        return records

    def _hardwax(self, url):
        page = self.http.get(url).text
        records = []
        for item in page.split("<article ")[1:]:
            heading = re.search(r"<h2[^>]*>(.*?)</h2>(.*)", item, re.S)
            if not heading:
                continue
            artist, _, title = _text(heading.group(1)).partition(": ")
            link = re.search(r'href="(/\d+/[^"]+/)"', item)
            records.append(_record(artist, title, _find(r'href="/label/[^"]*/"[^>]*>(.*?)</a>', item),
                                   _find(r"<p[^>]*>(.*?)</p>", heading.group(2)), False,
                                   "https://hardwax.com" + link.group(1) if link else "",
                                   ["techno", "house", "electronic"]))
        return records

    def _rushhour(self, url):
        page = self.http.get(url).text
        records = []
        for row in page.split("<tr")[1:]:
            cell = lambda name: _find(rf'views-field-{name}">(.*?)</td>', row)
            link = re.search(r'href="(/record/[^"]+)"', row)
            if cell("field-artist"):
                records.append(_record(cell("field-artist").title(), cell("title").title(), cell("field-label").title(),
                                       url="https://www.rushhour.nl" + link.group(1) if link else "",
                                       styles=["house", "disco", "jazz", "electronic"]))
        return records

    def _clone(self, url):
        page = self.http.get(url).text
        records = []
        for item in page.split("release row normal no-gutter")[1:]:
            link = re.search(r'href="(https://clone\.nl/item\d+\.html)"', item)
            review = re.sub(r"\s*more\.\.\.\s*$", "", _find(r"<p class='itemDescr'>(.*?)</p>", item))
            records.append(_record(_find(r"<h2>(.*?)</h2>", item), _find(r"<h3>(.*?)</h3>", item),
                                   _find(r'itemprop="recordLabel">(.*?)</span>', item), review, False,
                                   link.group(1) if link else "",
                                   [t.lower() for t in re.findall(r'class="fa fa-tags"></i>\s*([^<]+)<', item)]))
        return records

    def _redeye(self, sections):
        records = []
        for section in sections:
            page = self.http.get(f"https://www.redeyerecords.co.uk/{section}/new-releases").text
            for item in page.split('class="releaseGrid grid')[1:]:
                artist, _, title = _find(r'<p class="artist">(.*?)</p>', item).partition(" - ")
                title = title.split(" - ")[0]  # then comes the pressing: "Transparent Green 140g 2xLP..."
                link = re.search(r"href='(https://www\.redeyerecords\.co\.uk/vinyl/[^']+)'", item)
                records.append(_record(artist, title, _find(r"<p class=\"label\">.*?<a[^>]*>(.*?)</a>", item),
                                       url=link.group(1) if link else "", styles=REDEYE_STYLES.get(section, [])))
        return records

    def _juno(self, styles):
        records = []
        for style in styles:
            page = self.slow.get(f"https://www.juno.co.uk/{style}/this-week/").text
            for item in page.split('class="dv-item dv-item-music"')[1:]:
                item = re.sub(r'<span class="text-primary">.*?</span>', "", item)  # the format: (12" repress)
                parts = re.findall(r'<div class="vi-text[^"]*">(.*?)</div>', item, re.S)
                if len(parts) < 3:
                    continue
                # The artist link holds the name in its proper case ("Dan ANDREI" on the page)
                names = [unquote_plus(n) for n in re.findall(r'href="/artists/([^/"]+)/"', parts[0])]
                artist = " & ".join(names) if names else _text(parts[0])
                link = re.search(r'href="(/products/[^"]+)"', item)
                label = JUNO_COUNTRY.sub("", _text(parts[2])) or _text(parts[2])  # "Tresor Germany" -> "Tresor"
                records.append(_record(artist, _text(parts[1]), label,
                                       url="https://www.juno.co.uk" + link.group(1) if link else "",
                                       styles=JUNO_STYLES.get(style, [style.replace("-", " ")])))
        return records
