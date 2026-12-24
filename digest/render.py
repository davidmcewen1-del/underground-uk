"""Static HTML for GitHub Pages: docs/index.html, docs/digests/<week>.html, docs/archive.html."""
import hashlib
import json
import re
from urllib.parse import quote
import shutil
from collections import Counter
from html import escape

from .bandcamp import BANDCAMP_GENRES, label_key, site_root
from .discogs import clean_name, genre_name
from .util import DOCS, ROOT, load_json, norm


def save_target(rel):
    """(key, name, url, kind) for the label - or, if self-released, the artist - behind a release."""
    if rel.get("label_url"):
        return label_key(rel["label_url"]), clean_name(rel.get("label")), rel["label_url"], "label"
    if rel.get("discogs_label_id"):
        return (f"dg:{rel['discogs_label_id']}", clean_name(rel.get("label")),
                f"https://www.discogs.com/label/{rel['discogs_label_id']}", "label")
    if rel.get("self_released") and not rel.get("label") and rel.get("bandcamp_url"):
        url = site_root(rel["bandcamp_url"])
        return label_key(url), rel["artist"], url, "artist"
    return None


# Which labels get a page: set at the start of each build (None = every label, before it's known).
PAGE_KEYS = None
DJ_TASTE = None  # a radio DJ's like-rate lift from your votes (set by write_site), to order the radio group
RECENT_WEEKS = 8


def label_page_keys(labels, digests, saved, all_votes):
    """Labels worth a page: followed or saved ones, ones with a record you liked, and any with a
    record in the last RECENT_WEEKS weeks. Older labels you never liked lose their page (Search still
    finds their records); liking one later brings it back."""
    keys = {k for k, v in labels.items() if v.get("followed")} | set(saved or {})
    recent = set(sorted(digests, reverse=True)[:RECENT_WEEKS])
    for week, rels in digests.items():
        for rel in rels:
            liked = ((all_votes or {}).get(rel["key"]) or {}).get("vote", 0) > 0
            if week in recent or liked:
                if rel.get("label_key"):
                    keys.add(rel["label_key"])
                target = save_target(rel)
                if target:
                    keys.add(target[0])
    return keys


def label_slug(key):
    return "".join(c if c.isalnum() or c in ".-" else "-" for c in key.lower())


def label_link(rel, prefix):
    """The label name on a card, linking to that label's page when it has one."""
    name = escape(clean_name(rel.get("label")) or "Self-released")
    key = rel.get("label_key") or ((save_target(rel) or [None])[0] if rel.get("label") else None)
    if rel.get("label") and key and (PAGE_KEYS is None or key in PAGE_KEYS):
        return f'<a class="label-link" href="{prefix}labels/{label_slug(key)}.html">{name}</a>'
    return name


CRATE = "reissues & label digs"  # (was "crate digging", now the site's name)
RADIO = "on the radio"
SHOPS = "in the shops"


# "Electronic" is most of the digest, so it's split by each release's main style: the first of
# its style tags (Discogs lists the main style first) that belongs to one of these groups.
ELECTRONIC_GROUPS = {
    "house & disco": ["house", "deep house", "tech house", "progressive house", "garage house", "soulful house",
                      "afro house", "funky house", "disco", "nu-disco", "italo-disco", "italo house", "acid house"],
    "techno & electro": ["techno", "acid", "electro", "minimal", "minimal techno", "dub techno", "industrial",
                         "ebm", "hard techno"],
    "drum & bass": ["drum n bass", "drum & bass", "drum and bass", "dnb", "jungle", "liquid funk", "neurofunk"],
    "garage & bass": ["uk garage", "speed garage", "garage", "2-step", "dubstep", "bass music", "grime", "uk funky",
                      "bassline", "footwork", "juke", "uk bass", "140"],
    "breaks": ["breaks", "breakbeat", "big beat", "broken beat", "nu skool breaks"],
    "ambient & downtempo": ["ambient", "downtempo", "idm", "chillout", "trip hop", "leftfield", "abstract",
                            "drone", "experimental", "dub", "balearic"],
    "trance & hardcore": ["trance", "progressive trance", "psy-trance", "goa trance", "hardcore", "happy hardcore",
                          "hard house", "hardstyle", "gabber", "makina"],
}
_STYLE_GROUP = {style: group for group, styles in ELECTRONIC_GROUPS.items() for style in styles}


def _genre(rel):
    if rel.get("radio"):
        return RADIO
    if rel.get("shop"):
        return SHOPS
    if rel.get("crate"):
        return CRATE
    tag_genre = next((t for t in rel.get("tags") or [] if t in BANDCAMP_GENRES), None)
    genre = genre_name(rel.get("genre")) or tag_genre or "other"
    if genre == "electronic":
        genre = next((_STYLE_GROUP[t] for t in (rel.get("tags") or []) if t in _STYLE_GROUP), genre)
    if genre == "ambient":
        genre = "ambient & downtempo"
    return genre


def _slug(text):
    return "".join(c if c.isalnum() else "-" for c in text.lower()).strip("-")


def _sections(releases, prefix="", play_all=False, groups=None):
    """One folded <details> section per genre, alphabetical, with "other" last. `groups` gives
    ready-made sections in order instead ({name: releases}); `play_all` adds a ▶ Play all button
    that plays just that section through."""
    if groups is None:
        groups = {}
        for rel in releases:
            groups.setdefault(_genre(rel), []).append(rel)
        first = {RADIO: 0, SHOPS: 1, CRATE: 2}  # Radio, shops, crate digging, then genres A-Z, "other" last
        names = sorted(groups, key=lambda g: (first.get(g, 2), g == "other", g))
    else:
        names = [g for g in groups if groups[g]]
    button = '<button type="button" class="btn play play-all">▶ Play all</button>' if play_all else ""
    jump = "".join(f'<a class="chip" href="#g-{_slug(g)}" data-target="g-{_slug(g)}">{escape(g)} '
                   f'<span class="n">{len(groups[g])}</span></a>' for g in names)
    sections = "".join(
        f'<details class="genre" id="g-{_slug(g)}"><summary><h2>{escape(g)}</h2>'
        f'<span class="count">{len(groups[g])}</span>{button}</summary>'
        f'<div class="grid">{"".join(_card(r, prefix) for r in groups[g])}</div></details>'
        for g in names)
    return jump, sections


def _link(url, text, cls):
    return f'<a class="btn {cls}" href="{escape(url)}" target="_blank" rel="noopener">{text}</a>' if url else ""


def _player_ref(rel):
    """What the player bar should load: Bandcamp first (its own or a match found by search), else Spotify."""
    # streams == 0: the page has no audio (vinyl/CD only, or streaming turned off); unknown counts as playable
    if rel.get("bandcamp_url") and rel["key"].startswith("bc:") and rel.get("streams") != 0:
        kind = "track" if "/track/" in rel["bandcamp_url"] else "album"
        return f"bc:{kind}:{rel['key'][3:]}"
    if rel.get("bandcamp_match"):  # a Discogs release found on Bandcamp
        return f"bc:{rel['bandcamp_match']['kind']}:{rel['bandcamp_match']['id']}"
    if rel.get("spotify_url") and "/album/" in rel["spotify_url"]:
        return "sp:album:" + rel["spotify_url"].rstrip("/").split("/")[-1].split("?")[0]
    return None


def _kind(rel):
    """Where a record came from: the radio, a shop, crate digging (reissues and label digs) or the new-release feeds."""
    for flag, kind in (("radio", "radio"), ("shop", "shop"), ("artist_liked", "artists"), ("because", "because"),
                       ("daily", "daily"), ("crate", "crate"), ("found", "found")):
        if rel.get(flag):
            return kind
    return "new"


# The groups on a week's page, in order; each opens into its genres.
CATEGORIES = [("new", "New releases", "new releases"), ("crate", "Reissues & label digs", "reissues & label digs"),
              ("radio", "Played on the radio", "played on the radio"), ("shop", "New in the shops", "new in the shops"),
              ("artists", "Artists you liked", "from artists you liked"),
              ("because", "Because you liked", "because you liked"),
              ("daily", "Bandcamp Daily", "from Bandcamp Daily"),
              ("found", "You found", "you found"),
              ("self", "Self-released", "self-released")]


def _category(rel):
    k = _kind(rel)
    return "self" if k == "new" and not rel.get("label") else k


def _style(rel):
    """A record's genre section, whatever group it's in."""
    return _genre({k: v for k, v in rel.items() if k not in ("radio", "shop", "crate")})


def _group(cid, name, groups, prefix="", play_all=False, open_=False, links=None):
    """A folded group (a jump chip and a <details class="cat">) holding a folded section per entry of
    `groups` ({name: releases}, in order). Returns (chip, html)."""
    button = '<button type="button" class="btn play play-all">▶ Play all</button>' if play_all else ""
    inner = "".join(
        f'<details class="genre" id="g-{cid}-{_slug(g)}"><summary><h3>{escape(g)}</h3>'
        f'<span class="count">{len(rs)}</span>{button}'
        + (f'<a class="btn shop-site" href="{escape(links[g])}" target="_blank" rel="noopener">Shop ↗</a>' if links and links.get(g) else "")
        + f'</summary>'
        f'<div class="grid">{"".join(_card(r, prefix) for r in rs)}</div></details>'
        for g, rs in groups.items() if rs)
    total = sum(len(rs) for rs in groups.values())
    chip = f'<a class="chip" href="#c-{cid}" data-target="c-{cid}">{escape(name)} <span class="n">{total}</span></a>'
    html = (f'<details class="cat" id="c-{cid}"{" open" if open_ else ""}><summary><h2>{escape(name)}</h2>'
            f'<span class="count">{total}</span></summary><div class="cat-body">{inner}</div></details>')
    return chip, html


def _category_sections(releases, prefix=""):
    """One folded group per category (new releases, reissues, radio, shops, self-released), each with
    a folded section per genre inside. Records keep their given order within a genre."""
    groups = {c: [] for c, _, _ in CATEGORIES}
    for rel in releases:
        groups[_category(rel)].append(rel)
    jump, html = [], []
    for c, name, _ in CATEGORIES:
        if not groups[c]:
            continue
        if c == "radio":
            # By who played it: the DJs you like most first. A record two DJs played goes under the one
            # you like more (its badge still names both).
            lift = (lambda dj: DJ_TASTE.lift("radio", dj)) if DJ_TASTE else (lambda dj: 0.0)
            shows = {}
            for rel in groups[c]:
                best = max(rel.get("radio") or ["Radio"], key=lift)
                shows.setdefault(best, []).append(rel)
            chip, part = _group(c, name, {d: shows[d] for d in sorted(shows, key=lambda d: (-lift(d), -len(shows[d]), d))}, prefix)
            jump.append(chip)
            html.append(part)
            continue
        if c == "shop":
            # By shop, like walking into each one: the busiest first. A record several shops list goes
            # under the first of them.
            shops, sites = {}, {}
            for rel in groups[c]:
                info = rel.get("shop") if isinstance(rel.get("shop"), dict) else {}
                name_ = (info.get("names") or ["Other shops"])[0]
                shops.setdefault(name_, []).append(rel)
                url = (info.get("urls") or {}).get(name_) or info.get("url") or ""
                if url and name_ not in sites:
                    sites[name_] = "/".join(url.split("/")[:3]) + "/"
            chip, part = _group(c, name, {k: shops[k] for k in sorted(shops, key=lambda k: (-len(shops[k]), k))}, prefix, links=sites)
            jump.append(chip)
            html.append(part)
            continue
        styles = {}
        for rel in groups[c]:
            styles.setdefault(_style(rel), []).append(rel)
        chip, part = _group(c, name, {g: styles[g] for g in sorted(styles, key=lambda g: (g == "other", g))}, prefix)
        jump.append(chip)
        html.append(part)
    return "".join(jump), "".join(html)


