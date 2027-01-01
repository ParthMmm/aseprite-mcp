// The execute tool description (API digest + rules) and the long-form help(topic) texts.

export const DESCRIPTION = `Draw pixel art live in the user's Aseprite with a JavaScript program. Coordinates and frames are 0-based, (0,0) top-left.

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
- Edits merge with the artist's, who wins overlaps; an edit that would undo their work stops. help("conflicts")

Example:
const s = await sprite({ new: [32, 32] })
const P = { k: "#1a1c2c", ...ramp("#b13e53", "rst") }
const c = s.cel("Layer 1")
c.ellipse([8, 8, 16, 16], P.s, { fill: true })
c.map(P, ["..tt", ".tsst"], { x: 12, y: 10 })
c.outline()
return await s.view({ critique: true })`;

export type HelpTopic =
  | "animation"
  | "conflicts"
  | "critique"
  | "export"
  | "files"
  | "layers"
  | "lib"
  | "lint"
  | "maps"
  | "palette"
  | "tiles"
  | "view";

export const TOPICS: Record<HelpTopic, string> = {
  animation: `Animation
- s.setFrames(n, { duration: 100 }) sets the frame count. New frames copy the last frame, so draw frame 0
  fully first, then change only what moves in later frames. duration is in milliseconds, one number or one per frame.
- for (const c of s.cels("body")) c.shift(0, c.frame % 2) moves one layer per frame; copy(), map() with x/y,
  and recolor() work the same way per cel.
- Put parts that move independently (head, arm, effect) on their own layer: s.layer("arm") creates it.
- s.tag("run", 0, 7, { direction: "pingpong" }) names a frame range. direction is "forward" (default), "reverse",
  "pingpong" or "pingpong_reverse"; "pingpong_reverse" needs extension 0.4.0.
  s.tag("attack", 0, 3, { repeats: 1, color: "#d04040" }): repeats is how many times the tag plays (0, the default,
  plays forever; engines read it, e.g. an attack that plays once). s.tag(name, o) changes a tag that exists without
  its frames: s.tag("attack", { rename: "slash" }), s.tag("old", { remove: true }). Options left out keep their
  value. color, repeats, rename and remove need extension 0.6.0.
- s.frame(2, { insert: 1 }) puts one empty frame before frame 2; later frames, their cels and tags move up by one.
  s.frame(2, { remove: true }) deletes frame 2; s.frame(0, { moveTo: 3 }) moves frame 0 so it becomes frame 3;
  s.frame(1, { duration: 200 }) sets one frame's duration. With insert, duration applies to the new frames.
- Tags follow Aseprite's rules: a frame inserted right after a tag's last frame joins that tag, and a tag whose
  frames are all removed is deleted. moveTo is a remove then an insert, so a moved cel loses its links to other
  frames. Check s.tags() and fix with s.tag().
- Check your work as text. These include edits staged earlier in the same program:
  s.tags() lists { name, from, to, direction, color, repeats } (color is null until Aseprite reports one);
  s.durations() lists each frame's duration in ms.
- s.motion({ tag?, layer?, rect? }) returns { frames, notes }: one row per frame of the tag (default all frames) with
  f, ms, bbox ([x, y, w, h] of the opaque pixels, or null), center (their mean position), area (opaque pixel count),
  changed (pixels that differ from the previous frame; null on the first) and sameAs (the first earlier identical
  frame, or null). It reads the visible layers composited as view() draws them, or one layer with layer.
  rect (or "selection") limits it to an area; bbox and center stay in sprite coordinates.
  notes name frames that are identical, centre spacing that stays constant over 4+ frames (no easing), opaque area
  that changes by over 25% between neighbours, a 1-2 px change that reverts on the next frame (flicker), equal
  durations, and the loop's wrap from the last frame to the first (a pop when it is over 3x the median step;
  pingpong tags have no wrap; without tag, only a sprite with no tags gets the wrap note).
- s.diff({ frame: 0, to: 1, layer? }) returns { pixels, rects }: the pixels that differ between two frames and the
  [x, y, w, h] bounds of the changed regions, largest first (at most 20; pixels counts them all).
  motion and diff treat all fully transparent pixels as equal.
- s.read({ frame, rect, palette }) reads the composite in the map format, like c.read().
- Check motion with s.view({ frame: "all", labels: true }) (or a tag name, or [from, to]): every frame in one grid
  with its number and duration. A GIF shows you only its first frame. s.view({ frame: 1, compare: { frame: 0 } })
  shows which pixels changed between two frames.
- Linked cels (made in Aseprite with Link Cels) share one image: drawing on one draws on every frame linked to it,
  and clearing all its pixels clears every linked frame, as Aseprite's pencil and eraser do. Programs cannot link cels.
- The whole animation still commits as one undo step when the program returns.`,

  conflicts: `Drawing together with the artist
- Your program edits a private draft. At commit, every cel you wrote is compared with what Aseprite holds now.
- If the artist changed a cel you also changed, the two edits are merged: your pixels where only you changed
  them, the artist's elsewhere; where both changed the same pixel, the artist wins. The commit entry reports
  merged (cels) and lost (your pixels the artist overrode). The merge retries at most 3 times.
- The artist wins only pixels that your draft has not taken in yet. A commit takes in the cels it wrote; setPalette,
  setColorMode, undo, redo, changes() and sprite() take in the whole sprite. What you draw there later covers the
  artist's pixels and is not counted in lost.
- Commits, setPalette, setColorMode, undo, redo and changes() on one sprite run one after another, awaited or not.
  Edits made while one runs go in with the next commit. If they do not fit what it changed, it throws an error that
  says it is in and that they are dropped, and the result's warnings say so too.
- New colours from both sides on an indexed sprite go into the palette together, and your pixels get their indexes
  worked out again.
- An edit that would undo what someone else did since you read the sprite stops and changes nothing: a crop that
  cuts their new pixels; removing a layer, group or frame that they drew on or added to; moving a frame in which
  they drew or erased; setPalette over a swatch they changed; setPalette or setColorMode that gives their new
  pixels or tiles another colour; or setting the same tag, slice, tile, opacity or duration as they did. It also
  stops when a layer or frame you draw on is gone or renamed, or when they changed the canvas size or colour mode
  under your drawing. Edits that do not touch their work go in.
- The error names what changed. Call sprite() again, in this program or the next: it drops your uncommitted edits
  to that sprite and shows it as it is now. Then make the change again. Edits that setPalette or setColorMode
  committed before they stopped stay in.
- When a commit, setPalette, setColorMode, undo or redo takes in something the artist did during your program, or
  s.changes() something other than the strokes it lists (tiles, for example), the result's warnings name it. After
  that you can still draw, but an edit that could remove or overwrite what the sprite already held (a crop or
  removal that cuts something, setPalette, setColorMode, or setting a property, tag, slice or tile that is there)
  stops until you call sprite() again.
- With an extension older than 0.7.0 the check runs just before the change, not inside it, and not for a commit
  that only draws on an RGB or gray sprite, which merges. What the artist does in the moment between, or while a
  resize goes in, can be lost or go unnamed, and so can pixels they moved past the canvas edge. Update the
  extension to close that gap.
- s.changes() lists what the artist drew since you last looked (layer, frame, rect, palette, rows).
  The first call on a sprite compares against the state your first sprite() call saw.
  undo, redo, setPalette and setColorMode re-read the sprite, so changes() then misses artist edits made
  before them; the warnings only name them. Call s.changes() first if you need those edits.
- "this part" or "here": the artist's selection is s.selection(); pass rect: "selection" to any method.
  Both use the selection's bounding rect, but clear, dither, recolor, outline and rect with fill also keep to
  its exact shape, and mask: "selection" clips any drawing call to it (help("maps")).
  s.selection({ mask: true }) returns { rect, rows } with the exact shape of a lasso or magic-wand selection: one
  string per row of rect, "#" selected and "." not; null when nothing is selected. The shape and
  selection({ mask: true }) need extension 0.5.0; older extensions use the bounding rect.
- undo/redo refuse to run while you have uncommitted edits; commit first. They act on whole undo steps,
  and each of your programs is one step. await s.commit("label") ends a step early, so undo can take back less
  and those edits survive a later throw.
- s.history() lists the undo steps, newest first: { undo: [{ label, agent, time? }], redo, undoSteps, redoSteps }.
  agent is true for steps made through MCP, with the commit label ("program" when none); the artist's steps have
  label null and the time they were made. Aseprite keeps no labels for scripts, so the extension records them
  from when it first sees a sprite; older steps show as agent: false with no time.
- await s.undo(n) and s.redo(n) return { steps, items, cels, size? }: the steps (as in history), and each cel
  whose pixels changed, with its rect and pixel count. size appears when the canvas size changed.
- undo() refuses a step the agent did not make, such as the artist's stroke, and names it; s.undo({ force: true })
  or s.undo(n, { force: true }) undoes it anyway. The active sprite in Aseprite stays as it was.
- s.history() and the step check need extension 0.6.0. With an older extension, undo() refuses when the artist
  changed the sprite since the daemon last saw it, and returns no items.`,

  critique: `Critique
- s.view({ critique: true }) shows four panels: colour, grayscale values, silhouette and true size (1x).
  Values: the shapes must read in gray; if not, the shades are too close. Silhouette: the pose must read
  as a solid shape. True size: details smaller than a pixel cluster disappear.
- s.view({ critique: { panels: ["values", "squint", "2x"] } }) picks the panels, in that order. Names: color, gray,
  values, silhouette, squint, deutan, 1x, 2x. values: OKLab lightness in 3 levels (under 1/3 dark, under 2/3 mid,
  the rest light), so the light direction, value groups and banding or pillow rings show. squint: blurred at half
  scale; a few large clusters of light and dark should still show. deutan: as a deuteranope sees it (red-green).
  2x: twice true size, as many games show sprites.
- Zoom into a detail with rect: s.view({ rect: [8, 8, 16, 16] }).
- background: "#080707" draws the app's ground colour instead of the checkerboard, in the view and in the colour and
  shaded critique panels. Use it to check that dark art still reads where it will be shown.
- Grid, rulers and onion skin: see help("view").
- Look once after the main shapes, then fix only the rows that are wrong (map with x/y). Do not view after
  every small change; each view is an image you must read.
- Style: pick one light direction, top-left by default. Avoid pure black outlines on coloured areas; outline() with
  the default selective mode derives a darker, cooler edge from each neighbour. outline({ palette: P }) keeps it on
  palette. outline({ light: [1, -1] }) faces the lighter edge to a light from the top-right ([dx, dy] points to the
  light; default [-1, -1]); outside and inside ignore it. Draw flat shapes first, then shading, then highlights,
  then outline.`,

  export: `Export and reference images
- await s.export("slime", { scale: 4, gif: true }) writes slime.png (the sprite sheet), slime.json and slime.gif
  next to each other; a name such as "slime" or "slime.png" means the sprites folder. Pending edits are committed
  first. It returns { sheet, json, gif, frames, width, height }: absolute paths, the frame count and one frame's
  size in the output.
- Each frame is the visible layers composited in their blend mode at their opacity, scaled up by scale (whole number, nearest
  neighbour). The sheet puts frames left to right in one row; columns: 4 wraps it into a grid.
- tag: "idle" exports only that tag's frames. sheet: false skips the PNG and JSON.
- split: "tags" | "layers" | "slices" writes one set of files per tag, visible pixel layer or slice, named
  <name>-<part> ("slime-walk.png"; characters other than letters, digits, . - _ become _). It returns
  { parts: [{ name, sheet, json, gif, frames, width, height }], frames, width, height }. A slice sheet crops each
  frame to the slice. split and tag do not combine.
- layers: ["body", "fx/glow"] exports only those layer paths (s.layers()). As with Aseprite's --layer, a named
  layer shows even when hidden, and a named group brings its children that are not hidden.
- Game-engine options, placed as Aseprite's CLI places them: trim: true crops each frame to its opaque pixels
  (an empty frame becomes 1x1) and records spriteSourceSize, sourceSize and trimmed in the JSON. padding: 2 puts
  2 px between frames and at the border; extrude: true repeats each frame's edge pixels 1 px outward (both stop
  texture bleeding). mergeDuplicates: true stores identical frames once; their JSON entries share one rect.
  ignoreEmpty: true leaves out frames with no opaque pixel; the default JSON then gives each entry's frame number
  (frame) so tags still map to frames; with split, a part with only empty frames is skipped. GIFs keep every
  frame, whole.
- The JSON lists frames ({ x, y, w, h, duration } in ms), tags ({ name, from, to, direction }), size and scale.
- json: "aseprite" writes Aseprite's own json-array data instead, for game engines: frames ({ filename, frame,
  sourceSize, duration, ... }) and meta { frameTags, layers, slices, size, scale: "1" }. Slice bounds, center and
  pivot are multiplied by scale. Like Aseprite, frameTags keep sprite frame numbers even with tag. Needs extension 0.4.0.
  Like Aseprite, tags carry repeat (a string, only when not 0) and color; layers carry color and data when set, and
  cels: { frame, opacity, zIndex, color, data } for each cel with user data or a z-index.
  meta.version lacks the build suffix Aseprite adds ("1.3.18.6", not "1.3.18.6-x64").
- Slices: s.slice("button", { bounds: [0, 0, 16, 8], center: [3, 3, 10, 2], pivot: [8, 8], color: "#0080ff", data: "ui" })
  creates the slice or changes the given fields. center (the 9-patch middle) and pivot are relative to bounds; center
  must fit inside bounds. null clears center, pivot, color or data. rename: "new name"; remove: true deletes it.
  s.slices() lists them; center, pivot, color and data appear only when set. A slice has one key (frame 0):
  per-frame slice keys are not supported. Names are free text ("a|b, c" works); with duplicate names the first wins.
  Order is Aseprite's: a new slice comes first until the file is saved and reopened.
  resize() moves slices with the art. Needs extension 0.4.0.
- The GIF loops, keeps each frame's duration (rounded to 10 ms, at least 20 ms) and has one transparent colour:
  alpha below 128 becomes transparent. More than 255 colours is an error; use fewer colours or the sheet only.
- const ref = await image("ref.png") loads a PNG from the sprites folder or an absolute path (8-bit, not
  interlaced). ref.width, ref.height; ref.colors(16) lists its most common colours as hex, for a palette.
- ref.read({ rect, palette }) returns palette + rows like cel.read. ref.downscale(4) returns a new image at
  1/4 size, each 4x4 block becoming its most common colour: use it on art drawn at 4x or 6x.
- c.copy(ref, { rect: [0, 0, 16, 16], x: 8, y: 8 }) pastes the image, or a rect of it, into a cel ({ image: ref.image }
  also works). The same goes for cels: c.copy(otherCel) or c.copy({ layer: "body", frame: 2 }) copies another cel
  (add sprite: id for another open sprite).`,

  files: `Files
- sprite({ open: "/abs/path.aseprite" }) opens a file; sprite({ new: [32, 32] }) creates a sprite.
  sprite({ id }) or sprite({ name }) picks an open sprite; sprites() lists them.
- sprite({ new: [32, 32], name: "hero" }) sets the new sprite's tab title (a file name without a folder; there is
  no file until you save). activate: false creates it without switching the artist's active sprite.
- const copy = await s.duplicate({ name: "hero-v2" }) copies the sprite in Aseprite: layers and groups, frames and
  durations, tags, slices, palette, colour mode, blend modes, opacity and cel properties. Pending edits of s commit
  first. Without name the copy is "<name> Copy". activate: false works as above. Use the returned handle.
- await s.close() closes the sprite in Aseprite without asking. It never commits or saves: uncommitted edits and
  unsaved changes go with it. It works when nothing is unsaved, or on a sprite this daemon made (sprite({ new }) or
  duplicate()); otherwise it throws until you save, or pass { discard: true }. The handle and its cels throw after.
- name, activate, duplicate() and close() need extension 0.5.0.
- A bare name such as "slime" or "slime.png" means the sprites folder (default ~/Pictures/aseprite-mcp).
  Other paths must be absolute (or start with ~) and inside the folders the user allowed.
- await s.save("slime") saves a new sprite there; await s.save() saves to the sprite's own file again.
  Pending edits are committed first. save("slime.png") writes one PNG per frame; s.export() writes a
  sprite sheet, its JSON and a GIF (see help("export")).
- save() returns { path, url? }. url is a download link (GET) for files in the sprites, views or inbox folder,
  on the origin the caller used; view() results and export() urls { sheet?, json?, gif? } (and each part's) have them too. Files in
  other allowed folders, such as /tmp, get no url. A remote agent fetches the url with its own auth header.
- Another machine sends a reference with POST /files?name=ref.png (raw bytes, 16 MB limit, .png .gif .jpg
  .aseprite .ase), with the same auth as /mcp. The reply's path goes to image(path) or sprite({ open }).
  The inbox keeps the newest 50 uploads.
- Checkpoints: const cp = await s.checkpoint("flat colours") commits pending edits and saves a copy of the sprite
  under that name (letters, digits, space, _ - .; the same name replaces it). It returns { name, path, time };
  s.checkpoints() lists them, newest first. await s.diff({ checkpoint: "flat colours", frame?, layer? }) counts the
  changed pixels of one frame (default 0); s.view({ compare: { checkpoint: "flat colours" } }) draws both side by
  side. await s.restore("flat colours") writes its pixels back into your draft, so the restore commits as one undo
  step; it fails and names the difference when the size, colour mode, frames or layers differ. To branch,
  sprite({ open: cp.path }) opens it as a new sprite. Checkpoints live in the daemon's checkpoints folder
  (ASEPRITE_MCP_CHECKPOINTS; "off" turns them off), one folder per sprite name: after save() gives the sprite a
  new name, or a daemon restart for a sprite never saved, s.checkpoints() no longer lists the old ones, but
  sprite({ open: cp.path }) still opens them. A checkpoint read after a daemon restart, and opening one, need
  extension 0.6.0.
- Lost work: the daemon keeps automatic backup copies a few seconds after commits (5 per sprite).
  await backups() lists them, newest first: { name (the sprite), path, time }. sprite({ open: path }) opens a
  backup or checkpoint as an unsaved copy with no file, so save it with a name. No other call reads those
  folders.
- Keep sprites small: 16x16 to 64x64 is typical pixel art.`,

  layers: `Layers, groups and blend modes
- s.layer(name, o) options: below, parent, group, tilemap (help("tiles")), visible, opacity, blend, locked, color,
  data, rename, remove, recursive. Options left out keep their value.
- s.layers() lists paths bottom to top; a group follows its children: ["body/leg", "body/arm", "body", "bg"].
- s.layer(name) takes a path: "arm" is a top-level layer, "body/arm" is inside body. It makes the layer when
  that path is new, even if "body/arm" exists. s.layer("body", { group: true }) makes a group;
  s.layer("body/arm") or s.layer("arm", { parent: "body" }) makes a layer on top inside it, and running the
  same call again finds that layer.
- Reads and drawing (s.cel, s.cels) also take a bare name for a layer inside a group when no top-level layer has
  it and exactly one layer does: s.cel("arm") is "body/arm". When several match, the call fails and lists the paths.
- Move a layer (or a whole group) into a group with { parent: "body" }, to the top level with { parent: null }, and
  under another layer with { below: "body/leg" }, which also moves it into that layer's group. The cels move with it.
  A layer already in that place stays put and nothing is staged.
- Groups have no cels: draw on the layers inside them. visible and rename work on a group; opacity does not,
  because Aseprite groups have none. In view() and export() each layer inside a group blends straight onto the
  layers below the group; a hidden group hides everything in it.
- s.layer("shade", { blend: "multiply", opacity: 160 }) sets how the layer mixes with the layers under it.
  Modes: normal, multiply, screen, overlay, darken, lighten, color_dodge, color_burn, hard_light, soft_light,
  difference, exclusion, hue, saturation, color, luminosity, addition, subtract, divide.
- Shading layer: paint one flat colour on a multiply layer to darken what is under it; screen or addition lightens.
  The base colours stay unchanged on their own layer, so you can change the shading later. Pass
  mask: { layer: "body" } so the shade stays inside the body (help("maps")).
- view() and export() draw each mode with Aseprite's own formulas, so they show what Aseprite shows.
- { remove: true } removes a layer or an empty group. A group with layers inside needs
  { remove: true, recursive: true }, which removes everything in it; or move the layers out first.
- blend, groups, moves and frame(i, { insert, remove, moveTo }) need Aseprite extension 0.4.0.
- s.layers({ info: true }) lists { path, kind, visible, locked, background, opacity, blend, color, data }. kind is
  "image", "group", "tilemap" or "reference". Drawing on a locked layer (or a layer in a locked group) throws until
  you unlock it: s.layer("body", { locked: false }). Lock it again when done if the artist locked it.
  Tilemap layers hold tiles, not pixels: help("tiles"). Reference layers stay out of view() and export(), as in
  Aseprite's export.
- s.layer("body", { color: "#ff0000", data: "hitbox" }) sets the layer's colour and user data; color null clears it.
- Cel properties: c.set({ opacity: 128, z: 1, data: "event:Step", color: "#00ff00" }) returns the cel's
  { opacity, z, color, data }; c.set() only reads them. opacity (0-255) multiplies the layer's; z draws the cel as if
  its layer were z places higher (a group counts as a place). data is free text: Unity's importer reads
  "event:Name" as an animation event. The cel must have pixels. Linked cels share opacity, colour and data.
- locked, color, data and c.set need extension 0.6.0.`,

  lib: `Saved helper code (lib / use)
- await lib("style", code) saves code as a library (a-z, 0-9, _ and -, at most 40 characters). The code is parsed
  first; a syntax error names the line and nothing is saved. lib("style") returns the source; lib() lists the names.
- A program starts with use("style") statements, one per library, at the top level with a string literal. Before the
  program runs, those libraries are put in front of it, so the functions and consts they declare are in scope.
  use(name) inside a function or with a variable fails. A library saved in this program is usable from the next one.
- A library may use("base") other libraries. Each library loads once, dependencies first; a cycle or a missing
  library fails before anything runs.
- Write libraries as function declarations and consts: function blob(c, x, y) { ... }. Pass cels in as arguments.
  A library cannot return at the top level. Do not declare a name in the program that a library already declares.
- Error lines point at the program, or name the library and its line: at paint (<library 'style'>:8:10).
- Libraries are files in ~/.config/aseprite-mcp/lib (ASEPRITE_MCP_LIB_DIR). Saving again replaces the file.`,

  lint: `Lint
- s.lint() checks every drawable layer and frame for common accidents and returns
  { total, counts, issues }: at most 50 issues, warnings first; total and counts (per check) are before the cap.
  Each issue is { check, severity, layer, frame, at: [x, y], count, message }; sprite-wide checks have layer,
  frame and at null.
- Narrow it: s.lint({ layer: "body", frame: 0, checks: ["stray", "semi-alpha"] }). layer is a path, or a bare
  name that one layer has ("arm" for "body/arm"); groups are skipped.
- Checks (default on unless noted):
  stray: a pixel with no other pixel among its 8 neighbours (a lone dot; diagonal lines are fine).
  semi-alpha: alpha between 0 and 255, one issue per colour; pixel art uses fully opaque or clear pixels.
  off-palette: colours not in palette (an object like map's or an array of colours), one issue per colour,
    most pixels first. Runs only when you pass palette.
  orphan (off by default): a colour used by exactly one pixel in the cel; often a misclick, sometimes a highlight.
  colors (info): more than maxColors (default 32) distinct colours on one cel.
  durations (info): every frame of an animation has the same duration.
  untagged (info): frames of an animation that are in no tag.
  seam (info, off by default): a tile whose edges do not meet when it repeats. Per axis, the mean OKLab difference
    from the last column to the first (and the last row to the first) is over 1.5x that of the strongest boundary
    between two neighbouring columns (rows) inside. The message names the left and right or the top and bottom
    edges. It checks the whole cel, or each rect in tiles. A clear pixel next to an opaque one counts as black next
    to white; a tile under 3 px on an axis is skipped. A line along one edge (grout, mortar) is not a seam.
  edges (info, off by default): with tiles: [[x, y, w, h], ...] (one size), each variant tile's top and bottom rows
    and left and right columns must equal the first tile's. One issue per border that differs.
- Craft checks (info, off by default; every artist breaks them on purpose sometimes, so judge each one):
  jaggies: on the silhouette and on 1-px lines of one colour, the pixels per row (or column, when steep) must keep a
    rhythm: one run 2+ longer or shorter than both neighbours (2,2,4,2,2), a dip in a curve (6,3,1,2,1) or the one
    odd run among equal runs (2,2,1,2,2). 2,3,2,3 and 6,3,2,1 pass; end runs and chains under 4 runs are skipped.
  doubles: an L-corner on a 1-px line (a pixel whose two neighbours are across and up/down, diagonal to each
    other) makes the line look thick; a rect corner is fine. fix: ["doubles"] removes them as a normal edit and
    adds fixed (pixels removed) to the result: s.lint({ checks: ["doubles"], fix: ["doubles"] }).
  merge: a layer that touches a lower layer for 6+ px where the shown colours differ in OKLab lightness by under
    0.04: an arm that disappears into the body. Issues name the upper layer; layer: narrows to pairs with it.
  contrast: two colours on one cel that share 6+ px of border with lightness under 0.04 apart.
  banding: runs of 2+ px of two colours side by side that start and end together read as stripes; one issue per
    cel with the pair count and the longest pairs. An outline along a flat edge of its fill does not count.
  near-colors: two colours on one cel under 0.03 apart in OKLab; merge them with recolor unless the difference
    is meant.
  loop: per forward or reverse tag (the whole sprite when it has no tags), the last frame equals the first, or
    the change from the last frame to the first is over 3x the median change between frames.
- Fix, then run lint again; return only the issues you need, not the whole result, when it is long.`,

  maps: `Pixel maps (map / read)
- A palette maps one-character keys to colours; each row string is one line of pixels, left to right.
  c.map({ k: "#1a1c2c", r: "#b13e53", w: "#f4f4f4" }, ["..kk..", ".krrk.", "krwrrk"], { x: 4, y: 2 })
- "." and space leave the pixel unchanged. Map a key to "#00000000" to erase. Rows may differ in length.
- flip: "h" mirrors each row, "v" reverses the row order, "hv" both. Use it for symmetric parts.
- Repeated parts: keep their rows in a const and map them at several x/y offsets (or flip them).
- read({ rect, palette }) returns the same format. Pass your palette so known colours keep their keys;
  new colours get fresh keys. Edit the rows in JS and map them back: read -> change -> map is lossless.
  s.read({ frame, rect, palette }) reads what the visible layers show together, blended as view() draws them.
- Big generated art: compute the rows in the program instead of writing them out by hand.
- Palette: pick 4-16 colours first: a dark outline, 2-3 shades per material, 1 highlight.
  ramp("#b13e53", "rstu") gives hue-shifted shades, dark to light (cool shadows, warm lights). The base colour is
  the key at index floor(n / 2) ("t" of "rstu"); with 2 keys it is the lighter one.
  { range: [0.25, 0.9] } sets the OKLCH L (0-1) of the darkest and the lightest shade; it must contain the base's L
  (color.oklch(base)[0]). Without range the darkest is 0.45 x the base's L and the lightest is 3/4 of the way to 0.96,
  so a ramp of a light base gets a very dark end.
  { chroma: "arc" } peaks chroma at the base and lowers it towards both ends, more at the light end (to 35% of the
  base's chroma there, 60% at the dark end); "flat" (default) keeps the base's chroma. hueShift (default 20) is how
  many degrees the ends turn: shadows towards violet, lights towards yellow.
  palette("hero", P) saves a palette by name; await palette("hero") loads it in a later program.
  palette("pico8") and other built-in palettes have exact colours: see help("palette").
- Clipping: pixels that map, px, line, rect, ellipse, copy, shift (without wrap) or outline put outside the canvas are dropped. The
  result's warnings list each call once with its cel and count, for example
  map on "body"@0 dropped 12 pixels outside the 48x48 canvas. Move the art, or make room with resize.
- Lines: line() is Bresenham. A clean n:1 line has equal runs, and the end points decide them: a 2:1 line of k
  steps spans dx = 2k - 1, so line(0, 0, 7, 3) gives runs 2,2,2,2 but line(0, 0, 6, 3) gives 1,2,2,2. A line with
  an end run shorter than every inner run adds a warning with end points that fix it. For 3:1 and shallower no
  end points give equal runs: pass slope: [3, 1] (run across, rise down; one of them 1, so [1, 2] is steep) to
  draw whole equal steps from (x0, y0) toward (x1, y1); it stops at the last whole step. s.lint({ checks:
  ["jaggies"] }) checks lines you drew with map or px.
- s.resize(64, 64) changes the canvas size, not the art's scale. Art moves by { x, y }; the default keeps it at the
  bottom centre, so a figure standing on a baseline stays on it. resize returns the handle with the new width and
  height; the old handle keeps the old numbers. Pixels outside a smaller canvas are dropped. It commits in the same
  single undo step as your other edits, and needs extension 0.2.0.
- c.bounds() is [x, y, w, h] of the non-transparent pixels, or null for an empty cel: use it to align or centre art.
- copy(from, { rect, x, y, flip, rotate, scale }): the rect is cut from the source first, then flipped, then rotated
  clockwise by rotate degrees, then scaled. (x, y) is the top-left of the result; it defaults to the rect's top-left.
  rotate 90, 180 or 270 with a whole-number scale moves whole pixels: 90 and 270 swap width and height, so a
  [0, 0, 4, 2] rect rotated 90 and scaled 2 covers 4x8 pixels. A falsy flip, rotate or scale is "not set", so
  { flip: mirrored && "h" } works.
- Free angles and fractional scales: rotate: 22.5, scale: 1.5 or scale: [1.2, 0.8] (x, y: squash and stretch).
  The result fills the turned rect's bounding box, rounded up to whole pixels; box pixels outside the turned rect
  keep the destination's pixels. method: "rotsprite" (default) upscales 8x with Scale2x, turns, and samples back,
  which keeps lines and outlines cleaner; "nearest" samples directly. Both copy source pixels, so they add no new
  colours or alpha values, but a lone 1-px detail can drop out at some angles. rotsprite takes up to 256x256
  pixels of art per call.
- pivot: [x, y] is a source pixel (same coordinates as rect) that lands on (x, y); x and y default to the pivot, so
  the part turns in place: fx.copy(body, { rect: [8, 4, 3, 10], pivot: [9, 4], rotate: 30 }) swings an arm about
  its shoulder onto layer fx. Copy to another layer, or clear the rect first: the unturned pixels stay. With a
  whole-number scale above 1 the pivot pixel becomes a block; at a right angle its top-left lands on (x, y). For
  an animation, turn a clean source each frame, not the last turned copy.
- c.dither(rect, colorA, colorB, { ratio: 0.25 }) fills the rect with an ordered mix: ratio is the share of colorB
  (0 = all A, 1 = all B, default 0.5). gradient: "h" ramps A to B left to right, "v" top to bottom; the first column (or row)
  is all A and the last all B (pass ratio or gradient, not both). pattern: "bayer4" (default), "bayer2", "bayer8" (more steps) or "checker" (50/50 only).
  The pattern follows canvas x and y, so two dithered rects side by side tile without a seam. "#00000000" as a
  colour dithers to transparency. Returns pixels changed.
- Seamless tiles: draw one tile (say 16x16, the whole sprite), then s.view({ tile: 3 }) shows it repeated 3 x 3.
  c.shift(8, 8, { wrap: true }) moves every pixel by half a tile and brings the pixels that leave one edge back on the
  other, so the seams cross the middle: repaint them there, then shift(-8, -8, { wrap: true }) back.
  s.lint({ checks: ["seam"] }) names edges that differ more than the inside. Variants: keep the border, change only
  the middle; s.lint({ checks: ["edges"], tiles: [[0, 0, 16, 16], [16, 0, 16, 16]] }) reports borders that differ.
- Masks keep shading, texture and highlights inside a shape, with no pixel loop. Every drawing method takes mask in
  its options; px, line, fill and clear take the options object last (clear({ mask }) clears what the mask holds).
  Pixels outside the mask keep their value and do not count. The mask is read once, when the call starts.
  mask: "alpha": only where this cel already has a pixel (alpha > 0), like Aseprite's lock alpha.
  mask: "selection": the artist's selection with its exact lasso or magic-wand shape.
  mask: a Cel or { layer: "body", frame? }: only where that cel has a pixel; frame defaults to this cel's frame.
  mask: a Mask from c.mask(). fill floods only through pixels inside the mask. With shift or copy, pixels that
  land outside the mask are dropped.
- c.mask(o) selects pixels of the cel and returns a Mask { mask, count, bounds }; pass it whole as mask. It holds
  the cel as it is now and works only on a canvas of the same size in this program.
  { color: "#b13e53", tolerance: 0.05 }: pixels within that OKLab distance of the colour or of any in a list
  (default 0, exact; black to white is 1). { at: [x, y] }: a magic wand, the pixels of that pixel's colour
  connected to it (add tolerance; contiguous: false takes every such pixel). { alpha: true }: every pixel with
  alpha > 0. invert: true flips any of these. Transparent pixels match only a transparent colour.
- Shading recipe:
  s.layer("shade", { blend: "multiply", opacity: 160 })
  s.cel("shade").ellipse([12, 16, 20, 14], "#5a4e8c", { fill: true, mask: { layer: "body" } })  // stays on the body
  const c = s.cel("body")
  c.dither([8, 8, 24, 8], P.s, P.t, { gradient: "v", mask: c.mask({ color: P.s }) })  // texture on one colour
  c.px([[14, 10, P.u], [15, 10, P.u]], { mask: "alpha" })  // highlights never spill past the silhouette`,

  palette: `Sprite palette, colour mode, quantize, named palettes and colour maths
- s.palette() returns the sprite's palette as "#rrggbbaa", index 0 first. It is not the same as palette(name),
  which loads and saves named palettes in your workspace.
- await s.setPalette(colors) replaces the palette (1-256 colours). To change one entry, edit the list:
  const p = s.palette(); p[3] = "#b13e53"; await s.setPalette(p). A saved palette: Object.values(await palette("hero")).
- Indexed sprites store a palette index per pixel, so a palette change changes how every cel looks. By default
  pixels keep their index and take the new colour. { remap: true } keeps their look instead: each pixel moves to
  the entry with its old colour (the nearest one if it is gone). Use remap to reorder or sort a palette.
  Without remap, setPalette refuses a palette shorter than the highest index the pixels use, because those
  pixels would turn transparent; the error names that index. Pass more colours, or { remap: true }.
- await s.setPalette({ from: "art", max: 16 }) builds a palette from the art with Aseprite's colour quantization.
  It needs an RGB sprite; the pixels do not change.
- const ix = await s.setColorMode("indexed", { dither: "none" }) converts with Aseprite's own colour mode change:
  each pixel becomes the nearest palette entry, so set the palette first. dither: "ordered" or "error" dithers.
  "gray" and "rgb" work the same way. Use the returned handle: it has the new colorMode.
- setPalette and setColorMode act at once: pending edits commit first, the change is its own undo step, and
  later edits go into the usual program commit. They need extension 0.4.0. They stop when they would undo a swatch
  or recolour pixels that the artist changed since you read the sprite (help("conflicts")).
- s.quantize(colors) snaps every visible pixel to the nearest colour by OKLab distance, on all layers and
  frames; { layer: "body" } limits it to one layer or group. colors is a list or a palette from palette(name).
  It returns { pixels, cels, offColors, off }: off lists up to 32 colours that were not in the palette, most
  pixels first, each with the colour it became. { dry: true } only reports. quantize edits the draft like any
  drawing call. To lock art to a palette: quantize, then setPalette, then setColorMode("indexed").
- quantize changes colour only: each pixel keeps its alpha, and transparent pixels stay as they are. If any
  palette entry is semi-transparent, alpha counts in the match and pixels take the entry's alpha.
- On a gray sprite, quantize first turns each palette colour into the gray Aseprite would store, and off
  reports those grays.
- Named palettes: await palette("hero", P) saves P (one-character keys, like map's); saving again under the same
  name replaces it. await palette("hero") loads it, and await palette("hero", null) deletes it.
- Built-in palettes load by name with their exact colours, so you do not need to remember hex values: pico8, db16,
  db32, endesga-32, sweetie-16, aap-64 and gameboy (the original Game Boy's 4 greens, dark to light). Case, "-", "_"
  and spaces do not count ("PICO-8" works), and the Lospec name works too ("dawnbringer-32"). Keys run 0-9, a-z, A-Z,
  +, / in the palette's order, so pico8's keys are PICO-8's colour numbers (0-f); Object.values() gives the list.
  Built-in names are reserved: saving under one throws, and so does deleting one. A palette saved under such a name
  earlier is listed by palettes(), but palette(name) returns the built-in; palette(name, null) deletes the saved one.
- await palettes() lists [{ name, colors, builtin }]: saved palettes first (in file order), then the built-ins.
- s.colors() lists the colours in use as [{ color, count }], most pixels first: the visible layers composited as
  view() draws them, over every frame. { layer: "body" } counts one layer and { frame: 0 } one frame. Fully
  transparent pixels are left out. Use it to see what a recolor() or quantize() must cover.
- c.outline({ palette: P }) snaps each colour the selective outline derives to the nearest palette colour (OKLab),
  so the outline adds no new colours. P is a list or a palette. outside and inside use your colour as it is.
  With few colours an outline pixel can snap to the fill colour itself, which grows the shape on that side: put a
  darker shade of each fill colour in P.
- color does OKLCH and OKLab maths on hex strings, for a shade your palette lacks:
  color.oklch("#b13e53") -> [L, C, h]: L 0-1, chroma (0 is gray, below about 0.33 in sRGB), hue in degrees.
  color.hex(L, C, h, alpha = 1) -> hex; alpha is 0-1. A colour outside sRGB keeps L and h and loses chroma.
  color.mix(a, b, t) mixes in OKLab: t 0 gives a, 1 gives b; alpha mixes in a straight line.
  color.shift(c, { l: -0.1, c: 0.02, h: 15 }) adds to L, chroma and hue; L stops at 0 and 1, chroma at 0. Alpha stays.
  color.nearest(c, colors) returns the entry of colors (a list or a palette) nearest to c in OKLab, alpha counting
  too; fully transparent entries never match.
  color.distance(a, b) is the OKLab distance, alpha ignored: 0 is the same colour, about 0.02 a just-visible step,
  1 black to white.`,

  tiles: `Tilemaps (tile-based levels)
- s.layer("ground", { tilemap: { grid: [16, 16] } }) makes a tilemap layer with its own tileset of 16x16 tiles.
  Tile 0 is always the empty tile. Needs extension 0.6.0.
- const ts = s.tileset("ground") returns { grid, count(), read(i, o?), map(i, palette, rows, o?) }.
  ts.map(1, P, rows) sets tile 1's pixels in the map format (help("maps")); ts.map(ts.count(), P, rows) adds a
  tile. ts.read(i, { palette }) reads a tile back. Changing a tile changes every cell that uses it.
- c.tiles(keys, rows, { x, y }) places tiles, one character per grid cell: keys maps a character to a tile index
  or { tile, flip }. "." and space skip a cell; tile 0 clears it. x and y count whole tiles; cell (0, 0) holds
  pixel (0, 0). Returns the cells changed; cells outside the canvas are dropped with a warning.
  const c = s.cel("ground")
  c.tiles({ g: 1, w: 2, W: { tile: 2, flip: "h" } }, ["gggg", "wggW"], { y: 3 })
- flip holds any of "h" (mirror), "v" (upside down) and "d" (swap x and y; square tiles only): "hd" turns a tile
  90 degrees clockwise, "hv" 180, "vd" 270. Aseprite draws them the same way.
- c.readTiles() returns { rows, flips }: tile indexes per grid row over the canvas, and [col, row, flip] for each
  flipped cell.
- view(), export(), s.read() and c.read() draw tilemap layers as pixels, as Aseprite does; export split: "layers"
  keeps them. Pixel drawing methods (map, px, rect, ...) throw on a tilemap cel.
- New frames from setFrames copy the last frame's tiles. resize moves tilemap cels by whole pixels, as Aseprite does,
  so after an offset that is not a multiple of the tile size the cel keeps its own grid: cell (0, 0) is still the
  cell that holds pixel (0, 0).
- If the artist changes a tile or a tilemap cel that this program also changed, the commit fails and changes
  nothing; call sprite() again.
- Not supported: tileset names and user data, giving a new layer another layer's tileset, linking tilemap cels,
  and s.restore() of a tilemap layer that changed (it throws; place the tiles again).`,

  view: `Views: contact sheet, compare, grid, rulers, onion skin, tiles
- Contact sheet: frame: "all", a tag name (s.view({ frame: "walk" })) or an inclusive range [from, to] draws those
  frames in a grid that wraps. Without columns the grid is near square; without scale each cell is up to 256 px
  and the image stays within about 1,500 px, never below 1x. columns: 4 sets the column count.
- labels: true writes each cell's frame number and duration in ms above it ("3 120"). The number is the one
  s.cel(layer, n) takes, not the position in the tag. columns and labels need a contact sheet.
- compare draws three panels side by side: this frame, the other, and the difference (changed pixels magenta,
  the rest dimmed). The result adds changed, the number of pixels that differ. compare takes:
  { frame: 3 }: frame 3 of this sprite, e.g. s.view({ frame: 4, compare: { frame: 3 } }).
  { sprite: id, frame? } or a Sprite: another sprite open in this program, at the same frame unless you pass frame.
  an Image from image(path): a reference PNG. One scaled up by a whole factor is shrunk first; other sizes fail.
  With rect both sides are cropped to it; an Image the size of the rect is used as it is. compare takes one frame
  number and works with rect, scale, background and grid, not with critique, rulers or onion.
- grid: true draws a 1-px line on every pixel boundary and a stronger line every 8 sprite pixels; grid: 16 sets
  that step. Lines darken light pixels and lighten dark ones, so they read on the checkerboard and on a dark
  background. The grid needs scale 4 or more; at smaller scales it is skipped without an error.
- rulers: true adds a top and a left margin with a tick on each pixel boundary (scale 4 and up) and labelled
  ticks in sprite coordinates. With rect the labels start at the rect's x and y, so s.view({ rect: [8, 8, 16, 16],
  rulers: true, grid: true }) reads like the sprite. Labels thin out at small scales so they do not overlap.
  The returned width and height include the margins.
- onion: 2 (or [before, after], e.g. [1, 0]) draws neighbouring frames as faded ghosts under the frame: earlier
  frames tinted red, later frames blue. The nearest ghost is at half opacity and each further one at half the
  one before. Ghosts stop at frame 0 and the last frame; they do not wrap and do not follow tags.
- tile: 3 (true is 3, [4, 2] is 4 across and 2 down) draws the frame, or the rect, repeated 3 x 3 in one image, so a
  seam shows where the tile meets itself. Without scale the whole image lands near 512 px. It works with scale, grid,
  background, onion and critique, and in a contact sheet each frame is tiled. compare and rulers refuse it.
  Seamless tile recipe: see help("maps").
- A contact sheet draws the grid in each cell but ignores rulers and onion. A tag or range of one frame draws a
  plain view unless labels is set. critique (true, or { panels: [...] }: see help("critique")) ignores the grid,
  rulers, onion and labels; with several frames it puts them side by side in one critique sheet.`,
};

// Most useful first; the agent reads this list in order.
export const TOPIC_ORDER: readonly HelpTopic[] = [
  "maps",
  "animation",
  "layers",
  "critique",
  "lint",
  "view",
  "conflicts",
  "files",
  "export",
  "lib",
  "palette",
  "tiles",
];

const isTopic = (key: string): key is HelpTopic => Object.hasOwn(TOPICS, key);

/** help() lists the topics; help(topic) returns its text. */
export const help = (topic?: unknown): string => {
  if (topic === undefined || topic === null || topic === "") {
    return `Topics: ${TOPIC_ORDER.join(", ")}. Call help("maps") etc.`;
  }
  const key = String(topic).toLowerCase();
  if (!isTopic(key)) {
    throw new Error(
      `No help topic '${String(topic)}'. Topics: ${TOPIC_ORDER.join(", ")}.`
    );
  }
  return TOPICS[key];
};
