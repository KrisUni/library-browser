"""Index of the asset, VFX, texture and material libraries for the library browser (server.py serves it).

The config's [[libraries]] say what to read, each where it sits:
  kind = "unreal"         a Content folder of editor-saved .uasset packages (class, asset-registry tags and the stored
                          thumbnail come from uasset.py, no editor needed); project = true marks the game's own
  kind = "fab"            the Fab download folder: each pack with Content/ as Unreal assets, loose image folders as
                          texture sets
  kind = "blender-kits"   Blender kit folders: every previews/<asset>.png next to a .blend is one asset, the kit's
                          textures/ and source/ files are listed too
  kind = "files"          loose images and meshes (tab = "textures" | "vfx" | ... to force a tab)
  kind = "zip"            the same, read inside a zip
A scan only re-reads files whose size or mtime changed (cache in <cache>/index.json), so the server rescans every few
seconds and new or re-saved assets show up on their own.

An item's id is "<source id>/<path inside the source>". Each item lands in one tab:
  assets     StaticMesh, SkeletalMesh, Blender kit assets, loose .fbx/.obj/.glb meshes
  vfx        NiagaraSystem, ParticleSystem, flipbook textures, meshes and textures in VFX kits
  textures   Texture2D, TextureCube, loose images
  materials  Material, MaterialInstanceConstant

Each item also says who can move or delete it ("exec"): "files" (the server, after a reference check), "unreal" (the
editor, executors/unreal_actions.py), "blender" (headless Blender, executors/blender_run.py) or nothing (Fab downloads,
zips: read-only). See actions.py.
"""
import json
import os
import re
import threading
import time
import zipfile
from pathlib import Path

import uasset

UE_TABS = {"StaticMesh": "assets", "SkeletalMesh": "assets", "NiagaraSystem": "vfx", "ParticleSystem": "vfx",
           "Texture2D": "textures", "TextureCube": "textures", "Material": "materials",
           "MaterialInstanceConstant": "materials"}
UE_KIND = {"StaticMesh": "Static mesh", "SkeletalMesh": "Skeletal mesh", "NiagaraSystem": "Niagara",
           "ParticleSystem": "Cascade", "Texture2D": "Texture", "TextureCube": "Cubemap", "Material": "Material",
           "MaterialInstanceConstant": "Material instance"}
# asset-registry tags worth showing, per class
UE_TAGS = {"StaticMesh": ["Triangles", "Vertices", "ApproxSize", "Materials", "LODs", "NaniteEnabled", "CollisionPrims"],
           "SkeletalMesh": ["Triangles", "Vertices", "Bones", "Materials", "LODs", "Skeleton"],
           "NiagaraSystem": ["ActiveEmitters", "ActiveRenderers", "HasGPUEmitter", "EffectType", "Looping"],
           "ParticleSystem": ["NumEmitters", "Looping", "HasGPUEmitter", "WarmupTime"],
           "Texture2D": ["Dimensions", "Format", "CompressionSettings", "SRGB", "HasAlphaChannel"],
           "TextureCube": ["Dimensions", "Format"],
           "Material": ["MaterialDomain", "BlendMode", "ShadingModel", "TwoSided"],
           "MaterialInstanceConstant": ["Parent"]}
UE_SKIP_DIRS = {"__ExternalActors__", "__ExternalObjects__", "Developers", "Collections"}
IMAGES = (".png", ".jpg", ".jpeg", ".tga", ".exr", ".tif", ".tiff", ".webp", ".bmp")
MESHES = (".fbx", ".obj", ".glb", ".gltf")
FLIPBOOK = re.compile(r"(flipbook|subuv|sub_uv)|_\d+x\d+(\.|_|$)", re.I)
VFX_PATH = re.compile(r"(^|/)(fx|vfx|particles|niagara)(/|$)", re.I)


def _fab_label(name):
    return re.sub(r"-[0-9a-f]{8}$", "", name).replace(" _ ", ": ").replace("_ ", ": ")


def _slug(s):
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")


def sources(cfg):
    """[(id, label, kind, root, options)] for every library in the config that exists right now."""
    out = []
    for lib in cfg.libraries:
        kind = lib["kind"]
        for root in cfg.expand(lib["path"]):
            if kind == "fab":
                for d in sorted(root.glob("*")):
                    sid, label = "fab-" + _slug(_fab_label(d.name)), "Fab: " + _fab_label(d.name)
                    if (d / "Content").is_dir():
                        out.append((sid, label, "ue", d / "Content", {"mount": "/Game", "exec": None}))
                    elif any(p.suffix.lower() in IMAGES for p in d.glob("*/*")):
                        out.append((sid, label, "files", d, {"tab": "textures", "exec": None}))
                continue
            sid = lib.get("id") or _slug(root.name)
            label = lib.get("label") or root.name
            editable = lib.get("editable", True)
            if kind == "unreal":
                ex = "unreal" if lib.get("project") and editable else None
                out.append((sid, label, "ue", root, {"mount": lib.get("mount", "/Game"), "project": bool(lib.get("project")), "exec": ex}))
            elif kind == "blender-kits":
                out.append((sid, label, "kits", root, {"exec": "blender" if editable else None}))
            elif kind == "files":
                out.append((sid, label, "files", root, {"tab": lib.get("tab"), "exec": "files" if editable else None}))
            elif kind == "zip":
                out.append((sid, label, "zip", root, {"tab": lib.get("tab"), "exec": None}))
    return out