def count_line(releases):
    """For example 963 records: 542 new releases · 235 played on the radio · … (the page script
    redoes it when Settings hide the records only on Spotify)."""
    n = {k: 0 for k, _, _ in CATEGORIES}
    for r in releases:
        n[_category(r)] += 1
    parts = [f"{n[k]} {w}" for k, _, w in CATEGORIES if n[k]]
    return f"{len(releases)} records" + (": " + " · ".join(parts) if len(parts) > 1 else "")


CARD_TAGS = 4
NOT_CARD_TAGS = {"united kingdom", "uk", "england", "scotland", "wales", "vinyl", "digital", "cassette"}


def _card_tags(tags):
    """At most CARD_TAGS style tags: places and formats left out, and a style said twice ("soul" and
    "funk / soul") shown once."""
    kept, words = [], set()
    for t in tags or []:
        low = t.lower().strip()
        parts = {w.strip(" &") for w in re.split(r"[/,]", low) if w.strip(" &")}
        if low in NOT_CARD_TAGS or not parts or parts & words:
            continue
        kept.append(t)
        words |= parts | {low}
        if len(kept) == CARD_TAGS:
            break
    return kept


def _review(text):
    """A shop's write-up, tidied: their curly quotes sometimes arrive as \ufffd, and long ones are cut."""
    text = " ".join((text or "").replace("\ufffd", "'").split())
    if len(text) >= 350 and text[-1] not in ".!?":
        text = text.rsplit(" ", 1)[0] + "…"
    return text


def _card(rel, prefix=""):
    label = label_link(rel, prefix)
    tags = "".join(f"<li>{escape(t)}</li>" for t in _card_tags(rel.get("tags")))
    review = _review((rel.get("shop") or {}).get("review") if isinstance(rel.get("shop"), dict) else "")
    art = (f'<img src="{escape(rel["artwork"])}" alt="" loading="lazy" referrerpolicy="no-referrer">'
           if rel.get("artwork") else '<div class="noart" aria-hidden="true">♪</div>')
    pick = {"random": '<span class="badge">Random pick</span>',
            "for-you": '<span class="badge fy">For you</span>',
            "followed": '<span class="badge fl">Following</span>'}.get(rel.get("pick"), "")
    if rel.get("artist_liked"):
        pick = '<span class="badge fy">New from an artist you liked</span>'
    elif rel.get("because"):
        pick = (f'<span class="badge fy" title="Fans who own your likes own this too">Because you liked '
                f'{escape(" & ".join(rel["because"][:2]))}</span>')
    elif rel.get("daily"):
        pick = f'<span class="badge fy">Bandcamp Daily: {escape(rel["daily"])}</span>'
    if rel.get("found"):
        pick = '<span class="badge fl">You found this</span>'
    if rel.get("radio"):
        pick = f'<span class="badge fy">Played by {escape(" & ".join(rel["radio"]))}</span>'
    elif rel.get("shop"):
        shop = rel["shop"]
        pick = (f'<span class="badge fy">'
                f'{escape(" & ".join(shop["names"]))}: {"pick of the week" if shop.get("pick") else "new in"}</span>')
    player = _player_ref(rel)
    play = (f'<button type="button" class="btn play" data-player="{escape(player)}" '
            f'aria-label="Play {escape(rel["title"])}">▶ Play</button>') if player else ""
    if (player or "").startswith("sp:"):  # not on Bandcamp: plays in Spotify's own player
        pick += '<span class="sp-mark" title="Not on Bandcamp: plays in Spotify’s player">Spotify</span>'
    target = save_target(rel)
    save = ""
    if target:
        key, name, url, kind = target
        save = (f'<button type="button" class="save" data-save-key="{escape(key)}" data-save-name="{escape(name)}"'
                f' data-save-url="{escape(url)}" data-save-kind="{kind}" aria-pressed="false">'
                f'<span class="star" aria-hidden="true">☆</span> Save {kind}</button>')
    return f"""<article class="card" data-key="{escape(rel['key'])}" data-kind="{_category(rel)}"
 data-city="{escape(rel.get('city') or '')}" data-pick="{escape(rel.get('pick') or '')}">
 <div class="art">{art}{pick}</div>
 <div class="body">
  <h3><a class="more" href="{prefix}release.html?k={escape(rel['key'])}">{escape(rel['title'])}</a></h3>
  <p class="artist">{escape(rel['artist'])}</p>
  <p class="meta">{label} · {escape(rel.get('city') or 'UK')} · {escape(rel.get('release_date') or '')}</p>
  {f'<p class="review" title="Tap to read it all">“{escape(review)}”</p>' if review else f'<ul class="tags">{tags}</ul>'}
  <div class="links">{play}{_link(rel.get('bandcamp_url') or (rel.get('bandcamp_match') or {}).get('url'), 'Bandcamp', 'bc')}{_link(rel.get('discogs_url'), 'Discogs', 'dg')}{_link(rel.get('spotify_url') or rel.get('spotify_search'), 'Spotify' if rel.get('spotify_url') else 'Find on Spotify', 'sp')}</div>
  <div class="vote" role="group" aria-label="Rate this release">
   <button type="button" data-vote="1" aria-label="Thumbs up" aria-pressed="false">👍</button>
   <button type="button" data-vote="-1" aria-label="Thumbs down" aria-pressed="false">👎</button>
  </div>
  {save}
 </div>
</article>"""


def _options(values):
    return "".join(f'<option value="{escape(v)}">{escape(v)} ({n})</option>'
                   for v, n in sorted(Counter(v for v in values if v).items()))


def _asset_version():
    """A short fingerprint of the script and styles. Added to their links so browsers (Safari
    on the iPad especially) fetch them again whenever they change, instead of a kept copy."""
    digest = hashlib.sha1()
    for name in ("app.js", "style.css", "dj.js", "eq.js", "beats.js", "keylock-worklet.js", "mp3-worker.js", "chat.js", "automix.js"):
        digest.update((ROOT / "static" / name).read_bytes())
    return digest.hexdigest()[:8]


SITE_NAV = [  # (group, [(page, label)]): the same bar on every page
    ("Listen", [("index.html", "The shop")]),
    ("Mine", [("liked.html", "👍 Liked"), ("radio.html", "🎧 My Selector"), ("set.html", "🎒 Record bags"), ("dj.html", "Decks")]),
    ("Browse", [("labels.html", "Labels"), ("chat.html", "💬 Chat")]),
]
# Pages used now and then: listed on the Settings page (⚙) instead of the bar.
MORE_PAGES = [("recent.html", "Played", "what you've played on this device"),
              ("taste.html", "My taste", "what your votes say about your styles and labels"),
              ("archive.html", "Archive", "every week's page, as it arrived")]


def site_nav(prefix):
    groups = "".join(
        f'<div class="nav-group"><span class="nav-head">{g}</span>'
        + "".join(f'<a href="{prefix}{href}" data-page="{href}">{escape(text)}</a>' for href, text in links)
        + "</div>"
        for g, links in SITE_NAV)
    return (f'<nav class="site-nav" aria-label="Site"><a class="brand" href="{prefix}index.html">Crate Digging</a>'
            f'<div class="nav-links">{groups}</div>'
            f'<a class="nav-settings nav-search" href="{prefix}search.html" data-page="search.html" aria-label="Search">🔍</a>'
            f'<a class="nav-settings nav-inbox" href="{prefix}inbox.html" data-page="inbox.html" aria-label="Inbox">📬<span class="nav-count" hidden></span></a>'
            f'<a class="nav-settings nav-gear" href="{prefix}settings.html" data-page="settings.html" aria-label="Settings">⚙</a></nav>')


def _page(title, body, prefix, worker_url):
    # The 2,700 label pages and the older weeks (in folders, prefix "../") link the scripts without the fingerprint,
    # so a code change doesn't rewrite them all (and grow the repository by thousands of files an hour). GitHub
    # serves the scripts with a 10-minute cache, so those pages are never more than 10 minutes behind.
    v = _asset_version() if prefix != "../" else ""
    if 'id="player"' not in body and 'class="dj' not in body:
        body += "\n" + PLAYER  # every page can show what's playing (the Decks have their own sound)
    return f"""<!doctype html>
<html lang="en-GB">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#141412">
<meta name="robots" content="noindex, nofollow">
<title>{escape(title)}</title>
<link rel="stylesheet" href="{prefix}assets/style.css{"?v=" + v if v else ""}">
</head>
<body data-worker="{escape(worker_url)}">
{site_nav(prefix)}
{body}
<script src="{prefix}assets/eq.js{"?v=" + v if v else ""}"></script>
<script src="{prefix}assets/app.js{"?v=" + v if v else ""}"></script>
</body>
</html>
"""


PLAYER = """<div id="player" class="player" hidden>
 <div class="player-head">
  <button type="button" id="pl-prev" class="pl-btn pl-rel" aria-label="Previous release">‹ Release</button>
  <div class="now"><strong id="pl-title"></strong><span id="pl-artist"></span></div>
  <button type="button" id="pl-up" class="pl-btn" aria-label="Thumbs up" aria-pressed="false">👍</button>
  <button type="button" id="pl-down" class="pl-btn" aria-label="Thumbs down" aria-pressed="false">👎</button>
  <button type="button" id="pl-set" class="pl-btn pl-rel" aria-pressed="false" hidden>+ Bag</button>
  <button type="button" id="pl-send" class="pl-btn pl-rel" aria-label="Send to a friend" hidden>📨</button>
  <button type="button" id="pl-next" class="pl-btn pl-rel" aria-label="Next release">Release ›</button>
  <button type="button" id="pl-close" class="pl-btn" aria-label="Close player">✕</button>
 </div>
 <div id="pl-audio" class="au" hidden>
  <div class="au-row">
   <button type="button" id="au-prev" class="pl-btn" aria-label="Previous track">⏮</button>
   <button type="button" id="au-toggle" class="pl-btn au-main" aria-label="Pause">⏸</button>
   <button type="button" id="au-next" class="pl-btn" aria-label="Next track">⏭</button>
   <div class="au-info">
    <button type="button" id="au-name" class="au-name" aria-expanded="false" aria-controls="au-list"></button>
    <div class="au-seek-row">
     <span id="au-at" class="au-time">0:00</span>
     <input id="au-seek" type="range" min="0" max="0" step="0.1" value="0" aria-label="Position in track">
     <span id="au-len" class="au-time">0:00</span>
    </div>
   </div>
  </div>
  <ol id="au-list" class="au-list" hidden></ol>
 </div>
 <div id="pl-frame"></div>
</div>"""


def digest_page(cfg, week, label, releases, playlists, prefix):
    """A week's page: every record, in groups (new releases, reissues, radio, shops, self-released) that open into genres."""
    names = {"liked": "Liked playlist", "all": "Spotify playlist"}
    playlist = "".join(f'<a class="btn sp big" href="{escape(url)}" target="_blank" rel="noopener">'
                       f'▶ {names.get(group, "Spotify playlist")}</a>'
                       for group, url in (playlists or {}).items() if url)
    jump, sections = _category_sections(releases, prefix)
    heading = "This week" if prefix == "" else f"Week {week[-2:].lstrip('0')}, {week[:4]}"
    body = f"""<header class="top compact">
 <div>
  <h1>{heading}</h1>
  <p class="sub">{escape(label)} · <span class="count-line">{escape(count_line(releases))}</span></p>
 </div>
 {f'<nav class="tabs-in" aria-label="Playlists">{playlist}</nav>' if playlist else ""}
</header>
<section class="filters" aria-label="Filters">
 <label>City <select id="f-city"><option value="">All</option>{_options(r.get('city') for r in releases)}</select></label>
 <label>Show <select id="f-show"><option value="unvoted" selected>Not voted yet</option><option value="">Everything</option><option value="liked">👍 Liked</option>
  <option value="followed">Following</option><option value="for-you">For you</option><option value="random">Random picks</option></select></label>
 <div class="view" role="group" aria-label="View">
  <button type="button" data-view="cards" aria-pressed="true">▦ Cards</button><button type="button" data-view="list" aria-pressed="false">☰ List</button><button type="button" data-view="covers" aria-pressed="false">▣ Covers</button>
 </div>
 <span id="vote-status" class="status" role="status"></span>
</section>
<nav class="jump" aria-label="Groups">{jump}</nav>
<main class="genres">
{sections}
</main>
<p class="empty" hidden>No releases match these filters.</p>
{PLAYER}"""
    return _page(f"{cfg['digest']['title']} {week}", body, prefix, cfg["votes"]["worker_url"])


