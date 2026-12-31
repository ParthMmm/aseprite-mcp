Export and reference images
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
  (add sprite: id for another open sprite).