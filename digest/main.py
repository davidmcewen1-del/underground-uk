"""Weekly run: gather new releases, filter, pick, find on Spotify, publish the page."""
import argparse
import json
import logging
import os
import re
import time
from collections import Counter
from itertools import zip_longest
import tomllib
from datetime import date, datetime, timedelta, timezone

from . import majors, render, votes
from .bandcamp import Bandcamp, label_key, site_root
from .discogs import Discogs, chain_is_major, uk_city
from .radio import Radio
from .shops import Shops
from .spotify import Spotify, SpotifyBlocked
from .util import DATA, ROOT, load_json, log, norm, save_json


def load_env_file():
    """Read a local .env file (for running on your own computer; GitHub uses Secrets)."""
    path = ROOT / ".env"
    if path.exists():
        for line in path.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip())


def signature(rel):
    return "sig:" + norm(rel["artist"]) + "|" + norm(rel["title"])


def load_digests():
    """Every week's releases, with any Bandcamp match already found for a Discogs release
    (kept in the Bandcamp cache), so every kind of run plays it from Bandcamp, not Spotify."""
    out = {}
    found = load_json("bandcamp_cache.json", {})
    for path in sorted((DATA / "digests").glob("*.json")):
        releases = load_json(f"digests/{path.name}", {}).get("releases", [])
        for rel in releases:
            hit = found.get(rel["key"]) if rel.get("source") == "discogs" and not rel.get("bandcamp_match") else None
            if hit and hit.get("url"):
                rel["bandcamp_match"] = {k: hit[k] for k in ("url", "kind", "id")}
        out[path.stem] = releases
    return out


