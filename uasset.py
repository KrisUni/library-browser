"""Read what the library browser needs from an editor-saved .uasset without the editor: the main asset's class and
asset-registry tags (triangles, dimensions, ...) and the thumbnail the editor stored in the package (PNG or JPEG).

Follows FPackageFileSummary::Serialize (Engine/Source/Runtime/CoreUObject/Private/UObject/PackageFileSummary.cpp),
WritePackageData and the thumbnail table in SavePackageUtilities.cpp. Handles packages saved by UE 4.26 to 5.8;
anything else (cooked, compressed, too old) reads as None.

    info = read_package(path)   # {"class": "StaticMesh", "tags": {...}, "thumb": (offset, size, "png"|"jpg") or None}
"""
import struct

TAG = 0x9E2A83C1
PKG_FILTER_EDITOR_ONLY = 0x80000000
# EUnrealEngineObjectUE4Version / EUnrealEngineObjectUE5Version values the summary branches on (ObjectVersion.h)
UE4_WORLD_LEVEL_INFO = 224
UE4_ADDED_CHUNKID = 278
UE4_CHUNKID_ARRAY = 326
UE4_ENGINE_VERSION_OBJECT = 336
UE4_STRING_ASSET_REFERENCES_MAP = 384
UE4_COMPATIBLE_ENGINE_VERSION = 444
UE4_SERIALIZE_TEXT_IN_PACKAGES = 459
UE4_ADDED_SEARCHABLE_NAMES = 510
UE4_LOCALIZATION_ID = 516
UE4_ADDED_PACKAGE_OWNER = 518
UE4_NON_OUTER_PACKAGE_IMPORT = 520
UE4_ASSETREGISTRY_DEPENDENCYFLAGS = 521
UE5_ADD_SOFTOBJECTPATH_LIST = 1008
UE5_METADATA_SERIALIZATION_OFFSET = 1014
UE5_VERSE_CELLS = 1015
UE5_PACKAGE_SAVED_HASH = 1016
UE5_IMPORT_TYPE_HIERARCHIES = 1018

HEAD_BYTES = 1 << 20    # the summary, asset-registry block and thumbnail all sit in the header; read more only if needed


class _R:
    def __init__(self, data):
        self.b, self.p = data, 0

    def i32(self):
        v = struct.unpack_from("<i", self.b, self.p)[0]
        self.p += 4
        return v

    def u32(self):
        v = struct.unpack_from("<I", self.b, self.p)[0]
        self.p += 4
        return v

    def i64(self):
        v = struct.unpack_from("<q", self.b, self.p)[0]
        self.p += 8
        return v

    def skip(self, n):
        self.p += n

    def fstr(self):
        n = self.i32()
        if n == 0:
            return ""
        if n > 0:
            if n > 1 << 24:
                raise ValueError("bad string")
            s = self.b[self.p:self.p + n - 1].decode("latin-1")
            self.p += n
            return s
        n = -n
        if n > 1 << 24:
            raise ValueError("bad string")
        s = self.b[self.p:self.p + 2 * (n - 1)].decode("utf-16-le", "replace")
        self.p += 2 * n
        return s


