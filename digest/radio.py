"""BBC radio tracklists: what chosen shows played in the past week.

Uses the public BBC Sounds catalogue (rms.api.bbc.co.uk): a show's latest episodes, then each
episode's "music played" list. Tracks are then looked up on Bandcamp by the weekly run.
"""
from datetime import datetime, timedelta, timezone

from .util import PoliteSession, log

API = "https://rms.api.bbc.co.uk/v2"


class Radio:
    def __init__(self, cfg):
        self.cfg = cfg
        self.http = PoliteSession(cfg.get("delay_seconds", 1.0))

    def recent_tracks(self, show, days):
        """[(artist, title)] played on a show's episodes released in the last `days` days."""
        since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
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
