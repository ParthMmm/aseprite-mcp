Views: contact sheet, compare, grid, rulers, onion skin, tiles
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
  rulers, onion and labels; with several frames it puts them side by side in one critique sheet.