def _moved(target):
    """A page that has moved (the old Self-released pages): straight on to its new place."""
    return (f'<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><title>Moved</title><meta name="robots" content="noindex">'
            f'<meta http-equiv="refresh" content="0; url={escape(target)}"></head>'
            f'<body><p><a href="{escape(target)}">This page has moved.</a></p>'
            f'<script>location.replace({json.dumps(target)})</script></body></html>')


def archive_page(cfg, digests):
    def row(w, releases):
        n = sum(1 for r in releases if _player_ref(r))
        return f'<li><strong>{escape(w)}</strong> · <a href="digests/{escape(w)}.html">{n} records</a></li>'
    rows = "".join(row(w, r) for w, r in sorted(digests.items(), reverse=True))
    body = f"""<header class="top"><div><h1>{escape(cfg['digest']['title'])}</h1>
<p class="sub">Every weekly page</p></div></header>
<main class="archive"><ul>{rows}</ul></main>"""
    return _page(f"{cfg['digest']['title']} archive", body, "", cfg["votes"]["worker_url"])


VIEW_BUTTONS = """<div class="view" role="group" aria-label="View">
  <button type="button" data-view="cards" aria-pressed="true">▦ Cards</button><button type="button" data-view="list" aria-pressed="false">☰ List</button><button type="button" data-view="covers" aria-pressed="false">▣ Covers</button>
 </div>"""


def recent_page(cfg):
    """Recently played: filled in by the page script from what you've played on this device."""
    body = f"""<header class="top">
 <div>
  <h1>Recently played</h1>
  <p class="sub">The records you've played on this device, newest first (the last 150).</p>
 </div>
</header>
<section class="filters" aria-label="Filters">
 {VIEW_BUTTONS}
 <button type="button" id="recent-clear" class="btn" hidden>Clear the list</button>
 <span id="vote-status" class="status" role="status"></span>
</section>
<main class="genres" id="recent"></main>
<p class="none" id="recent-none" hidden>Nothing played on this device yet: records appear here as you play them.</p>
{PLAYER}"""
    return _page("Recently played", body, "", cfg["votes"]["worker_url"])


def inbox_page(cfg):
    """Records, tracks and sets your friends sent you (built in the browser from the vote server)."""
    body = f"""<header class="top">
 <div>
  <h1>📬 Inbox</h1>
  <p class="sub">What friends on the site have sent you. To send something, play it and tap <strong>📨</strong> in the
  player; to share a record bag, pick it in Record bags and tap <strong>📨 Share</strong>.</p>
 </div>
</header>
<section class="filters" aria-label="Inbox">
 {VIEW_BUTTONS}
 <span id="vote-status" class="status" role="status"></span>
</section>
<main class="genres inbox"><div id="inbox-list" class="inbox-list"><p class="none">Loading…</p></div></main>
{PLAYER}"""
    return _page("Inbox", body, "", cfg["votes"]["worker_url"])


def search_page(cfg):
    """Search every record from every week (the page script reads data/search.json)."""
    body = f"""<header class="top">
 <div>
  <h1>Search</h1>
  <p class="sub">Every record from every week: type part of a title, artist or label. Bandcamp's own search
  shows below, for records that never came up here.</p>
  <p class="sub search-tip"><strong>Got it on Spotify?</strong> In Spotify tap <strong>Share → Copy link</strong> on a track,
  album or playlist and paste it here: it finds the records on Bandcamp, and a playlist can be copied into a record bag.</p>
 </div>
</header>
<section class="filters search-bar" aria-label="Search">
 <input type="search" id="search-q" placeholder="Search, or paste a Spotify link" autocomplete="off" aria-label="Search">
 {VIEW_BUTTONS}
 <span id="search-note" class="status" role="status"></span>
 <span id="vote-status" class="status" role="status"></span>
</section>
<main class="genres"><div class="grid" id="search-results"></div>
 <h2 id="search-bc-h" class="search-bc-h" hidden>On Bandcamp</h2>
 <p id="search-bc-note" class="status"></p>
 <div class="grid" id="search-bc"></div></main>
{PLAYER}"""
    return _page("Search", body, "", cfg["votes"]["worker_url"])


def radio_page(cfg):
    """Radio: your liked records played on and on, each next track chosen to sit near the last in
    tempo and key (the page script reads radio-data.json, made by the hourly update)."""
    body = f"""<header class="top">
 <div>
  <h1>🎧 My Selector</h1>
  <p class="sub">Ask My Selector to play your records: your likes, one track at a time, non-stop. Each next track is picked
  to sit close in tempo and key to the one before, with no artist or label twice in a row. It keeps playing while you look
  at other pages. With 🎚 Auto-mix it mixes like a DJ: beat-matched 16-bar blends with a bass swap, at the end of a phrase.
  💡 Save this mix puts a pairing that worked in your crate.</p>
  <p class="sub" id="radio-progress"></p>
 </div>
</header>
<section class="filters radio-bar" aria-label="My Selector">
 <button type="button" class="btn" id="radio-start">▶ Select for me</button>
 <label>Style <select id="radio-style"><option value="">All my likes</option></select></label>
 <button type="button" class="btn" id="radio-stop" hidden>■ Stop</button>
 <label title="Mix each track into the next, like a DJ"><input type="checkbox" id="automix"> 🎚 Auto-mix</label>
 <label>Mix after <select id="automix-length">
  <option value="quick">Quick: about 1½ min</option><option value="medium">Medium: about 3 min</option><option value="full">The whole track</option>
 </select></label>
 <span id="vote-status" class="status" role="status"></span>
</section>
<section class="radio-mix" aria-label="Auto-mix">
 <span id="radio-mix" class="status" role="status"></span>
 <button type="button" class="btn" id="mix-save" hidden>💡 Save this mix</button>
</section>
<main class="genres radio">
 <h2 class="radio-h" id="radio-now-h" hidden>Now playing</h2><div class="grid" id="radio-now"></div>
 <h2 class="radio-h" id="radio-next-h" hidden>Up next</h2><div class="grid" id="radio-next"></div>
 <h2 class="radio-h" id="radio-past-h" hidden>Already played</h2><div class="grid" id="radio-past"></div>
</main>
{PLAYER}"""
    return _page("My Selector", body, "", cfg["votes"]["worker_url"])


def search_index(digests):
    """[key, title, artist, label, art, player, week, style section] for every playable record, newest week first."""
    out, seen = [], set()
    for week in sorted(digests, reverse=True):
        for r in digests[week]:
            player = _player_ref(r)
            if player and r["key"] not in seen:
                seen.add(r["key"])
                out.append([r["key"], r.get("title") or "", r.get("artist") or "", clean_name(r.get("label")) or "",
                            r.get("artwork") or "", player, week,
                            _genre({k: v for k, v in r.items() if k not in ("radio", "shop", "crate")})])
    return out


def best_for_you(cfg, digests, all_votes):
    """{"more soul": [...], …, "best of the rest": [...]}: for each style you've liked on 3 or more
    records, the records from recent weeks you haven't voted on that best match your taste."""
    from .votes import Taste
    taste = Taste(all_votes)
    weeks = sorted(digests, reverse=True)[:cfg["digest"].get("mix_weeks", 4)]
    pool, keys = [], set()
    for w in weeks:
        for r in digests[w]:
            if r["key"] not in all_votes and r["key"] not in keys and _player_ref(r):
                keys.add(r["key"])
                pool.append(r)
    scored = sorted(((taste.score(r), r) for r in pool), key=lambda sr: -sr[0])
    meta = {r["key"]: r for w in digests.values() for r in w}
    liked = [meta[k] for k, v in all_votes.items() if v.get("vote", 0) > 0 and k in meta]
    per_mix = cfg["digest"].get("mix_size", 25)
    groups, used = {}, set()
    for name in list(tag_playlists(liked, min_size=3, limit=cfg["digest"].get("mix_count", 10))):
        picks = [r for s_, r in scored if s_ > 0 and name in playlist_tags(r) and r["key"] not in used][:per_mix]
        if len(picks) < 5:  # too few likely likes for a playlist: they go in the best of the rest
            continue
        used.update(r["key"] for r in picks)
        groups[f"more {name}"] = picks
    groups["best of the rest"] = [r for s_, r in scored if s_ > 0 and r["key"] not in used][:per_mix + 15]
    return groups


def shop_stock(cfg, week, digests, all_votes, taste=None):
    """The shop: up to shop_size records you haven't voted on, from the last shelf_weeks weeks. Each one's
    taste score fades a little every week it has been in, and the best stay; every style keeps its best
    few, and random_share of the places are a lucky draw (the same all week, so hourly rebuilds don't
    reshuffle the shelves). [(weeks_in, record)], best first."""
    from .votes import Taste
    dc = cfg["digest"]
    size, fade = dc.get("shop_size", 1000), dc.get("shop_fade_per_week", 0.15)
    weeks = sorted((w for w in digests if w <= week), reverse=True)[:dc.get("shelf_weeks", 6)]
    taste = taste or Taste(all_votes)
    pool, keys = [], set()
    for age, w in enumerate(weeks):
        for r in digests[w]:
            if r["key"] in all_votes or r["key"] in keys or not _player_ref(r):
                continue
            keys.add(r["key"])
            pool.append((taste.score(r) - fade * age, age, r))
    pool.sort(key=lambda x: -x[0])
    chosen = {}
    per_style = Counter()
    for s, age, r in pool:   # every style keeps its best few, so the shop isn't all one sound
        g = _style(r)
        if per_style[g] < dc.get("shop_min_per_style", 12) and len(chosen) < size:
            per_style[g] += 1
            chosen[r["key"]] = (s, age, r)
    lucky = sorted((x for x in pool if x[2]["key"] not in chosen),
                   key=lambda x: hashlib.sha1((week + x[2]["key"]).encode()).hexdigest())
    for s, age, r in lucky[:int(size * dc.get("random_share", 0.2))]:
        if len(chosen) >= size:
            break
        chosen[r["key"]] = (s, age, r)
    for s, age, r in pool:
        if len(chosen) >= size:
            break
        chosen.setdefault(r["key"], (s, age, r))
    return [(age, r) for s, age, r in sorted(chosen.values(), key=lambda x: -x[0])]


def shop_parts(cfg, week, digests, all_votes, taste=None):
    """The shop's insides for one person's votes: (jump chips, sections, city options, count line, records)."""
    stock = shop_stock(cfg, week, digests, all_votes, taste)
    records = [r for _, r in stock]
    best = best_for_you(cfg, {week: records}, all_votes)
    used = {r["key"] for rs in best.values() for r in rs}
    new_in, racks = {}, {}
    for age, r in stock:
        if r["key"] not in used:
            (new_in if age == 0 else racks).setdefault(_style(r), []).append(r)
    order = lambda bins: {g: bins[g] for g in sorted(bins, key=lambda g: (g == "other", g))}
    chips, parts = [], []
    for cid, name, bins, kw in (("best", "Picked for you", best, {"play_all": True, "open_": True}),
                                ("new", "New in", order(new_in), {"play_all": True}),
                                ("racks", "In the racks", order(racks), {"play_all": True})):
        if any(bins.values()):
            chip, part = _group(cid, name, bins, **kw)
            chips.append(chip)
            parts.append(part)
    return "".join(chips), "".join(parts), _options(r.get("city") for r in records), count_line(records), records


