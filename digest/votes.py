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
    from .render import _genre  # the page section, e.g. "garage & bass"
    meta = {r["key"]: r for releases in digests.values() for r in releases}
    for key, v in remote.items():
        rel = meta.get(key, {})
        old = votes.get(key) or {}
        votes[key] = {"vote": v["vote"], "at": v.get("at"),
                      "label": rel.get("label") or old.get("label"),
                      "tags": rel.get("tags") or old.get("tags", []),
                      "section": _genre(rel) if rel else old.get("section")}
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
    if isinstance(crate, dict) and "error" not in crate:
        save_json("set.json", crate)
    else:
        crate = load_json("set.json", {})
    return crate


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


# A thumbs down means "not this one", not "no more of this style": it counts a quarter as much
# as a thumbs up, and a style (or label) only counts against you once you've disliked it several
# times without liking it at all.
DOWN_WEIGHT = 0.25
STYLE_DISLIKES_TO_COUNT = 5
LABEL_DISLIKES_TO_COUNT = 3


def _weigh(up, down, dislikes_to_count):
    value = {}
    for name in set(up) | set(down):
        v = up[name] - DOWN_WEIGHT * down[name]
        if v < 0 and not (up[name] == 0 and down[name] >= dislikes_to_count):
            v = 0
        value[name] = v
    return value


def preference_model(votes):
    up_labels, down_labels, up_tags, down_tags = Counter(), Counter(), Counter(), Counter()
    for v in votes.values():
        labels, tags = (up_labels, up_tags) if v["vote"] > 0 else (down_labels, down_tags)
        if v.get("label"):
            labels[norm(v["label"])] += 1
        for t in set(norm(t) for t in (v.get("tags") or []) + [v.get("section") or ""] if t):
            tags[t] += 1
    return (_weigh(up_labels, down_labels, LABEL_DISLIKES_TO_COUNT),
            _weigh(up_tags, down_tags, STYLE_DISLIKES_TO_COUNT))


def score(rel, labels, tags):
    label_score = labels.get(norm(rel.get("label") or ""), 0)
    tag_scores = [tags.get(norm(t), 0) for t in rel.get("tags") or []]
    return 2 * label_score + (sum(tag_scores) / len(tag_scores) if tag_scores else 0)


def choose(candidates, votes, size, random_share, max_per_label, rng=random):
    """Pick `size` releases: most by preference score, `random_share` purely at random."""
    labels, tags = preference_model(votes)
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
    for rel in sorted(pool, key=lambda r: score(r, labels, tags), reverse=True):
        if len(chosen) >= size - n_random:
            break
        s = score(rel, labels, tags)
        if allowed(rel) and s >= 0:
            take(rel, "for-you" if s > 0 else "random")
    taken = {r["key"] for r in chosen}
    rest = [r for r in pool if r["key"] not in taken]
    for rel in rest:
        if len(chosen) >= size:
            break
        if allowed(rel):
            take(rel, "random")
    return chosen
