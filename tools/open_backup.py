"""Unlock the hourly backup (data/backup.enc.json) into a readable file, for when something goes wrong.

    python tools/open_backup.py                 # key from the "Backup key" line in keys.txt
    python tools/open_backup.py --key <key>     # or give it here

Writes backup-unlocked.json next to keys.txt (kept out of git): never commit it, the repo is public.
"""
import argparse
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from digest.votes import open_backup  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("--key")
ap.add_argument("--file", default=str(ROOT / "data" / "backup.enc.json"))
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
out = ROOT / "backup-unlocked.json"
out.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
print(f"Unlocked: {len(data['votes']['owner'])} of your votes, {len(data['lists']['owner'])} sets, "
      f"{len(data['votes'].get('people', {}))} other people -> {out}")
