# Aseprite MCP

Aseprite MCP lets an AI agent edit pixel art live in a running Aseprite instance by executing confined JavaScript programs.

## Language

### Sprite & editing

**Sprite**: An open pixel-art document in Aseprite with a canvas size, color mode (`rgb`, `indexed`, or `gray`), palette, layer tree, frames, tags, and optional selection. _Avoid_: Document, image, canvas (use canvas only for a single pixel buffer)

**Cel**: One layer's full-canvas pixel buffer on a single 0-based frame; linked cels share one buffer across frames. _Avoid_: Frame image, tile

**Tileset**: A tilemap layer's numbered tile images, all one grid size; tile 0 is always empty. _Avoid_: Atlas, tile sheet

**Tilemap Cel**: A tilemap layer's cel: one tile index (with flip flags) per grid cell instead of pixels; views draw it by expanding its tiles. _Avoid_: Tile layer image, map data

**Mask**: The set of canvas pixels a drawing call may change: a cel's opaque pixels, the artist's selection shape, or a colour or magic-wand pick from `c.mask()`. Pixels outside it keep their value. _Avoid_: Stencil, clip path, lock

**Slice**: A named rectangle on a sprite (Aseprite slice) with an optional 9-patch center, pivot, color and user data; here sprite-level, with one key at frame 0. _Avoid_: Region, hotspot, hitbox (as the general term)

**Sprite Session**: The host-side mirror of open sprites during a program run that tracks local edits, diffs, compare-and-swap commits, conflict merges, and artist changes over a Link. _Avoid_: Draft manager, sync service

**Program Worker**: The worker thread that runs `execute` programs, with Link and Workspace calls passed back to the daemon's main thread; the daemon ends it when a program runs past its time limit and starts a new one. _Avoid_: Sandbox process, executor, VM

**Link**: The authenticated transport between the daemon and the Aseprite extension carrying JSON commands and raw sprite-mode pixel blobs. _Avoid_: Socket, bridge, client

### Rendering & export

**View**: An upscaled PNG preview of one or more flattened frames rendered for inspection. _Avoid_: Preview, screenshot, thumbnail

**Critique Sheet**: A multi-panel view placing color, grayscale values, silhouette, true size (1x), and optional color-blindness panels side by side. _Avoid_: Contact sheet, inspection grid

**Contact Sheet**: A view of several frames in a grid that wraps, one cell per frame, optionally labelled with each frame's number and duration. _Avoid_: Filmstrip, frame grid

**Compare View**: A view of one frame, another picture (a frame, sprite or reference image) and a panel of the pixels that differ, side by side. _Avoid_: Diff image, overlay

**Image Codecs**: Pure binary encoders and decoders converting between full-canvas RGBA pixel buffers and PNG or GIF89a files. _Avoid_: Image utilities, formatters

### Host storage & execution

**Workspace**: The host directories and files the daemon owns or admits: allowed folders, sprites folder, views cache, inbox, saved palettes, saved libraries, pairing token, autosave backups and checkpoints. _Avoid_: Storage service, file system, config dirs

**Inbox**: The workspace folder that `POST /files` uploads go to, under names the daemon picks; programs read them by path and `GET /files/inbox/` serves them. _Avoid_: Uploads dir, drop folder

**Checkpoint**: A named copy of a sprite that `s.checkpoint(name)` saves in the workspace's checkpoints folder, to compare with, restore from or open as a new sprite. _Avoid_: Snapshot, save point (and `commit()`, which only ends an undo step)

**Undo Ledger**: The extension's record of which undo steps of a sprite the agent made, with their labels, so `s.history()` can name them and `s.undo()` can refuse the artist's. _Avoid_: Undo log, history cache

**Change Number**: The extension's number for the state of an open sprite; it is new after every undo step, undo and redo, whoever made it. A commit carries the number it was worked out on, and the extension refuses an old one. _Avoid_: Version, revision, timestamp

**Built-in Palette**: A named palette shipped with the daemon (such as `pico8` or `db32`) that `palette(name)` returns without a saved file; its name cannot be saved over or deleted. _Avoid_: Preset, default palette

**Library**: A named JavaScript helper file saved in the workspace and prepended into programs that declare a top-level `use("name")`. _Avoid_: Module, snippet, plugin
