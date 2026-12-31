---
name: aseprite-codemode
description: Use the execute tool to draw and animate pixel art in the user's running Aseprite with JavaScript programs. Includes the program API summary, workflow rules and references for maps, animation, layers, critique, lint, views, conflicts, files, export, lib and palette.
---

# Aseprite codemode

Use this skill when drawing or editing pixel art in the user's running Aseprite through the `execute` tool.

## Core workflow

1. Send one JavaScript program per `execute` call. Coordinates and frames are 0-based, with (0,0) at the top left.
2. Pick the active sprite with `sprite()`, or create one with `sprite({ new: [w, h] })`.
3. Draw with `map`, `rect`, `ellipse`, `fill`, `line`, `px`, `copy` and `shift`; do not write per-pixel loops.
4. Check the result with `s.view(...)` and `s.lint(...)`, then fix only what is wrong.
5. Return when done. Touched sprites commit as one undo step; a throw or timeout commits nothing.

## Program API and rules

Draw pixel art live in the user's Aseprite with a JavaScript program. Coordinates and frames are 0-based, (0,0) top-left.

Globals:
sprite(o?: { new?: [w, h]; colorMode?: "rgb"|"indexed"|"gray"; open?; id?; name?; activate?: false }): Promise<Sprite>  // no args = the active sprite
sprites(): Promise<{ id, name, width, height, frames, active }[]>; backups()
image(path): Promise<Image>  // PNG: { image, width, height, read(o?), colors(max = 32), downscale(k) }
ramp(base, keys, o?: { hueShift?, range?, chroma? }): Record<string, string>  // OKLCH shades, dark to light; help("maps")
color: { oklch(c), hex(L, C, h, a?), mix(a, b, t), shift(c, { l?, c?, h? }), nearest(c, list), distance(a, b) }
await palette(name, colors?|null); await palettes()  // load, save, null deletes; built-ins such as "pico8"; help("palette")
lib(name?, code?): Promise<string[] | string>  // save: lib(name, code); read: lib(name); list: lib()
use(name): void  // top-level use("style") loads a saved library; help("lib")
help(topic?): string  // maps, animation, layers, critique, lint, view, conflicts, files, export, lib, palette, tiles

Sprite { id, name, width, height, colorMode
  layers(o?: { info? }): string[]  // bottom to top; info: flags
  frames(): number; selection(o?: { mask? }): Rect | { rect, rows } | null
  duplicate(o?: { name?, activate? }): Promise<Sprite>; close(o?: { discard? })  // help("files")
  cel(layer, frame = 0): Cel; cels(layer): Cel[]  // one per frame
  layer(name, o?: { group?, blend?, opacity?, ... })  // help("layers")
  tileset(layer); c.tiles(keys, rows)  // tilemaps: help("tiles")
  setFrames(count, o?: { duration?: ms | ms[] }): void  // new frames copy the last frame
  frame(i, o: { insert?: n, remove?: true, moveTo?: j, duration?: ms }): void  // insert: empty frames before i
  tag(name, from?, to?, o?: { direction?, color?, repeats?, rename?, remove? })
  slice(name, o?: { bounds?, center?, pivot?, color?, data?, rename?, remove? }); slices()  // help("export")
  lint(o?: { frame?, layer?, checks?, palette?, tiles?, fix? }): { total, counts, issues }  // help("lint")
  tags(); durations(); motion(o?); read(o?); diff({ frame, to })  // help("animation")
  view(o?: { frame?: n | "all" | tag | [from, to]; columns?; labels?; compare?; rect?; scale?; critique?: true | { panels }; background?; grid?; rulers?; onion?; tile? }): Promise<{ path, width, height }>
  resize(w, h, o?: { x?, y? }): Sprite  // canvas size, not scale; art moves by (x, y); use the returned handle
  palette(): string[]; colors(o?: { layer?, frame? }): { color, count }[]; setPalette(colors | { from: "art", max? }, o?: { remap? }): Promise<string[]>  // help("palette")
  setColorMode(mode, o?: { dither? }): Promise<Sprite>  // use the returned one
  quantize(colors | Palette, o?: { layer?, dry? }): { pixels, cels, offColors, off }
  commit(label?): Promise<{ label, cels, pixels, merged, lost }>; changes()  // artist's new edits
  undo(n?, { force? }); redo(n?); history()  // help("conflicts")
  checkpoint(name); checkpoints(); restore(name)  // help("files")
  save(nameOrPath?): Promise<{ path, url? }>  // "slime" -> sprites folder; help("files")
  export(name, o?: { scale?, tag?, gif?, json?: "aseprite", split?, trim?, ... }): Promise<{ sheet?, json?, gif?, parts? }> }