def shop_page(cfg, week, digests, all_votes):
    """The main page: like walking into a record shop, not reading a weekly magazine."""
    jump, main, cities, count, _ = shop_parts(cfg, week, digests, all_votes)
    dc = cfg["digest"]
    body = f"""<header class="top compact">
 <div>
  <h1>The shop</h1>
  <p class="sub"><span class="count-line">{escape(count)}</span>. <strong>New in</strong> is what arrived this week; the
  <strong>racks</strong> hold the rest, by style. The ones most likely to suit you are at the front of each bin, and
  about {round(dc.get("random_share", 0.2) * 5)} in 5 are lucky dips. A record stays up to {dc.get("shelf_weeks", 6)} weeks;
  vote and it leaves the shelf (👍 to your Liked crate).</p>
 </div>
</header>
<section class="filters" aria-label="Filters">
 <label>City <select id="f-city"><option value="">All</option>{cities}</select></label>
 <label>Show <select id="f-show"><option value="unvoted" selected>Not voted yet</option><option value="">Everything</option><option value="liked">👍 Liked</option>
  <option value="followed">Following</option><option value="for-you">For you</option><option value="random">Random picks</option></select></label>
 <div class="view" role="group" aria-label="View">
  <button type="button" data-view="cards" aria-pressed="true">▦ Cards</button><button type="button" data-view="list" aria-pressed="false">☰ List</button><button type="button" data-view="covers" aria-pressed="false">▣ Covers</button>
 </div>
 <span id="vote-status" class="status" role="status"></span>
</section>
<nav class="jump" aria-label="Groups">{jump}</nav>
<main class="genres">
{main}
</main>
<p class="empty" hidden>Nothing left on the shelves that matches — all caught up.</p>
{PLAYER}"""
    return _page(cfg["digest"]["title"], body, "", cfg["votes"]["worker_url"])


# Playlists by the style tags on each record. Tags that mean the same sound are merged under one
# name; catch-all tags that don't make a useful playlist are left out.
PLAYLIST_TAGS = {
    "soul": ["soul", "funk / soul"], "r&b": ["r&b", "rnb", "r-b", "r&b/soul", "neo-soul", "neo soul"],
    "funk": ["funk", "jazz-funk", "jazz funk", "p.funk", "funky"], "rare groove": ["rare groove", "rare-groove"],
    "disco & boogie": ["disco", "nu-disco", "nu disco", "boogie", "italo-disco", "post-disco"],
    "jazz": ["jazz", "spiritual jazz", "crossover jazz", "jazz fusion", "fusion", "contemporary jazz", "jazz rock",
             "smooth jazz", "free jazz", "uk jazz"],
    "broken beat": ["broken beat", "broken-beat", "bruk"],
    "house": ["house", "deep house", "soulful house", "garage house", "tech house", "afro house", "acid house"],
    "uk garage": ["uk garage", "garage", "speed garage", "ukg", "2-step", "2 step", "uk funky", "bassline"],
    "dubstep & 140": ["dubstep", "140", "grime", "bass music", "uk bass"],
    "drum & bass & jungle": ["drum & bass", "drum n bass", "drum and bass", "dnb", "jungle", "minimal drum & bass"],
    "breaks": ["breaks", "breakbeat", "breaks and breakbeat", "big beat"],
    "techno & electro": ["techno", "electro", "acid", "minimal", "dub techno"],
    "reggae": ["reggae", "roots reggae", "lovers rock", "funky reggae", "dancehall", "rocksteady", "ska"],
    "dub": ["dub", "dub reggae"],
    "afro": ["afrobeat", "afro", "african", "afrobeats", "highlife", "afro-cuban"],
    "latin & brazil": ["latin", "salsa", "cumbia", "brazilian", "bossa nova", "samba", "mpb", "latin jazz"],
    "hip hop": ["hip hop", "hip-hop", "hip-hop/rap", "rap", "boom bap", "instrumental hip hop", "beats"],
    "ambient & downtempo": ["ambient", "downtempo", "drone", "chillout", "trip hop", "balearic"],
    "folk": ["folk"], "world": ["world"],
}
_TAG_PLAYLIST = {raw: name for name, raws in PLAYLIST_TAGS.items() for raw in raws}
NOT_A_PLAYLIST = {"electronic", "electronica", "dance", "alternative", "experimental", "pop", "rock", "indie",
                  "united kingdom", "uk", "england", "london", "music", "bass", "refix", "queer", "other"}


def playlist_tags(rel):
    """The playlists a record belongs to, from its style tags (merged; catch-alls left out)."""
    names = []
    for t in rel.get("tags") or []:
        t = t.lower().strip()
        name = _TAG_PLAYLIST.get(t, t)
        if name not in NOT_A_PLAYLIST and name not in names:
            names.append(name)
    return names


def tag_playlists(releases, min_size=3, limit=30):
    """{playlist name: [releases]} for each tag shared by at least `min_size` releases, biggest first."""
    groups = {}
    for rel in releases:
        for name in playlist_tags(rel):
            groups.setdefault(name, []).append(rel)
    names = sorted((n for n in groups if len(groups[n]) >= min_size), key=lambda n: (-len(groups[n]), n))[:limit]
    return {n: groups[n] for n in names}


def release_data(digests):
    """Every release in the digests, for the record pages (newest week wins)."""
    cache = load_json("spotify_cache.json", {})
    out = {}
    for week in sorted(digests):
        for r in digests[week]:
            spotify = r.get("spotify_url") or (cache.get(r["key"]) or {}).get("album")
            target = save_target(r)
            out[r["key"]] = {
                "title": r.get("title"), "artist": r.get("artist"), "label": clean_name(r.get("label")) or None,
                "label_page": f"labels/{label_slug(r['label_key'])}.html" if r.get("label") and r.get("label_key") else None,
                "save": list(target) if target else None,
                "city": r.get("city"), "date": r.get("release_date"), "art": r.get("artwork"),
                "tags": r.get("tags") or [], "playlists": playlist_tags(r), "section": _genre(r),
                "radio": r.get("radio"), "shop": r.get("shop"), "crate": bool(r.get("crate")), "week": week, "pick": r.get("pick"),
                "bandcamp": r.get("bandcamp_url") or (r.get("bandcamp_match") or {}).get("url"),
                "discogs": r.get("discogs_url"), "spotify": spotify,
                "player": _player_ref(dict(r, spotify_url=spotify)),
            }
    return out


def release_page(cfg):
    """One page for any record (release.html?k=<key>): filled in by the page script."""
    body = f"""<header class="top">
 <div><h1>Record</h1></div>
</header>
<main class="record" id="record"><p class="none">Loading…</p></main>
<span id="vote-status" class="status" role="status"></span>
{PLAYER}"""
    return _page("Record", body, "", cfg["votes"]["worker_url"])


def settings_page(cfg):
    """Settings for this device: the sound EQ and general preferences (built by eq.js)."""
    body = """<header class="top compact"><div><h1>Settings</h1>
<p class="sub">Saved on this device only, so each device can be set up for its own speaker.</p></div></header>
<main class="settings" id="settings">
 <section class="set-card">
  <h2>Other pages</h2>
  <ul class="more-pages">""" + "".join(f'<li><a href="{h}">{escape(t)}</a>: {escape(d)}</li>' for h, t, d in MORE_PAGES) + """</ul>
 </section>
 <section class="set-card">
  <h2>Sound EQ</h2>
  <p class="sub">For everyday listening in the player (the Decks have their own channel EQs). When it's on, the sound
  comes through the vote server so it can be processed; on the iPad that may stop when the screen locks.</p>
  <div class="eq-switches">
   <label class="switch"><input type="checkbox" id="eq-on"> EQ on</label>
   <label class="switch"><input type="checkbox" id="eq-limiter"> Limiter (−1 dBFS)</label>
   <label class="switch"><input type="checkbox" id="eq-decks"> Also on the Decks' output</label>
  </div>
  <canvas id="eq-graph" aria-label="EQ frequency response"></canvas>
  <div id="eq-bands" class="eq-bands"></div>
  <div class="eq-tools">
   <button type="button" class="btn" id="eq-noise">▶ Pink noise</button>
   <select id="eq-preset" aria-label="Presets"></select>
   <button type="button" class="btn" id="eq-save">Save preset…</button>
   <button type="button" class="btn" id="eq-delete">Delete preset</button>
   <button type="button" class="btn" id="eq-flat">Flat</button>
  </div>
 </section>
 <section class="set-card">
  <h2>General</h2>
  <div class="gen-row"><span>Your PIN</span><span id="pin-state" class="sub"></span>
   <input type="password" id="set-pin" placeholder="PIN" aria-label="PIN" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false">
   <button type="button" class="btn" id="pin-save">Sign in</button><button type="button" class="btn" id="pin-forget">Sign out</button></div>
  <div class="gen-row" id="pin-change-row" hidden><span>Change my PIN</span><span class="sub" id="pin-change-note">6 to 20 letters or numbers</span>
   <input type="password" id="pin-new" placeholder="New PIN" aria-label="New PIN" autocomplete="new-password" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="20">
   <input type="password" id="pin-new2" placeholder="Again" aria-label="New PIN again" autocomplete="new-password" autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="20">
   <button type="button" class="btn" id="pin-change">Change</button></div>
  <label class="gen-row"><span>Releases show as</span><select id="set-view"><option value="cards">Cards</option><option value="list">List</option><option value="covers">Covers</option></select></label>
  <label class="gen-row"><span>Weekly pages show at first</span><select id="set-show"><option value="unvoted">Not voted yet</option>
   <option value="">Everything</option><option value="liked">👍 Liked</option><option value="for-you">For you</option></select></label>
  <label class="gen-row"><span>After a vote in the player</span><select id="set-advance"><option value="on">Move on to the next record</option>
   <option value="off">Keep playing this one</option></select></label>
  <label class="gen-row"><span>Records only on Spotify</span><select id="set-bconly"><option value="off">Show them (marked Spotify)</option>
   <option value="on">Hide them (Bandcamp only)</option></select></label>
  <label class="gen-row"><span>Selector flow</span><select id="set-flow"><option value="tight">Tight: closest tempo and key</option>
   <option value="relaxed">Relaxed: close, with some surprises</option><option value="shuffle">Shuffle: any order</option></select></label>
  <label class="gen-row"><span>Keys shown as</span><select id="set-keys"><option value="camelot">Camelot (8A)</option>
   <option value="musical">Musical (A minor)</option><option value="both">Both (8A (A minor))</option></select></label>
 </section>
 <section class="set-card" id="people-card" hidden>
  <h2>People</h2>
  <p class="sub">Everyone you add gets their own PIN, likes, saved labels, crate and record bags. Tell them their PIN:
  they type it in Settings (or when they first tap 👍) on their own device. Removing someone locks them out; their
  likes and bags are kept, so adding them again with a PIN brings it all back.</p>
  <div class="gen-row"><span>Your name</span><span class="sub">what friends see on things you send</span>
   <input type="text" id="owner-name" maxlength="20" placeholder="Your name" aria-label="Your name" autocomplete="off">
   <button type="button" class="btn" id="owner-name-save">Save</button></div>
  <ul class="people" id="people-list"></ul>
  <div class="gen-row"><input type="text" id="person-name" placeholder="Name" aria-label="Name" maxlength="20" autocomplete="off">
   <input type="text" id="person-pin" placeholder="Their PIN (6+ letters or numbers)" aria-label="Their PIN" maxlength="20" autocomplete="off">
   <button type="button" class="btn" id="person-add">Add</button></div>
 </section>
 <section class="set-card">
  <h2>Week pages' groups</h2>
  <p class="sub">The order of the groups on each week's page in the Archive, and which to show. A group switched off is left out
  (it doesn't play or count either). The records still arrive, so switching it back on brings them back.</p>
  <ol class="group-order" id="set-groups">""" + "".join(
      f'<li data-id="{c}"><label><input type="checkbox" checked> {escape(n)}</label>'
      f'<span><button type="button" class="btn" data-move="up" aria-label="Move {escape(n)} up">↑</button>'
      f'<button type="button" class="btn" data-move="down" aria-label="Move {escape(n)} down">↓</button></span></li>'
      for c, n, _ in CATEGORIES) + """</ol>
  <button type="button" class="btn" id="set-groups-reset">Back to the usual order</button>
 </section>
 <span id="vote-status" class="status" role="status"></span>
</main>"""
    return _page("Settings", body, "", cfg["votes"]["worker_url"])


