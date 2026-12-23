"""More places to find records, each its own group on the week's page (switch any off in
config.toml [sources]):

- "Because you liked": the "you may also like" row on the Bandcamp pages of records you liked
  (other fans own both), kept when they fit your taste.
- "Bandcamp Daily": records written up by Bandcamp's own editors (Album of the Day, the monthly
  best-of columns, lists), from the genre pages of the styles you choose.
- "Artists you liked": new releases on the Bandcamp pages of artists whose records you liked.
"""
import html
import re
import time
from datetime import date, timedelta

from .bandcamp import site_root
from .util import PoliteSession, log, norm

DAILY = "https://daily.bandcamp.com"
RELEASE = re.compile(r"https://[a-z0-9-]+\.bandcamp\.com/(?:album|track)/[a-z0-9-]+")


def recommendations(page):
    """[(url, title, artist, kind)] from an album page's "you may also like" row: fans who also own
    it first ("cc"), then Bandcamp's other suggestions."""
    out = []
    for item in re.findall(r'<li class="recommended-album (footer-[a-z]+)"(.*?)</li>', page, re.S):
        kind, body = item
        link = re.search(r'class="album-link" href="([^"?]+)', body)
        title = re.search(r'data-albumtitle="([^"]*)"', body)
        artist = re.search(r'data-artist="([^"]*)"', body)
        if link:
            out.append((link.group(1), html.unescape(title.group(1)) if title else "",
                        html.unescape(artist.group(1)) if artist else "", kind))
    out.sort(key=lambda r: r[3] != "footer-cc")
    return out


