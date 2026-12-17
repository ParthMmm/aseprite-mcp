# Changelog

## Unreleased

- Masked drawing. Every Cel drawing method (`map`, `px`, `line`, `rect`, `ellipse`, `fill`, `dither`, `copy`, `recolor`, `shift`, `outline`, `clear`) takes a `mask` option and changes only the pixels inside it: `"alpha"` (this cel's opaque pixels, Aseprite's lock alpha), `"selection"` (the artist's real lasso or magic-wand shape), a `Cel` or `{ layer, frame? }` (that cel's opaque pixels, so a multiply shading layer stays inside the body), or a `Mask`. `px`, `line`, `fill` and `clear` take a new options object as their last argument; `clear({ mask })` also works. Pixels outside the mask keep their value and do not count as changed. Shading, texture and highlight passes no longer spill past the silhouette, and need no per-pixel loop.
- `c.mask({ color, tolerance, at, contiguous, alpha, invert })` returns a `Mask` `{ mask, count, bounds }`: pixels by colour (OKLab distance; 0 is exact), a magic wand from `at` (contiguous by default), or the opaque pixels.
- `rect: "selection"` on `clear`, `dither`, `recolor`, `outline` and `rect` with `fill` now keeps to the selection's exact shape, not only its bounding rect, with extension `0.5.0`.
- Palette discipline. `c.outline({ palette })` snaps each color the selective outline derives to the nearest palette color (OKLab), so a recolor or a palette lock no longer misses about 20 invented outline shades. Without `palette` the outline is unchanged.
- `s.colors({ layer, frame })` lists the colors in use with their pixel counts, most first, over the composite of the visible layers (or one layer) and all frames (or one).
- New `color` global for color math in programs: `color.oklch(c)`, `color.hex(L, C, h, alpha)`, `color.mix(a, b, t)` (OKLab), `color.shift(c, { l, c, h })`, `color.nearest(c, colors)` and `color.distance(a, b)` (OKLab distance).
- Built-in palettes: `palette("pico8")`, `"db16"`, `"db32"`, `"endesga-32"`, `"sweetie-16"`, `"aap-64"` and `"gameboy"` return their exact colors, so agents do not have to remember hex values. Names ignore case, `-`, `_` and spaces, and the Lospec name works too. Built-in names are reserved: saving under one or deleting one throws. A palette saved earlier under a built-in name now loads as the built-in; `palettes()` still lists it and `palette(name, null)` deletes it. The data is in `src/palettes.ts` with each palette's Lospec source and author; nothing is fetched at run time.
- `palettes()` lists saved and built-in palettes as `{ name, colors, builtin }`. `palette(name, null)` deletes a saved palette. Saving under an existing name still replaces it.
- `ramp(base, keys, { range: [dark, light], chroma: "arc" })`. `range` sets the OKLCH lightness of the darkest and lightest shade instead of a fixed `0.45 x` the base's lightness and near white, so a short ramp of a light skin tone no longer ends near black. `chroma: "arc"` lowers chroma towards both ends (more at the light end); `"flat"` stays the default. `help("maps")` says where the base lands (index `floor(n / 2)`).
- `DESCRIPTION` wording is tighter to make room; no rule changed.