def dj_page(cfg):
    """Decks: two decks and a mixer for practising mixes with the set crate (built by dj.js)."""
    body = f"""<header class="top compact">
 <div>
  <h1>Decks</h1>
  <p class="sub">Practise mixes with your record bags: tempo with master tempo (keylock), sync, EQ, crossfader, headphone cue,
  and record the mix. 🎧 Outputs sets where the master and the cue go. Auto mix plays the bag chosen below in its
  order and mixes each track into the next, for when you just want to listen.</p>
 </div>
 <nav class="tabs-in" id="dj-tools"><button type="button" class="btn" id="dj-fullbtn">⛶ Full screen</button>
  <button type="button" class="btn" id="dj-sessbtn" aria-expanded="false" aria-controls="dj-sess">👥 Session</button>
  <button type="button" class="btn" id="dj-outbtn" aria-expanded="false" aria-controls="dj-out">🎧 Outputs</button>
  <button type="button" class="btn" id="dj-auto" aria-pressed="false">▶ Auto mix</button>
  <button type="button" class="btn" id="dj-rec">● Record mix</button><span id="dj-recout"></span>
  <span id="dj-autonote" class="status" role="status"></span></nav>
</header>
<section class="dj-out" id="dj-out" aria-label="Outputs" hidden></section>
<section class="dj-out dj-sess" id="dj-sess" aria-label="Session" hidden></section>
<main class="dj" data-part="a">
 <nav class="dj-parts" aria-label="Show">
  <button type="button" data-part="a" aria-pressed="true">Deck A</button><button type="button" data-part="mix" aria-pressed="false">Mixer</button><button type="button" data-part="b" aria-pressed="false">Deck B</button><button type="button" data-part="bag" aria-pressed="false">🎒 Bag</button><button type="button" data-part="siren" aria-pressed="false">🚨 FX</button>
 </nav>
 <div class="dj-row">
  <section class="deck" data-deck="a" aria-label="Deck A"></section>
  <section class="mixer" aria-label="Mixer"></section>
  <section class="deck" data-deck="b" aria-label="Deck B"></section>
 </div>
 <section class="dj-siren" aria-label="Siren and mic">
  <h2>🚨 Dub siren</h2>
  <div class="siren-row siren-modes">
   <button type="button" class="btn siren-mode on" data-mode="wail">Wail</button><button type="button" class="btn siren-mode" data-mode="yelp">Yelp</button><button type="button" class="btn siren-mode" data-mode="neenaw">Nee-naw</button><button type="button" class="btn siren-mode" data-mode="laser">Laser</button><button type="button" class="btn siren-mode" data-mode="bubble">Bubble</button>
   <button type="button" class="btn siren-dive" aria-pressed="false">↘ DIVE</button>
  </div>
  <div class="siren-xy" role="application" aria-label="Siren pad: touch to play; left to right is pitch, bottom to top is sweep speed"><i class="siren-dot"></i>
   <span class="xy-x">PITCH →</span><span class="xy-y">SPEED →</span></div>
  <div class="siren-row"><span class="row-label">SOUND</span>
   <button type="button" class="btn siren-shape" data-shape="sine">Sine</button><button type="button" class="btn siren-shape" data-shape="triangle">Tri</button><button type="button" class="btn siren-shape on" data-shape="square">Square</button><button type="button" class="btn siren-shape" data-shape="sawtooth">Saw</button>
  </div>
  <div class="siren-knobs">
   <label class="siren-knob"><span class="knob-name">FEEDBACK</span><input type="range" id="siren-fb" min="0" max="1" step="0.01" value="0.4" data-def="0.4" aria-label="Echo feedback"></label><label class="siren-knob"><span class="knob-name">TONE</span><input type="range" id="siren-tone" min="0" max="1" step="0.01" value="0.55" data-def="0.55" aria-label="Echo tone"></label><label class="siren-knob"><span class="knob-name">LEVEL</span><input type="range" id="siren-level" min="0" max="1" step="0.01" value="0.5" data-def="0.5" aria-label="Siren level"></label>
  </div>
  <div class="siren-row"><span class="row-label">ECHO</span>
   <button type="button" class="btn siren-time" data-beats="0.25">¼</button><button type="button" class="btn siren-time on" data-beats="0.375">⅜</button><button type="button" class="btn siren-time" data-beats="0.5">½</button><button type="button" class="btn siren-time" data-beats="0.75">¾</button><button type="button" class="btn siren-time" data-beats="1">1</button>
   <span class="siren-note">beat, from the playing deck</span>
  </div>
  <h2 class="mic-head">🎤 Mic</h2>
  <p class="sub">Talk over the mix: your voice comes out of the speaker device, about half a second late, so it suits shouts more than toasting on the beat. A headset mic (headphones with a mic) works best.</p>
  <p><button type="button" class="btn" id="mic-on">🎤 Turn on the mic</button> <span class="mic-note status" role="status"></span></p>
  <button type="button" class="mic-talk" id="mic-talk" disabled>HOLD TO TALK</button>
  <div class="siren-row"><span class="row-label">VOICE</span>
   <button type="button" class="btn mic-voice on" data-voice="clean">Clean</button><button type="button" class="btn mic-voice" data-voice="radio">Radio</button><button type="button" class="btn mic-voice" data-voice="mega">Megaphone</button>
  </div>
  <div class="siren-knobs">
   <label class="siren-knob"><span class="knob-name">ECHO</span><input type="range" id="mic-echo" min="0" max="1" step="0.01" value="0.3" data-def="0.3" aria-label="Mic echo"></label><label class="siren-knob"><span class="knob-name">REVERB</span><input type="range" id="mic-verb" min="0" max="1" step="0.01" value="0.2" data-def="0.2" aria-label="Mic reverb"></label><label class="siren-knob"><span class="knob-name">LEVEL</span><input type="range" id="mic-level" min="0" max="1" step="0.01" value="0.6" data-def="0.6" aria-label="Mic level"></label>
  </div>
 </section>
 <section class="dj-lib" aria-label="Tracks">
  <div class="dj-bag-head">
   <button type="button" class="btn" id="dj-bag" aria-expanded="false">🎒 Record bag</button>
   <span class="dj-bag-slot"></span>
   <button type="button" class="btn" id="dj-exitfull">✕ Exit full screen</button>
  </div>
  <div class="dj-lib-bar">
   <label>Tracks from <select id="dj-source"><option value="">All saved tracks</option></select></label>
   <input type="search" id="dj-find" placeholder="Find a track…" aria-label="Find a track">
   <button type="button" class="btn" id="dj-offline">⬇ Save for offline</button>
   <button type="button" class="btn" id="dj-offline-clear" hidden>✕ Clear offline</button>
   <span id="dj-offline-note" class="status"></span>
   <span id="vote-status" class="status" role="status"></span>
  </div>
  <div id="dj-next" class="dj-next" hidden></div>
  <div id="dj-tracks" class="dj-tracks"><p class="none">Loading your crate…</p></div>
 </section>
</main>
<script src="assets/beats.js?v={_asset_version()}"></script>
<script src="assets/dj.js?v={_asset_version()}"></script>"""
    return _page("Decks", body, "", cfg["votes"]["worker_url"])


def welcome_page(cfg):
    """The home page and the door: what the shop is, and a PIN box (version 22). Every other page sends visitors
    without a PIN here (app.js); the chat is the one other page they can reach, when it's open to everyone."""
    body = """<main class="home">
 <p class="home-mark" aria-hidden="true">💿</p>
 <h1>Crate Digging</h1>
 <p class="home-lede">A record shop that's always open: about a thousand records, old and new, restocked every week.
 Soul, jazz, funk, disco, broken beat, reissues and label digs, records off the radio and from the shops, picked by ear and by taste.</p>
 <ul class="home-points">
  <li><strong>The shop</strong> puts what suits you at the front, and learns from every 👍 and 👎.</li>
  <li><strong>My Selector</strong> plays your likes non-stop and mixes them like a DJ.</li>
  <li><strong>The Decks</strong> and your record bags for working out your sets.</li>
  <li><strong>The chat</strong>: rooms for dropping records, and messages between the crew.</li>
 </ul>
 <form id="home-pin" class="home-pin">
  <label for="home-pin-in">Your PIN</label>
  <div><input id="home-pin-in" type="password" autocomplete="current-password" autocapitalize="none" autocorrect="off" spellcheck="false" required>
  <button type="submit" class="btn play">Come in</button></div>
 </form>
 <p id="home-in" class="home-in" hidden>You're in on this device. <a class="btn" href="index.html">Go to the shop</a></p>
 <p id="home-note" class="status" role="status"></p>
 <p class="home-small">Invite only for now. No PIN? Ask whoever told you about it.</p>
 <p id="home-chat" hidden><a class="btn" href="chat.html">💬 The chat is open: come and drop a record</a></p>
</main>"""
    return _page("Crate Digging", body, "", cfg["votes"]["worker_url"])


def chat_page(cfg):
    """The chat, Messenger-style: rooms, bubbles, records that play here, reactions; all by tapping (built by chat.js).
    For the crew, and for everyone once the owner flips the switch."""
    body = f"""<header class="top compact">
 <div>
  <h1>💬 Chat</h1>
  <p class="sub">Drop records in the rooms: 🎵 shares what you're playing, and everyone can react. To talk, message someone in
  the crew privately (Messages). Tap a name to see who it is.</p>
 </div>
 <label class="chat-open" title="Let anyone who visits the site into the chat"><input type="checkbox"> Open to everyone</label>
</header>
<main class="chat" id="chat">
 <div class="chat-gate" hidden>
  <p class="chat-gate-note">Pick a nickname to join in.</p>
  <form><input type="text" maxlength="16" placeholder="Your nickname" aria-label="Nickname" autocomplete="off" required minlength="2">
  <button type="submit" class="btn">Come in</button></form>
 </div>
 <div class="chat-wrap">
  <nav class="chat-rooms" aria-label="Rooms"></nav>
  <section class="chat-main">
   <div class="chat-head">
    <div><h2 class="chat-room-name">The Lobby</h2><p class="chat-room-topic"></p></div>
    <button type="button" class="chat-topic-edit" aria-label="Say what this room is for">✎</button>
    <button type="button" class="chat-who btn">👥</button>
   </div>
   <div class="chat-log" role="log" aria-live="polite"></div>
   <div class="chat-share" hidden><span class="chat-share-what"></span>
    <button type="button" class="btn chat-share-post">Share</button><button type="button" class="btn chat-share-no">Not now</button></div>
   <form class="chat-say">
    <button type="button" class="chat-share-now" title="Share what's playing" aria-label="Share what's playing">🎵</button>
    <span class="chat-room-hint"></span>
    <input type="text" maxlength="1000" placeholder="Message…" aria-label="Message" autocomplete="off">
    <button type="submit" class="chat-send" aria-label="Send">➤</button>
   </form>
   <p class="chat-status status" role="status"></p>
  </section>
 </div>
 <div class="chat-sheet" hidden></div>
</main>
<script src="assets/chat.js?v={_asset_version()}"></script>"""
    return _page("Chat", body, "", cfg["votes"]["worker_url"])


