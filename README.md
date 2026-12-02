# Library browser

A small local app that looks through a game project and shows everything it can use in one page:

| Tab | What | Preview |
|---|---|---|
| Animations | .fbx clips in folders or zips, the project's own Unreal sequences (exported to .json.gz) | the clip plays on a capsule figure, with mirror, weapon arc and speed |
| Assets | Unreal StaticMesh/SkeletalMesh, Blender kit assets, loose .fbx/.obj/.glb | editor thumbnail, kit preview, or the mesh in 3D |
| VFX | Niagara, Cascade, flipbook textures, VFX kits | thumbnail, flipbook played frame by frame, VFX meshes in 3D |
| Textures | Unreal textures, loose images, Megascans sets | full size, 3×3 tiling, the whole set on a sphere |
| Materials | Unreal materials and instances | thumbnail, parent |
| Proposals | options shown before a change is made to a scene | images, a before/after slider, the assets an option uses, a choice and a note |

It needs Python 3.14 (for zstd) and nothing to install. The page loads three.js from a CDN. `vipsthumbnail` (libvips)
and `ffmpeg` make the image thumbnails. Unreal files are read straight from disk: the class, the asset-registry tags
(triangles, size, emitters...) and the thumbnail the editor saved in the package. No editor or Blender needs to be
running to browse.

## Run

    python3 -I server.py ~/Projects/MyGame                     # finds the libraries itself (discover.py)
    python3 -I discover.py ~/Projects/MyGame --write           # save that as MyGame/library.toml and edit it
    python3 -I server.py --config ~/Projects/MyGame/library.toml [--port 8765]

Then open `http://127.0.0.1:8765/`. The libraries are rescanned every 10 s (only changed files are re-read), and the
page updates itself.

`library.toml` (see `examples/library.toml`) lists the `[[animations]]` sources and the `[[libraries]]` (kinds
`unreal`, `fab`, `blender-kits`, `files`, `zip`), and says where the cache and the page's files live.

## Picks and shortlists

- **P** picks the selected item, and a picked item takes a note. Animation picks go to `picks.json`, the rest to
  `library_picks.json`.
- A shortlist is `lists/<name>.json`, opened with `?list=<name>`. Animations use
  `{"title", "note", "clips": [{"path", "note"}]}`. The other tabs add `"tab"` and use
  `"items": [{"path": "<item id>", "note"}]`. Item ids come from `/api/lib`.
- In the library tabs: arrow keys move, **/** searches, Ctrl/Shift-click selects several items.

## Move and delete

Select items and press Move or Delete in the right panel. That only queues the action (`actions.json`, shown under
**Actions**). Who carries it out depends on the file:

- **Loose files:** the server does it when you press Apply. It first searches every `reference_files` match
  (compressed .blend files included) for the file's name and refuses if one uses it. Delete goes to the desktop Trash,
  and move stays inside the same library.
- **Unreal project assets:** `executors/unreal_actions.py`, run inside the open editor. It does nothing during PIE.
  Delete happens only when the asset registry shows no referencers. Move goes through `rename_asset`, then the
  redirectors are fixed up. Run it once without `apply` for a dry run.
- **Blender kit assets:** `executors/blender_run.py --config ... [--apply]`. It runs headless Blender, one kit at a
  time, in a memory-capped scope, and backs the kit up first. Without `--apply` it is a dry run.
- **Fab downloads and zips:** read-only, so the action is refused.

## Proposals

Before changing how something looks, an agent (or you) writes the options with `proposals.py`:

    python3 -I proposals.py --config library.toml new bridge-look --title "Bridge look" \
        --question "Which deck reads better from the gate?" --before now.png \
        --option "a|Rope and plank|lighter, sways|a_wide.png,a_eye.png|<item id>,<item id>" \
        --option "b|Stone arch|heavier, matches the gate|b_wide.png"
    python3 -I proposals.py --config library.toml show bridge-look      # the decision
    python3 -I proposals.py --config library.toml applied bridge-look   # mark it done

The Proposals tab shows the question, the scene as it is now, and each option with a before/after slider and the
library items it would use. The choice and note are written back into `proposals/<name>/proposal.json`.

## Files

| File | Role |
|---|---|
| `server.py` | HTTP server and API (listed in its docstring) |
| `config.py` | reads `library.toml` |
| `discover.py` | finds a project's libraries, writes a starter config |
| `library.py`, `uasset.py` | library index; Unreal package reader (summary, asset registry, thumbnail) |
| `anims.py` | Animations tab index |
| `actions.py`, `executors/` | move/delete queue and the Unreal and Blender executors |
| `proposals.py` | proposals on disk and the CLI |
| `web/` | the page: `index.html`, `viewer.js` (Animations), `library.js` (library tabs, actions), `proposals.js`, `FBXLoader.js` (three.js r160 loader, MIT, one patch) |