def _tab_for_file(rel, default):
    low = rel.lower()
    if low.endswith(MESHES):
        return "vfx" if default == "vfx" else "assets"
    if low.endswith(IMAGES):
        if default == "vfx" or FLIPBOOK.search(rel.rsplit("/", 1)[-1]):
            return "vfx"
        return "textures"
    return None


def _flipbook(name):
    m = re.search(r"_(\d+)x(\d+)(\.|_|$)", name)
    if m:
        return [int(m.group(1)), int(m.group(2))]
    return [8, 8] if FLIPBOOK.search(name) else None


def _file_item(sid, rel, size, tab):
    name = rel.rsplit("/", 1)[-1]
    low = name.lower()
    item = {"id": f"{sid}/{rel}", "tab": tab, "source": sid, "group": rel.rpartition("/")[0], "name": name.rsplit(".", 1)[0],
            "ext": low.rsplit(".", 1)[-1], "size": size, "thumb": low.endswith(IMAGES), "file": True}
    if low.endswith(MESHES):
        item["kind"] = "Mesh (" + item["ext"].upper() + ")"
        item["view3d"] = item["ext"]
    else:
        item["kind"] = "Image (" + item["ext"].upper() + ")"
        fb = _flipbook(name)
        if fb:
            item["kind"] = "Flipbook"
            item["flipbook"] = fb
    return item


