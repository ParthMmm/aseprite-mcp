Animation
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
- The whole animation still commits as one undo step when the program returns.