def set_page(cfg):
    """The set crate: single tracks saved with + Set in the player. Built in the browser from
    the vote server (live) and docs/set-data.json (tempo, key, price: filled in hourly)."""
    body = f"""<header class="top">
 <div>
  <h1>🎒 Record bags</h1>
  <p class="sub">Every track you save with <strong>+ Bag</strong>, and the record bags you pack from them (they're private to you). Tempo and key come
  from the Bandcamp audio at the next hourly update (estimates: check them in your DJ software).</p>
 </div>
</header>
<section class="set-bar" aria-label="Record bags">
 <label>Showing <select id="set-pick"><option value="">All saved tracks</option></select></label>
 <button type="button" class="btn play-set" id="set-play">▶ Play</button>
 <button type="button" class="btn" id="set-new">+ New bag</button>
 <button type="button" class="btn" id="set-rename" hidden>Rename</button>
 <button type="button" class="btn" id="set-delete" hidden>Delete bag</button>
 <button type="button" class="btn" id="set-collab" hidden>👥 Make it shared</button>
 <button type="button" class="btn" id="set-share" hidden>📨 Send a copy</button>
 <span id="set-who" class="status set-who" hidden></span>
</section>
<section class="filters" aria-label="Sort and filter">
 <label>Sort <select id="set-sort"><option value="added">Newest first</option><option value="bpm">BPM</option>
  <option value="key">Key (Camelot)</option></select></label>
 <label>Show <select id="set-show"><option value="">All</option><option value="tobuy">To buy</option>
  <option value="bought">Bought</option></select></label>
 {VIEW_BUTTONS}
 <span id="set-total" class="status"></span>
 <span id="vote-status" class="status" role="status"></span>
</section>
<main class="genres"><div id="set-list" class="set-list"></div></main>
{PLAYER}"""
    return _page("Record bags", body, "", cfg["votes"]["worker_url"])


def liked_page(cfg, digests, all_votes):
    """Every release you've given a thumbs up, newest vote first, with the player: press play
    on the first and it carries on through the rest. Made at each run and rebuild."""
    jump, sections, cities, subs = liked_parts(digests, all_votes)
    body = f"""<header class="top">
 <div>
  <h1>👍 Liked</h1>
  {subs}
 </div>
</header>
<nav class="jump" aria-label="Playlists">{jump}</nav>
<section class="filters" aria-label="Filters">
 <label>City <select id="f-city"><option value="">All</option>{cities}</select></label>
 <div class="view" role="group" aria-label="View">
  <button type="button" data-view="cards" aria-pressed="true">▦ Cards</button><button type="button" data-view="list" aria-pressed="false">☰ List</button><button type="button" data-view="covers" aria-pressed="false">▣ Covers</button>
 </div>
 <span id="vote-status" class="status" role="status"></span>
</section>
<main class="genres liked">
{sections}
</main>
<p class="empty" hidden>No releases match these filters.</p>
{PLAYER}"""
    return _page("Liked", body, "", cfg["votes"]["worker_url"])


def liked_parts(digests, all_votes):
    """Liked's insides for one person's votes: (jump chips, sections, city options, the lines at the top)."""
    meta = {}
    for week in sorted(digests):
        for r in digests[week]:
            meta[r["key"]] = r
    liked = sorted((k for k, v in all_votes.items() if v.get("vote", 0) > 0 and k in meta),
                   key=lambda k: all_votes[k].get("at") or "", reverse=True)
    cache = load_json("spotify_cache.json", {})
    releases = []
    for k in liked:  # note which are on Spotify (looked up for every like)
        rel = dict(meta[k])
        album = (cache.get(k) or {}).get("album")
        if album and not rel.get("spotify_url"):
            rel["spotify_url"] = album
        if not rel.get("spotify_url"):  # not found (yet): a Spotify search for it instead
            rel["spotify_search"] = "https://open.spotify.com/search/" + quote(f"{rel.get('artist') or ''} {rel.get('title') or ''}".strip())
        releases.append(rel)
    playable = sum(1 for r in releases if _player_ref(r))
    groups = {"all likes": releases}
    groups.update(tag_playlists(releases))
    # Every liked record goes in at least one style playlist: ones whose styles are one-offs
    # join a playlist named after their genre (radio and crate records by their own genre).
    placed = {r["key"] for name, g in groups.items() if name != "all likes" for r in g}
    for rel in releases:
        if rel["key"] not in placed:
            genre = _genre({k: v for k, v in rel.items() if k not in ("radio", "shop", "crate")})
            groups.setdefault(genre, []).append(rel)
    jump, sections = _sections([], play_all=True, groups=groups)
    sections = sections or '<p class="none">Nothing liked yet: tap 👍 on a release you love.</p>'
    subs = f"""<p class="sub">{sum(1 for r in releases if r.get("spotify_url"))} of {len(releases)} found on Spotify (the Spotify button opens
  the album there, to add it); the rest have a Find on Spotify search. Each new like is looked up within the hour.</p>
  <p class="sub"><a href="radio.html">🎧 My Selector</a> plays them non-stop, one track at a time, matched by tempo and key.</p>
  <p class="sub">{len(releases)} releases you've liked ({playable} playable here), newest first: all of them, then a
  playlist for each style tag on 3 or more (a record can be in several). ▶ Play all plays one playlist through.
  Updated every hour from 8am to midnight.</p>"""
    return jump, sections, _options(r.get('city') for r in releases), subs


def label_suggestions(cfg, saved, digests, all_votes, labels):
    """Labels worth following: ones whose releases you've liked at least twice, with more likes than
    dislikes. From your votes only (not radio plays). Not ones already followed, saved or stopped."""
    followed = {k for k, v in (labels or {}).items() if v.get("followed")} | set(saved)
    score = {}
    for week in digests.values():
        for rel in week:
            target = save_target(rel)
            if not target or target[3] != "label" or target[0] in followed:
                continue
            s = score.setdefault(target[0], {"target": target, "up": 0, "down": 0, "radio": 0})
            vote = (all_votes.get(rel["key"]) or {}).get("vote", 0)
            s["up"] += vote > 0
            s["down"] += vote < 0
            s["radio"] += len(rel.get("radio") or [])
    picks = [s for s in score.values() if s["up"] >= 2 and s["up"] > s["down"]]
    picks.sort(key=lambda s: (-(s["up"] - s["down"]), -s["up"], s["target"][1].lower()))
    return picks[:20]


def _saved_parts(saved, suggestions, pages=()):
    """(suggestions list items, rows(kind)) for the saved labels and artists, refreshed live by the page script."""
    def rows(kind):
        items = sorted(((k, v) for k, v in saved.items() if v.get("kind") == kind), key=lambda kv: kv[1]["name"].lower())
        return "".join(f'<li data-save-key="{escape(k)}"><a href="{escape(v["url"])}" target="_blank" rel="noopener">'
                       f'{escape(v["name"])}</a> <span class="when">saved {escape((v.get("at") or "")[:10])}</span></li>'
                       for k, v in items) or '<li class="none">Nothing saved yet.</li>'
    def why(s):
        parts = []
        if s["up"]:
            parts.append(f"you liked {s['up']} of {s['up'] + s['down']}")
        return ", ".join(parts)

    def suggestion(s):
        key, name, url, kind = s["target"]
        link = (f'<a href="labels/{label_slug(key)}.html">{escape(name)}</a>' if key in pages  # the label's page here
                else f'<a href="{escape(url)}" target="_blank" rel="noopener">{escape(name)}</a>')
        return (f'<li>{link} '
                f'<span class="when">{escape(why(s))}</span> '
                f'<button type="button" class="save" data-save-key="{escape(key)}" data-save-name="{escape(name)}"'
                f' data-save-url="{escape(url)}" data-save-kind="{kind}" aria-pressed="false">'
                f'<span class="star" aria-hidden="true">☆</span> Save label</button></li>')
    suggest = "".join(suggestion(s) for s in suggestions) or '<li class="none">None yet: a label appears here once you\'ve liked 2 of its records.</li>'
    return suggest, rows


def saved_page(cfg, saved, suggestions=()):
    """Old address of the saved labels: now part of the Labels page."""
    return """<!doctype html><html lang="en-GB"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0; url=labels.html"><title>Labels</title><meta name="robots" content="noindex"></head>
<body><p><a href="labels.html">My labels are now on the Labels page.</a></p></body></html>
"""


SOURCE_NAMES = {c: n for c, n, _ in CATEGORIES}


def taste_page(cfg, all_votes, saved, digests):
    """What your votes say: for sources, radio DJs, styles, labels and artists, how often you like
    what they bring compared with your usual rate, as the picks use it."""
    sub, main = taste_parts(all_votes, saved)
    body = f"""<header class="top"><div><h1>My taste</h1>
<p class="sub">{sub}</p></div></header>
<main class="archive taste-page">
{main}
</main>"""
    return _page("My taste", body, "", cfg["votes"]["worker_url"])


def taste_parts(all_votes, saved):
    """My taste's insides for one person's votes: (the line at the top, the tables)."""
    from .votes import Taste
    taste = Taste(all_votes)
    ups = sum(1 for v in all_votes.values() if v.get("vote", 0) > 0)

    def word(lift):
        return ("far more than usual" if lift > 0.5 else "more than usual" if lift > 0.15 else
                "about usual" if lift > -0.15 else "less than usual" if lift > -0.5 else "far less than usual")

    def table(title, family, note="", top=15, bottom=8, min_votes=2, name=lambda n: n):
        rows = [r for r in taste.table(family) if r[2] >= min_votes]
        if len(rows) > top + bottom:
            rows = rows[:top] + [None] + rows[-bottom:]
        body = "".join('<tr class="gap"><td colspan="4">…</td></tr>' if r is None else
                       f'<tr><td>{escape(name(r[0]))}</td><td>👍 {r[1]} of {r[2]}</td><td>{round(100 * r[1] / r[2])}%</td>'
                       f'<td class="lift {"up" if r[3] > 0.15 else "down" if r[3] < -0.15 else ""}">{word(r[3])}</td></tr>'
                       for r in rows) or '<tr><td colspan="4" class="none">Not enough votes yet.</td></tr>'
        return (f'<section><h2>{title}</h2>{f"<p class=sub>{note}</p>" if note else ""}'
                f'<table class="taste">{body}</table></section>')

    usual = round(100 * ups / len(all_votes)) if all_votes else 0
    sub = f"""From {len(all_votes)} votes: you liked {ups}, about {usual}% (your usual rate). Each list shows how often you like
what something brings against that usual rate. Names with only a few votes are pulled towards usual until there's more to go on,
so 3 likes out of 3 counts for less than 120 out of 200. The shop's order and Picked for you use exactly this.
{len(saved)} saved labels and artists. Updated every hour from 8am to midnight."""
    main = f"""{table("Where it came from", "source", min_votes=1, name=lambda n: SOURCE_NAMES.get(n, n))}
{table("Radio DJs", "radio", "Who played it, for records found on the radio.", min_votes=1)}
{table("Styles", "tag", "The style tags on the records. Most for you first, least at the bottom.", top=20, bottom=12, min_votes=4)}
{table("Labels", "label", min_votes=2)}
{table("Artists", "artist", "Artists you've voted on at least twice.", min_votes=2)}"""
    return sub, main


def write_week_pages(cfg, week, label, releases, playlists):
    """An older week's pages in the archive, remade (so records found on Bandcamp since play there)."""
    releases = [r for r in releases if not r.get("for")]   # someone else's finds stay on their pages
    if cfg["digest"].get("only_playable", True):
        releases = [r for r in releases if _player_ref(r)]
    (DOCS / "digests" / f"{week}.html").write_text(digest_page(cfg, week, label, releases, playlists, "../"), encoding="utf-8")
    (DOCS / "digests" / f"{week}-self-released.html").write_text(_moved(f"{week}.html#c-self"), encoding="utf-8")


