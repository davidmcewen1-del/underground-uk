"""Thumbs up/down: syncing from the Cloudflare Worker and turning votes into picks."""
import json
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


def people(worker_url, vote_key, digests):
    """Everyone else signed up on the site: {name: {"votes": {...}, "saved": {...}}}, their votes filled in
    with label, tags and style from the digests the same way as yours (so their taste works the same)."""
    if not worker_url or not vote_key:
        return {}
    get = lambda what: PoliteSession(0).get(worker_url.rstrip("/") + "/all?what=" + what,
                                           headers={"Authorization": f"Bearer {vote_key}"}).json()
    try:
        every_vote, every_saved = get("votes"), get("saved")
    except Exception as exc:
        log.warning("People: could not reach the Worker (%s)", exc)
        return {}
    from .render import _category, _genre
    meta = {r["key"]: r for releases in digests.values() for r in releases}
    out = {}
    for name, remote in (every_vote.get("people") or {}).items():
        mine = {}
        for key, v in (remote or {}).items():
            rel = meta.get(key, {})
            mine[key] = {"vote": v.get("vote", 0), "at": v.get("at"), "label": rel.get("label"), "tags": rel.get("tags") or [],
                         "section": _genre(rel) if rel else None, "artist": rel.get("artist"), "radio": rel.get("radio") or [],
                         "kind": _category(rel) if rel else None, "url": v.get("url")}
        out[name] = {"votes": mine, "saved": (every_saved.get("people") or {}).get(name) or {}}
    for name, saved in (every_saved.get("people") or {}).items():
        out.setdefault(name, {"votes": {}, "saved": saved or {}})
    try:   # the styles each ticked on the welcome screen
        for name, styles in (get("styles").get("people") or {}).items():
            out.setdefault(name, {"votes": {}, "saved": {}})["styles"] = styles or []
    except Exception as exc:
        log.warning("People: no ticked styles (%s)", exc)
    log.info("People: %s", ", ".join(f"{n} ({len(d['votes'])} votes)" for n, d in out.items()) or "none")
    return out


def person_tag(name):
    """A stand-in for a person's name in files that go on the public repo (records found for them, labels they
    saved): a hash keyed with the secret VOTE_KEY, so it can't be traced back to them."""
    import hashlib
    import os
    return hashlib.sha256((os.environ.get("VOTE_KEY", "") + "|person|" + name).encode("utf-8")).hexdigest()[:12]


def push_personal(worker_url, vote_key, docs):
    """Send each person's own pages to the Worker (kept there, read back only by them)."""
    if not worker_url or not vote_key or not docs:
        return
    try:
        got = PoliteSession(0).post(worker_url.rstrip("/") + "/personal", json=docs,
                                    headers={"Authorization": f"Bearer {vote_key}"}).json()
        log.info("People: %d page parts saved, %d unchanged", got.get("saved", 0), got.get("same", 0))
    except Exception as exc:
        log.warning("People: sending their pages failed (%s)", exc)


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


BACKUP_LABEL = b"crate-backup-1"


def _backup_key(text):
    """BACKUP_KEY is 32 random bytes in base64 (in GitHub's secrets and the owner's keys.txt)."""
    import base64
    try:
        key = base64.b64decode((text or "").strip(), validate=True)
    except Exception:
        return None
    return key if len(key) == 32 else None


def open_backup(path, backup_key):
    """The unlocked backup (a dict), from a data/backup.enc.json file."""
    import base64
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    key = _backup_key(backup_key)
    if key is None:
        raise ValueError("that isn't a backup key (32 bytes in base64)")
    box = json.loads(open(path, encoding="utf-8").read())
    plain = AESGCM(key).decrypt(base64.b64decode(box["nonce"]), base64.b64decode(box["data"]), BACKUP_LABEL)
    return json.loads(plain)


def backup(worker_url, vote_key, backup_key=None):
    """Everyone's votes, saved labels, set crate, named sets and Decks cues/grid fixes, person by person, locked (AES-256-GCM)
    with BACKUP_KEY into data/backup.enc.json (committed every hour, so GitHub keeps each version; the
    repo is public, so it's never written unlocked). Open it with tools/open_backup.py. Needs vote server 6."""
    if not worker_url or not vote_key:
        return
    key = _backup_key(backup_key)
    if key is None:
        log.warning("Backup: skipped (no BACKUP_KEY to lock it with)")
        return
    out = {}
    try:
        for what in ("votes", "saved", "set", "lists", "dj"):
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
    import base64
    import datetime
    import os as _os
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    nonce = _os.urandom(12)
    sealed = AESGCM(key).encrypt(nonce, json.dumps(out, ensure_ascii=False).encode("utf-8"), BACKUP_LABEL)
    save_json("backup.enc.json", {"format": "crate-backup-1 (AES-256-GCM)", "at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"),
                                  "nonce": base64.b64encode(nonce).decode(), "data": base64.b64encode(sealed).decode()})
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
# A 👎 means "not for my sets or playlists", not "never my thing" (said 2026-12-23): it hides the record
# but only nudges the taste, a third as much as a 👍. Many 👎 and no 👍 still add up.
DOWN_WEIGHT = 1 / 3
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
        real = [v for v in votes.values() if not v.get("seed")]   # styles ticked on the welcome screen don't count here
        ups = sum(1 for v in real if v.get("vote", 0) > 0)
        downs = len(real) - ups
        self.usual = (ups + 1) / (ups + DOWN_WEIGHT * downs + 4)  # your overall like rate, 👎 counted lightly
        self.lifts = {f: self._lift(f) for f in set(self.up) | set(self.down)}

    def _lift(self, f):
        """log of (smoothed like rate / usual rate): 0 = as usual, +0.7 = twice as often, -0.7 = half."""
        import math
        up, n = self.up[f], self.up[f] + DOWN_WEIGHT * self.down[f]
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
