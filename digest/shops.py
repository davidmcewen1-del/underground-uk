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
"""
import html
import re

from .util import PoliteSession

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

    def new_releases(self, shop):
        """This week's records at one shop in config, without repeats."""
        for kind in ("piccadilly", "hardwax", "rushhour", "clone", "redeye"):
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
