"""Runs inside headless Blender for blender_run.py: finds the marked assets with the given names in this .blend and,
with apply, removes them, purges what only they used, and saves in place (relative paths unchanged). Prints one line
"LIBRESULT {json}" with what it found."""
import json
import sys

import bpy

args = json.loads(sys.argv[sys.argv.index("--") + 1])
COLLECTIONS = ("objects", "collections", "materials", "node_groups", "meshes", "worlds")

found = {}
for name in args["names"]:
    hits = []
    for coll in COLLECTIONS:
        for idb in getattr(bpy.data, coll):
            if idb.name == name and idb.asset_data is not None and not idb.library:
                hits.append((coll, idb))
    found[name] = [f"{coll[:-1]} {idb.name}" for coll, idb in hits]
    if args["apply"]:
        for coll, idb in hits:
            getattr(bpy.data, coll).remove(idb)

if args["apply"] and any(found.values()):
    bpy.data.orphans_purge(do_local_ids=True, do_linked_ids=False, do_recursive=True)
    bpy.ops.wm.save_mainfile()

print("LIBRESULT " + json.dumps({"found": found}))