class Sources:
    def __init__(self, run, bc):
        self.run, self.bc = run, bc
        self.cfg = run.cfg.get("sources", {})
        self.http = PoliteSession(1.5)

    def liked(self, all_votes=None):
        """Liked records that are on Bandcamp, newest like first: yours, or from the votes given."""
        meta = {r["key"]: r for w in self.run.digests.values() for r in w}
        votes = sorted(((v.get("at") or "", k) for k, v in (all_votes if all_votes is not None else self.run.all_votes or {}).items()
                        if v.get("vote", 0) > 0), reverse=True)
        return [meta[k] for _, k in votes if k in meta and meta[k].get("bandcamp_url")]

    def _release(self, url, seen):
        try:
            rel = self.bc.release_from_page(url)
        except Exception as exc:
            log.warning("Bandcamp page %s failed: %s", url, exc)
            return None
        if not rel or not rel.get("streams") or self.run.excluded(rel) or not self.run._take(rel, seen):
            return None
        rel["label_url"] = rel.get("label_url") or site_root(url)
        return rel

    # --- Because you liked ------------------------------------------------
    def because_you_liked(self, seen):
        """Bandcamp's "you may also like" row on the pages of liked records (its fans who own one also own
        these): yours, and each signed-in person's, whose finds go on their pages only ("for" them). A record
        several of someone's likes point to goes first; then the best for that person's taste."""
        if not self.cfg.get("because_you_liked", True):
            return []
        from .votes import Taste, person_tag
        # liked key -> {"at": date read, "urls": [suggestions], "for": [who has been given them]} ("" = you)
        cache = self.run.state.setdefault("recs_checked", {})
        stale = (date.today() - timedelta(days=self.cfg.get("recheck_days", 60))).isoformat()
        stop = time.monotonic() + 60 * self.cfg.get("because_minutes", 20)
        per_like, most = self.cfg.get("per_like", 8), self.cfg.get("because_max", 120)
        likers = [("", self.run.all_votes or {})] + [
            (person_tag(name), d.get("votes") or {}) for name, d in (getattr(self.run, "people", None) or {}).items()]
        found = {}  # who -> {url: [liked titles]}
        for who, votes_ in likers:
            for rel in self.liked(votes_):
                entry = cache.get(rel["key"])
                if isinstance(entry, str):  # (the old cache: a date, and only you had been given them)
                    entry = {"at": entry, "urls": None, "for": [""]}
                fresh = bool(entry) and entry["at"] > stale
                if fresh and who in entry["for"]:
                    continue
                if not fresh or entry["urls"] is None:
                    if time.monotonic() > stop:
                        break
                    try:
                        page = self.bc.http.get(rel["bandcamp_url"]).text
                    except Exception as exc:
                        log.warning("Bandcamp page %s failed: %s", rel["bandcamp_url"], exc)
                        continue
                    entry = {"at": self.run.today, "urls": [u for u, _, _, _ in recommendations(page)],
                             "for": entry["for"] if fresh else []}
                entry["for"] = sorted(set(entry["for"]) | {who})
                cache[rel["key"]] = entry
                for url in entry["urls"][:per_like]:
                    found.setdefault(who, {}).setdefault(url, []).append(rel["title"])
        new, notes = [], []
        for who, votes_ in likers:
            urls = found.get(who) or {}
            taste, picked = Taste(votes_), []
            for url, because in sorted(urls.items(), key=lambda kv: -len(kv[1])):  # pointed to by several likes first
                if time.monotonic() > stop + 300 or len(picked) >= most * 2:
                    break
                rel = self._release(url, seen)
                if rel:
                    rel.update(because=because[:3], pick="because")
                    if who:
                        rel["for"] = [who]  # on that person's pages only
                    picked.append(rel)
            picked.sort(key=lambda r: -taste.score(r))
            new += picked[:most]
            notes.append(f"{len(urls)} suggestions, {len(picked[:most])} kept" if not who else f"{len(picked[:most])}")
        self.run.note(f"Because you liked: {notes[0] if notes else '0'}"
                      + (f"; for other people: {', '.join(notes[1:])}" if len(notes) > 1 else ""))
        return new

    # --- Bandcamp Daily -----------------------------------------------------
    def bandcamp_daily(self, seen):
        if not self.cfg.get("bandcamp_daily", True):
            return []
        done = self.run.state.setdefault("daily_read", {})  # article path -> date read
        first_time = not done
        articles = []
        for genre in self.cfg.get("daily_genres", ["funk", "r-b-soul", "reggae", "jazz", "latin", "world",
                                                    "hip-hop-rap", "electronic"]):
            try:
                page = self.http.get(f"{DAILY}/genres/{genre}").text
            except Exception as exc:
                log.warning("Bandcamp Daily %s failed: %s", genre, exc)
                continue
            paths = re.findall(r'href="(/(?:album-of-the-day|best-[a-z-]+|lists|features|hidden-gems|label-profile)/[^"#?]+)"', page)
            fresh = [p for p in dict.fromkeys(paths) if p not in done]
            articles += fresh[: 3 if first_time else 8]  # the first time, only the latest few
        new, stop = [], time.monotonic() + 60 * self.cfg.get("daily_minutes", 10)
        for path in dict.fromkeys(articles):
            if time.monotonic() > stop or len(new) >= self.cfg.get("daily_max", 40):
                break
            try:
                page = self.http.get(DAILY + path).text
            except Exception as exc:
                log.warning("Bandcamp Daily article %s failed: %s", path, exc)
                continue
            done[path] = self.run.today
            column = {"album-of-the-day": "Album of the Day", "lists": "a Daily list", "features": "a Daily feature",
                      "hidden-gems": "Hidden Gems", "label-profile": "a label profile"}.get(
                path.split("/")[1], "Best of the month")
            links = list(dict.fromkeys(RELEASE.findall(page)))
            for url in links[: 1 if path.startswith("/album-of-the-day") else 12]:
                rel = self._release(url, seen)
                if rel:
                    rel.update(daily=column, daily_url=DAILY + path, pick="daily")
                    new.append(rel)
        self.run.note(f"Bandcamp Daily: {len(articles)} new articles, {len(new)} records")
        return new

    # --- Artists you liked --------------------------------------------------
    def artists_you_liked(self, seen):
        if not self.cfg.get("artists_you_liked", True):
            return []
        known = self.run.state.setdefault("artist_pages", {})  # artist site -> release URLs seen
        stale_days = self.cfg.get("artist_recheck_days", 6)
        checked = self.run.state.setdefault("artist_checked", {})
        recent = (date.today() - timedelta(days=120)).isoformat()
        stop = time.monotonic() + 60 * self.cfg.get("artist_minutes", 8)
        new, sites = [], {}
        for rel in self.liked():
            site = site_root(rel["bandcamp_url"])
            label_site = site_root(rel.get("label_url") or "") if rel.get("label_url") else ""
            # the artist's own page: the record is on it and it isn't the label's page
            if site != label_site or rel.get("self_released"):
                sites.setdefault(site, rel)
        for site, liked in sites.items():
            if time.monotonic() > stop:
                break
            if checked.get(site, "") > (date.today() - timedelta(days=stale_days)).isoformat():
                continue
            try:
                page = self.bc.label_music(site)
            except Exception as exc:
                log.warning("Artist page %s failed: %s", site, exc)
                continue
            checked[site] = self.run.today
            urls = page["urls"]
            first = site not in known
            fresh = [u for u in urls if u not in set(known.get(site, []))]
            known[site] = urls[:200]
            for url in fresh[:1] if first else fresh[:3]:  # the first look: only their latest, if it's recent
                rel = self._release(url, seen)
                if not rel or (first and (rel.get("release_date") or "") < recent):
                    continue
                rel.update(artist_liked=liked["artist"], pick="artist")
                new.append(rel)
        self.run.note(f"Artists you liked: {len(sites)} artist pages, {len(new)} new records")
        return new

    def all(self, seen):
        out = []
        for source in (self.artists_you_liked, self.because_you_liked, self.bandcamp_daily):
            try:
                out += source(seen)
            except Exception as exc:
                log.warning("Source %s failed: %s", source.__name__, exc)
                self.run.note(f"{source.__name__} failed ({exc})")
        return out
