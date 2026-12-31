Pixel maps (map / read)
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
  c.px([[14, 10, P.u], [15, 10, P.u]], { mask: "alpha" })  // highlights never spill past the silhouette