class Library:
    def __init__(self, cfg):
        self.cfg = cfg
        self.cache_file = cfg.cache / "index.json"
        self.lock = threading.Lock()
        self.items = []
        self.labels = {}
        self.roots = {}          # source id -> (kind, root)
        self.version = 0
        self.scanned = 0.0
        self.cache = {}          # path -> [size, mtime, info]
        try:
            self.cache = json.loads(self.cache_file.read_text())
        except (OSError, ValueError):
            pass

    # ---------- scanning ----------
    def _ue_info(self, path, st):
        hit = self.cache.get(path)
        if hit and hit[0] == st.st_size and hit[1] == st.st_mtime:
            return hit[2]
        info = uasset.read_package(path)
        info = {"class": info["class"], "tags": info["tags"], "thumb": info["thumb"]} if info else None
        self.cache[path] = [st.st_size, st.st_mtime, info]
        self._dirty = True
        return info

    def _scan_ue(self, sid, root, opts, seen_paths):
        items = []
        for dirpath, dirs, files in os.walk(root, followlinks=True):
            dirs[:] = [d for d in dirs if d not in UE_SKIP_DIRS and not d.startswith(".")]
            for f in files:
                if not f.endswith(".uasset"):
                    continue
                p = os.path.join(dirpath, f)
                seen_paths.add(p)
                try:
                    st = os.stat(p)
                except OSError:
                    continue
                info = self._ue_info(p, st)
                if not info or info["class"] not in UE_TABS:
                    continue
                rel = os.path.relpath(p, root).replace(os.sep, "/")
                cls = info["class"]
                name = f[:-7]
                obj = f"{opts['mount']}/{rel[:-7]}.{name}"
                tab = UE_TABS[cls]
                tags = {k: info["tags"][k] for k in UE_TAGS.get(cls, []) if k in info["tags"]}
                if "Parent" in tags:   # /Script/Engine.Material'/Game/X/M.M' -> /Game/X/M
                    m = re.search(r"'(/[^'.]+)", tags["Parent"])
                    tags["Parent"] = m.group(1) if m else tags["Parent"]
                item = {"id": f"{sid}/{rel}", "tab": tab, "source": sid, "group": rel.rpartition("/")[0], "name": name,
                        "kind": UE_KIND[cls], "cls": cls, "size": st.st_size, "thumb": bool(info["thumb"]),
                        "ue": obj, "tags": tags, "exec": opts["exec"]}
                if cls == "Texture2D" and (FLIPBOOK.search(name) or VFX_PATH.search(rel)):
                    if FLIPBOOK.search(name):
                        item["tab"] = "vfx"
                        item["kind"] = "Flipbook texture"
                items.append(item)
        return items

    def _scan_files(self, sid, root, opts):
        items = []
        for dirpath, dirs, files in os.walk(root):
            dirs[:] = [d for d in dirs if not d.startswith(".")]
            for f in sorted(files):
                rel = os.path.relpath(os.path.join(dirpath, f), root).replace(os.sep, "/")
                tab = _tab_for_file(rel, opts.get("tab"))
                if tab:
                    items.append(_file_item(sid, rel, os.path.getsize(os.path.join(dirpath, f)), tab) | {"exec": opts["exec"]})
        return items

    def _scan_zip(self, sid, path, opts):
        items = []
        with zipfile.ZipFile(path) as z:
            for info in z.infolist():
                if info.is_dir():
                    continue
                tab = _tab_for_file(info.filename, opts.get("tab"))
                if tab:
                    items.append(_file_item(sid, info.filename, info.file_size, tab))
        return items

    def _scan_kits(self, sid, root, opts):
        """Every folder under root holding previews/*.png and a .blend is a kit: each preview is one asset the .blend
        holds (deleted by headless Blender); the kit's textures/ and source/ files are plain files."""
        items = []
        for prevdir in sorted(root.rglob("previews")):
            kit = prevdir.parent
            blends = sorted(kit.glob("*.blend"))
            if not prevdir.is_dir() or not blends:
                continue
            group = kit.relative_to(root).as_posix()
            for prev in sorted(prevdir.glob("*.png")):
                items.append({"id": f"{sid}/{group}/previews/{prev.name}", "tab": "assets", "source": sid,
                              "group": group, "name": prev.stem, "kind": "Blender asset", "size": prev.stat().st_size,
                              "thumb": True, "file": True, "ext": "png", "exec": opts["exec"],
                              "blend": blends[0].relative_to(root).as_posix()})
            for sub in ("textures", "source"):
                for p in sorted((kit / sub).rglob("*")) if (kit / sub).is_dir() else []:
                    rel = p.relative_to(root).as_posix()
                    tab = _tab_for_file(rel, None)
                    if tab and p.is_file():
                        items.append(_file_item(sid, rel, p.stat().st_size, tab) |
                                     {"group": group + "/" + sub, "exec": "files" if opts["exec"] else None})
        return items

    def scan(self):
        t0 = time.time()
        self._dirty = False
        items, labels, roots, seen = [], {}, {}, set()
        self.opts = {}
        for sid, label, kind, root, opts in sources(self.cfg):
            labels[sid], roots[sid] = label, (kind, root)
            self.opts[sid] = (kind, root, opts)
            try:
                if kind == "ue":
                    items += self._scan_ue(sid, root, opts, seen)
                elif kind == "files":
                    items += self._scan_files(sid, root, opts)
                elif kind == "zip":
                    items += self._scan_zip(sid, root, opts)
                elif kind == "kits":
                    items += self._scan_kits(sid, root, opts)
            except OSError as e:
                print(f"scan {sid}: {e}", flush=True)
        # Fab items that are already in the project (same /Game path) are marked, not hidden
        project = {sid for sid, (k, _r, o) in self.opts.items() if o.get("project")} if hasattr(self, "opts") else set()
        in_project = {i["ue"] for i in items if i["source"] in project and "ue" in i}
        for i in items:
            if i["source"] not in project and i.get("ue") in in_project:
                i["inProject"] = True
        gone = [p for p in self.cache if p not in seen]
        for p in gone:
            del self.cache[p]
        if self._dirty or gone:
            self.cache_file.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.cache_file.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.cache))
            tmp.replace(self.cache_file)
        sig = json.dumps([[i["id"], i["size"], i["thumb"], i.get("inProject")] for i in items])
        with self.lock:
            changed = sig != getattr(self, "_sig", None)
            self.items, self.labels, self.roots, self._sig = items, labels, roots, sig
            if changed:
                self.version += 1
            self.scanned = time.time()
        return changed, time.time() - t0

    def watch(self, every=10):
        """Rescan in the background; the page polls /api/lib/version and reloads when it changes."""
        def loop():
            while True:
                time.sleep(every)
                try:
                    self.scan()
                except Exception as e:     # keep watching whatever one scan hit
                    print(f"rescan failed: {e}", flush=True)
        threading.Thread(target=loop, daemon=True).start()

    # ---------- lookups ----------
    def find(self, item_id):
        with self.lock:
            return next((i for i in self.items if i["id"] == item_id), None)

    def path_of(self, item_id):
        """(kind, path or (zip path, member)) for an item id; ids that climb out of their source are refused."""
        sid, _, rel = item_id.partition("/")
        kind, root = self.roots.get(sid, (None, None))
        if not kind or not rel or rel.startswith("/") or ".." in rel.split("/"):
            return None, None
        if kind == "zip":
            return "zip", (root, rel)
        target = root / rel
        return (kind, target) if target.is_file() else (None, None)

    def thumb_bytes(self, item_id):
        """The editor thumbnail stored in a .uasset: (bytes, mime) or None."""
        kind, path = self.path_of(item_id)
        if kind != "ue":
            return None
        hit = self.cache.get(str(path))
        info = hit[2] if hit else uasset.read_package(str(path))
        if not info or not info.get("thumb"):
            return None
        th = info["thumb"]
        return uasset.read_thumb(str(path), th), "image/jpeg" if th[2] == "jpg" else "image/png"

    def read_file(self, item_id):
        kind, path = self.path_of(item_id)
        if kind == "zip":
            with zipfile.ZipFile(path[0]) as z:
                try:
                    return z.read(path[1])
                except KeyError:
                    return None
        if kind in ("files", "kits"):
            return path.read_bytes()
        return None
