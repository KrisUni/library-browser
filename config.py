"""A project's library.toml: where its animations and libraries are, where the browser keeps its cache, and the files
the page writes (lists/, picks.json, library_picks.json, actions.json, proposals/), which live next to the config.

Paths are relative to the config file; "~" and globs ("Pack-*/Content", "**/*.blend") work. See examples/library.toml.
"""
import glob
import os
import tomllib
from pathlib import Path


class Config:
    def __init__(self, path, data=None, base=None):
        """From a library.toml, or from already-parsed data (discover.py) whose paths are relative to base."""
        self.path = Path(path).resolve() if path else None
        self.base = Path(base) if base else self.path.parent if self.path else Path.cwd()
        self.raw = data if data is not None else tomllib.loads(self.path.read_text())
        r = self.raw
        self.name = r.get("name", self.base.name)
        self.data = self.resolve(r.get("data", "."))
        self.cache = self.resolve(r.get("cache", ".library-cache"))
        self.clipdata = self.resolve(r.get("clipdata", ".library-cache/clips"))
        self.animations = r.get("animations", [])
        self.libraries = r.get("libraries", [])
        actions = r.get("actions", {})
        self.reference_files = actions.get("reference_files", [])     # globs scanned before a loose file moves
        self.backups = self.resolve(actions["backups"]) if "backups" in actions else None
        self.blender = os.path.expanduser(r.get("tools", {}).get("blender", "blender"))

    def resolve(self, p):
        p = os.path.expanduser(str(p))
        return Path(os.path.normpath(p if os.path.isabs(p) else self.base / p))

    def expand(self, p):
        """Every existing path a (possibly globbed) config path names, sorted."""
        full = str(self.resolve(p))
        if any(c in full for c in "*?["):
            return [Path(x) for x in sorted(glob.glob(full, recursive=True))]
        return [Path(full)] if os.path.exists(full) else []

    def file(self, name):
        return self.data / name
