"""Library browser: one local page with tabs for a game project's Animations, Assets, VFX, Textures and Materials, plus
Proposals (options shown before a change is applied) and a queue of delete/move actions.

    python3 -I server.py --config <project>/library.toml [--port 8765]
    python3 -I server.py <project folder>        # its library.toml, or libraries discovered on the fly

The config (config.py) says where everything is; the page's files (lists/, picks.json, library_picks.json,
actions.json, proposals/) live in its data folder.

API (all JSON unless noted)
  /api/index, /fbx/<path>         Animations tab: clip list and clip files (anims.py); POST /api/clipdata?file=<n>.json
                                  stores a clip's bone keys (viewer.js exportClip) in the config's clipdata folder
  /api/lib                        every library item (library.py); rescanned in the background
  /api/version                    {lib, proposals, actions} counters; the page polls it and reloads what changed
  /thumb/<id>?s=<px>, /file/<id>  an item's preview (editor thumbnail in a .uasset, or a cached vipsthumbnail) / file
  /api/lists                      shortlists in lists/*.json (Claude's picks for the user to look at)
  /api/picks, /api/libpicks       GET/POST the user's picks (Animations / the library tabs)
  /api/actions                    GET the queue; POST {"queue": [{op, id, dest}]} | {"cancel": [n]} | {"apply": "files"}
                                  | {"clear": true} (actions.py)
  /api/proposals                  GET all; POST /api/proposals/<name>/decide {"option", "note"}; images at
                                  /proposal/<name>/<file> (proposals.py)
"""
import argparse
import hashlib
import json
import subprocess
import sys
import tomllib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))    # python3 -I leaves the script's folder off the path
sys.dont_write_bytecode = True   # no __pycache__ next to the scripts
import actions  # noqa: E402
import anims  # noqa: E402
import discover  # noqa: E402
import library  # noqa: E402
import proposals  # noqa: E402
from config import Config  # noqa: E402

WEB = HERE / "web"
STATIC = {"/": "index.html", "/index.html": "index.html", "/viewer.js": "viewer.js", "/library.js": "library.js",
          "/proposals.js": "proposals.js", "/FBXLoader.js": "FBXLoader.js"}
MIME = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/webp", "bmp": "image/bmp",
        "gif": "image/gif", "glb": "model/gltf-binary", "gltf": "model/gltf+json", "obj": "text/plain",
        "fbx": "application/octet-stream"}
BROWSER_IMAGES = ("png", "jpg", "jpeg", "webp", "bmp")


def make_thumb(cfg, lib, item, size):
    """A JPEG preview of a loose image, made once by vipsthumbnail (ffmpeg for formats vips can't read) and cached in
    <cache>/thumbs. Small browser-readable images are served as they are."""
    kind, path = lib.path_of(item["id"])
    if kind is None:
        return None
    if kind == "zip" or (item["ext"] in BROWSER_IMAGES and item["size"] < 400_000):
        return lib.read_file(item["id"]), MIME.get(item["ext"], "image/png")
    thumbs = cfg.cache / "thumbs"
    st = path.stat()
    key = hashlib.sha1(f"{path}|{st.st_size}|{st.st_mtime}|{size}".encode()).hexdigest()
    out = thumbs / f"{key}.jpg"
    if not out.exists():
        thumbs.mkdir(parents=True, exist_ok=True)
        tmp = thumbs / f"{key}.part.jpg"
        try:
            r = subprocess.run(["vipsthumbnail", str(path), "-s", f"{size}x{size}", "-o", f"{tmp}[Q=85]"],
                               capture_output=True, timeout=60)
            if r.returncode != 0 or not tmp.exists():
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(path), "-vf",
                                f"scale='min({size},iw)':-2,format=yuvj420p", "-frames:v", "1", str(tmp)],
                               capture_output=True, timeout=60)
            if tmp.exists():
                tmp.replace(out)
        finally:
            tmp.unlink(missing_ok=True)
    return (out.read_bytes(), "image/jpeg") if out.exists() else None


class State:
    """Change counters the page polls: the library index, the proposals folder and the action queue."""
    def __init__(self, cfg, lib):
        self.cfg, self.lib = cfg, lib
        self.prop_sig, self.prop_ver = None, 0
        self.act_sig, self.act_ver = None, 0

    def versions(self):
        sig = proposals.signature(self.cfg)
        if sig != self.prop_sig:
            self.prop_sig, self.prop_ver = sig, self.prop_ver + 1
        p = self.cfg.file("actions.json")
        sig = p.stat().st_mtime_ns if p.exists() else 0
        if sig != self.act_sig:
            self.act_sig, self.act_ver = sig, self.act_ver + 1
        return {"lib": self.lib.version, "proposals": self.prop_ver, "actions": self.act_ver}


