"""Thumbs up/down: syncing from the Cloudflare Worker and turning votes into picks."""
import random
from collections import Counter

from .util import PoliteSession, load_json, log, norm, save_json


def sync(worker_url, vote_key, digests):
    """Pull every vote from the Worker into data/votes.json, adding label/tags from past digests."""
    votes = load_json("votes.json", {})
    if not worker_url or not vote_key:
        log.info("Votes: no Worker configured, using %d saved votes", len(votes))
        return votes
    try:
        remote = PoliteSession(0).get(worker_url.rstrip("/") + "/votes",
                                      headers={"Authorization": f"Bearer {vote_key}"}).json()
    except Exception as exc:
        log.warning("Votes: could not reach the Worker (%s), using saved votes", exc)
        return votes
    from .render import _category, _genre  # the page section, e.g. "garage & bass"
    meta = {r["key"]: r for releases in digests.values() for r in releases}
    for key, v in remote.items():
        rel = meta.get(key, {})
        old = votes.get(key) or {}
        votes[key] = {"vote": v["vote"], "at": v.get("at"),
                      "label": rel.get("label") or old.get("label"),
                      "tags": rel.get("tags") or old.get("tags", []),
                      "section": _genre(rel) if rel else old.get("section"),
                      "artist": rel.get("artist") or old.get("artist"),
                      "radio": rel.get("radio") or old.get("radio") or [],
                      "kind": _category(rel) if rel else old.get("kind"),
                      "url": v.get("url") or old.get("url")}  # a record found with Search or on a label page
    for key in [k for k in votes if k not in remote]:
        del votes[key]  # vote was cleared on the page
    save_json("votes.json", votes)
    log.info("Votes: %d synced", len(votes))
    return votes


def sync_set(worker_url, vote_key):
    """Your set crate (single tracks) from the Worker, kept in data/set.json."""
    crate = load_json("set.json", {})
    if not worker_url or not vote_key:
        return crate
    try:
        crate = PoliteSession(0).get(worker_url.rstrip("/") + "/set",
                                     headers={"Authorization": f"Bearer {vote_key}"}).json()
    except Exception as exc:
        log.warning("Set crate: could not reach the Worker (%s), using saved copy", exc)
        return crate
    # Everyone else's set tracks too (vote server 6), so their Decks get tempo and key as well.
    try:
        every = PoliteSession(0).get(worker_url.rstrip("/") + "/all?what=set",
                                     headers={"Authorization": f"Bearer {vote_key}"}).json()
        if isinstance(crate, dict) and isinstance(every, dict) and "people" in every:
            for items in every["people"].values():
                for k, v in (items or {}).items():
                    crate.setdefault(k, v)
            for k, v in (every.get("shared") or {}).items():  # tracks in shared sets (vote server 10)
                crate.setdefault(k, v)
    except Exception as exc:
        log.info("Set crate: no one else's tracks (%s)", exc)
    if isinstance(crate, dict) and "error" not in crate:
        save_json("set.json", crate)
    else:
        crate = load_json("set.json", {})
    return crate


def backup(worker_url, vote_key):
    """Everyone's votes, saved labels, set crate and named sets, person by person, in data/backup.json
    (committed every hour, so GitHub keeps each version). Needs vote server 6; skipped otherwise."""
    if not worker_url or not vote_key:
        return
    out = {}
    try:
        for what in ("votes", "saved", "set", "lists"):
            got = PoliteSession(0).get(worker_url.rstrip("/") + "/all?what=" + what,
                                       headers={"Authorization": f"Bearer {vote_key}"}).json()
            if not isinstance(got, dict) or "owner" not in got:
                raise ValueError(got.get("error") if isinstance(got, dict) else "unexpected answer")
            out[what] = got
    except Exception as exc:
        log.warning("Backup: skipped (%s)", exc)
        return
    if not out["votes"]["owner"]:  # never replace a good backup with an empty one
        log.warning("Backup: the vote server sent no votes, keeping the last backup")
        return
    save_json("backup.json", out)
    log.info("Backup: %d of your votes, %d sets; %d other people", len(out["votes"]["owner"]),
             len(out["lists"]["owner"]), len(out["votes"]["people"]))


def sync_saved(worker_url, vote_key):
    """Saved labels/artists from the Worker, kept in data/saved.json (also used if the Worker is down)."""
    saved = load_json("saved.json", {})
    if not worker_url or not vote_key:
        return saved
    try:
        saved = PoliteSession(0).get(worker_url.rstrip("/") + "/saved",
                                     headers={"Authorization": f"Bearer {vote_key}"}).json()
    except Exception as exc:
        log.warning("Saved labels: could not reach the Worker (%s), using saved copy", exc)
        return saved
    save_json("saved.json", saved)
    log.info("Saved labels/artists: %d", len(saved))
    return saved


