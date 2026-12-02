"""Carry out the pending "unreal" actions from a project's actions.json inside the open Unreal Editor.

Run it in the editor (unreal-mcpython util.execute_python, or the editor's Python console):

    import runpy
    m = runpy.run_path("/home/kushim/Projects/library-browser/executors/unreal_actions.py")
    print(m["run"]("<data folder>/actions.json"))              # dry run: says what would happen
    print(m["run"]("<data folder>/actions.json", apply=True))  # does it

Rules: nothing runs while Play-In-Editor is on (asset edits during PIE have crashed the editor). Delete only when the
asset registry has no referencers (deleting a referenced asset froze the editor for 12 minutes once), otherwise the
action is refused with the referencers named. Move uses EditorAssetLibrary.rename_asset, which updates references and
leaves redirectors, then fixes the redirectors up so none are left. Files are never moved on disk.
"""
import json
import os
import time

import unreal


def _load(path):
    with open(path) as f:
        return json.load(f)


def _write(path, n, fields):
    actions = _load(path)              # re-read: the page may have queued more meanwhile
    for a in actions:
        if a["n"] == n:
            a.update(fields)
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(actions, f, indent=1)
    os.replace(tmp, path)


def _in_pie():
    try:
        return unreal.get_editor_subsystem(unreal.LevelEditorSubsystem).is_in_play_in_editor()
    except Exception:
        return False


def _dest_folder(dest):
    dest = dest.strip().strip("/")
    if dest.startswith("Game/") or dest == "Game":
        return "/" + dest
    return "/Game/" + dest


def _fix_redirectors(folder):
    reg = unreal.AssetRegistryHelpers.get_asset_registry()
    flt = unreal.ARFilter(package_paths=[folder], class_paths=[unreal.TopLevelAssetPath("/Script/CoreUObject", "ObjectRedirector")])
    reds = [a.get_asset() for a in reg.get_assets(flt)]
    reds = [r for r in reds if r]
    if reds:
        unreal.AssetToolsHelpers.get_asset_tools().fixup_referencers(reds)
    return len(reds)


def run(actions_path, apply=False):
    if _in_pie():
        return "Play-In-Editor is running: stop it, then run again. Nothing was changed."
    eal = unreal.EditorAssetLibrary
    lines = []
    for a in [x for x in _load(actions_path) if x["status"] == "pending" and x["exec"] == "unreal"]:
        pkg = a["ue"].split(".")[0]
        name = pkg.rsplit("/", 1)[-1]
        if not eal.does_asset_exist(pkg):
            _write(actions_path, a["n"], {"status": "failed", "result": "asset no longer exists"})
            lines.append(f"#{a['n']} {pkg}: missing")
            continue
        refs = [str(r) for r in (eal.find_package_referencers_for_asset(pkg, False) or []) if str(r) != pkg]
        if a["op"] == "delete":
            if refs:
                why = "still used by " + ", ".join(refs[:4]) + (f" and {len(refs) - 4} more" if len(refs) > 4 else "")
                _write(actions_path, a["n"], {"status": "refused", "result": why})
                lines.append(f"#{a['n']} delete {pkg}: refused, {why}")
                continue
            if not apply:
                lines.append(f"#{a['n']} delete {pkg}: unreferenced, would delete")
                continue
            ok = eal.delete_asset(pkg)
            _write(actions_path, a["n"], {"status": "done" if ok else "failed",
                                          "result": "deleted in the editor" if ok else "delete_asset returned False",
                                          "at": time.strftime("%Y-%m-%d %H:%M")})
            lines.append(f"#{a['n']} delete {pkg}: {'done' if ok else 'FAILED'}")
        elif a["op"] == "move":
            folder = _dest_folder(a["dest"])
            new = f"{folder}/{name}"
            if eal.does_asset_exist(new):
                _write(actions_path, a["n"], {"status": "failed", "result": f"{new} already exists"})
                lines.append(f"#{a['n']} move {pkg}: {new} exists")
                continue
            if not apply:
                lines.append(f"#{a['n']} move {pkg} -> {new} ({len(refs)} referencers get updated)")
                continue
            ok = eal.rename_asset(pkg, new)
            fixed = _fix_redirectors(pkg.rsplit("/", 1)[0]) if ok else 0
            if ok:
                eal.save_directory(folder, only_if_is_dirty=True, recursive=False)
                for r in refs:
                    eal.save_asset(r, only_if_is_dirty=True)
            _write(actions_path, a["n"], {"status": "done" if ok else "failed",
                                          "result": f"moved to {new}" + (f", {fixed} redirectors fixed" if fixed else "") if ok else "rename_asset returned False",
                                          "at": time.strftime("%Y-%m-%d %H:%M")})
            lines.append(f"#{a['n']} move {pkg} -> {new}: {'done' if ok else 'FAILED'}")
    return "\n".join(lines) or "No pending Unreal actions."
