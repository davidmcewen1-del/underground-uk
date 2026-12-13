"""Radio tracklists: what chosen shows played recently.

BBC shows ("brand" in config) come from the public BBC Sounds catalogue (rms.api.bbc.co.uk):
a show's latest episodes, then each episode's "music played" list. NTS shows ("nts") come from
NTS's own API, which the nts.live site uses. Mi-Soul ("misoul") publishes its current
playlist as a page. Tracks are then looked up on Bandcamp by the run.
"""
import html
import re
from datetime import datetime, timedelta, timezone

from .util import PoliteSession, log

API = "https://rms.api.bbc.co.uk/v2"
NTS = "https://www.nts.live/api/v2"


class Radio:
    def __init__(self, cfg):
        self.cfg = cfg
        self.http = PoliteSession(cfg.get("delay_seconds", 1.0))

    def recent_tracks(self, show, days):
        """[(artist, title)] played on a show's episodes broadcast in the last `days` days
        (a show's own "days" setting wins, e.g. for monthly shows)."""
        since = (datetime.now(timezone.utc) - timedelta(days=show.get("days", days))).isoformat()
        if show.get("nts"):
            return self._nts(show, since)
        if show.get("misoul"):
            return self._misoul(show)
        data = self.http.get(f"{API}/programmes/playable", params={
            "container": show["brand"], "sort": "-release_date", "type": "episode", "limit": 4}).json()
        tracks = []
        for episode in data.get("data", []):
            released = (episode.get("release") or {}).get("date") or ""
            if released < since[:10]:
                continue
            try:
                segments = self.http.get(f"{API}/versions/{episode['id']}/segments").json()
            except Exception as exc:
                log.warning("Tracklist for %s %s failed: %s", show["name"], episode.get("id"), exc)
                continue
            for seg in segments.get("data", []):
                titles = seg.get("titles") or {}
                if seg.get("segment_type") == "music" and titles.get("primary") and titles.get("secondary"):
                    tracks.append((titles["primary"], titles["secondary"]))
        return tracks

    def _misoul(self, show):
        """Mi-Soul's playlist page: the station's current rotation (it changes every week or two)."""
        page = self.http.get(show["misoul"]).text
        pairs = re.findall(r'cus_track-title"><h3>(.*?)</h3></div><div class="[^"]*cus_artist-name">(.*?)</div>',
                           page, re.S)
        clean = lambda t: html.unescape(re.sub(r"<[^>]+>", "", t)).strip()
        return [(clean(a), clean(t)) for a, t in pairs if clean(a) and clean(t)]

    def _nts(self, show, since):
        alias = show["nts"]
        data = self.http.get(f"{NTS}/shows/{alias}/episodes", params={"limit": show.get("episodes", 4)}).json()
        tracks = []
        for episode in data.get("results", []):
            if (episode.get("broadcast") or "")[:10] < since[:10]:
                continue
            try:
                listing = self.http.get(f"{NTS}/shows/{alias}/episodes/{episode['episode_alias']}/tracklist").json()
            except Exception as exc:
                log.warning("Tracklist for %s %s failed: %s", show["name"], episode.get("episode_alias"), exc)
                continue
            for t in listing.get("results", []):
                if t.get("artist") and t.get("title"):
                    tracks.append((t["artist"], t["title"]))
        return tracks
