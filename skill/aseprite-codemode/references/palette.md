Sprite palette, colour mode, quantize, named palettes and colour maths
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
  later edits go into the usual program commit. They need extension 0.4.0.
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
  1 black to white.