- Options objects are strict: an unknown key throws instead of being ignored. `s.view({ tiled: 3 })` fails with `view: unknown option 'tiled'. Valid options: ...`, and a near miss adds `Did you mean 'critique'?`. This covers `sprite()`, `ramp()`, `Image.read()`, every Sprite method that takes options and every Cel method that takes options. A program that passed an ignored key now fails; remove the key.
- `outline()` no longer warns that it dropped pixels when the art ends one row from the canvas edge. It counted its own new pixels on the edge row as art that needed an outline outside the canvas. Art that touches the edge still warns, now with the right count.
- `view()` contact sheet: `frame` takes `"all"`, a tag name or an inclusive `[from, to]`, and draws those frames in a grid that wraps instead of one row. Without `scale`, each cell is up to 256 px and the image stays within about 1,500 px, never below 1x, so an 8-frame 32x32 animation draws at 8x instead of 1x. `columns` sets the column count; `labels: true` writes each frame's number and duration in ms above its cell. Errors name the sprite's tags and frame range.
- `view({ compare })` draws this frame, another frame (`{ frame: n }`), another sprite (`{ sprite: id, frame? }` or a `Sprite`) or a reference `Image`, and a panel of the pixels that differ. The result adds `changed`. A reference scaled up by a whole factor is shrunk first; other sizes fail with both sizes in the message.
- `view()` checks `scale` and `columns`: each must be a whole number of 1 or more.
- New sprite methods that let a program check its work as text. `s.tags()` and `s.durations()` return the tags and the frame durations, including edits staged earlier in the same program; `help("animation")` used to say "Check s.tags", which did not exist. `s.motion({ tag, layer, rect })` returns per-frame `bbox`, `center`, `area`, `changed` and `sameAs`, and `notes` on identical frames, constant spacing (no easing), area swings, one-frame flicker, equal durations and loop pops. `s.diff({ frame, to, layer })` counts the pixels that differ between two frames and returns the rects of the changed regions. `s.read({ frame, rect, palette })` reads the composite of the visible layers in the `map` format, as `view()` draws it.
- `copy()` rotates by any angle and scales by any factor. `rotate` takes degrees (clockwise), `scale` takes a number such as `1.5` or `[sx, sy]` such as `[1.2, 0.8]`, and `pivot: [x, y]` names a source pixel that lands on `(x, y)`, so a part turns about a joint. Other angles and fractional scales use RotSprite (`method: "rotsprite"`, the default: Scale2x three times to 8x, turn, sample back) or `method: "nearest"`; both add no new colours. 90, 180 and 270 with a whole-number scale give the same pixels as before. RotSprite takes up to 256x256 pixels of art; a 64x64 part takes 1-7 ms. `rotate: 45` used to throw.
- Seamless tiles. `view({ tile: 3 })` (or `true`, or `[nx, ny]`) draws the frame or `rect` repeated in one image, with `scale`, `grid`, `background`, `onion`, `critique` and contact sheets; `compare` and `rulers` refuse it. `c.shift(dx, dy, { wrap: true })` brings pixels that leave one edge of the canvas or `rect` back on the other instead of dropping them. Two opt-in `info` lint checks: `seam` reports a tile whose wrap (last column to first, last row to first) has a mean OKLab difference over 1.5x that of the strongest boundary between neighbouring columns or rows inside, and names the edges (a grout line along one edge is not a seam); `edges` takes `tiles: [[x, y, w, h], ...]` and reports variant tiles whose border rows or columns differ from the first tile's. `help("maps")` has a seamless tile recipe.

- Aseprite extension `0.5.0`. `s.duplicate({ name, activate })` makes a full copy of a sprite in Aseprite with Aseprite's own `Sprite(sprite)`: layers and groups, frames and durations, tags, slices, palette, color mode, blend modes, opacity and cel properties. Pending edits of the source commit first. It returns a handle usable in the same program.
- `s.close({ discard })` closes a sprite in Aseprite without a prompt and never commits or saves. It refuses a sprite with unsaved changes or uncommitted edits unless this daemon made it (`sprite({ new })` or `duplicate()`) or you pass `{ discard: true }`. The handle throws after it closes.
- `sprite({ new, name, activate })`: `name` sets the new sprite's tab title instead of "Sprite", and `activate: false` leaves the artist's active sprite as it was. `activate` defaults to `true`, as before.
- `s.selection({ mask: true })` returns `{ rect, rows }`, the exact shape of a lasso or magic-wand selection as `"#"` and `"."` rows. The extension sends the shape with the snapshot only when the selection is not a plain rectangle. `s.selection()` and `rect: "selection"` still use the bounding rect.
- These need extension `0.5.0`; older extensions get an error that names the version. The wire protocol is unchanged.
- Extension `0.5.0` fix: a commit or `setPalette` on a sprite that is not the active tab recorded its undo step on the active sprite and marked it modified. Both now act on their own sprite and give the artist's active sprite back.

## 0.3.1 - 2026-12-17

