"""Delete and move, queued from the page into <data>/actions.json and carried out by whoever owns the file:

  exec "files"    loose images and meshes: the server, when the user presses Apply in the page. A file is only touched
                  after no reference file ([actions] reference_files, e.g. every .blend) names it; delete goes to the
                  desktop Trash (gio trash), move stays inside the same library.
  exec "unreal"   project .uasset files: executors/unreal_actions.py inside the open editor (reference check, rename
                  with redirectors and fix-up, delete only when nothing refers to the asset). Never by moving files.
  exec "blender"  Blender kit assets: executors/blender_run.py, headless Blender on the kit's .blend, after a backup.
  no exec         Fab downloads and zips are read-only; the request is refused.

An action: {"n", "op": "delete" | "move", "id", "name", "exec", "dest", "status": "pending" | "done" | "refused" |
"failed", "result", "at"}. Executors only take "pending" actions, write the outcome back, and leave the rest alone.
"""
import json
import os
import subprocess
import threading
import time
from pathlib import Path

_lock = threading.Lock()
ZSTD, GZIP = b"\x28\xb5\x2f\xfd", b"\x1f\x8b"


def load(cfg):
    try:
        return json.loads(cfg.file("actions.json").read_text())
    except (OSError, ValueError):
        return []


def save(cfg, actions):
    p = cfg.file("actions.json")
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(actions, indent=1))
    tmp.replace(p)


def queue(cfg, lib, requests):
    """requests: [{"op", "id", "dest"}]. Each becomes a pending action, or a refused one saying why."""
    with _lock:
        actions = load(cfg)
        n = max([a["n"] for a in actions] + [0])
        added = []
        for r in requests:
            item = lib.find(r.get("id", ""))
            n += 1
            a = {"n": n, "op": r.get("op"), "id": r.get("id"), "name": item["name"] if item else r.get("id"),
                 "exec": item.get("exec") if item else None, "dest": (r.get("dest") or "").strip().strip("/"),
                 "status": "pending", "result": "", "at": time.strftime("%Y-%m-%d %H:%M")}
            if item and item.get("ue"):
                a["ue"] = item["ue"]
            why = None
            if a["op"] not in ("delete", "move"):
                why = "unknown operation"
            elif not item:
                why = "not in the library any more"
            elif not a["exec"]:
                why = "read-only source (Fab download or zip): import it into the project first"
            elif a["op"] == "move" and not a["dest"]:
                why = "no destination folder"
            elif a["op"] == "move" and a["exec"] == "blender":
                why = "Blender kit assets move between catalogs in Blender, not here"
            elif any(x["id"] == a["id"] and x["status"] == "pending" for x in actions):
                why = "already queued"
            if why:
                a["status"], a["result"] = "refused", why
            actions.append(a)
            added.append(a)
        save(cfg, actions)
        return added


def update(cfg, n, **fields):
    with _lock:
        actions = load(cfg)
        for a in actions:
            if a["n"] == n:
                a.update(fields)
        save(cfg, actions)


def cancel(cfg, numbers):
    with _lock:
        actions = [a for a in load(cfg) if not (a["n"] in numbers and a["status"] == "pending")]
        save(cfg, actions)


def clear_finished(cfg):
    with _lock:
        save(cfg, [a for a in load(cfg) if a["status"] == "pending"])


def _open_blend(f):
    """A reader over the file's uncompressed bytes: Blender saves .blend files zstd- (or, older, gzip-) compressed."""
    with open(f, "rb") as fh:
        head = fh.read(4)
    if head == ZSTD:
        from compression import zstd          # Python 3.14+
        return zstd.open(f, "rb")
    if head.startswith(GZIP):
        import gzip
        return gzip.open(f, "rb")
    return open(f, "rb")


def references(cfg, path):
    """Reference files that name this file (by its file name), plus those that couldn't be read."""
    name = path.name.encode()
    hits, unknown = [], []
    for pattern in cfg.reference_files:
        for f in cfg.expand(pattern):
            if not f.is_file() or f.resolve() == path.resolve():
                continue
            try:
                with _open_blend(f) as fh:
                    tail = b""
                    while chunk := fh.read(1 << 22):
                        if name in tail + chunk:
                            hits.append(f)
                            break
                        tail = chunk[-len(name):]
            except (OSError, ImportError, EOFError) as e:
                unknown.append(f)
                print(f"reference check could not read {f}: {e}", flush=True)
    return hits, unknown


def _short(cfg, paths):
    home = str(Path.home())
    out = ["~" + str(p)[len(home):] if str(p).startswith(home) else str(p) for p in paths[:4]]
    return ", ".join(out) + (f" and {len(paths) - 4} more" if len(paths) > 4 else "")


def _drop_empty(folder, root):
    if folder != root and folder.is_dir() and not any(folder.iterdir()):
        folder.rmdir()      # no empty folders left behind


def apply_files(cfg, lib):
    """Carry out the pending "files" actions. Returns the actions it touched."""
    done = []
    for a in [x for x in load(cfg) if x["status"] == "pending" and x["exec"] == "files"]:
        kind, path = lib.path_of(a["id"])
        if kind not in ("files", "kits") or path is None:
            update(cfg, a["n"], status="failed", result="file not found")
            continue
        hits, unknown = references(cfg, path)
        if hits:
            update(cfg, a["n"], status="refused", result="still used by " + _short(cfg, hits))
            continue
        if unknown:
            update(cfg, a["n"], status="refused", result="couldn't read " + _short(cfg, unknown) + " to check")
            continue
        try:
            if a["op"] == "delete":
                r = subprocess.run(["gio", "trash", str(path)], capture_output=True, text=True, timeout=60)
                if r.returncode:
                    raise OSError(r.stderr.strip() or "gio trash failed")
                _drop_empty(path.parent, lib.roots[a["id"].split("/", 1)[0]][1])
                update(cfg, a["n"], status="done", result="moved to the Trash")
            else:
                root = lib.roots[a["id"].split("/", 1)[0]][1]
                dest_dir = root / a["dest"]
                if ".." in Path(a["dest"]).parts:
                    raise OSError("destination leaves the library")
                target = dest_dir / path.name
                if target.exists():
                    raise OSError(f"{os.path.relpath(target, root)} already exists")
                dest_dir.mkdir(parents=True, exist_ok=True)
                os.rename(path, target)
                _drop_empty(path.parent, root)
                update(cfg, a["n"], status="done", result="moved to " + os.path.relpath(target, root))
        except OSError as e:
            update(cfg, a["n"], status="failed", result=str(e))
        done.append(a["n"])
    if done:
        lib.scan()
    return done