def write_site(cfg, week, label, releases, playlists, digests, saved=None, all_votes=None, labels=None):
    global PAGE_KEYS, DJ_TASTE
    if all_votes:
        from .votes import Taste
        DJ_TASTE = Taste(all_votes)
    PAGE_KEYS = label_page_keys(load_json("labels.json", {}) if labels is None else labels, digests, saved, all_votes)
    (DOCS / "digests").mkdir(parents=True, exist_ok=True)
    shutil.copytree(ROOT / "static", DOCS / "assets", dirs_exist_ok=True)
    shutil.copy(ROOT / "static" / "sw.js", DOCS / "sw.js")  # gig mode: must sit at the top to cover dj.html
    # Records brought in only for someone else (found with their Search, or from a label they saved) stay off
    # your pages; they're in the record data and search, for their own pages.
    all_digests = digests
    releases = [r for r in releases if not r.get("for")]
    digests = {w: [r for r in rs if not r.get("for")] for w, rs in digests.items()}
    if cfg["digest"].get("only_playable", True):
        # Leave off releases with nothing to play. They stay in the digest's data, so one found on
        # Bandcamp or Spotify later (the Friday/Saturday lookups) appears when the page is next made.
        releases = [r for r in releases if _player_ref(r)]
    if all_votes:
        # Crate digging, the radio and the shops: best match for your taste first (by the labels and styles
        # you've liked). Other sections keep their order.
        from .votes import Taste
        taste = Taste(all_votes)
        ranked = {r["key"]: taste.score(r) for r in releases if _genre(r) in (CRATE, RADIO, SHOPS)}
        releases = sorted(releases, key=lambda r: -ranked.get(r["key"], 0))
    (DOCS / "index.html").write_text(shop_page(cfg, week, digests, all_votes or {}), encoding="utf-8")
    (DOCS / "self-released.html").write_text(_moved(f"digests/{week}.html#c-self"), encoding="utf-8")
    (DOCS / "digests" / f"{week}.html").write_text(digest_page(cfg, week, label, releases, playlists, "../"), encoding="utf-8")
    (DOCS / "digests" / f"{week}-self-released.html").write_text(_moved(f"{week}.html#c-self"), encoding="utf-8")
    (DOCS / "archive.html").write_text(archive_page(cfg, digests), encoding="utf-8")
    labels_now = load_json("labels.json", {}) if labels is None else labels
    suggestions = label_suggestions(cfg, saved or {}, digests, all_votes or {}, labels_now)
    (DOCS / "saved.html").write_text(saved_page(cfg, saved or {}, suggestions), encoding="utf-8")
    (DOCS / "backlog.html").write_text(_moved("index.html"), encoding="utf-8")  # Still to listen is part of the shop now
    (DOCS / "liked.html").write_text(liked_page(cfg, digests, all_votes or {}), encoding="utf-8")
    (DOCS / "set.html").write_text(set_page(cfg), encoding="utf-8")
    (DOCS / "chat.html").write_text(chat_page(cfg), encoding="utf-8")
    (DOCS / "welcome.html").write_text(welcome_page(cfg), encoding="utf-8")
    (DOCS / "dj.html").write_text(dj_page(cfg), encoding="utf-8")
    (DOCS / "radio.html").write_text(radio_page(cfg), encoding="utf-8")
    (DOCS / "settings.html").write_text(settings_page(cfg), encoding="utf-8")
    (DOCS / "release.html").write_text(release_page(cfg), encoding="utf-8")
    # Record data in 100 small files by the key's last two characters, so a record page
    # loads about 35 KB instead of everything.
    shards = {}
    for key, rec in release_data(all_digests).items():
        shards.setdefault(key[-2:], {})[key] = rec
    folder = DOCS / "data" / "r"
    folder.mkdir(parents=True, exist_ok=True)
    for name, part in shards.items():
        (folder / f"{name}.json").write_text(json.dumps(part, separators=(",", ":")), encoding="utf-8")
    (DOCS / "mixes.html").write_text(_moved("index.html#c-best"), encoding="utf-8")  # Mixes are the shop's Picked for you
    (DOCS / "recent.html").write_text(recent_page(cfg), encoding="utf-8")
    (DOCS / "search.html").write_text(search_page(cfg), encoding="utf-8")
    (DOCS / "inbox.html").write_text(inbox_page(cfg), encoding="utf-8")
    (DOCS / "data" / "search.json").write_text(json.dumps(search_index(all_digests), separators=(",", ":")), encoding="utf-8")
    (DOCS / "taste.html").write_text(taste_page(cfg, all_votes or {}, saved or {}, digests), encoding="utf-8")
    write_labels(cfg, load_json("labels.json", {}) if labels is None else labels, digests, saved or {}, all_votes or {})
    (DOCS / ".nojekyll").write_text("", encoding="utf-8")


SEED_TAGS = {}


