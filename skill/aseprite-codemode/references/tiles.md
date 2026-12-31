Tilemaps (tile-based levels)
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
  nothing; run the program again.
- Not supported: tileset names and user data, giving a new layer another layer's tileset, linking tilemap cels,
  and s.restore() of a tilemap layer that changed (it throws; place the tiles again).