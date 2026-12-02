"""Index of the Animations tab: every .fbx (or Unreal export .json.gz) in the config's [[animations]] sources, folders
or zips read in place so nothing is unpacked.

A clip's path is "<source id>/<path inside the source>". A file with the same name and size as one in an earlier source
is a duplicate and is left out (a Lite zip that repeats most of the full one); within a source all files stay, since
two Paragon heroes' clips can share a name and byte size.
"""
import os
import zipfile
from pathlib import Path

SKIP = {"x bot.fbx"}   # Mixamo's T-pose character, no animation
CLIP_EXT = (".fbx", ".json.gz")


def resolve(cfg):
    """{id: {label, kind, path, prefix}} for each [[animations]] entry that exists (the first glob match)."""
    found = {}
    for a in cfg.animations:
        hits = cfg.expand(a["path"])
        if not hits:
            continue
        p = hits[0]
        kind = "zip" if p.suffix.lower() == ".zip" else "dir"
        if (kind == "dir") == p.is_dir():
            found[a["id"]] = {"label": a.get("label", a["id"]), "kind": kind, "path": p, "prefix": a.get("prefix", "")}
    return found


def build_index(sources):
    files, seen = [], set()
    for sid, src in sources.items():
        entries = []
        if src["kind"] == "dir":
            for dirpath, _, names in os.walk(src["path"]):
                for n in names:
                    p = Path(dirpath) / n
                    entries.append((p.relative_to(src["path"]).as_posix(), p.stat().st_size))
        else:
            with zipfile.ZipFile(src["path"]) as z:
                for info in z.infolist():
                    if info.filename.startswith(src["prefix"]) and not info.is_dir():
                        entries.append((info.filename[len(src["prefix"]):], info.file_size))
        mine = set()
        for rel, size in sorted(entries, key=lambda e: e[0].lower()):
            name = rel.rsplit("/", 1)[-1].lower()
            if not name.endswith(CLIP_EXT) or name in SKIP or (name, size) in seen:
                continue
            mine.add((name, size))
            files.append({"path": f"{sid}/{rel}", "size": size})
        seen |= mine
    return files


def read_clip(sources, path):
    sid, _, rel = path.partition("/")
    src = sources.get(sid)
    if not src or not rel.lower().endswith(CLIP_EXT) or ".." in rel.split("/"):
        return None
    if src["kind"] == "zip":
        with zipfile.ZipFile(src["path"]) as z:
            try:
                return z.read(src["prefix"] + rel)
            except KeyError:
                return None
    target = src["path"] / rel
    return target.read_bytes() if target.is_file() else None
