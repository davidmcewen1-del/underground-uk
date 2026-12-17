"""Put the hourly backup (data/backup.enc.json) back into the vote server, for when its data is lost.

    python tools/restore_backup.py                  # makes restore-bulk.json (kept out of git) from the backup
    cd worker
    npx wrangler kv bulk put ../restore-bulk.json --binding VOTES --remote     # the live vote server
    (or --local --persist-to <folder> to try it on a local copy first)

Restores everyone's votes (with their dates), saved labels, set crate, sets, shared sets and Decks cues.
Not in the backup: friends' PINs (only their hashes live on the server), so add each friend again in
Settings > People with a PIN: their data comes straight back. The pages' ready copies ("x:copy:")
rebuild themselves on the next read. Delete restore-bulk.json afterwards: it holds everything unlocked.
"""
import argparse
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from digest.votes import open_backup  # noqa: E402


def bulk(data):
    """The backup as Workers KV entries [{key, value, metadata?}], laid out the way worker.js keeps them."""
    out = []
    people = set()
    for what in ("votes", "saved", "set", "lists", "dj"):
        people |= set((data.get(what) or {}).get("people") or {})

    def prefix(who):
        return "" if who == "owner" else f"p:{who}:"

    for who in ["owner"] + sorted(people):
        pick = (lambda what: (data.get(what) or {}).get("owner") or {}) if who == "owner" else \
               (lambda what: ((data.get(what) or {}).get("people") or {}).get(who) or {})
        for what, letter in (("votes", "v"), ("saved", "s"), ("set", "t")):   # one key each, details in its metadata
            for k, meta in pick(what).items():
                out.append({"key": f"{prefix(who)}{letter}:{k}", "value": "", "metadata": meta})
        for k, lst in pick("lists").items():          # named sets: the set itself is the value
            out.append({"key": f"{prefix(who)}l:{k}", "value": json.dumps(lst, ensure_ascii=False)})
        dj = pick("dj")
        if dj and (dj.get("cues") or dj.get("grid")):
            out.append({"key": f"{prefix(who)}x:dj", "value": json.dumps(dj, ensure_ascii=False)})
    # Shared sets: one copy each ("c:<id>"), and each member's short list of them ("x:shared").
    shared = (data.get("lists") or {}).get("shared") or {}
    member_of = {}
    for sid, c in shared.items():
        cid = sid[3:] if sid.startswith("sh-") else sid
        out.append({"key": f"c:{cid}", "value": json.dumps(c, ensure_ascii=False)})
        for m in c.get("members") or []:
            member_of.setdefault(m, []).append(cid)
    for m, cids in member_of.items():
        out.append({"key": f"{prefix(m)}x:shared", "value": json.dumps(sorted(cids))})
    return out, sorted(people)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--key", help="the backup key (default: the 'Backup key' line in keys.txt)")
    ap.add_argument("--file", default=str(ROOT / "data" / "backup.enc.json"))
    ap.add_argument("--out", default=str(ROOT / "restore-bulk.json"))
    args = ap.parse_args()
    key = args.key
    if not key:
        for line in (ROOT / "keys.txt").read_text(encoding="utf-8").splitlines():
            if line.lower().startswith("backup key"):
                key = line.split(":", 1)[1].strip()
    if not key:
        sys.exit("No key: add a 'Backup key: ...' line to keys.txt or pass --key")
    try:
        data = open_backup(args.file, key)
    except Exception as exc:
        sys.exit("Couldn't unlock the backup: wrong key, or the file is damaged (" + type(exc).__name__ + ")")
    entries, people = bulk(data)
    pathlib.Path(args.out).write_text(json.dumps(entries, ensure_ascii=False), encoding="utf-8")
    print(f"{len(entries)} entries -> {args.out}")
    if people:
        print("Add these people again in Settings > People (any PIN) to reconnect them:", ", ".join(people))