class Run:
    def __init__(self, cfg, dry_run=False):
        self.cfg = cfg
        self.dry_run = dry_run
        self.today = date.today().isoformat()
        self.state = load_json("state.json", {})
        self.labels = load_json("labels.json", {})
        self.shown = load_json("shown.json", {})
        self.pending = load_json("pending.json", {})
        self.saved = load_json("saved.json", {})
        self.spotify_cache = load_json("spotify_cache.json", {})
        self.bandcamp_cache = load_json("bandcamp_cache.json", {})
        self.load_follows()
        iso = date.today().isocalendar()
        self.week = f"{iso.year}-W{iso.week:02d}"
        # A second run in the same week redoes that week's digest from the same starting point.
        self.redo = self.state.get("week") == self.week and "week_since" in self.state
        if self.redo:
            self.since = self.state["week_since"]
            self.discogs_min_id = self.state.get("week_discogs_min_id", 0)
        else:
            last = self.state.get("last_run")
            lookback = (date.fromisoformat(last[:10]) - timedelta(days=2)) if last else \
                date.today() - timedelta(days=cfg["digest"]["first_run_lookback_days"])
            self.since = lookback.isoformat()
            self.discogs_min_id = self.state.get("discogs_max_id", 0)
            self.state.update(week=self.week, week_since=self.since, week_discogs_min_id=self.discogs_min_id)
        self.candidates = {}
        self.notes = []
        # Stop optional label checks after this long, so the run always finishes in time.
        self.deadline = time.monotonic() + 60 * cfg["digest"].get("max_collect_minutes", 75)

    def out_of_time(self, what):
        if time.monotonic() < self.deadline:
            return False
        msg = f"Time limit reached: skipped the rest of {what}"
        if msg not in self.notes:
            self.note(msg)
        return True

    # --- helpers ---------------------------------------------------------
    def load_follows(self):
        """Register followed labels/artists: [labels] follow in config.toml plus those saved on the page."""
        keys = set()
        # A saved entry whose address ends "#unfollow" stops following a label the settings follow.
        stopped = {k for k, v in self.saved.items() if (v.get("url") or "").endswith("#unfollow")}
        wanted = [(raw, "label") for raw in self.cfg["labels"].get("follow", []) + self.crate_labels()
                  if label_key(site_root(raw)) not in stopped]
        wanted += [(v["url"], v.get("kind", "label")) for k, v in self.saved.items()
                   if v.get("url") and k not in stopped]
        for raw, kind in wanted:
            raw = raw.strip()
            m = re.search(r"discogs\.com/(?:[a-z]{2}/)?label/(\d+)(?:-([^/?#]+))?", raw)
            if m:
                key = f"dg:{m.group(1)}"
                entry = self.labels.setdefault(key, {
                    "name": (m.group(2) or "").replace("-", " ") or key, "source": "discogs",
                    "discogs_id": int(m.group(1)), "first_seen": self.today, "last_checked": None,
                    "known": None, "name_from_url": True})
            elif raw:
                url = site_root(raw if "://" in raw else "https://" + raw)
                key = label_key(url)
                entry = self.labels.setdefault(key, {
                    "name": key[3:], "source": "bandcamp", "url": url, "first_seen": self.today,
                    "last_checked": None, "known": None, "name_from_url": True})
            else:
                continue
            entry["followed"] = True
            entry["excluded"] = None
            entry["kind"] = kind
            if key in self.saved:
                entry["name"] = self.saved[key].get("name") or entry["name"]
                entry.pop("name_from_url", None)
            keys.add(key)
        for key, entry in self.labels.items():
            if entry.get("followed") and key not in keys:
                entry["followed"] = False
            entry.pop("people", None)   # (an earlier version kept this in the file)
        self.follow_count = len(keys)
        self.label_people = {}       # label key -> people's tags; in memory only, labels.json is public
        # Labels other people saved: checked every run like yours, their new records kept for their pages only.
        for name, d in (getattr(self, "people", None) or {}).items():
            for k, v in (d.get("saved") or {}).items():
                url = v.get("url") or ""
                if not url or url.endswith("#unfollow"):
                    continue
                m = re.search(r"discogs\.com/(?:[a-z]{2}/)?label/(\d+)(?:-([^/?#]+))?", url)
                if m:
                    key = f"dg:{m.group(1)}"
                    entry = self.labels.setdefault(key, {
                        "name": v.get("name") or key, "source": "discogs", "discogs_id": int(m.group(1)),
                        "first_seen": self.today, "last_checked": None, "known": None})
                else:
                    root = site_root(url if "://" in url else "https://" + url)
                    key = label_key(root)
                    entry = self.labels.setdefault(key, {
                        "name": v.get("name") or key[3:], "source": "bandcamp", "url": root, "first_seen": self.today,
                        "last_checked": None, "known": None})
                entry.setdefault("kind", v.get("kind", "label"))
                entry["excluded"] = None
                tags = self.label_people.setdefault(key, [])
                if votes.person_tag(name) not in tags:
                    tags.append(votes.person_tag(name))

    def watched(self, entry):
        """Checked every run: you follow it, or someone else saved it."""
        return bool(entry.get("followed") or any(self.labels.get(k) is entry for k in getattr(self, "label_people", {})))

    def people_for(self, rel):
        """Who else follows this record's label (their tags, not names)."""
        keys = [rel.get("label_key") or ""]
        if rel.get("self_released") and rel.get("bandcamp_url"):
            keys.append(label_key(site_root(rel["bandcamp_url"])))
        names = []
        for k in keys:
            for n in getattr(self, "label_people", {}).get(k) or []:
                if n not in names:
                    names.append(n)
        return names

    def crate_labels(self):
        """The reissue labels in config.toml, less any you've stopped following on the Labels page."""
        stopped = {k for k, v in (getattr(self, "saved", None) or {}).items() if (v.get("url") or "").endswith("#unfollow")}
        return [u for u in self.cfg.get("crate", {}).get("labels", []) if label_key(site_root(u)) not in stopped]

    def mark_crate(self, releases):
        """Releases from the crate-digging labels go in that section too."""
        keys = {label_key(site_root(u)) for u in self.crate_labels()}
        for rel in releases:
            if rel.get("label_key") in keys or (rel.get("label_url") and label_key(rel["label_url"]) in keys):
                rel["crate"] = True

    def is_followed(self, rel):
        keys = [rel.get("label_key") or ""]
        if rel.get("self_released") and rel.get("bandcamp_url"):
            keys.append(label_key(site_root(rel["bandcamp_url"])))  # a saved artist's own account
        return any(self.labels.get(k, {}).get("followed") for k in keys)

    def note(self, msg):
        log.info(msg)
        self.notes.append(msg)

    def add(self, rel):
        if rel.get("upcoming") or rel["release_date"] > self.today:
            if self.cfg["digest"]["include_preorders"]:
                rel["upcoming"] = True
            else:
                self.pending.setdefault(rel["key"], rel)
                return
        self.candidates.setdefault(rel["key"], rel)

    def track_label(self, rel):
        if rel.get("label_url"):
            key = label_key(rel["label_url"])
            entry = self.labels.setdefault(key, {"name": rel["label"], "source": "bandcamp",
                                                 "url": rel["label_url"], "first_seen": self.today,
                                                 "last_checked": None, "known": None})
        elif rel.get("discogs_label_id"):
            key = f"dg:{rel['discogs_label_id']}"
            entry = self.labels.setdefault(key, {"name": rel["label"], "source": "discogs",
                                                 "discogs_id": rel["discogs_label_id"], "first_seen": self.today,
                                                 "last_checked": None, "known": None})
        else:
            return None
        entry.setdefault("city", rel.get("city"))
        rel["label_key"] = key
        return key

    def excluded(self, rel):
        if self.is_followed(rel) or self.people_for(rel):
            return False
        lc = self.cfg["labels"]
        name = rel.get("label")
        if rel.get("self_released") and not name:
            return not self.cfg["digest"]["include_self_released"]
        if norm(name) in {norm(n) for n in lc["always_exclude"]}:
            return True
        if lc["exclude_majors"] and majors.is_major(name, lc["never_exclude"]):
            return True
        entry = self.labels.get(rel.get("label_key") or "", {})
        return bool(entry.get("excluded"))

    # --- sources ---------------------------------------------------------
    def from_pending(self):
        released = [k for k, r in self.pending.items() if r["release_date"] <= self.today]
        for k in released:
            rel = self.pending.pop(k)
            rel["upcoming"] = False
            self.candidates.setdefault(k, rel)
        far_past = (date.today() - timedelta(days=30)).isoformat()
        for k in [k for k, r in self.pending.items() if r["release_date"] < far_past]:
            del self.pending[k]
        self.note(f"Pre-orders now out: {len(released)}")

    def from_bandcamp(self, bc):
        n = 0
        for city in self.cfg["bandcamp"]["cities"]:
            try:
                found = bc.discover_city(city, self.since, self.today)
            except Exception as exc:
                log.warning("Bandcamp %s failed: %s", city["name"], exc)
                continue
            for rel in found:
                self.track_label(rel)
                self.add(rel)
            n += len(found)
            log.info("Bandcamp %s: %d", city["name"], len(found))
        self.note(f"Bandcamp city feeds: {n} releases (incl. upcoming)")
        # Style feeds: this week's UK releases in the styles you're after, whatever the city.
        bcfg = self.cfg["bandcamp"]
        uk = {"name": "UK", "geoname_id": bcfg.get("uk_geoname_id", 2635167)}
        styled = set()
        for tag in bcfg.get("styles", []):
            try:
                found = bc.discover_city(uk, self.since, self.today, tag=tag, pages=bcfg.get("pages_per_style", 3))
            except Exception as exc:
                log.warning("Bandcamp style %s failed: %s", tag, exc)
                continue
            for rel in found:
                self.track_label(rel)
                self.add(rel)
                styled.add(rel["key"])
            log.info("Bandcamp style %s: %d", tag, len(found))
        for key in styled:
            if key in self.candidates:
                self.candidates[key]["styled"] = True
        self.note(f"Bandcamp style feeds: {len(styled)} releases in your styles")

    def check_bandcamp_labels(self, bc):
        todo = self.label_todo("bandcamp", self.cfg["labels"]["max_bandcamp_checks_per_run"])
        found = 0
        for key in todo:
            entry = self.labels[key]
            if not self.watched(entry) and self.out_of_time("Bandcamp label checks"):
                break
            try:
                page = bc.label_music(entry["url"])
            except Exception as exc:
                log.warning("Bandcamp label %s failed: %s", entry["name"], exc)
                continue
            page_name, urls = page["name"], page["urls"]
            self.keep_profile(key, page["profile"], page["catalogue"])
            if page_name and entry.pop("name_from_url", False):
                entry["name"] = page_name
            listed = {r.get("bandcamp_url") for r in self.candidates.values()}
            if entry["known"] is not None:
                known = set(entry["known"])
                to_read = [u for u in urls if u not in known and u not in listed]
            elif self.watched(entry):
                to_read = [u for u in urls[:6] if u not in listed]  # newly followed: its latest releases
            else:
                to_read = []
            for url in to_read:
                try:
                    rel = bc.release_from_page(url, entry["name"], entry["url"])
                except Exception as exc:
                    log.warning("Bandcamp page %s failed: %s", url, exc)
                    continue
                if rel and entry.get("kind") == "artist":
                    rel.update(label=None, label_url=None, self_released=True)
                if rel and rel["release_date"] >= self.since:
                    rel["label_key"] = key
                    rel["city"] = rel["city"] if rel["city"] != "UK" else entry.get("city") or "UK"
                    self.add(rel)
                    found += 1
            entry["known"] = sorted(set(urls) | set(entry["known"] or []))
            entry["last_checked"] = self.today
        self.note(f"Bandcamp label pages: checked {len(todo)}, {found} new releases")

    def from_discogs(self, dg):
        year = date.today().year
        try:
            found, top = dg.search_new(year, self.since, self.discogs_min_id)
        except Exception as exc:
            log.warning("Discogs search failed: %s", exc)
            found, top = [], self.discogs_min_id
        self.state["discogs_max_id"] = max(top, self.state.get("discogs_max_id", 0))
        for rel in found:
            self.track_label(rel)
            self.add(rel)
        self.note(f"Discogs search: {len(found)} new UK {year} releases")

        todo = self.label_todo("discogs", self.cfg["labels"]["max_discogs_checks_per_run"])
        fresh_count = 0
        for key in todo:
            entry = self.labels[key]
            if not self.watched(entry) and self.out_of_time("Discogs label checks"):
                break
            try:
                self.classify_discogs_label(dg, entry)
                if entry.get("excluded"):
                    continue
                # First look at a label: just record its catalogue (or its 10 latest, if you follow it).
                first_look = entry["known"] is None
                limit = (10 if self.watched(entry) else 0) if first_look else 30
                fresh, ids = dg.label_new_releases(entry["discogs_id"], set(entry["known"] or []), year, limit)
            except Exception as exc:
                log.warning("Discogs label %s failed: %s", entry["name"], exc)
                continue
            if entry["known"] is not None or self.watched(entry):
                for rel in fresh:
                    if entry["known"] is None and rel["added"] < self.since:
                        continue  # newly followed: only releases added since the last digest
                    rel["label_key"] = key
                    self.add(rel)
                    fresh_count += 1
            entry["known"] = sorted(ids | set(entry["known"] or []))
            entry["last_checked"] = self.today
        self.note(f"Discogs labels: checked {len(todo)}, {fresh_count} new releases")

    def featured_labels(self):
        """Labels you've saved, or given a thumbs up to one of their releases: these get a full label page."""
        meta = {r["key"]: r for week in self.digests.values() for r in week}
        liked = {(meta.get(k) or {}).get("label_key") for k, v in self.all_votes.items() if v["vote"] > 0}
        return {k for k, v in self.labels.items() if v.get("followed") or k in liked}

    def keep_profile(self, key, profile, catalogue):
        entry = self.labels[key]
        entry["profile"] = profile
        if key in self.featured:
            entry["catalogue"] = catalogue[:300]
            entry["catalogue_checked"] = self.today

    def refresh_featured(self, bc, dg):
        """Fetch the profile and back catalogue of featured labels not refreshed in the last week."""
        week_ago = (date.today() - timedelta(days=6)).isoformat()
        done = 0
        for key in sorted(self.featured):
            entry = self.labels.get(key)
            if not entry or entry.get("catalogue_checked", "") > week_ago:
                continue
            try:
                if entry["source"] == "bandcamp":
                    page = bc.label_music(entry["url"])
                    self.keep_profile(key, page["profile"], page["catalogue"])
                elif dg:
                    self.keep_profile(key, *dg.label_profile(entry["discogs_id"]))
                else:
                    continue
                done += 1
            except Exception as exc:
                log.warning("Label page for %s failed: %s", entry["name"], exc)
        self.note(f"Label pages: {len(self.featured)} saved or liked labels, {done} refreshed")

    def label_todo(self, source, cap):
        """Followed labels every run; the rest oldest-checked first, up to `cap`."""
        mine = [k for k, v in self.labels.items() if v["source"] == source]
        followed = [k for k in mine if self.watched(self.labels[k])]
        others = sorted((k for k in mine if not self.watched(self.labels[k]) and not self.labels[k].get("excluded")),
                        key=lambda k: self.labels[k]["last_checked"] or "")
        return followed + others[:cap]

    def classify_discogs_label(self, dg, entry):
        if self.watched(entry):
            if entry.pop("name_from_url", False):
                entry["name"] = dg.label_info(entry["discogs_id"])["name"]
            entry["excluded"] = None
            return
        if "excluded" in entry:
            return
        lc = self.cfg["labels"]
        info = dg.label_info(entry["discogs_id"])
        entry["parents"] = info["chain"][1:]
        if lc["exclude_majors"] and chain_is_major(info["chain"], lc["never_exclude"]):
            entry["excluded"] = "major"
            return
        if lc["max_releases"] or lc["max_avg_have"]:
            count, avg_have = dg.label_size(entry["discogs_id"], entry["name"])
            entry["releases"], entry["avg_have"] = count, round(avg_have)
            if (lc["max_releases"] and count > lc["max_releases"]) or \
                    (lc["max_avg_have"] and avg_have > lc["max_avg_have"]):
                entry["excluded"] = "size"
                return
        entry["excluded"] = None

    def discogs_label_city(self, dg, entry):
        """Look up a Discogs label's UK city from its address, once."""
        if entry.get("city_checked"):
            return
        city = uk_city(dg.label_info(entry["discogs_id"]).get("contact", ""))
        if city:
            entry["city"] = f"{city}, UK"
        entry["city_checked"] = True

    def reopen_week(self, previous):
        """Put this week's earlier picks back in the running so the redo can choose afresh."""
        for rel in previous:
            for k in (rel["key"], signature(rel)):
                if self.shown.get(k) == self.week:
                    del self.shown[k]
            self.candidates.setdefault(rel["key"], rel)
        self.note(f"Redoing {self.week}: {len(previous)} earlier picks back in the pool")

    # --- main ------------------------------------------------------------
    def run(self):
        cfg = self.cfg
        digests = load_digests()
        all_votes = votes.sync(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), digests)
        self.digests, self.all_votes = digests, all_votes
        self.saved = votes.sync_saved(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"))
        self.people = votes.people(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), digests)
        self.load_follows()
        self.featured = self.featured_labels()

        bc = Bandcamp(cfg["bandcamp"])
        self.from_pending()
        if self.redo:
            self.reopen_week(digests.get(self.week, []))
        self.from_bandcamp(bc)
        token = os.environ.get("DISCOGS_TOKEN")
        dg = Discogs(self.discogs_cfg(), token) if token else None
        if dg:
            self.from_discogs(dg)
            # Classify every Discogs label behind a candidate (majors out) and fill in its city.
            for rel in self.candidates.values():
                entry = self.labels.get(rel.get("label_key") or "") if rel.get("discogs_label_id") else None
                if not entry:
                    continue
                try:
                    self.classify_discogs_label(dg, entry)
                    if not self.out_of_time("Discogs label cities"):
                        self.discogs_label_city(dg, entry)
                except Exception as exc:
                    log.warning("Discogs label %s failed: %s", entry["name"], exc)
                if entry.get("city") and rel.get("city") in (None, "", "UK"):
                    rel["city"] = entry["city"]
        else:
            self.note("Discogs skipped: DISCOGS_TOKEN not set")
        self.check_bandcamp_labels(bc)
        self.refresh_featured(bc, dg)

        pool, seen_sigs = [], set()
        for rel in self.candidates.values():
            sig = signature(rel)
            if rel["key"] in self.shown or sig in self.shown or sig in seen_sigs or self.excluded(rel):
                continue
            seen_sigs.add(sig)
            pool.append(rel)
        self.note(f"Eligible after filters: {len(pool)}")

        size = cfg["digest"]["size"]
        followed = [r for r in pool if self.is_followed(r)]
        for rel in followed:
            rel["pick"] = "followed"
        # New records from labels only other people saved: on their pages, not yours (and not counted in the size).
        theirs = [r for r in pool if not self.is_followed(r) and self.people_for(r)]
        for rel in theirs:
            rel.update(pick="followed", **{"for": self.people_for(rel)})
        others = [r for r in pool if not self.is_followed(r) and not self.people_for(r)]
        # Pick extra: some turn out to have nothing to play, and are swapped for playable ones below.
        wanted = round(size * cfg["digest"].get("pick_extra", 1.6))
        # A share of the page is kept for the style feeds (your styles), chosen by your taste;
        # the rest comes from everything, as before.
        styled = [r for r in others if r.get("styled")]
        n_styled = min(len(styled), round(size * cfg["bandcamp"].get("style_share", 0.4)))
        from_styles = votes.choose(styled, all_votes, n_styled, 0, cfg["digest"]["max_per_label"])
        taken = {r["key"] for r in from_styles}
        rest = [r for r in others if r["key"] not in taken]
        picked = followed + from_styles + votes.choose(rest, all_votes, max(0, wanted - len(followed) - len(from_styles)),
                                                       cfg["digest"]["random_share"], cfg["digest"]["max_per_label"])
        self.note(f"Style feeds: {len(from_styles)} picked of {len(styled)}")
        self.note(f"Followed labels: {self.follow_count}, {len(followed)} new releases from them")
        releases = []
        for rel in picked:
            if rel["source"] == "bandcamp":
                bc.enrich(rel)
                if self.excluded(rel):
                    continue
            releases.append(rel)
            if len(releases) >= wanted:
                break

        seen = self.seen(releases)
        from .sources import Sources
        extras = (self.crate_reissues(dg, seen) + self.from_radio(bc, seen) + self.from_shops(bc, seen)
                  + Sources(self, bc).all(seen))
        self.mark_crate(releases + extras)
        self.match_on_bandcamp(bc, releases + extras)
        playlists = self.spotify(releases + extras)
        for rel in theirs:
            if rel["source"] == "bandcamp":
                bc.enrich(rel)
        if theirs:
            self.match_on_bandcamp(bc, theirs)
            self.note(f"Other people's labels: {len(theirs)} new releases, on their pages")
        releases = self.trim_to_playable(releases, size) + extras + theirs
        order = {"followed": 0, "for-you": 1}
        releases.sort(key=lambda r: (order.get(r["pick"], 2), r.get("genre") or "", r["artist"].lower()))
        d = date.today()
        label = f"Week {self.week.split('-W')[1]} · {d.day} {d:%b %Y}"
        clean = [{k: v for k, v in r.items() if k not in ("enriched", "upcoming", "added")} for r in releases]
        digests[self.week] = clean
        render.write_site(cfg, self.week, label, clean, playlists, digests, self.saved, all_votes)
        if not self.dry_run:
            send_personal(cfg, self.week, clean, digests, self.people)
        self.note(f"Digest {self.week}: {len(clean)} releases")

        if not self.dry_run:
            for r in clean:
                self.shown[r["key"]] = self.week
                self.shown[signature(r)] = self.week
            self.state["last_run"] = datetime.now(timezone.utc).isoformat()
            save_json(f"digests/{self.week}.json", {"label": label, "playlists": playlists, "releases": clean})
            save_json("state.json", self.state)
            save_json("labels.json", self.labels)
            save_json("shown.json", self.shown)
            save_json("pending.json", self.pending)
            save_json("spotify_cache.json", self.spotify_cache)
            save_json("bandcamp_cache.json", self.bandcamp_cache)
        self.summary()

    def match_on_bandcamp(self, bc, releases):
        """Look up Discogs releases on Bandcamp, so the page can play them in its own player
        (one tap, full tracks) instead of Spotify's. Misses are tried again after 14 days."""
        cfg = self.cfg["bandcamp"]
        stop_at = time.monotonic() + 60 * cfg.get("max_search_minutes", 25)
        retry_misses_before = (date.today() - timedelta(days=14)).isoformat()
        searched = failures = left = 0
        for rel in releases:
            if rel["source"] != "discogs":
                continue
            hit = self.bandcamp_cache.get(rel["key"])
            if not hit or (not hit.get("url") and hit.get("checked", "") < retry_misses_before):
                if time.monotonic() > stop_at or failures >= 10:
                    left += 1
                    continue
                try:
                    found = bc.search_release(rel["artist"], rel["title"])
                except Exception as exc:
                    log.warning("Bandcamp search failed for %s: %s", rel["title"], exc)
                    failures += 1
                    continue
                searched += 1
                hit = dict(found or {}, checked=self.today)
                self.bandcamp_cache[rel["key"]] = hit
            if hit.get("url"):
                rel["bandcamp_match"] = {k: hit[k] for k in ("url", "kind", "id")}
        found = sum(1 for r in releases if r.get("bandcamp_match"))
        discogs = sum(1 for r in releases if r["source"] == "discogs")
        self.note(f"Bandcamp search: {found} of {discogs} Discogs releases found on Bandcamp ({searched} new searches)")
        if left:
            self.note(f"Bandcamp search: {left} still to look up; the next run carries on")

    # --- Crate digging and radio -----------------------------------------
    def discogs_cfg(self):
        crate = self.cfg.get("crate", {})
        return dict(self.cfg["discogs"], crate_styles=crate.get("styles", []), crate_country=crate.get("country", ""))

    def seen(self, releases):
        """Keys and signatures already in this digest or shown before, so nothing repeats."""
        keys = {r["key"] for r in releases} | set(self.shown)
        return keys | {signature(r) for r in releases}

    def _take(self, rel, seen):
        if rel["key"] in seen or signature(rel) in seen:
            return False
        seen.add(rel["key"])
        seen.add(signature(rel))
        return True

    def dig_crate_labels(self, bc, seen):
        """Up to N releases (already out, playable) from each crate label, and from each followed
        label in config.toml not read yet: the newest not read before, then further back each dig. For the dig button; the weekly run picks up their
        new releases as followed labels."""
        per_label = self.cfg.get("crate", {}).get("latest_per_label", 6)
        crate_urls = self.crate_labels()
        unread = [u for u in self.cfg["labels"].get("follow", [])
                  if (self.labels.get(label_key(site_root(u))) or {}).get("known") is None]
        new = []
        for raw in crate_urls + unread:
            in_crate = raw in crate_urls
            url = site_root(raw)
            key = label_key(url)
            entry = self.labels.get(key, {})
            try:
                page = bc.label_music(url)
            except Exception as exc:
                log.warning("Crate label %s failed: %s", url, exc)
                continue
            if entry:
                self.keep_profile(key, page["profile"], page["catalogue"])
                if page["name"]:
                    entry["name"] = page["name"]
                    entry.pop("name_from_url", None)
            name = page["name"] or entry.get("name") or key[3:]
            # Each dig goes further back: releases already read on an earlier dig are skipped, so the
            # newest unseen ones come first and then the back catalogue, a few more every week.
            dug = set(self.state.setdefault("dug", {}).setdefault(key, []))
            added = opened = 0
            for u in page["urls"]:
                if added >= per_label or opened >= per_label * 3:
                    break
                if u in dug:
                    continue
                opened += 1
                try:
                    rel = bc.release_from_page(u, name, url)
                except Exception as exc:
                    log.warning("Bandcamp page %s failed: %s", u, exc)
                    continue
                if not rel or (rel["release_date"] > self.today and not self.cfg["digest"]["include_preorders"]):
                    continue  # (a pre-order is read again next time)
                dug.add(u)
                if not rel.get("streams") or not self._take(rel, seen):  # (vinyl-only: nothing to play)
                    continue
                rel.update(label_key=key, pick="followed", crate=in_crate)
                new.append(rel)
                added += 1
            self.state["dug"][key] = sorted(dug)
            if entry:  # Friday's run then only looks for releases newer than these
                entry["known"] = sorted(set(page["urls"]) | set(entry.get("known") or []))
                entry["last_checked"] = self.today
            self.note(f"{'Crate label' if in_crate else 'Followed label'} {name}: {added} releases")
        return new

    def crate_reissues(self, dg, seen):
        """This year's reissues in the crate styles from Discogs (worldwide unless [crate] country
        is set), majors left out."""
        if not dg:
            self.note("Crate reissues skipped: DISCOGS_TOKEN not set")
            return []
        try:
            found = dg.search_crate(date.today().year, self.cfg.get("crate", {}).get("max_reissue_lookups", 120),
                                    set(seen))
        except Exception as exc:
            log.warning("Discogs crate search failed: %s", exc)
            self.note(f"Crate reissues: Discogs search failed ({exc})")
            return []
        new = []
        for rel in found:
            self.track_label(rel)
            entry = self.labels.get(rel.get("label_key") or "") if rel.get("discogs_label_id") else None
            if entry:
                try:
                    self.classify_discogs_label(dg, entry)
                except Exception as exc:
                    log.warning("Discogs label %s failed: %s", entry["name"], exc)
            if self.excluded(rel) or not self._take(rel, seen):
                continue
            rel["pick"] = "crate"
            new.append(rel)
        self.note(f"Crate reissues: {len(found)} found on Discogs, {len(new)} kept (majors left out)")
        return new

    def from_radio(self, bc, seen):
        """Tracks the chosen radio shows played in the past week, where they're on Bandcamp
        (so they play in full in the site's own player)."""
        rc = self.cfg.get("radio", {})
        shows = rc.get("shows", [])
        if not shows:
            return []
        radio = Radio(rc)
        played = {}  # signature -> [artist, title, [shows]]
        for show in shows:
            try:
                tracks = radio.recent_tracks(show, rc.get("days", 8))
            except Exception as exc:
                log.warning("Radio show %s failed: %s", show["name"], exc)
                self.note(f"Radio: {show['name']} failed ({exc})")
                continue
            for artist, title in tracks:
                # "Rescue Me ft. The Creativ..." -> "Rescue Me": featured names spoil the matching
                title = re.sub(r"\s+[\(\[]?(ft\.?|feat\.?|featuring)\s.*$", "", title, flags=re.I).strip() or title
                sig = signature({"artist": artist, "title": title})
                item = played.setdefault(sig, [artist, title, []])
                if show["name"] not in item[2]:
                    item[2].append(show["name"])
            self.note(f"Radio: {show['name']} played {len(tracks)} tracks")
        retry_misses_before = (date.today() - timedelta(days=14)).isoformat()
        stop_at = time.monotonic() + 60 * rc.get("max_minutes", 20)
        new, searched = [], 0
        for sig, (artist, title, names) in played.items():
            if sig in seen:
                continue
            hit = self.bandcamp_cache.get("radio:" + sig)
            if not hit or (not hit.get("url") and hit.get("checked", "") < retry_misses_before):
                if time.monotonic() > stop_at:
                    break
                try:
                    found = bc.search_release(artist, title)
                except Exception as exc:
                    log.warning("Bandcamp search failed for %s: %s", title, exc)
                    continue
                searched += 1
                hit = dict(found or {}, checked=self.today)
                self.bandcamp_cache["radio:" + sig] = hit
            if not hit.get("url"):
                continue
            try:
                rel = bc.release_from_page(hit["url"])
            except Exception as exc:
                log.warning("Bandcamp page %s failed: %s", hit["url"], exc)
                continue
            if not rel or not rel.get("streams") or not self._take(rel, seen):
                continue  # (nothing to play yet: a later run picks it up once it has)
            seen.add(sig)
            rel.update(radio=names, pick="radio", label_url=rel.get("label_url") or site_root(hit["url"]))
            new.append(rel)
        self.note(f"Radio: {len(played)} different tracks, {len(new)} found on Bandcamp ({searched} new searches)")
        return new

    def from_shops(self, bc, seen, kept=()):
        """Records shops' staff put in this week's new releases, where they're on Bandcamp
        (majors left out). Kept with the shop's name, its review and its pick-of-the-week flag.
        A mix: at most max_per_shop from one shop and max_per_style of one style (its main
        style), counting `kept`, the shop records already in the week."""
        sc = self.cfg.get("shops", {})
        if not sc.get("shops"):
            return []
        shops = Shops(sc)
        stocked = {}  # signature -> record, with the shops that have it
        for shop in sc["shops"]:
            try:
                records = shops.new_releases(shop)
            except Exception as exc:
                log.warning("Shop %s failed: %s", shop["name"], exc)
                self.note(f"Shops: {shop['name']} failed ({exc})")
                continue
            for rec in records:
                item = stocked.setdefault(signature(rec), dict(rec, shops=[], urls={}))
                if shop["name"] not in item["shops"]:
                    item["shops"].append(shop["name"])
                    item["urls"][shop["name"]] = rec["url"]
                item["pick"] = item["pick"] or rec["pick"]
                item["review"] = item["review"] or rec["review"]
                item["styles"] = list(dict.fromkeys(item["styles"] + rec["styles"]))
            self.note(f"Shops: {shop['name']} has {len(records)} new records this week")
        # Your vibe first: records on labels and in styles you've liked, ones two shops have
        # picked and picks of the week, so those are looked up before time runs out.
        taste_model = votes.Taste(getattr(self, "all_votes", None) or {})
        def priority(rec):
            taste = taste_model.score({"label": rec["label"], "tags": rec["styles"], "kind": "shop"})
            return taste + 1.5 * (len(rec["shops"]) - 1) + (0.5 if rec["pick"] else 0)
        order = sorted(stocked.items(), key=lambda kv: -priority(kv[1]))
        # The shops take turns, each putting forward its best match for you next, so a shop
        # with a big section in styles you like can't crowd out the others.
        by_shop = {}
        for sig, rec in order:
            by_shop.setdefault(rec["shops"][0], []).append((sig, rec))
        queue = [pair for group in zip_longest(*by_shop.values()) for pair in group if pair]
        retry_misses_before = (date.today() - timedelta(days=14)).isoformat()
        stop_at = time.monotonic() + 60 * sc.get("max_minutes", 20)
        new, searched = [], 0
        per_shop, per_style = Counter(), Counter()
        style_of = lambda rec: (rec.get("styles") or ["other"])[0]
        for r in kept:
            per_shop[r["shop"]["names"][0]] += 1
            per_style[r["shop"].get("style") or "other"] += 1
        for sig, rec in queue:
            if len(new) + len(kept) >= sc.get("max_records", 40):
                break
            if sig in seen:
                continue
            if (per_shop[rec["shops"][0]] >= sc.get("max_per_shop", 12)
                    or per_style[style_of(rec)] >= sc.get("max_per_style", 6)):
                continue
            hit = self.bandcamp_cache.get("shop:" + sig)
            if not hit or (not hit.get("url") and hit.get("checked", "") < retry_misses_before):
                if time.monotonic() > stop_at:
                    break
                try:
                    found = bc.search_release(rec["artist"], rec["title"])
                except Exception as exc:
                    log.warning("Bandcamp search failed for %s: %s", rec["title"], exc)
                    continue
                searched += 1
                hit = dict(found or {}, checked=self.today)
                self.bandcamp_cache["shop:" + sig] = hit
            if not hit.get("url"):
                continue
            try:
                rel = bc.release_from_page(hit["url"])
            except Exception as exc:
                log.warning("Bandcamp page %s failed: %s", hit["url"], exc)
                continue
            if not rel or not rel.get("streams"):
                continue  # nothing to play yet (a pre-order), or streaming turned off
            self.track_label(rel)
            if self.excluded(rel) or not self._take(rel, seen):
                continue
            seen.add(sig)
            per_shop[rec["shops"][0]] += 1
            per_style[style_of(rec)] += 1
            rel.update(shop={"names": rec["shops"], "pick": rec["pick"], "review": rec["review"], "url": rec["url"],
                             "urls": rec.get("urls", {}), "style": style_of(rec)},
                       pick="shop", label_url=rel.get("label_url") or site_root(hit["url"]))
            new.append(rel)
        self.note(f"Shops: {len(stocked)} different records, {len(new)} found on Bandcamp ({searched} new searches)")
        return new

    def trim_to_playable(self, releases, size):
        """Keep `size` releases in pick order, passing over ones known to have nothing to play:
        not on Bandcamp, and Spotify has looked and not found them. Ones Spotify hasn't looked
        up yet are kept, as the Friday/Saturday lookups may still find them."""
        keep = []
        for rel in releases:
            if len(keep) >= size:
                break
            if render._player_ref(rel) or not (self.spotify_cache.get(rel["key"]) or {}).get("checked"):
                keep.append(rel)
        self.note(f"Kept {len(keep)} releases with something to play (or still to look up) "
                  f"out of {len(releases)} picked")
        return keep

    def previous_playlists(self):
        return load_json(f"digests/{self.week}.json", {}).get("playlists", {}) if self.redo else {}

    def liked_keys(self):
        return {k for k, v in (getattr(self, "all_votes", None) or {}).items() if v.get("vote", 0) > 0}

    def spotify(self, releases):
        sc = self.cfg["spotify"]
        needed = ("SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET", "SPOTIFY_REFRESH_TOKEN")
        if not sc["enabled"] or not all(os.environ.get(k) for k in needed):
            self.note("Spotify skipped: not configured")
            return None
        now = datetime.now(timezone.utc)
        blocked_until = self.state.get("spotify_blocked_until", "")
        if blocked_until > now.isoformat():
            self.note(f"Spotify skipped: it has blocked us until {blocked_until[:16].replace('T', ' ')} UTC")
            return self.previous_playlists()
        try:
            sp = Spotify(sc, *(os.environ[k] for k in needed))
        except Exception as exc:
            self.note(f"Spotify login failed: {exc}")
            return None
        # Spotify blocks the app for a whole day after too many searches, so new searches are
        # rationed per day. Followed and "for you" picks go first, then releases on labels.
        window = (now - timedelta(hours=22)).isoformat()
        recent = [r for r in self.state.get("spotify_searches", []) if r["at"] > window]
        budget = max(0, sc.get("max_searches_per_day", 200) - sum(r["n"] for r in recent))
        liked = self.liked_keys()
        # Your likes first (so the Liked page can say which are on Spotify), then followed and
        # "for you" picks, then releases on labels.
        priority = sorted(releases, key=lambda r: (r["key"] not in liked, r.get("pick") != "followed",
                                                   r.get("pick") != "for-you", not r.get("label")))
        retry_misses_before = (date.today() - timedelta(days=14)).isoformat()
        failures = searched = left = 0
        blocked = False
        for rel in priority:
            if rel["key"] not in liked and (render._player_ref(rel) or "").startswith("bc:"):
                continue  # plays from Bandcamp already: no need to spend a Spotify search (unless liked)
            hit = self.spotify_cache.get(rel["key"])
            # A miss is tried again after 2 weeks; a liked one also once with the newer search (v2: tracks too).
            fresh_miss = hit and hit.get("checked", "") >= retry_misses_before and (rel["key"] not in liked or hit.get("v", 1) >= 2)
            if hit and (hit.get("album") or fresh_miss):
                continue
            if searched >= budget:
                left += 1
                continue
            try:
                url, tracks = sp.find(rel, tracks_too=rel["key"] in liked)
            except SpotifyBlocked as exc:
                hours = re.search(r"wait ([\d.]+) hours", str(exc))
                until = now + timedelta(hours=float(hours.group(1)) if hours else 24)
                self.state["spotify_blocked_until"] = until.isoformat(timespec="minutes")
                self.note(f"Spotify paused us ({exc}). No playlist changes this run; "
                          "the rest will be tried after the block.")
                blocked = True
                break
            except Exception as exc:
                log.warning("Spotify search failed for %s: %s", rel["title"], exc)
                failures += 1
                if failures == 1:
                    self.note(f"Spotify search error (first of possibly many): {exc}")
                if failures >= 10 and not searched:
                    self.note("Spotify: stopped after 10 failed searches in a row")
                    break
                continue
            searched += 1
            self.spotify_cache[rel["key"]] = {"album": url, "tracks": tracks, "checked": self.today, "v": 2}
        if searched:
            recent.append({"at": now.isoformat(timespec="minutes"), "n": searched})
        self.state["spotify_searches"] = recent
        groups = {"labels": [], "self-released": []}
        counts = {"labels": 0, "self-released": 0}
        per = sc["tracks_per_release"]
        for rel in releases:
            hit = self.spotify_cache.get(rel["key"]) or {}
            if hit.get("album"):
                rel["spotify_url"] = hit["album"]
                group = "labels" if rel.get("label") else "self-released"
                groups[group].extend(hit["tracks"][:per] if per else hit["tracks"])
                counts[group] += 1
        self.note(f"Spotify: found {sum(counts.values())} of {len(releases)} ({searched} new searches)")
        if left:
            self.note(f"Spotify: {left} releases still to look up (limit {sc.get('max_searches_per_day', 200)} "
                      "searches a day); the next run carries on")
        if self.dry_run:
            return {}
        if not sc.get("make_playlists", True):
            return {}
        previous = self.previous_playlists()
        if blocked:
            return previous
        titles = {"labels": "Labels", "self-released": "Self-released"}
        playlists = {}
        for group, uris in groups.items():
            if not uris:
                continue
            try:
                playlists[group] = sp.make_playlist(
                    sc["playlist_name"].format(kind=titles[group], week=self.week),
                    f"{counts[group]} new {'label' if group == 'labels' else 'self-released'} releases from the UK "
                    f"underground. Digest {self.week}.", uris, existing_url=previous.get(group))
                self.note(f"Spotify {titles[group]} playlist: {counts[group]} releases")
            except Exception as exc:
                self.note(f"Spotify {titles[group]} playlist failed: {exc}")
                if previous.get(group):
                    playlists[group] = previous[group]
        liked = self.update_liked(sp, releases)
        if liked:
            playlists["liked"] = liked
        return playlists

    def update_liked(self, sp, releases):
        """Refill the running "Liked" playlist with every 👍 release found on Spotify, newest first."""
        meta = {r["key"]: r for week in self.digests.values() for r in week}
        meta.update({r["key"]: r for r in releases})
        liked = sorted((k for k, v in self.all_votes.items() if v["vote"] > 0 and (meta.get(k) or {}).get("spotify_url")),
                       key=lambda k: self.all_votes[k].get("at") or "", reverse=True)
        uris = []
        for k in liked:
            cached = (self.spotify_cache.get(k) or {}).get("tracks")
            if cached:
                uris.extend(cached)
                continue
            album_id = meta[k]["spotify_url"].rstrip("/").split("/")[-1].split("?")[0]
            try:
                uris.extend(sp.album_tracks(album_id))
            except SpotifyBlocked:
                break
            except Exception as exc:
                log.warning("Spotify tracks failed for %s: %s", meta[k]["title"], exc)
        if not uris:
            return self.state.get("liked_playlist")
        try:
            url = sp.make_playlist(self.cfg["spotify"]["liked_playlist_name"],
                                   "Every release you gave a thumbs up in the Crate Digging digest.",
                                   uris[:10000], existing_url=self.state.get("liked_playlist"))
        except Exception as exc:
            self.note(f"Spotify Liked playlist failed: {exc}")
            return self.state.get("liked_playlist")
        self.state["liked_playlist"] = url
        self.note(f"Liked playlist: {len(liked)} releases, {len(uris)} tracks")
        return url

    def summary(self):
        path = os.environ.get("GITHUB_STEP_SUMMARY")
        if path:
            with open(path, "a", encoding="utf-8") as f:
                f.write(f"## Digest {self.week}\n\n" + "\n".join(f"- {n}" for n in self.notes) + "\n")


