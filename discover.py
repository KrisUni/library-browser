"""Find a project's libraries by walking its folder, and write a starter library.toml.

    python3 -I server.py ~/Projects/MyGame            # no library.toml there: discovers, serves, keeps nothing
    python3 -I discover.py ~/Projects/MyGame          # prints the config it would use
    python3 -I discover.py ~/Projects/MyGame --write  # saves it as ~/Projects/MyGame/library.toml to edit

What it looks for:
  *.uproject             its Content/ as the Unreal project (and Saved/AnimViewerExport for the Animations tab)
  previews/ + a .blend   Blender kits (one asset per preview PNG)
  .fbx with animation    Animations tab sources, per top-level folder; zips holding .fbx files too
  images / meshes        texture and mesh libraries, per top-level folder; zips holding them too
  the Fab download folder, when it exists
Skipped: hidden folders, Unreal build folders (Intermediate, Saved, DerivedDataCache, Binaries), backups and archives.
"""
import argparse
import os
import re
import sys
import zipfile
from pathlib import Path

sys.dont_write_bytecode = True
SKIP = re.compile(r"^(\.|Intermediate$|Saved$|DerivedDataCache$|Binaries$|Build$|node_modules$|__pycache__$|"
                  r"backups?$|Backup_|_archive$|archive$)", re.I)
IMAGES = (".png", ".jpg", ".jpeg", ".tga", ".exr", ".tif", ".tiff", ".webp")
MESHES = (".obj", ".glb", ".gltf")
FAB = Path.home() / ".local/share/com.epicgames.eglv2/FabLibrary"


def fbx_has_animation(path):
    """Binary and ASCII FBX both name their animation curves; a mesh-only file has none."""
    try:
        with open(path, "rb") as f:
            data = f.read(8 << 20)
        return b"AnimationCurveNode" in data and b"AnimationCurve" in data.replace(b"AnimationCurveNode", b"")
    except OSError:
        return False


def discover(root):
    root = Path(root).expanduser().resolve()
    anims, libs, claimed = [], [], set()
    for up in sorted(root.rglob("*.uproject")):
        if any(SKIP.match(p) for p in up.relative_to(root).parts[:-1]):
            continue
        proj = up.parent
        claimed.add(proj)
        if (proj / "Content").is_dir():
            libs.append({"id": "project" if not any(l.get("project") for l in libs) else proj.name.lower(),
                         "label": f"Unreal: {proj.name}", "kind": "unreal", "path": proj / "Content", "project": True})
        if (proj / "Saved/AnimViewerExport").is_dir():
            anims.append({"id": "unreal", "label": f"In {proj.name}", "path": proj / "Saved/AnimViewerExport"})
    kits = set()
    for prev in root.rglob("previews"):
        if prev.is_dir() and list(prev.parent.glob("*.blend")) and not any(SKIP.match(p) for p in prev.relative_to(root).parts):
            kits.add(prev.parent)
    # the folder holding all kits: their deepest common parent
    if kits:
        common = Path(os.path.commonpath([str(k) for k in kits]))
        if common in kits:
            common = common.parent
        libs.append({"id": "kits", "label": "Blender kits", "kind": "blender-kits", "path": common})
        claimed |= {common}
    files_by_top, anim_by_top = {}, {}
    for dirpath, dirs, files in os.walk(root):
        d = Path(dirpath)
        dirs[:] = [x for x in dirs if not SKIP.match(x) and d / x not in claimed]
        rel = d.relative_to(root)
        top = root / rel.parts[0] if rel.parts else root
        for f in files:
            low = f.lower()
            if low.endswith(".fbx"):
                bucket = anim_by_top if fbx_has_animation(d / f) else files_by_top
                bucket[top] = bucket.get(top, 0) + 1
            elif low.endswith(IMAGES + MESHES):
                files_by_top[top] = files_by_top.get(top, 0) + 1
            elif low.endswith(".zip") and d == root:
                try:
                    names = [n.lower() for n in zipfile.ZipFile(d / f).namelist()]
                except (zipfile.BadZipFile, OSError):
                    continue
                if any(n.endswith(".fbx") for n in names):
                    anims.append({"id": re.sub(r"[^a-z0-9]+", "-", Path(f).stem.lower()).strip("-"), "label": Path(f).stem, "path": d / f})
                elif any(n.endswith(IMAGES + MESHES) for n in names):
                    libs.append({"label": Path(f).stem, "kind": "zip", "path": d / f})
    for top, n in sorted(anim_by_top.items()):
        if n:
            anims.append({"id": re.sub(r"[^a-z0-9]+", "-", top.name.lower()).strip("-") or "anims", "label": top.name, "path": top})
    for top, n in sorted(files_by_top.items()):
        if n:
            libs.append({"label": top.name, "kind": "files", "path": top})
    if FAB.is_dir():
        libs.append({"kind": "fab", "path": FAB})
    return {"name": root.name, "animations": anims, "libraries": libs}


def to_toml(d, base):
    def q(v):
        if isinstance(v, bool):
            return "true" if v else "false"
        if isinstance(v, Path):
            home = str(Path.home())
            if v == base or base in v.parents:
                v = os.path.relpath(v, base)
            elif str(v).startswith(home):
                v = "~" + str(v)[len(home):]
        return '"' + str(v).replace("\\", "\\\\").replace('"', '\\"') + '"'

    out = [f"name = {q(d['name'])}", "# the page's lists, picks, actions and proposals, and the browser's cache",
           'data = ".library"', 'cache = ".library/cache"', 'clipdata = ".library/clips"', "",
           "[actions]", "# files searched for a texture's name before it is moved or deleted", 'reference_files = ["**/*.blend"]',
           'backups = ".library/backups"', ""]
    for key in ("animations", "libraries"):
        for e in d[key]:
            out.append(f"[[{key}]]")
            out += [f"{k} = {q(v)}" for k, v in e.items()]
            out.append("")
    return "\n".join(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("folder")
    ap.add_argument("--write", action="store_true")
    args = ap.parse_args()
    root = Path(args.folder).expanduser().resolve()
    text = to_toml(discover(root), root)
    if args.write:
        target = root / "library.toml"
        if target.exists():
            raise SystemExit(f"{target} exists; not overwriting")
        target.write_text(text)
        print("wrote", target)
    else:
        print(text)


if __name__ == "__main__":
    main()
