"""Proposals: options Claude puts in front of the user before changing a scene ("how should the bridge look?"). The
Proposals tab shows them; the user picks one (or none) with a note, and the decision is written back into the
proposal for Claude to read before applying anything.

<data>/proposals/<name>/proposal.json:
  {"title", "question", "context", "created",
   "before": "current.png",                          optional: the scene as it is now (a before/after slider)
   "options": [{"id": "a", "title", "note", "images": ["a_wide.png", "a_eye.png"],
                "items": ["<library item id>", ...]}],  optional: assets/materials/textures the option would use
   "status": "open" | "decided" | "applied",
   "decision": {"option": "a" | null, "note", "at"}}
Images sit next to proposal.json.

From a script or a Claude session:
    python3 -I proposals.py --config <library.toml> new bridge-look --title "Bridge look" --question "Which deck?" \
        --before shots/now.png --option "a|Rope and plank|lighter, sways|shots/a.png" --option "b|Stone arch||shots/b.png"
    python3 -I proposals.py --config <library.toml> show bridge-look       # the decision so far
    python3 -I proposals.py --config <library.toml> applied bridge-look    # mark it done after applying
"""
import argparse
import json
import re
import shutil
import sys
import time
from pathlib import Path

sys.dont_write_bytecode = True
IMAGE = (".png", ".jpg", ".jpeg", ".webp", ".gif")


def folder(cfg):
    return cfg.data / "proposals"


def load_all(cfg):
    out = []
    root = folder(cfg)
    for f in sorted(root.glob("*/proposal.json")) if root.is_dir() else []:
        try:
            d = json.loads(f.read_text())
        except ValueError:
            continue
        d["name"] = f.parent.name
        d["mtime"] = f.stat().st_mtime
        out.append(d)
    out.sort(key=lambda d: (d.get("status", "open") != "open", -d["mtime"]))
    return out


def signature(cfg):
    root = folder(cfg)
    if not root.is_dir():
        return ""
    return ";".join(f"{p.parent.name}:{p.stat().st_mtime_ns}" for p in sorted(root.glob("*/*")) if p.is_file())


def _path(cfg, name):
    if not re.fullmatch(r"[A-Za-z0-9._-]+", name or ""):
        return None
    p = folder(cfg) / name / "proposal.json"
    return p if p.is_file() else None


def decide(cfg, name, option, note):
    p = _path(cfg, name)
    if not p:
        return None
    d = json.loads(p.read_text())
    ids = [o["id"] for o in d.get("options", [])]
    if option is not None and option not in ids:
        return None
    d["decision"] = {"option": option, "note": note or "", "at": time.strftime("%Y-%m-%d %H:%M")}
    d["status"] = "decided"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, indent=1))
    tmp.replace(p)
    return d


def image_path(cfg, name, file):
    p = _path(cfg, name)
    if not p or "/" in file or file.startswith(".") or not file.lower().endswith(IMAGE):
        return None
    f = p.parent / file
    return f if f.is_file() else None


def create(cfg, name, title, question, options, before=None, context=""):
    """options: [{"id", "title", "note", "images": [paths to copy], "items": [ids]}]; image files are copied in."""
    dst = folder(cfg) / name
    dst.mkdir(parents=True, exist_ok=True)

    def take(src):
        src = Path(src)
        shutil.copy2(src, dst / src.name)
        return src.name

    d = {"title": title, "question": question, "context": context, "created": time.strftime("%Y-%m-%d %H:%M"),
         "status": "open", "decision": None, "options": []}
    if before:
        d["before"] = take(before)
    for o in options:
        d["options"].append({"id": o["id"], "title": o.get("title", o["id"]), "note": o.get("note", ""),
                             "images": [take(i) for i in o.get("images", [])], "items": o.get("items", [])})
    (dst / "proposal.json").write_text(json.dumps(d, indent=1))
    return dst


def main():
    from config import Config
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    sub = ap.add_subparsers(dest="cmd", required=True)
    n = sub.add_parser("new")
    n.add_argument("name")
    n.add_argument("--title", required=True)
    n.add_argument("--question", default="")
    n.add_argument("--context", default="")
    n.add_argument("--before")
    n.add_argument("--option", action="append", default=[], help="id|title|note|img1,img2[|item1,item2]")
    for c in ("show", "applied"):
        sub.add_parser(c).add_argument("name")
    args = ap.parse_args()
    cfg = Config(args.config)
    if args.cmd == "new":
        opts = []
        for spec in args.option:
            parts = (spec.split("|") + ["", "", "", ""])[:5]
            opts.append({"id": parts[0], "title": parts[1] or parts[0], "note": parts[2],
                         "images": [x for x in parts[3].split(",") if x], "items": [x for x in parts[4].split(",") if x]})
        print(create(cfg, args.name, args.title, args.question, opts, args.before, args.context))
    else:
        p = _path(cfg, args.name)
        if not p:
            raise SystemExit("no such proposal")
        d = json.loads(p.read_text())
        if args.cmd == "applied":
            d["status"] = "applied"
            p.write_text(json.dumps(d, indent=1))
        print(json.dumps({"status": d.get("status"), "decision": d.get("decision")}, indent=1))


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    main()