def analyse_set(cfg):
    """Tempo, key, price and formats for the tracks in your set crate; new ones first, a few
    per run. Results go to data/set_analysis.json and, for the page, docs/set-data.json."""
    crate = votes.sync_set(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"))
    done = load_json("set_analysis.json", {})
    todo = [i for i in crate if i not in done or not done[i].get("bpm") or "seconds" not in done[i] or "art" not in done[i] or "grid" not in done[i]]
    stale = (date.today() - timedelta(days=14)).isoformat()
    reprice = [i for i in crate if i in done and done[i].get("bpm") and done[i].get("checked", "") < stale]
    cap = cfg.get("set", {}).get("max_per_run", 15)
    if todo or reprice:
        from .analyse import Analyser
        analyser = Analyser(cfg["bandcamp"]["delay_seconds"])
        for item_id in todo[:cap]:
            ref, n = item_id.rsplit(":", 1)
            done[item_id] = dict(analyser.analyse(ref, int(n), crate[item_id].get("url")), checked=date.today().isoformat())
            log.info("Set crate: %s -> %s", crate[item_id].get("title"), done[item_id])
        for item_id in reprice[:cap]:
            try:
                done[item_id].update(analyser.buying(crate[item_id]["url"]), checked=date.today().isoformat())
            except Exception as exc:
                log.warning("Price for %s failed: %s", item_id, exc)
        save_json("set_analysis.json", done)
    (render.DOCS / "set-data.json").write_text(json.dumps({i: done[i] for i in crate if i in done}), encoding="utf-8")


def analyse_liked(cfg, all_votes, digests, people=None):
    """Radio: the tracks of every liked Bandcamp release, with tempo and key, worked through a few
    minutes per run (newest likes first). Kept in data/liked_tracks.json; the page reads
    docs/radio-data.json (one entry per liked release, analysed or not)."""
    import time
    meta = {r["key"]: r for w in digests.values() for r in w}
    liked = sorted((k for k, v in all_votes.items() if v.get("vote", 0) > 0 and k in meta),
                   key=lambda k: all_votes[k].get("at") or "", reverse=True)
    liked = [k for k in liked if (render._player_ref(meta[k]) or "").startswith("bc:")]
    mine = list(liked)
    for d in (people or {}).values():   # everyone else's likes are worked through too, after yours
        theirs = sorted((k for k, v in (d.get("votes") or {}).items() if v.get("vote", 0) > 0 and k in meta),
                        key=lambda k: d["votes"][k].get("at") or "", reverse=True)
        liked += [k for k in theirs if k not in liked and (render._player_ref(meta[k]) or "").startswith("bc:")]
    store = load_json("liked_tracks.json", {})
    minutes = cfg.get("liked_radio", {}).get("analyse_minutes", 10)
    min_seconds = cfg.get("liked_radio", {}).get("min_track_seconds", 60)
    todo = [k for k in liked if k not in store or any(t.get("bpm") is None and t.get("seconds", 0) >= min_seconds
                                                      and t.get("failed", 0) < 3 for t in store[k]["tracks"])]
    if todo and minutes > 0:
        from .analyse import Analyser
        analyser = Analyser(cfg["bandcamp"]["delay_seconds"])
        until = time.monotonic() + minutes * 60
        done_tracks = 0
        for k in todo:
            if time.monotonic() > until:
                break
            ref = render._player_ref(meta[k])
            try:
                fresh = analyser.tracklist(ref)
            except Exception as exc:
                log.warning("Radio: tracklist of %s failed: %s", ref, exc)
                continue
            old = {t["n"]: t for t in (store.get(k) or {}).get("tracks", [])}
            tracks = []
            for t in fresh:
                keep = old.get(t["n"]) or {}
                entry = {"n": t["n"], "title": t["title"], "seconds": t["seconds"]}
                for f in ("bpm", "camelot", "key", "failed"):
                    if f in keep:
                        entry[f] = keep[f]
                if entry.get("bpm") is None and entry.get("failed", 0) < 3 and t["seconds"] >= min_seconds \
                        and time.monotonic() < until:
                    try:
                        found = analyser.tempo_and_key(t["url"])
                        entry.update(bpm=found["bpm"], camelot=found["camelot"], key=found["key"])
                        done_tracks += 1
                    except Exception as exc:
                        log.warning("Radio: analysis of %s track %s failed: %s", ref, t["n"], exc)
                        entry["failed"] = entry.get("failed", 0) + 1  # tried again next time, up to 3 times
                tracks.append(entry)
            store[k] = {"ref": ref, "tracks": tracks}
        save_json("liked_tracks.json", store)
        left = sum(1 for k in liked if k not in store) + sum(
            1 for k in liked if k in store for t in store[k]["tracks"]
            if t.get("bpm") is None and t.get("seconds", 0) >= min_seconds and t.get("failed", 0) < 3)
        log.info("Radio: analysed %d tracks; about %d tracks or releases still to do", done_tracks, left)
    out = radio_releases(mine, meta, store)
    (render.DOCS / "radio-data.json").write_text(json.dumps({"releases": out}, ensure_ascii=False), encoding="utf-8")


def radio_releases(liked, meta, store):
    """The Radio page's records: one entry per liked release (newest like first), with its tracks' tempo and key."""
    out = []
    for k in liked:
        r = meta[k]
        out.append({"k": k, "t": r.get("title") or "", "a": r.get("artist") or "", "l": r.get("label") or "",
                    "art": r.get("artwork") or "", "p": render._player_ref(r), "tags": (r.get("tags") or [])[:8],
                    # its playlists on the Liked page (one by genre if no style tag makes one), for the radio's style list
                    "s": render.playlist_tags(r) or [render._genre({x: y for x, y in r.items() if x not in ("radio", "shop", "crate")})],
                    "tr": [[t["n"], t["title"], t.get("seconds", 0), t.get("bpm"), t.get("camelot")]
                           for t in (store.get(k) or {}).get("tracks", [])]})
    return out


def send_personal(cfg, week, releases, digests, people):
    """Everyone else's own This week, Still to listen, My taste and Radio, sent to the vote server."""
    if not people:
        return
    try:
        docs = render.personal_docs(cfg, week, releases, digests, people)
        meta = {r["key"]: r for w in digests.values() for r in w}
        store = load_json("liked_tracks.json", {})
        for name, d in people.items():
            v = d.get("votes") or {}
            liked = sorted((k for k, x in v.items() if x.get("vote", 0) > 0 and k in meta), key=lambda k: v[k].get("at") or "", reverse=True)
            liked = [k for k in liked if (render._player_ref(meta[k]) or "").startswith("bc:")]
            docs.setdefault(name, {})["radio"] = {"releases": radio_releases(liked, meta, store)}
        # Each page zipped on its own (a phone fetches only the one it's on); mtime=0 so an unchanged page zips the same.
        import base64
        import gzip
        packed = {name: {part: base64.b64encode(gzip.compress(json.dumps(v, ensure_ascii=False, separators=(",", ":")).encode("utf-8"), mtime=0)).decode()
                         for part, v in d.items()} for name, d in docs.items()}
        votes.push_personal(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), packed)
    except Exception as exc:
        log.warning("People's pages failed: %s", exc)