def _summary(r):
    if r.u32() != TAG:
        return None
    legacy = r.i32()
    if legacy >= 0 or legacy < -9:
        return None
    if legacy != -4:
        r.i32()
    ue4 = r.i32()
    ue5 = r.i32() if legacy <= -8 else 0
    r.i32()                                  # licensee version
    if ue4 == 0 and ue5 == 0:
        return None                          # unversioned (cooked)
    ue = ue5 if ue5 >= 1000 else ue4         # comparisons against UE5 constants only matter when ue5 is set
    if ue5 >= UE5_PACKAGE_SAVED_HASH:
        r.skip(20)
        r.i32()                              # TotalHeaderSize
    if legacy <= -2:
        n = r.i32()
        if legacy <= -6:
            r.skip(20 * n)
        else:                                # guid custom versions with friendly names
            for _ in range(n):
                r.skip(20)
                r.fstr()
    if ue5 < UE5_PACKAGE_SAVED_HASH:
        r.i32()                              # TotalHeaderSize
    r.fstr()                                 # PackageName
    flags = r.u32()
    if flags & PKG_FILTER_EDITOR_ONLY:
        return None
    r.skip(8)                                # names
    if ue5 >= UE5_ADD_SOFTOBJECTPATH_LIST:
        r.skip(8)
    if ue4 >= UE4_LOCALIZATION_ID:
        r.fstr()
    if ue4 >= UE4_SERIALIZE_TEXT_IN_PACKAGES:
        r.skip(8)
    r.skip(16)                               # exports, imports
    if ue5 >= UE5_VERSE_CELLS:
        r.skip(16)
    if ue5 >= UE5_METADATA_SERIALIZATION_OFFSET:
        r.skip(4)
    r.skip(4)                                # DependsOffset
    if ue4 >= UE4_STRING_ASSET_REFERENCES_MAP:
        r.skip(8)
    if ue4 >= UE4_ADDED_SEARCHABLE_NAMES:
        r.skip(4)
    thumb_table = r.i32()
    if ue5 >= UE5_IMPORT_TYPE_HIERARCHIES:
        r.skip(8)
    if ue5 < UE5_PACKAGE_SAVED_HASH:
        r.skip(16)                           # Guid
    if ue4 >= UE4_ADDED_PACKAGE_OWNER:
        r.skip(16)
    if UE4_ADDED_PACKAGE_OWNER <= ue4 < UE4_NON_OUTER_PACKAGE_IMPORT:
        r.skip(16)
    r.skip(8 * r.i32())                      # generations
    def engine_version():
        r.skip(10)
        r.fstr()
    if ue4 >= UE4_ENGINE_VERSION_OBJECT:
        engine_version()
    else:
        r.skip(4)
    if ue4 >= UE4_COMPATIBLE_ENGINE_VERSION:
        engine_version()
    r.skip(4)                                # CompressionFlags
    if r.i32():
        return None                          # package-level compression
    r.skip(4)                                # PackageSource
    for _ in range(r.i32()):
        r.fstr()
    if legacy > -7:
        r.skip(4)
    registry = r.i32()
    return {"ue4": ue4, "ue5": ue5, "thumb_table": thumb_table, "registry": registry}


def _registry(r, s, offset):
    r.p = offset
    if s["ue4"] >= UE4_ASSETREGISTRY_DEPENDENCYFLAGS:
        r.i64()
    assets = []
    for _ in range(min(r.i32(), 64)):
        path, cls = r.fstr(), r.fstr()
        tags = {}
        for _ in range(r.i32()):
            k, v = r.fstr(), r.fstr()
            if len(v) <= 200:                # skip long blobs (import data, bounds dumps)
                tags[k] = v
        assets.append((path, cls.rsplit(".", 1)[-1], tags))
    return assets


def _thumb(r, offset):
    r.p = offset
    best = None
    for _ in range(min(r.i32(), 64)):
        cls, path, at = r.fstr(), r.fstr(), r.i32()
        best = best or (cls, path, at)
    if not best:
        return None
    r.p = best[2]
    w, h = r.i32(), r.i32()
    size = r.i32()
    if w <= 0 or h == 0 or size <= 0:
        return None
    return (r.p, size, "jpg" if h < 0 else "png")


def read_package(path):
    with open(path, "rb") as f:
        data = f.read(HEAD_BYTES)
        try:
            s = _summary(_R(data))
        except (struct.error, ValueError):
            return None
        if not s:
            return None
        need = max(s["registry"], s["thumb_table"]) + 65536
        if need > len(data):
            f.seek(0)
            data = f.read(need)
    r = _R(data)
    out = {"class": None, "tags": {}, "thumb": None}
    try:
        if s["registry"] > 0:
            assets = _registry(r, s, s["registry"])
            stem = path.rsplit("/", 1)[-1].split(".", 1)[0]
            main = next((a for a in assets if a[0] == stem), assets[0] if assets else None)
            if main:
                out["class"], out["tags"] = main[1], main[2]
        if s["thumb_table"] > 0:
            out["thumb"] = _thumb(r, s["thumb_table"])
    except (struct.error, ValueError, IndexError):
        pass
    return out


def read_thumb(path, thumb):
    off, size, _ = thumb
    with open(path, "rb") as f:
        f.seek(off)
        return f.read(size)
