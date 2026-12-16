"""Set crate: tempo (BPM) and key of single tracks, plus price and formats of their releases.

Tempo and key are estimated from Bandcamp's 128 kbps stream (90 seconds from 30 s in), with
librosa: good enough for planning a set, but check them in your DJ software. Keys are given
in Camelot notation (8A = A minor) as well as by name.
"""
import html
import json
import os
import re
import tempfile

from .util import PoliteSession, log

NAMES = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"]
CAMELOT_MAJOR = {"C": "8B", "G": "9B", "D": "10B", "A": "11B", "E": "12B", "B": "1B", "F#": "2B", "Db": "3B",
                 "Ab": "4B", "Eb": "5B", "Bb": "6B", "F": "7B"}
CAMELOT_MINOR = {"A": "8A", "E": "9A", "B": "10A", "F#": "11A", "Db": "12A", "Ab": "1A", "Eb": "2A", "Bb": "3A",
                 "F": "4A", "C": "5A", "G": "6A", "D": "7A"}
# Krumhansl-Kessler key profiles
MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]


class Analyser:
    def __init__(self, delay=2.0):
        self.http = PoliteSession(delay)

    def stream_url(self, ref, n):
        """The 128 kbps stream for track n of a Bandcamp release ("bc:album:123")."""
        _, kind, item_id = ref.split(":")
        page = self.http.get(f"https://bandcamp.com/EmbeddedPlayer/{kind}={item_id}/").text
        found = re.search(r'data-player-data="([^"]+)"', page)
        if not found:
            return None
        data = json.loads(html.unescape(found.group(1)))
        self.art = data.get("album_art_lg") or ""
        tracks = [t for t in data.get("tracks", []) if t.get("file") and t["file"].get("mp3-128")]
        return (tracks[n]["file"]["mp3-128"], tracks[n].get("duration") or 0) if n < len(tracks) else (None, 0)

    def tracklist(self, ref):
        """Every playable track of a Bandcamp release: [{n, title, seconds, url}] (the urls expire in hours)."""
        _, kind, item_id = ref.split(":")
        page = self.http.get(f"https://bandcamp.com/EmbeddedPlayer/{kind}={item_id}/").text
        found = re.search(r'data-player-data="([^"]+)"', page)
        if not found:
            return []
        data = json.loads(html.unescape(found.group(1)))
        tracks = [t for t in data.get("tracks", []) if t.get("file") and t["file"].get("mp3-128")]
        return [{"n": i, "title": t.get("title") or "", "seconds": round(t.get("duration") or 0), "url": t["file"]["mp3-128"]}
                for i, t in enumerate(tracks)]

    def tempo_and_key(self, url):
        import librosa  # only needed here; heavy to load
        import numpy as np
        audio = self.http.get(url).content
        with tempfile.NamedTemporaryFile(suffix=".mp3", delete=False) as f:
            f.write(audio)
            path = f.name
        try:
            offset = 30
            y, sr = librosa.load(path, sr=22050, mono=True, offset=offset, duration=90)
            if len(y) < sr * 20:  # a short track: use all of it
                offset = 0
                y, sr = librosa.load(path, sr=22050, mono=True)
        finally:
            os.unlink(path)
        tempo, beats = librosa.beat.beat_track(y=y, sr=sr, units="time")
        tempo = float(np.atleast_1d(tempo)[0])
        grid = None
        if len(beats) >= 16:
            # Beat grid: a straight line through the beat times gives the beat length (more exact
            # than the tempo estimate) and where the beats fall, for sync, loops and hot cues.
            period, start = np.polyfit(np.arange(len(beats)), beats, 1)
            if period > 0:
                tempo = 60 / float(period)
                grid = (float(start) + offset) % float(period)
        while tempo and tempo < 70:
            tempo *= 2
        while tempo > 180:
            tempo /= 2
        if grid is not None:
            grid %= 60 / tempo
        chroma = librosa.feature.chroma_cqt(y=librosa.effects.harmonic(y), sr=sr).mean(axis=1)
        best = None
        for i in range(12):
            for profile, mode in ((MAJOR, "major"), (MINOR, "minor")):
                r = float(np.corrcoef(np.roll(profile, i), chroma)[0, 1])
                if best is None or r > best[0]:
                    best = (r, NAMES[i], mode)
        _, root, mode = best
        camelot = (CAMELOT_MAJOR if mode == "major" else CAMELOT_MINOR)[root]
        return {"bpm": round(tempo, 2), "grid": None if grid is None else round(grid, 3), "key": f"{root} {'major' if mode == 'major' else 'minor'}",
                "camelot": camelot}

    def buying(self, release_url):
        """Price and formats from a Bandcamp release page: digital price, and any vinyl or CD."""
        page = self.http.get(release_url).text
        found = re.search(r'data-tralbum="([^"]+)"', page)
        if not found:
            return {}
        d = json.loads(html.unescape(found.group(1)))
        current = d.get("current") or {}
        code = re.search(r'"priceCurrency"\s*:\s*"([A-Z]{3})"', page)
        code = code.group(1) if code else ""
        currency = {"GBP": "£", "EUR": "€", "USD": "$"}.get(code, code + " ")
        price = current.get("minimum_price") or current.get("price")
        formats = []
        for p in d.get("packages") or []:
            name = p.get("type_name") or p.get("title") or "physical"
            sold_out = p.get("quantity_available") == 0 or p.get("sold_out")
            cost = p.get("price")
            entry = f"{name}{f' {currency}{cost:.2f}' if cost else ''}{' (sold out)' if sold_out else ''}"
            if entry not in formats:
                formats.append(entry)
        return {"digital": f"{currency}{price:.2f}" if price else ("name your price" if d.get("freeDownloadPage") or
                                                                    current.get("minimum_price") == 0 else None),
                "formats": formats}

    def analyse(self, ref, n, release_url):
        out = {}
        try:
            self.art = ""
            url, seconds = self.stream_url(ref, n)
            if self.art:
                out["art"] = self.art
            if seconds:
                out["seconds"] = round(seconds)
            if url:
                out.update(self.tempo_and_key(url))
        except Exception as exc:
            log.warning("Analysis of %s track %s failed: %s", ref, n, exc)
        try:
            if release_url:
                out.update(self.buying(release_url))
        except Exception as exc:
            log.warning("Price for %s failed: %s", release_url, exc)
        return out