def add_found(cfg, run, week, saved, digests, all_votes, most=25, people=None):
    """Liked records with a Bandcamp link that no weekly page has: added to `week` with found=True.
    Other people's finds are added too, marked "for" them (on their pages, not yours).
    Returns how many were added. One that can't be read is tried again after a week."""
    known = {r["key"] for w in digests.values() for r in w}
    todo = [(k, v["url"]) for k, v in all_votes.items() if v.get("vote", 0) > 0 and v.get("url") and k not in known]
    finders = {}
    for name, d in (people or {}).items():
        for k, v in (d.get("votes") or {}).items():
            if v.get("vote", 0) > 0 and v.get("url") and k not in known:
                finders.setdefault(k, []).append(votes.person_tag(name))
                if k not in all_votes and all(k != t[0] for t in todo):
                    todo.append((k, v["url"]))
    if not todo:
        return 0
    failed = run.state.setdefault("found_failed", {})
    retry = (date.today() - timedelta(days=7)).isoformat()
    bc, added = Bandcamp(cfg["bandcamp"]), []
    for key, url in todo[:most]:
        if failed.get(key, "") > retry:
            continue
        try:
            rel = bc.release_from_page(url)
        except Exception as exc:
            log.warning("Found record %s: %s", url, exc)
            rel = None
        if not rel:
            failed[key] = date.today().isoformat()
            continue
        rel.update(key=key, found=True, pick="", label_url=rel.get("label_url") or site_root(url))
        if key not in all_votes or all_votes[key].get("vote", 0) <= 0:
            rel["for"] = finders.get(key, [])
        added.append(rel)
        if key in all_votes:
            all_votes[key].update(label=rel.get("label"), tags=rel.get("tags") or [], artist=rel.get("artist"), kind="found")
    if added:
        saved["releases"] = saved["releases"] + added
        digests[week] = saved["releases"]
        save_json(f"digests/{week}.json", saved)
        log.info("You found: added %d records to %s", len(added), week)
    save_json("state.json", run.state)
    return len(added)


