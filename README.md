# Hoard

Point it at a game project and it finds every animation, asset, VFX, texture and material (Unreal, Blender, Fab, loose files) and shows them in one local page, no editor needed.
It also queues moves and deletes safely, and shows "proposals" so you can pick between options before an AI agent or script changes a scene.

```bash
python3 -I server.py ~/Projects/MyGame        # Python 3.14; finds the libraries itself
# open http://127.0.0.1:8765   (python3 -I discover.py ~/Projects/MyGame --write saves an editable library.toml)
```

![Animations](docs/animations.jpg)
![Assets](docs/assets.jpg)
![VFX](docs/vfx.jpg)
![Textures](docs/textures.jpg)
![Proposals](docs/proposals.jpg)