- psychoscript `0.16.0` to `0.20.0`. A syntax error's `error.message` now names the unexpected token (`Unexpected token ';'`) and ends with the source there: the line before and the error's line, numbered, with a `^` under the column. For a syntax error in a saved library, the excerpt numbers the library's own lines and leaves out lines from another library or the program.
- Programs get the other standard typed arrays (`Int8Array`, `Uint8ClampedArray`, `Int16Array`, `Uint16Array`, `Int32Array`, `Uint32Array`, `Float32Array`, `Float64Array` and the BigInt ones) next to `Uint8Array`, from psychoscript `0.19.0`.
- The daemon warms up the psychoscript VM once before its first program. psychoscript `0.18.0` and later no longer do this on their own; without it, a long-running Bun daemon can run later programs up to about 4x slower.

## 0.3.0 - 2026-12-17

- New `feedback` tool next to `execute`: `{ kind: "bug" | "friction" | "missing" | "praise", text, input? }`. The daemon passes the report to `agent-feedback submit --json -` (10-second timeout) and, when that command is missing or fails, appends it to `~/.local/state/agent-feedback/spool.jsonl`. It always returns a short status and never fails the call.
- psychoscript `0.3.0` to `0.16.0`. A failed program's `error.message` now reads as Node prints an uncaught error: the error name, the message, and a stack such as `at paint (<library 'style'>:8:10)`. Stack lines name the saved library or the program line, not the line in the code the daemon joins.
- `view()` preview aids: `grid` (pixel grid with a major line every 8 or N pixels, scale 4 and up), `rulers` (margins labelled in sprite coordinates, following `rect`) and `onion` (earlier and later frames as red and blue ghosts). See `help("view")`.
- `layer(name, { blend })` sets a layer's blend mode (`"multiply"`, `"screen"` and Aseprite's other 17 modes). Views and exports draw blend modes as Aseprite does; before, they drew every layer as normal. Needs extension `0.4.0`.
- A commit no longer drops a cel's opacity, z-index and user data. Drawing on a linked cel draws on every frame linked to it, as Aseprite's pencil does, and the program sees the change in those frames at once; clearing a linked cel clears every linked frame.
- New `help("layers")` topic.
- `src/blend.ts` ports Aseprite's blend functions and is under the MIT license; see the notice in that file.
- Group layers: `s.layer("body", { group: true })`, layers inside groups by path or `{ parent }`, and moving layers into and out of groups with `{ parent }` and `{ below }`. In `s.layer()` a name without `/` is a top-level layer, as before; `s.cel()` and `s.cels()` also find a layer inside a group by its bare name, and fail with every matching path when several match. `view()` and `export()` blend each layer inside a group straight onto the layers below the group, as Aseprite does, and skip hidden groups. `{ below }` or `{ parent }` that leaves an existing layer where it is stages nothing.
- `s.frame(i, { insert, remove, moveTo, duration })` inserts, removes and moves frames in the middle of an animation; cels and tags move the way Aseprite moves them. `setFrames()` now updates `s.tags` the same way.
- Staged layer and frame changes commit in the order the program made them. Aseprite extension `0.4.0` adds the `layer.move`, `frames.insert` and `frames.remove` commit ops and group creation; the daemon asks for it only when a program uses them. With extension `0.4.0`, a commit that removes frames first checks that the artist has not drawn on them since the snapshot, and counts any such pixels in `lost`. A frame moved with `moveTo` loses its cel links. A failed program's `discarded` entry counts staged layer and frame changes in `changes`.
- Sprite palette and color mode: `s.palette()`, `s.setPalette(colors, { remap })` (replace or reorder, keeping indexed art unchanged with `remap`), `s.setPalette({ from: "art", max })` and `s.setColorMode(mode, { dither })`, plus `s.quantize(colors)`, which snaps art to a palette by OKLab distance and reports off-palette colors. Without `remap`, `setPalette` refuses an indexed palette shorter than the highest index in use; `quantize` keeps each pixel's alpha and snaps gray sprites to gray. New `help("palette")`. Requires Aseprite extension `0.4.0`.
- `s.slice(name, opts)` and `s.slices()` create, change, rename, remove and list Aseprite slices, with 9-patch `center`, `pivot`, `color` and `data`. `s.export(name, { json: "aseprite" })` writes Aseprite's own JSON-array sheet data (`frameTags`, `layers`, `slices`) for game-engine importers. Both need Aseprite extension `0.4.0`, which reports slices and tag colors in snapshots.
- Tags report and accept the `pingpong_reverse` direction (setting it needs extension `0.4.0`); extension `0.3.0` reported it as `pingpong`.
- `s.lint()` checks cels for lone (stray) pixels, semi-transparent pixels, colours outside a given palette, one-pixel colours and too many colours, and animations for equal frame durations and untagged frames. It returns at most 50 issues, warnings first, with a total and per-check counts. See `help("lint")`.
- `c.dither(rect, colorA, colorB, opts)` fills a rect with an ordered-dither mix of two colours, at a flat ratio or as a horizontal or vertical gradient, with Bayer 2x2, 4x4, 8x8 or checker patterns aligned to the canvas.
- `copy()` takes `rotate` (90, 180 or 270, clockwise) and `scale` (whole number, nearest neighbour) next to `flip`, applied in the order flip, rotate, scale.
- The extension link accepts Aseprite's own `ws://` loopback `Origin` header, which Aseprite 1.3.18 on Linux sends. It still rejects browser origins and `ws://` origins on other hosts.