def rebuild(cfg):
    """Re-render the latest saved digest with the current page design (no fetching)."""
    digests = load_digests()
    if not digests:
        log.info("Nothing to rebuild yet")
        return
    week = max(digests)
    saved = load_json(f"digests/{week}.json", {})
    playlists = saved.get("playlists") or ({"all": saved["playlist_url"]} if saved.get("playlist_url") else {})
    # Fetch the latest votes and saved labels, so the Liked page and suggestions are up to date.
    all_votes = votes.sync(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), digests)
    saved_labels = votes.sync_saved(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"))
    people = votes.people(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), digests)
    votes.backup(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), os.environ.get("BACKUP_KEY"))
    # Look up any new likes on Spotify (a few each time, within the daily search allowance).
    run = Run(cfg)
    run.state = load_json("state.json", {})
    run.week, run.redo, run.all_votes = week, True, all_votes
    meta = {r["key"]: r for w in digests.values() for r in w}
    liked = [dict(meta[k], pick=meta[k].get("pick") or "") for k in run.liked_keys() if k in meta]
    if liked:
        run.spotify(liked)
        save_json("spotify_cache.json", run.spotify_cache)
        save_json("state.json", run.state)
    # Records you liked that were never on a weekly page (found with Search, or in a label's back
    # catalogue): read their Bandcamp page and add them to this week, under You found.
    try:
        if add_found(cfg, run, week, saved, digests, all_votes, people=people):
            meta = {r["key"]: r for w in digests.values() for r in w}
    except Exception as exc:
        log.warning("Adding records you found failed: %s", exc)
    # Records from older weeks were never searched on Bandcamp, so they played from Spotify:
    # search a batch each rebuild (your likes first, then the newest weeks) and use what's found.
    run.notes = getattr(run, "notes", [])
    liked_set = run.liked_keys()
    every = [r for w in sorted(digests, reverse=True) for r in digests[w]]
    every.sort(key=lambda r: r["key"] not in liked_set)
    run.cfg = dict(cfg, bandcamp=dict(cfg["bandcamp"], max_search_minutes=cfg["bandcamp"].get("rebuild_search_minutes", 12)))
    try:
        run.match_on_bandcamp(Bandcamp(cfg["bandcamp"]), every)
    except Exception as exc:
        log.warning("Bandcamp search of older weeks failed: %s", exc)
    save_json("bandcamp_cache.json", run.bandcamp_cache)
    # A batch of label pages get a bio, picture, links and their Wikipedia article.
    try:
        from . import labelinfo
        token = os.environ.get("DISCOGS_TOKEN")
        dg = Discogs(run.discogs_cfg(), token) if token else None
        filled = labelinfo.fill(cfg, run.labels, digests, all_votes, dg, cfg["labels"].get("about_minutes", 4))
        checked = labelinfo.check_catalogue(run.labels, Bandcamp(cfg["bandcamp"]), cfg["labels"].get("catalogue_check_minutes", 3))
        if filled or checked:
            save_json("labels.json", run.labels)
    except Exception as exc:
        log.warning("Label info failed: %s", exc)
    render.write_site(cfg, week, saved["label"], saved["releases"], playlists, digests, saved_labels, all_votes)
    for old in sorted(digests):  # older weeks' archive pages too
        if old != week:
            info = load_json(f"digests/{old}.json", {})
            render.write_week_pages(cfg, old, info.get("label") or old, digests[old],
                                    info.get("playlists") or ({"all": info["playlist_url"]} if info.get("playlist_url") else {}))
    try:
        analyse_set(cfg)
    except Exception as exc:
        log.warning("Set crate analysis failed: %s", exc)
    try:
        analyse_liked(cfg, all_votes or {}, digests, people)
    except Exception as exc:
        log.warning("Radio analysis failed: %s", exc)
    send_personal(cfg, week, saved["releases"], digests, people)
    log.info("Rebuilt page for %s", week)