Cel { layer, frame
  set(o?: { opacity?, z?, color?, data? }): props  // help("layers")
  map(palette, rows, o?: { x?, y?, flip?: "h"|"v"|"hv" }): number  // one char per pixel; "." and " " skip; "#00000000" erases
  px(points: [x, y, color][]): number; line(x0, y0, x1, y1, color, o?: { slope? }): number
  rect(r, color, o?: { fill? }): number; ellipse(r, color, o?: { fill? }): number; fill(x, y, color): number
  outline(color?, o?: { mode?: "selective"|"outside"|"inside"; rect?; palette?; light? }): number  // selective: no colour
  shift(dx, dy, o?: { rect?, wrap? }): number
  copy(from: Cel | Image | { layer, frame?, sprite? } | { image }, o?: { rect?, x?, y?, flip?, rotate?: deg, scale?, pivot?, method? }): number
  dither(r, colorA, colorB, o?: { ratio?, gradient?: "h"|"v", pattern? }): number  // help("maps")
  recolor(map: { "#from": "#to" }, o?: { rect? }): number; clear(r?)
  mask(o: { color?, tolerance?, at?, contiguous?, alpha?, invert? }): Mask  // { count, bounds }
  bounds(): Rect | null  // opaque pixels; null when empty
  read(o?: { rect?; palette? }): { palette, rows } }  // map format; your palette keeps its keys
Rect = [x, y, w, h] | "selection". Colours are "#rgb", "#rrggbb" or "#rrggbbaa". Drawing methods return pixels changed.
o.mask on drawing methods (px/line/fill/clear: last arg): "alpha", "selection", a Cel, { layer, frame? } or a Mask. help("maps")

Rules:
- Edits go to a draft; when the program returns, each touched sprite commits as ONE undo step.
- A throw or timeout commits nothing (the result lists what it discarded).
- No per-pixel JS loops (slow): use map/rect/fill/shift and mask.
- Return only what you need (counts, a few rows).
- view() returns the path of a PNG; open it to look. critique: colour, values, silhouette.
- Warnings name drawing calls that dropped pixels off the canvas; move the art or s.resize().
- Unknown option keys throw.
- If the artist drew on your cels too, edits merge (artist wins overlaps); the commit reports merged and lost.

Example:
const s = await sprite({ new: [32, 32] })
const P = { k: "#1a1c2c", ...ramp("#b13e53", "rst") }
const c = s.cel("Layer 1")
c.ellipse([8, 8, 16, 16], P.s, { fill: true })
c.map(P, ["..tt", ".tsst"], { x: 12, y: 10 })
c.outline()
return await s.view({ critique: true })

## References

Read a reference only when its topic is needed. Each file contains the same text as `help(topic)` inside `execute`, which remains the fallback for clients without MCP Skills support.

- [maps](references/maps.md): Pixel maps (map / read)
- [animation](references/animation.md): Animation
- [layers](references/layers.md): Layers, groups and blend modes
- [critique](references/critique.md): Critique
- [lint](references/lint.md): Lint
- [view](references/view.md): Views: contact sheet, compare, grid, rulers, onion skin, tiles
- [conflicts](references/conflicts.md): Drawing together with the artist
- [files](references/files.md): Files
- [export](references/export.md): Export and reference images
- [lib](references/lib.md): Saved helper code (lib / use)
- [palette](references/palette.md): Sprite palette, colour mode, quantize, named palettes and colour maths
- [tiles](references/tiles.md): Tilemaps (tile-based levels)