def style_seeds(digests, styles, ups):
    """Starter likes from the styles someone ticked on the welcome screen: each style counts as 3 likes of its
    usual tags (worked out from the site's records), one fewer for every 4 real likes, gone by 12."""
    per = max(0, 3 - ups // 4)
    if not styles or not per:
        return {}
    if not SEED_TAGS:
        from collections import Counter
        from .votes import NOT_STYLES
        by_section, total = {}, Counter()
        for rs in digests.values():
            for r in rs:
                g = _genre(dict(r, radio=None, shop=None, crate=None))
                for t in r.get("tags") or []:
                    by_section.setdefault(g, Counter())[t] += 1
                    total[t] += 1
        for g, c in by_section.items():   # the tags mostly found in this style, most common first
            SEED_TAGS[g] = [t for t, n in c.most_common() if n >= 3 and n >= total[t] / 2 and t not in NOT_STYLES and t != "electronic"][:8] or [g]
    out = {}
    for s in styles:
        for i in range(per):
            out[f"seed:{s}:{i}"] = {"vote": 1, "seed": True, "tags": SEED_TAGS.get(s) or [s]}
    return out


def personal_docs(cfg, week, releases, digests, people):
    """Each person's own shop, Liked and My taste, made with the same code as yours from their
    votes and saved labels: {name: {"week": {...}, "taste": {...}, "liked": {...}}}. Their pages swap these in."""
    from .votes import Taste, person_tag
    out = {}
    for name, d in people.items():
        votes_, saved = d.get("votes") or {}, d.get("saved") or {}
        styles = d.get("styles") or []
        seeds = style_seeds(digests, styles, sum(1 for v in votes_.values() if v.get("vote", 0) > 0))
        seeded = dict(votes_, **seeds)
        taste = Taste(seeded)
        tag = person_tag(name)

        def theirs(r):
            r = dict(r)
            if not r.get("for") and r.get("pick") in ("for-you", "followed", "because", "artist"):
                r["pick"] = "random"    # picked for your taste, not theirs
            if (r.get("label_key") or "") in saved:
                r["pick"] = "followed"  # a label they saved
            return r
        theirs_digests = {w: [theirs(r) for r in rs if not r.get("for") or tag in r["for"]] for w, rs in digests.items()}
        jump, sections, cities, count, _ = shop_parts(cfg, week, theirs_digests, seeded, taste)
        sub, tables = taste_parts(votes_, saved)
        if styles:
            sub += (" Styles you ticked when you joined: " + escape(", ".join(styles)) + (
                ": they get you started until your own likes take over." if seeds else ": your own likes have taken over from them now."))
        l_jump, l_sections, l_cities, l_subs = liked_parts(theirs_digests, votes_)
        out[name] = {"week": {"jump": jump, "main": sections, "cities": cities, "count": count},   # their shop
                     "taste": {"sub": sub, "main": tables},
                     "liked": {"jump": l_jump, "main": l_sections, "cities": l_cities, "subs": l_subs}}
    return out


# --- Label pages ---------------------------------------------------------
VOTE_BUTTONS = """<div class="vote" role="group" aria-label="Rate this release">
   <button type="button" data-vote="1" aria-label="Thumbs up" aria-pressed="false">👍</button>
   <button type="button" data-vote="-1" aria-label="Thumbs down" aria-pressed="false">👎</button>
  </div>"""


def _catalogue_tile(item):
    art = (f'<img src="{escape(item["art"])}" alt="" loading="lazy" referrerpolicy="no-referrer">'
           if item.get("art") else '<div class="noart" aria-hidden="true">♪</div>')
    play = (f'<button type="button" class="btn play" data-player="{escape(item["player"])}" '
            f'aria-label="Play {escape(item["title"])}">▶ Play</button>') if item.get("player") else ""
    if item.get("streams") == 0:  # checked: nothing to play on Bandcamp
        play = '<span class="silent">No preview: vinyl/merch only</span>'
    where = "Discogs" if "discogs.com" in item["url"] else "Bandcamp"
    meta = " · ".join(str(x) for x in (item.get("year"), item.get("catno")) if x)
    meta = f'<p class="meta">{escape(meta)}</p>' if meta else ""
    key, found, thumbs = f"cat:{item['url']}", "", ""
    if (item.get("player") or "").startswith("bc:") and where == "Bandcamp":
        # A vote here works like any other; a liked one joins This week under You found at the next update.
        key, found = "bc:" + item["player"].split(":")[-1], f' data-found="{escape(item["url"])}"'
        thumbs = VOTE_BUTTONS
    return f"""<article class="card cat-item" data-key="{escape(key)}"{found}>
 <div class="art">{art}</div>
 <div class="body">
  <h3>{escape(item['title'])}</h3>
  <p class="artist">{escape(item.get('artist') or '')}</p>
  {meta}
  <div class="links">{play}{_link(item['url'], where, 'bc' if where == 'Bandcamp' else 'dg')}</div>
  {thumbs}
 </div>
</article>"""


def _label_url(entry):
    if entry.get("url"):
        return entry["url"]
    return f"https://www.discogs.com/label/{entry['discogs_id']}" if entry.get("discogs_id") else ""


def _long_text(text, cls):
    """A paragraph that folds after its first few sentences (tap "more" for the rest)."""
    text = (text or "").strip()
    if len(text) <= 420:
        return f'<p class="{cls}">{escape(text)}</p>' if text else ""
    cut = text.rfind(". ", 0, 380)
    cut = cut + 1 if cut > 150 else 380
    return (f'<details class="{cls} fold"><summary>{escape(text[:cut])} <span class="more">more ▾</span></summary>'
            f'<p>{escape(text[cut:].strip())}</p></details>')


def _top(counter, n):
    """The n most common, ties in A-Z order (Counter.most_common keeps ties in whatever order they came, which
    changes from run to run and rewrote every label page each hour)."""
    return sorted(counter.items(), key=lambda kv: (-kv[1], str(kv[0]).lower()))[:n]


def _label_facts(releases, catalogue, profile, all_votes, related, name=""):
    """Facts about a label from the site's own records: styles, artists, radio, your votes, kin."""
    from .discogs import UK_CITIES
    places = {norm(c) for c in UK_CITIES} | {"uk", "united kingdom", "england", "britain", "great britain", "scotland",
                                             "wales", "northern ireland", "ireland", "radio", "shop", "crate", norm(name)}
    tags = Counter(t for r in releases for t in set(r.get("tags") or []) if norm(t) not in places)
    artists = Counter(clean_name(r.get("artist")) for r in releases if r.get("artist"))
    artists.update(clean_name(c.get("artist")) for c in catalogue or [] if c.get("artist"))
    shows = Counter(s for r in releases for s in r.get("radio") or [])
    ups = sum(1 for r in releases if (all_votes.get(r["key"]) or {}).get("vote", 0) > 0)
    downs = sum(1 for r in releases if (all_votes.get(r["key"]) or {}).get("vote", 0) < 0)
    years = sorted(int(c["year"]) for c in catalogue or [] if str(c.get("year") or "").isdigit() and int(c["year"]) > 1900)
    rows = []
    if profile.get("parent"):
        rows.append(("Part of", escape(profile["parent"])))
    if years:
        rows.append(("Releases from", f"{years[0]}" + (f" to {years[-1]}" if years[-1] != years[0] else "")))
    if tags:
        rows.append(("Styles", escape(", ".join(t for t, _ in _top(tags, 8)))))
    names = [a for a, _ in _top(artists, 14) if a and norm(a) not in ("various", "various artists", norm(name))]
    if names:
        rows.append(("Artists", escape(", ".join(names[:10]))))
    if shows:
        rows.append(("On the radio", escape(", ".join(f"{s} ({n})" if n > 1 else s for s, n in _top(shows, 6)))))
    if ups or downs:
        rows.append(("Your votes", f"{ups} 👍" + (f" · {downs} 👎" if downs else "") + f" of {len(releases)} here"))
    if related:
        rows.append(("Shares artists with", " · ".join(f'<a href="{escape(slug)}.html">{escape(n)}</a>' for slug, n in related)))
    return "".join(f"<dt>{k}</dt><dd>{v}</dd>" for k, v in rows)


def label_page(cfg, key, entry, releases, featured, all_votes=None, related=()):
    name = clean_name(entry.get("name")) or key
    profile = entry.get("profile") or {}
    kind = entry.get("kind", "label")
    url = _label_url(entry)
    links = "".join(_link(w["url"], escape(w.get("text") or w["url"]), "") for w in profile.get("websites", []))
    discogs = f"https://www.discogs.com/label/{entry['discogs_id']}" if entry.get("discogs_id") else None
    home = _link(entry.get("url"), "Bandcamp", "bc") + _link(discogs, "Discogs", "dg")
    save = (f'<button type="button" class="save" data-save-key="{escape(key)}" data-save-name="{escape(name)}"'
            f' data-save-url="{escape(url)}" data-save-kind="{kind}" aria-pressed="false">'
            f'<span class="star" aria-hidden="true">☆</span> Save {kind}</button>') if url else ""
    city = profile.get("location") or entry.get("city") or "UK"
    image = (f'<img class="label-pic" src="{escape(profile["image"])}" alt="" loading="lazy" referrerpolicy="no-referrer">'
             if profile.get("image") else "")
    bio = _long_text(profile.get("bio"), "bio")
    wiki = profile.get("wiki") or {}
    if wiki.get("extract"):
        bio += (f'<p class="wiki-head">From Wikipedia</p>' if bio else "") + _long_text(wiki["extract"], "bio wiki")
        links += _link(wiki.get("url"), "Wikipedia", "")
    facts = _label_facts(releases, entry.get("catalogue"), profile, all_votes or {}, related, name)
    facts = f'<dl class="label-facts">{facts}</dl>' if facts else ""
    about = (f'<section class="label-about">{image}<div>{bio}<div class="links">{home}{links}</div>{save}</div></section>'
             f'{facts}')
    digest_part = ""
    if releases:
        cards = "".join(_card(r, "../") for r in releases)
        digest_part = f'<h2>On your weekly pages <span class="count">{len(releases)}</span></h2><div class="grid">{cards}</div>'
    catalogue = entry.get("catalogue") if key in featured else None
    if catalogue:
        tiles = "".join(_catalogue_tile(c) for c in catalogue)
        cat_part = (f'<h2>Back catalogue <span class="count">{len(catalogue)}</span></h2>'
                    f'<div class="grid cat">{tiles}</div>')
    elif key in featured:
        cat_part = '<p class="hint">Their back catalogue appears here after the next Friday update.</p>'
    else:
        cat_part = ('<p class="hint">Tap ☆ Save (or give one of their releases a 👍) and this page will show their '
                    'whole back catalogue after the next Friday update.</p>')
    n = len(releases)
    likes = sum(1 for r in releases if ((all_votes or {}).get(r["key"]) or {}).get("vote", 0) > 0)
    sub = (f"{escape(city)} · you liked {likes} of their {n} here" if likes else
           f"{escape(city)} · {n} record{'' if n == 1 else 's'} on your weekly pages")
    body = f"""<header class="top"><div><p class="crumb"><a href="../labels.html">← All labels</a></p>
<h1>{escape(name)}</h1><p class="sub">{sub}</p></div></header>
<main class="label-page">
{about}
<p class="status" id="vote-status" role="status"></p>
{digest_part}
{cat_part}
</main>
{PLAYER}"""
    return _page(name, body, "../", cfg["votes"]["worker_url"])


def labels_index(cfg, rows, featured, saved_items=None, suggestions=(), pages=()):
    saved_items = saved_items or {}
    mine = {k for k, v in saved_items.items() if not (v.get("url") or "").endswith("#unfollow")}
    stopped = {k for k, v in saved_items.items() if (v.get("url") or "").endswith("#unfollow")}
    crate_urls = {site_root(u) for u in cfg.get("crate", {}).get("labels", [])}
    def li(key, entry, likes):
        name = escape(clean_name(entry.get("name")) or key)
        city = escape((entry.get("profile") or {}).get("location") or entry.get("city") or "UK")
        count = f" · 👍 {likes} liked" if likes else ""
        return (f'<li data-name="{name.lower()}"><a href="labels/{label_slug(key)}.html">{name}</a>'
                f' <span class="when">{city}{count}</span></li>')

    saved = [r for r in rows if r[1].get("followed") or r[0] in stopped]
    liked = [r for r in rows if r[0] in featured and not r[1].get("followed")]
    others = [r for r in rows if r[0] not in featured and r[1].get("kind", "label") == "label"]

    def follow_li(key, entry, likes):
        name = clean_name(entry.get("name")) or key
        url = _label_url(entry) or ""
        origin = ("saved" if key in mine else "crate" if site_root(url) in crate_urls else "settings")
        why = {"saved": "saved by you", "crate": "reissue label", "settings": "set up for you"}[origin]
        city = escape((entry.get("profile") or {}).get("location") or entry.get("city") or "UK")
        count = f" · 👍 {likes} liked" if likes else ""
        return (f'<li data-name="{escape(name.lower())}" data-follow-key="{escape(key)}" data-origin="{origin}" data-url="{escape(url)}">'
                f'<a href="labels/{label_slug(key)}.html">{escape(name)}</a> <span class="when">{city}{count}</span> '
                f'<span class="origin {origin}">{why}</span> <span class="state when"></span>'
                f'<button type="button" class="btn remove">Remove</button></li>')

    def block(title, items, note=""):
        inner = "".join(li(*r) for r in items) or f'<li class="none">{note}</li>'
        return f'<section><h2>{title} <span class="count">{len(items)}</span></h2><ul class="label-list">{inner}</ul></section>'

    suggest, saved_rows = _saved_parts({k: v for k, v in (saved_items or {}).items()
                                        if not (v.get("url") or "").endswith("#unfollow")}, suggestions, pages)
    following = "".join(follow_li(*r) for r in saved) or '<li class="none">Nothing followed yet. Tap ☆ Save label on any release.</li>'
    following = (f'<section><h2>★ Following <span class="count">{len(saved)}</span></h2>'
                 f'<p class="sub">Checked every week: their new releases always make your page. Remove stops that from the next update.</p>'
                 f'<ul class="label-list following">{following}</ul></section>')
    body = f"""<header class="top"><div><h1>Labels</h1>
<p class="sub">Labels you've saved are checked every week and their new releases always make your weekly page.
Saved and liked labels get their whole back catalogue on their page.</p></div></header>
<main class="archive saved-list labels-index">
 <input type="search" id="label-search" placeholder="Find a label…" aria-label="Find a label">
 {following}
 <section><h2>Labels you might follow</h2><ul class="suggest">{suggest}</ul></section>
 {block("👍 Liked", liked, "Give a release a 👍 and its label appears here.")}
 <section><h2>★ Saved artists</h2><ul id="saved-artist">{saved_rows("artist")}</ul></section>
 {block("All labels", others)}
 <p class="status" id="vote-status" role="status"></p>
</main>"""
    return _page("Labels", body, "", cfg["votes"]["worker_url"])


def _merged(keys, labels, featured):
    """One label found on both Bandcamp and Discogs: fill each entry's gaps from the other."""
    order = sorted(keys, key=lambda k: (not labels[k].get("followed"), not k.startswith("bc:"), k))
    merged = {}
    for k in order:
        for field, value in labels[k].items():
            if field == "catalogue" and k not in featured:
                continue
            if field == "profile" and isinstance(value, dict):  # bio, links, picture: each from whichever has it
                mine = merged.setdefault("profile", {})
                for f, v in value.items():
                    if not mine.get(f) and v:
                        mine[f] = v
                continue
            if merged.get(field) in (None, "", "UK", [], {}):
                merged[field] = value
    return order[0], merged


def write_labels(cfg, labels, digests, saved, all_votes):
    """docs/labels.html plus one page per label in docs/labels/ (Bandcamp and Discogs twins share a page)."""
    by_label, seen = {}, set()
    for week in sorted(digests, reverse=True):
        for rel in digests[week]:
            if rel.get("label_key") and rel["key"] not in seen:
                seen.add(rel["key"])
                by_label.setdefault(rel["label_key"], []).append(rel)
    meta = {r["key"]: r for week in digests.values() for r in week}
    featured = {k for k, v in labels.items() if v.get("followed") or k in saved}
    featured |= {(meta.get(k) or {}).get("label_key") for k, v in all_votes.items() if v.get("vote", 0) > 0}
    groups = {}
    for key, entry in labels.items():
        if entry.get("excluded") and key not in by_label:
            continue
        groups.setdefault(norm(clean_name(entry.get("name"))) or key, []).append(key)
    folder = DOCS / "labels"
    folder.mkdir(parents=True, exist_ok=True)
    rows, index_featured, written = [], set(), set()
    # Which labels share artists: artist -> {group's main key}, from the records on the site.
    built, by_artist = [], {}
    keep = PAGE_KEYS if PAGE_KEYS is not None else label_page_keys(labels, digests, saved, all_votes)
    for keys in groups.values():
        if not keep & set(keys):
            continue  # an older label you never liked: no page (Search still finds its records)
        main_key, merged = _merged(keys, labels, featured)
        releases = sorted((r for k in keys for r in by_label.get(k, [])),
                          key=lambda r: r.get("release_date") or "", reverse=True)
        built.append((keys, main_key, merged, releases))
        for r in releases:
            a = norm(clean_name(r.get("artist")))
            if a and a not in ("various", "various artists", norm(clean_name(merged.get("name")))):
                by_artist.setdefault(a, set()).add(main_key)
    names = {m: clean_name(e.get("name")) or m for _, m, e, _ in built}
    for keys, main_key, merged, releases in built:
        kin = Counter(o for r in releases for o in by_artist.get(norm(clean_name(r.get("artist"))), ()) if o != main_key)
        related = [(label_slug(o), names[o]) for o, _ in _top(kin, 6)]
        is_featured = featured & set(keys)
        for key in keys:
            entry = dict(merged, followed=labels[key].get("followed") or merged.get("followed"))
            page = label_page(cfg, key, entry, releases, {key} if is_featured else set(), all_votes, related)
            (folder / f"{label_slug(key)}.html").write_text(page, encoding="utf-8")
            written.add(key)
        likes = sum(1 for r in releases if (all_votes.get(r["key"]) or {}).get("vote", 0) > 0)
        rows.append((main_key, merged, likes))
        if is_featured:
            index_featured.add(main_key)
    # Labels (or artists' own accounts) behind records found on the radio, in the shops and the like,
    # which aren't in the label list: a page each too, so every label name on the site opens a page here.
    extra = {}
    for week in digests.values():
        for rel in week:
            target = save_target(rel)
            if target and target[0] not in written and target[0] in keep:
                extra.setdefault(target[0], [target, []])[1].append(rel)
    for key, (target, releases) in extra.items():
        _, name, url, kind = target
        entry = dict(labels.get(key) or {"name": name or key, "kind": kind,
                                         "source": "discogs" if key.startswith("dg:") else "bandcamp"})
        if key.startswith("dg:"):
            entry.setdefault("discogs_id", int(key[3:]))
        else:
            entry.setdefault("url", url)
        seen_keys, unique = set(), []
        for r in sorted(releases, key=lambda r: r.get("release_date") or "", reverse=True):
            if r["key"] not in seen_keys:
                seen_keys.add(r["key"])
                unique.append(r)
        (folder / f"{label_slug(key)}.html").write_text(
            label_page(cfg, key, entry, unique, set(), all_votes, []), encoding="utf-8")
        written.add(key)
    # Pages of labels that no longer qualify are removed.
    for old in folder.glob("*.html"):
        if old.stem not in {label_slug(k) for k in written}:
            old.unlink()
    rows.sort(key=lambda r: (clean_name(r[1].get("name")) or r[0]).lower())
    suggestions = label_suggestions(cfg, saved or {}, digests, all_votes or {}, labels)
    (DOCS / "labels.html").write_text(labels_index(cfg, rows, index_featured, saved, suggestions, written), encoding="utf-8")