def playlists_only(cfg):
    """Look up more of the latest digest on Bandcamp and Spotify and (re)make its playlists.
    Gathers nothing new."""
    digests = load_digests()
    if not digests:
        log.info("No digest yet")
        return
    week = max(digests)
    saved = load_json(f"digests/{week}.json", {})
    run = Run(cfg)
    run.state = load_json("state.json", {})  # never start a new week from here
    run.week, run.redo = week, True
    run.digests = digests
    run.all_votes = votes.sync(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), digests)
    run.saved = votes.sync_saved(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"))
    releases = saved["releases"]
    run.match_on_bandcamp(Bandcamp(cfg["bandcamp"]), releases)
    playlists = run.spotify(releases)
    if playlists is None:
        playlists = saved.get("playlists") or {}
    saved["playlists"] = playlists
    save_json(f"digests/{week}.json", saved)
    save_json("spotify_cache.json", run.spotify_cache)
    save_json("bandcamp_cache.json", run.bandcamp_cache)
    save_json("state.json", run.state)
    render.write_site(cfg, week, saved["label"], releases, playlists, digests, run.saved, run.all_votes)
    run.summary()


def crate_only(cfg):
    """The "dig" button: add to the latest digest now the crate labels' latest releases, new
    reissues in the crate styles and what the radio shows played. Gathers nothing else."""
    digests = load_digests()
    if not digests:
        log.info("No digest yet")
        return
    week = max(digests)
    saved = load_json(f"digests/{week}.json", {})
    run = Run(cfg)
    run.state = load_json("state.json", {})  # never start a new week from here
    run.week, run.redo = week, True
    run.digests = digests
    run.all_votes = votes.sync(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), digests)
    run.saved = votes.sync_saved(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"))
    run.people = votes.people(cfg["votes"]["worker_url"], os.environ.get("VOTE_KEY"), digests)  # for their Because you liked
    run.load_follows()
    run.featured = run.featured_labels()
    # The shop picks are chosen afresh each dig (the shops' lists change), keeping any you've voted on.
    releases = [r for r in saved["releases"] if not r.get("shop") or r["key"] in run.all_votes]
    kept_shop = [r for r in releases if r.get("shop")]
    dropped = [r for r in saved["releases"] if r.get("shop") and r["key"] not in run.all_votes]
    seen = run.seen(releases)
    seen -= {r["key"] for r in dropped} | {signature(r) for r in dropped}  # this week's shop picks may be picked again
    bc = Bandcamp(cfg["bandcamp"])
    token = os.environ.get("DISCOGS_TOKEN")
    dg = Discogs(run.discogs_cfg(), token) if token else None
    from .sources import Sources
    new = (run.dig_crate_labels(bc, seen) + run.crate_reissues(dg, seen) + run.from_radio(bc, seen)
           + run.from_shops(bc, seen, kept_shop) + Sources(run, bc).all(seen))
    run.match_on_bandcamp(bc, new)
    clean = [{k: v for k, v in r.items() if k not in ("enriched", "upcoming", "added")} for r in new]
    releases.extend(clean)
    playlists = run.spotify(releases)
    if playlists is None:
        playlists = saved.get("playlists") or {}
    saved["playlists"] = playlists
    digests[week] = releases
    saved["releases"] = releases
    for r in clean:
        run.shown[r["key"]] = week
        run.shown[signature(r)] = week
    save_json(f"digests/{week}.json", saved)
    save_json("labels.json", run.labels)
    save_json("shown.json", run.shown)
    save_json("spotify_cache.json", run.spotify_cache)
    save_json("bandcamp_cache.json", run.bandcamp_cache)
    save_json("state.json", run.state)
    render.write_site(cfg, week, saved["label"], releases, playlists, digests, run.saved, run.all_votes)
    run.note(f"Dig: added {len(clean)} releases to {week}")
    run.summary()


def main():
    parser = argparse.ArgumentParser(description="Build the weekly Crate Digging digest.")
    parser.add_argument("--rebuild", action="store_true", help="only re-render the latest digest page")
    parser.add_argument("--playlists", action="store_true",
                        help="only look up the latest digest on Spotify and make its playlists")
    parser.add_argument("--crate", action="store_true",
                        help="only dig: add crate labels' latest releases, reissues and radio plays to the latest digest")
    parser.add_argument("--set", action="store_true",
                        help="only analyse new set crate tracks (tempo, key, price): started by the vote server")
    parser.add_argument("--weekly", action="store_true",
                        help="the Friday digest, started by both GitHub's timer and the vote server: whichever comes second "
                             "finds this week already made and only rebuilds")
    parser.add_argument("--dry-run", action="store_true", help="build the page but save no state and make no playlist")
    parser.add_argument("--cities", type=int, help="only use the first N cities (for quick tests)")
    parser.add_argument("--size", type=int, help="override digest size")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    load_env_file()
    cfg = tomllib.loads((ROOT / "config.toml").read_text(encoding="utf-8"))
    if args.cities:
        cfg["bandcamp"]["cities"] = cfg["bandcamp"]["cities"][:args.cities]
    if args.size:
        cfg["digest"]["size"] = args.size
    cfg["votes"]["worker_url"] = os.environ.get("WORKER_URL") or cfg["votes"]["worker_url"]
    if args.set:
        analyse_set(cfg)
    elif args.rebuild:
        rebuild(cfg)
    elif args.playlists:
        playlists_only(cfg)
    elif args.crate:
        crate_only(cfg)
    else:
        run = Run(cfg, args.dry_run)
        if args.weekly and run.redo:
            log.info("This week's digest is already made (%s): rebuilding instead", run.week)
            rebuild(cfg)
        else:
            run.run()


if __name__ == "__main__":
    main()
