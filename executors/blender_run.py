"""Carry out the pending "blender" actions (delete a kit asset) from a project's actions.json with headless Blender.

    python3 -I executors/blender_run.py --config <project>/library.toml            # dry run: what each kit holds
    python3 -I executors/blender_run.py --config <project>/library.toml --apply    # backup, delete, save

One kit .blend at a time, never in parallel, each run in its own memory-capped systemd scope so a runaway job can't take
down a live Blender. Before a kit is saved it is copied to [actions] backups as <kit>_pre_libdelete_<date>.blend (the
three newest per kit are kept). The asset's preview PNG goes to the Trash after the save.
"""
import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.dont_write_bytecode = True
import actions  # noqa: E402
import library  # noqa: E402
from config import Config  # noqa: E402

INNER = Path(__file__).with_name("blender_actions.py")


def backup(cfg, blend):
    if not cfg.backups:
        raise SystemExit("set [actions] backups in library.toml before deleting kit assets")
    cfg.backups.mkdir(parents=True, exist_ok=True)
    dst = cfg.backups / f"{blend.stem}_pre_libdelete_{time.strftime('%Y-%m-%d')}.blend"
    i = 1
    while dst.exists():
        i += 1
        dst = cfg.backups / f"{blend.stem}_pre_libdelete_{time.strftime('%Y-%m-%d')}_{i}.blend"
    dst.write_bytes(blend.read_bytes())
    old = sorted(cfg.backups.glob(f"{blend.stem}_pre_*.blend"), key=lambda p: p.stat().st_mtime)[:-3]
    for p in old:
        p.unlink()
    return dst


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", required=True)
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()
    cfg = Config(args.config)
    lib = library.Library(cfg)
    lib.scan()
    jobs = {}
    for a in actions.load(cfg):
        if a["status"] != "pending" or a["exec"] != "blender" or a["op"] != "delete":
            continue
        item = lib.find(a["id"])
        if not item:
            actions.update(cfg, a["n"], status="failed", result="not in the library any more")
            continue
        root = lib.roots[item["source"]][1]
        jobs.setdefault(root / item["blend"], []).append((a, item, root))
    if not jobs:
        print("No pending Blender actions.")
        return
    for blend, todo in jobs.items():
        names = [item["name"] for _, item, _ in todo]
        print(f"{blend.name}: {', '.join(names)}")
        if args.apply:
            print("  backup:", backup(cfg, blend))
        cmd = ["systemd-run", "--user", "--scope", "-q", "-p", "MemoryMax=8G", "-p", "MemorySwapMax=0",
               "timeout", "600", cfg.blender, "-b", str(blend), "--factory-startup", "-P", str(INNER), "--",
               json.dumps({"names": names, "apply": args.apply})]
        r = subprocess.run(cmd, capture_output=True, text=True)
        result = next((json.loads(line[10:]) for line in r.stdout.splitlines() if line.startswith("LIBRESULT ")), None)
        if result is None:
            print("  Blender failed:", (r.stderr or r.stdout)[-800:])
            if args.apply:
                for a, _, _ in todo:
                    actions.update(cfg, a["n"], status="failed", result="Blender run failed, kit unchanged")
            continue
        for a, item, root in todo:
            found = result["found"].get(item["name"], [])
            print(f"  {item['name']}: {', '.join(found) or 'no asset with that name'}")
            if not args.apply:
                continue
            if not found:
                actions.update(cfg, a["n"], status="failed", result="no asset with that name in " + blend.name)
                continue
            prev = root / item["id"].split("/", 1)[1]
            subprocess.run(["gio", "trash", str(prev)], capture_output=True)
            actions.update(cfg, a["n"], status="done", result=f"removed {', '.join(found)} from {blend.name}",
                           at=time.strftime("%Y-%m-%d %H:%M"))
        time.sleep(1)   # one Blender at a time


if __name__ == "__main__":
    main()