# Taste: for each label, artist, radio DJ, source and style, how much more (or less) often than
# usual you like what it brings. A like rate on little evidence is pulled towards your usual rate,
# so 3 likes out of 3 counts for less than 120 out of 200; a dislike only weighs against a style
# in proportion to how many of its records you've heard.
PRIOR_VOTES = 6         # how many "usual" votes each name starts with
NOT_STYLES = {"radio", "shop", "crate", "uk", "united kingdom", "england"}
WEIGHTS = {"label": 1.0, "artist": 1.0, "radio": 1.0, "source": 0.5, "tag": 1.0}


def features(v, names=None):
    """The (family, name) pairs a vote or a release is known by. `names` collects display names."""
    out = []

    def add(family, raw, key=None):
        f = (family, key if key is not None else norm(raw))
        if f[1] and f not in out:
            out.append(f)
            if names is not None:
                names.setdefault(f, raw)
    if v.get("label"):
        add("label", v["label"])
    if v.get("artist"):
        add("artist", v["artist"])
    for show in v.get("radio") or []:
        add("radio", show)
    if v.get("kind"):
        add("source", v["kind"], v["kind"])
    for t in v.get("tags") or []:
        if norm(t) not in NOT_STYLES:
            add("tag", t)
    return out


class Taste:
    def __init__(self, votes):
        self.up, self.down, self.names = Counter(), Counter(), {}
        for v in votes.values():
            side = self.up if v.get("vote", 0) > 0 else self.down
            for f in features(v, self.names):
                side[f] += 1
        ups = sum(1 for v in votes.values() if v.get("vote", 0) > 0)
        self.usual = (ups + 1) / (len(votes) + 4)  # your overall like rate (a quarter before any votes)
        self.lifts = {f: self._lift(f) for f in set(self.up) | set(self.down)}

    def _lift(self, f):
        """log of (smoothed like rate / usual rate): 0 = as usual, +0.7 = twice as often, -0.7 = half."""
        import math
        up, n = self.up[f], self.up[f] + self.down[f]
        return math.log((up + PRIOR_VOTES * self.usual) / (n + PRIOR_VOTES) / self.usual)

    def lift(self, family, name):
        return self.lifts.get((family, norm(name) if family != "source" else name), 0.0)

    def score(self, rel):
        """How much more likely than usual you are to like this release (0 = no idea)."""
        if "kind" not in rel:
            from .render import _category
            rel = dict(rel, kind=_category(rel))
        fam = {}
        for f in features(rel):
            if f in self.lifts:
                fam.setdefault(f[0], []).append(self.lifts[f])
        total = 0.0
        for family, values in fam.items():
            if family == "tag":  # the styles' average, damped when only one or two are known
                total += WEIGHTS[family] * sum(values) / len(values) * len(values) / (len(values) + 1)
            elif family == "radio":
                total += WEIGHTS[family] * max(values)
            else:
                total += WEIGHTS[family] * values[0]
        return total

    def table(self, family):
        """[(name, likes, votes, lift)] for one family, most liked first."""
        rows = [(self.names.get((fam, name), name), self.up[(fam, name)], self.up[(fam, name)] + self.down[(fam, name)], lift)
                for (fam, name), lift in self.lifts.items() if fam == family]
        return sorted(rows, key=lambda r: -r[3])


def preference_model(votes):
    return Taste(votes)


def score(rel, taste):
    return taste.score(rel)


def choose(candidates, votes, size, random_share, max_per_label, rng=random):
    """Pick `size` releases: most by preference score, `random_share` purely at random."""
    taste = Taste(votes)
    pool = list(candidates)
    rng.shuffle(pool)  # random order breaks ties (and is the whole order before any votes)
    per_label = Counter()

    def allowed(rel):
        return per_label[norm(rel.get("label") or rel["artist"])] < max_per_label

    def take(rel, why):
        rel["pick"] = why
        per_label[norm(rel.get("label") or rel["artist"])] += 1
        chosen.append(rel)

    chosen = []
    n_random = round(size * random_share)
    for rel in sorted(pool, key=taste.score, reverse=True):
        if len(chosen) >= size - n_random:
            break
        s = taste.score(rel)
        if allowed(rel) and s >= 0:
            take(rel, "for-you" if s > 0.05 else "random")
    taken = {r["key"] for r in chosen}
    rest = [r for r in pool if r["key"] not in taken]
    for rel in rest:
        if len(chosen) >= size:
            break
        if allowed(rel):
            take(rel, "random")
    return chosen