class Handler(SimpleHTTPRequestHandler):
    cfg = None
    lib = None
    state = None
    anim_sources = None
    anim_index = None

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=str(WEB), **kw)

    def log_message(self, fmt, *args):
        pass

    def send_bytes(self, data, ctype, cache="no-store"):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(data)

    def send_json(self, obj):
        self.send_bytes(json.dumps(obj).encode(), "application/json")

    def read_data(self, name, default):
        try:
            return json.loads(self.cfg.file(name).read_text())
        except (OSError, ValueError):
            return default

    def do_GET(self):
        url = urlparse(self.path)
        path = unquote(url.path)
        cfg, lib = self.cfg, self.lib
        if path == "/api/lib":
            with lib.lock:
                return self.send_json({"version": lib.version, "name": cfg.name, "sources": lib.labels, "items": lib.items})
        if path in ("/api/version", "/api/lib/version"):
            return self.send_json(self.state.versions())
        if path == "/api/libpicks":
            return self.send_json(self.read_data("library_picks.json", []))
        if path == "/api/picks":
            return self.send_json(self.read_data("picks.json", []))
        if path == "/api/actions":
            return self.send_json(actions.load(cfg))
        if path == "/api/proposals":
            return self.send_json(proposals.load_all(cfg))
        if path.startswith("/proposal/"):
            name, _, file = path[10:].partition("/")
            f = proposals.image_path(cfg, name, file)
            if not f:
                return self.send_error(404)
            return self.send_bytes(f.read_bytes(), MIME.get(f.suffix[1:].lower(), "image/png"), "max-age=60")
        if path.startswith("/thumb/"):
            item = lib.find(path[7:])
            if not item or not item.get("thumb"):
                return self.send_error(404)
            size = max(64, min(4096, int(parse_qs(url.query).get("s", ["256"])[0] or 256)))
            got = lib.thumb_bytes(item["id"]) if "ue" in item else make_thumb(cfg, lib, item, size)
            if not got:
                return self.send_error(404)
            return self.send_bytes(got[0], got[1], "max-age=600")
        if path.startswith("/file/"):
            item = lib.find(path[6:])
            data = item and item.get("file") and lib.read_file(item["id"])
            if not data:
                return self.send_error(404)
            return self.send_bytes(data, MIME.get(item["ext"], "application/octet-stream"), "max-age=600")
        if path == "/api/index":
            labels = {sid: s["label"] for sid, s in self.anim_sources.items()}
            return self.send_json({"sources": labels, "files": self.anim_index})
        if path.startswith("/fbx/"):
            data = anims.read_clip(self.anim_sources, path[5:])
            if data is None:
                return self.send_error(404)
            if path.endswith(".json.gz"):     # the browser unpacks it
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Encoding", "gzip")
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(data)
                return
            return self.send_bytes(data, "application/octet-stream", "max-age=3600")
        if path == "/api/lists":
            out = []
            for f in sorted((cfg.data / "lists").glob("*.json"), key=lambda f: -f.stat().st_mtime):
                try:
                    d = json.loads(f.read_text())
                except ValueError:
                    continue
                out.append({"name": f.stem, "title": d.get("title", f.stem), "note": d.get("note", ""),
                            "tab": d.get("tab", "anim"), "clips": d.get("clips", []), "items": d.get("items", [])})
            return self.send_json(out)
        if path not in STATIC:
            return self.send_error(404)
        self.path = "/" + STATIC[path]
        return super().do_GET()

    def do_POST(self):
        url = urlparse(self.path)
        raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        cfg = self.cfg
        try:
            body = json.loads(raw) if raw else {}
        except ValueError:
            return self.send_error(400)
        if url.path == "/api/clipdata":
            name = parse_qs(url.query).get("file", [""])[0]
            if not name or "/" in name or name.startswith(".") or not name.endswith(".json"):
                return self.send_error(400)
            cfg.clipdata.mkdir(parents=True, exist_ok=True)
            (cfg.clipdata / name).write_bytes(raw)
            return self.send_json({"saved": str(cfg.clipdata / name), "bytes": len(raw)})
        if url.path == "/api/actions":
            if "queue" in body:
                return self.send_json({"added": actions.queue(cfg, self.lib, body["queue"])})
            if "cancel" in body:
                actions.cancel(cfg, set(body["cancel"]))
            elif body.get("apply") == "files":
                actions.apply_files(cfg, self.lib)
            elif body.get("clear"):
                actions.clear_finished(cfg)
            return self.send_json(actions.load(cfg))
        if url.path.startswith("/api/proposals/") and url.path.endswith("/decide"):
            name = url.path[len("/api/proposals/"):-len("/decide")]
            d = proposals.decide(cfg, name, body.get("option"), body.get("note", ""))
            return self.send_json(d) if d else self.send_error(400)
        target = {"/api/picks": "picks.json", "/api/libpicks": "library_picks.json"}.get(url.path)
        if not target:
            return self.send_error(404)
        if not isinstance(body, list):
            return self.send_error(400)
        p = cfg.file(target)
        tmp = p.with_suffix(".tmp")
        tmp.write_text(json.dumps(body, indent=1))
        tmp.replace(p)
        self.send_json({"saved": len(body)})


def load_config(args):
    if args.config:
        return Config(args.config)
    folder = Path(args.folder or ".").expanduser().resolve()
    if (folder / "library.toml").exists():
        return Config(folder / "library.toml")
    print(f"no library.toml in {folder}: discovering (discover.py {folder} --write saves it)", flush=True)
    return Config(None, tomllib.loads(discover.to_toml(discover.discover(folder), folder)), base=folder)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", nargs="?")
    ap.add_argument("--config")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    cfg = load_config(args)
    cfg.data.mkdir(parents=True, exist_ok=True)
    Handler.cfg = cfg
    Handler.anim_sources = anims.resolve(cfg)
    Handler.anim_index = anims.build_index(Handler.anim_sources)
    for sid, s in Handler.anim_sources.items():
        n = sum(1 for f in Handler.anim_index if f["path"].startswith(sid + "/"))
        print(f"{s['label']}: {n} clips ({s['path']})")
    Handler.lib = library.Library(cfg)
    _, took = Handler.lib.scan()
    print(f"library: {len(Handler.lib.items)} items in {took:.1f} s", flush=True)
    Handler.lib.watch()
    Handler.state = State(cfg, Handler.lib)
    print(f"{cfg.name}: http://127.0.0.1:{args.port}/", flush=True)
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()


if __name__ == "__main__":
    main()