## 0.2.0

- TypeScript source execution on Node.js 24+ (and Bun support) with no server build step, plus strict `tsc` and Ultracite (`oxlint` + `oxfmt`) checks.
- Programs run directly on `psychoscript` 0.3.0 (dropping `@opencode/codemode` and `effect`). Programs can use ES classes, pass cel and image handles directly to `copy()`, and cancel when the caller aborts.
- Export sprite sheets (PNG + JSON) and animated GIFs with `s.export()`, and load PNG reference images with `image()` (`read()`, `colors()`, `downscale()`).
- Save reusable helper libraries with `lib()` and load them with top-level `use("name")`.
- Added `s.resize()` (requires extension `0.2.0+`), `c.bounds()`, `view({ background })`, and out-of-canvas clipping `warnings`.
- Faster views, critique sheets, PNG/GIF encoding and decoding, selective outlines, and Aseprite extension `0.3.0` (`save`, `undo`, and `redo` target sprites directly without an extra `sprites` round-trip).
- `serve --tailscale` serves the daemon to your tailnet through `tailscale serve`, open to the machine's owner, and falls back to the macOS Tailscale app CLI when `tailscale` is not on `PATH`. Set `ASEPRITE_MCP_TAILNET_USERS` to allow other users.
- `serve --remote` binds HTTP on `0.0.0.0` (or `ASEPRITE_MCP_HTTP_HOST`) with a separate bearer token (`token --remote`, `ASEPRITE_MCP_REMOTE_TOKEN`) for LAN, WireGuard, or reverse-proxy setups, printing detected Tailscale and LAN URLs. Remote and tailnet callers get view images inline and cannot stop the daemon.
- The extension WebSocket link caps pre-auth frames at 64 KiB, rejects browser `Origin` headers, and probes liveness with WebSocket Ping/Pong after command timeouts.
- Deepened core module boundaries (`Sprite Session` in `src/session.ts`, `Image Codecs` in `src/codecs.ts`, `Workspace` in `src/files.ts`), added `GLOSSARY.md`, and documented Linux systemd user-service startup in `README.md`.

## 0.1.0

First release.

- One `execute` tool: the agent draws by writing a JavaScript program per step.
- Each program commits as one undo step in Aseprite.
- Native pixel methods: `map`, `rect`, `ellipse`, `fill`, `line`, `outline`, `shift`, `copy`, `recolor`.
- OKLCH color ramps and saved named palettes.
- Layers, frames, tags and animation from a program.
- `view()` renders PNG previews, including a four-panel critique image.
- Merge with the artist's edits when both change the same cels.
- Shared daemon with HTTP and stdio clients.
- HMAC pairing between the daemon and the Aseprite extension.
- Automatic backup copies after each commit.
