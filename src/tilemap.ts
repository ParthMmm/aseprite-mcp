// Tilemap layers: tilesets, tile maps (one cell value per grid cell), expansion to RGBA, and the c.tiles key format.
import type { OptionKeys } from "./check.ts";

/** A cell value is a tile index in the low 29 bits and Aseprite's flip flags in the top 3 (doc::tile_f_*). */
export const TILE_INDEX = 0x1f_ff_ff_ff;
const FLIP_X = 0x80_00_00_00;
const FLIP_Y = 0x40_00_00_00;
const FLIP_D = 0x20_00_00_00;

/** A layer's tileset. Tile 0 is Aseprite's empty tile; `tiles[0]` is a blank placeholder. */
export interface Tileset {
  /** Tile width and height in pixels. */
  readonly grid: [w: number, h: number];
  /** Where the tile grid starts on the canvas, in pixels. */
  readonly origin: [x: number, y: number];
  /** RGBA per tile, as the program sees them. */
  tiles: Uint8Array[];
  /** RGBA and sprite-mode bytes of the tiles Aseprite holds; shorter than `tiles` when the program added tiles. */
  base: { rgba: Uint8Array; raw: Uint8Array | null }[];
  /** Bumped on every tile write, so expanded cels know to redraw. */
  version: number;
}

/** A tilemap cel's cells: `cols` x `rows` values, the top-left cell at pixel (x, y). */
export interface TileMap {
  x: number;
  y: number;
  cols: number;
  rows: number;
  cells: Uint32Array;
}

/** A tilemap cel as Aseprite holds it (base) and as the program set it (cur, null until the first write). */
export interface TileCel {
  base: TileMap | null;
  cur: TileMap | null;
  version: number;
  cache?: { key: string; rgba: Uint8Array };
}

/** A key's tile: an index, or { tile, flip } where flip holds any of "h", "v" and "d" (swap x and y). */
export type TileKey = number | { tile: number; flip?: string };
export interface TilesOptions {
  x?: number;
  y?: number;
}
export const TILES_OPTIONS = {
  x: true,
  y: true,
} satisfies OptionKeys<TilesOptions>;

/** A tilemap cel read back: tile indexes per grid row, and the cells that are flipped. */
export interface TileRows {
  rows: number[][];
  flips: [col: number, row: number, flip: string][];
}

export const newTileset = (
  grid: [number, number],
  origin: [number, number] = [0, 0]
): Tileset => ({
  base: [{ raw: null, rgba: new Uint8Array(grid[0] * grid[1] * 4) }],
  grid,
  origin,
  tiles: [new Uint8Array(grid[0] * grid[1] * 4)],
  version: 0,
});

const mod = (a: number, n: number): number => ((a % n) + n) % n;

/**
 * Where tile (0, 0) of a cel's grid starts: the grid cell that holds pixel (0, 0). A cel keeps its own alignment
 * (Aseprite's canvas resize moves cels by whole pixels), so the grid follows the cel when it has one.
 */
const gridStart = (ts: Tileset, cel: TileCel): [number, number] => {
  const [tw, th] = ts.grid;
  const at = cel.cur ?? cel.base;
  const ax = mod(at ? at.x : ts.origin[0], tw);
  const ay = mod(at ? at.y : ts.origin[1], th);
  return [ax === 0 ? 0 : ax - tw, ay === 0 ? 0 : ay - th];
};

/** Grid columns and rows that cover a w x h canvas. */
export const gridSize = (
  ts: Tileset,
  cel: TileCel,
  w: number,
  h: number
): [cols: number, rows: number] => {
  const [gx, gy] = gridStart(ts, cel);
  return [Math.ceil((w - gx) / ts.grid[0]), Math.ceil((h - gy) / ts.grid[1])];
};

/** Pixel (u, v) of a tile drawn with `flags`: Aseprite swaps x and y first (d), then mirrors (h, v). */
const sample = (
  flags: number,
  u: number,
  v: number,
  tw: number,
  th: number
): number => {
  const a = flags & FLIP_X ? tw - 1 - u : u;
  const b = flags & FLIP_Y ? th - 1 - v : v;
  return flags & FLIP_D ? a * tw + b : b * tw + a;
};

/** The cel's tiles drawn on a w x h RGBA canvas. Indexes past the tileset draw nothing, as in Aseprite. */
export const expand = (
  ts: Tileset,
  cel: TileCel,
  w: number,
  h: number
): Uint8Array => {
  const key = `${ts.version}:${cel.version}:${w}x${h}`;
  if (cel.cache?.key === key) {
    return cel.cache.rgba;
  }
  const out = new Uint8Array(w * h * 4);
  cel.cache = { key, rgba: out };
  const map = cel.cur ?? cel.base;
  if (!map) {
    return out;
  }
  const [tw, th] = ts.grid;
  for (let r = 0; r < map.rows; r += 1) {
    for (let c = 0; c < map.cols; c += 1) {
      const value = map.cells[r * map.cols + c];
      const tile = ts.tiles[value & TILE_INDEX];
      if (!(value & TILE_INDEX) || !tile) {
        continue;
      }
      const x0 = map.x + c * tw;
      const y0 = map.y + r * th;
      for (let v = Math.max(0, -y0); v < th && y0 + v < h; v += 1) {
        for (let u = Math.max(0, -x0); u < tw && x0 + u < w; u += 1) {
          const s = sample(value, u, v, tw, th) * 4;
          out.set(tile.subarray(s, s + 4), ((y0 + v) * w + x0 + u) * 4);
        }
      }
    }
  }
  return out;
};

const flagsOf = (flip: string, ts: Tileset): number => {
  let flags = 0;
  for (const ch of flip) {
    if (ch === "h") {
      flags |= FLIP_X;
    } else if (ch === "v") {
      flags |= FLIP_Y;
    } else if (ch === "d") {
      flags |= FLIP_D;
    } else {
      throw new Error(
        `tiles: flip takes the letters "h", "v" and "d", got ${JSON.stringify(flip)}.`
      );
    }
  }
  if (flags & FLIP_D && ts.grid[0] !== ts.grid[1]) {
    throw new Error(
      `tiles: flip "d" swaps x and y, so it needs square tiles; this tileset's are ${ts.grid[0]}x${ts.grid[1]}.`
    );
  }
  return flags >>> 0;
};

const flipName = (value: number): string =>
  (value & FLIP_X ? "h" : "") +
  (value & FLIP_Y ? "v" : "") +
  (value & FLIP_D ? "d" : "");

/** One key's cell value: a tile index or { tile, flip }. */
const cellValue = (k: string, v: unknown, ts: Tileset): number => {
  const { tile, flip = "" } = (
    typeof v === "number" ? { tile: v } : (v ?? {})
  ) as {
    tile?: unknown;
    flip?: unknown;
  };
  if ([...k].length !== 1 || k === "." || k === " ") {
    throw new Error(
      `tiles: keys are single characters other than "." and space, got ${JSON.stringify(k)}.`
    );
  }
  const count = ts.tiles.length;
  if (
    typeof tile !== "number" ||
    !Number.isInteger(tile) ||
    tile < 0 ||
    tile >= count
  ) {
    throw new Error(
      `tiles: key ${JSON.stringify(k)} names tile ${JSON.stringify(tile)}; the tileset has tiles 0-${count - 1} (0 is empty).`
    );
  }
  if (typeof flip !== "string") {
    throw new TypeError(
      `tiles: flip is a string of "h", "v" and "d", got ${JSON.stringify(flip)}.`
    );
  }
  // The index stays below bit 29, so adding the flags sets their bits.
  return tile + flagsOf(flip, ts);
};

const cellValues = (keys: unknown, ts: Tileset): Map<string, number> => {
  if (!keys || typeof keys !== "object" || Array.isArray(keys)) {
    throw new Error(
      'tiles: keys maps one character to a tile index or { tile, flip }, e.g. { g: 1, G: { tile: 1, flip: "h" } }.'
    );
  }
  const out = new Map<string, number>();
  for (const [k, v] of Object.entries(keys as Record<string, unknown>)) {
    out.set(k, cellValue(k, v, ts));
  }
  return out;
};

/** Copies `from`'s cells into `to`, its top-left cell at row `dr`, column `dc` of `to`. */
const copyCells = (
  from: TileMap,
  to: TileMap,
  dr: number,
  dc: number
): void => {
  for (let r = 0; r < from.rows; r += 1) {
    to.cells.set(
      from.cells.subarray(r * from.cols, (r + 1) * from.cols),
      (r + dr) * to.cols + dc
    );
  }
};

/** The cel's map, grown when needed to cover the canvas grid, for the program to change. */
const editable = (ts: Tileset, cel: TileCel, w: number, h: number): TileMap => {
  const [tw, th] = ts.grid;
  const [gx, gy] = gridStart(ts, cel);
  const [cols, rows] = gridSize(ts, cel, w, h);
  const old = cel.cur ?? cel.base;
  // The old map's top-left cell, counted from the canvas grid's cell (0, 0).
  const oc = old ? Math.round((old.x - gx) / tw) : 0;
  const or = old ? Math.round((old.y - gy) / th) : 0;
  const c0 = Math.min(0, oc);
  const r0 = Math.min(0, or);
  const c1 = Math.max(cols, old ? oc + old.cols : 0);
  const r1 = Math.max(rows, old ? or + old.rows : 0);
  if (
    cel.cur &&
    c0 === oc &&
    r0 === or &&
    c1 - c0 === cel.cur.cols &&
    r1 - r0 === cel.cur.rows
  ) {
    return cel.cur;
  }
  const map: TileMap = {
    cells: new Uint32Array((c1 - c0) * (r1 - r0)),
    cols: c1 - c0,
    rows: r1 - r0,
    x: gx + c0 * tw,
    y: gy + r0 * th,
  };
  if (old) {
    copyCells(old, map, or - r0, oc - c0);
  }
  cel.cur = map;
  return map;
};

const checkTileRows: (
  rows: unknown,
  values: Map<string, number>
) => asserts rows is string[] = (rows, values) => {
  if (!Array.isArray(rows) || rows.some((r) => typeof r !== "string")) {
    throw new TypeError("tiles: rows must be an array of strings.");
  }
  for (const [j, row] of rows.entries()) {
    for (const ch of row as string) {
      if (ch !== "." && ch !== " " && !values.has(ch)) {
        throw new Error(
          `tiles: row ${j} uses key ${JSON.stringify(ch)}, which is not in keys (${[...values.keys()].join("") || "none"}). Use "." or space to skip a cell.`
        );
      }
    }
  }
};

/**
 * Places tiles one character per grid cell, map-style: "." and space skip. (x, y) is the top-left cell, in tiles;
 * cell (0, 0) holds pixel (0, 0). Returns the cells changed and the cells dropped outside the canvas.
 */
export const placeTiles = (
  ts: Tileset,
  cel: TileCel,
  w: number,
  h: number,
  keys: unknown,
  rows: unknown,
  { x = 0, y = 0 }: TilesOptions = {}
): { changed: number; clipped: number } => {
  if (!Number.isInteger(x) || !Number.isInteger(y)) {
    throw new TypeError(`tiles: x and y are whole tiles, got ${x}, ${y}.`);
  }
  const values = cellValues(keys, ts);
  checkTileRows(rows, values);
  const [cols, nrows] = gridSize(ts, cel, w, h);
  const map = editable(ts, cel, w, h);
  const [gx, gy] = gridStart(ts, cel);
  const dc = Math.round((gx - map.x) / ts.grid[0]);
  const dr = Math.round((gy - map.y) / ts.grid[1]);
  let changed = 0;
  let clipped = 0;
  for (const [j, row] of rows.entries()) {
    let i = 0;
    for (const ch of row) {
      const value = values.get(ch);
      const c = x + i;
      const r = y + j;
      i += 1;
      if (value === undefined) {
        continue;
      }
      if (c < 0 || r < 0 || c >= cols || r >= nrows) {
        clipped += 1;
        continue;
      }
      const at = (r + dr) * map.cols + c + dc;
      if (c + dc >= map.cols || r + dr >= map.rows) {
        throw new Error(`tiles: cell (${c}, ${r}) is outside the cel's map.`);
      }
      if (map.cells[at] !== value) {
        map.cells[at] = value;
        changed += 1;
      }
    }
  }
  cel.version += 1;
  return { changed, clipped };
};

/** The cel's tile indexes over the canvas grid, and its flipped cells. */
export const readTiles = (
  ts: Tileset,
  cel: TileCel,
  w: number,
  h: number
): TileRows => {
  const [cols, nrows] = gridSize(ts, cel, w, h);
  const [gx, gy] = gridStart(ts, cel);
  const map = cel.cur ?? cel.base;
  const out: TileRows = { flips: [], rows: [] };
  for (let r = 0; r < nrows; r += 1) {
    const row: number[] = [];
    for (let c = 0; c < cols; c += 1) {
      let value = 0;
      if (map) {
        const mc = Math.round((gx - map.x) / ts.grid[0]) + c;
        const mr = Math.round((gy - map.y) / ts.grid[1]) + r;
        if (mc >= 0 && mr >= 0 && mc < map.cols && mr < map.rows) {
          value = map.cells[mr * map.cols + mc];
        }
      }
      row.push(value & TILE_INDEX);
      const flip = flipName(value);
      if (flip) {
        out.flips.push([c, r, flip]);
      }
    }
    out.rows.push(row);
  }
  return out;
};

/** The tiles of a map by the pixel each cell starts at; empty cells are left out. */
const placed = (ts: Tileset, m: TileMap | null): Map<string, number> => {
  const out = new Map<string, number>();
  if (!m) {
    return out;
  }
  for (let i = 0; i < m.cells.length; i += 1) {
    if (m.cells[i]) {
      const x = m.x + (i % m.cols) * ts.grid[0];
      const y = m.y + Math.floor(i / m.cols) * ts.grid[1];
      out.set(`${x},${y}`, m.cells[i]);
    }
  }
  return out;
};

/** Whether two maps put the same tiles in the same places, whatever empty cells they hold around them. */
export const sameMap = (
  ts: Tileset,
  a: TileMap | null,
  b: TileMap | null
): boolean => {
  const pa = placed(ts, a);
  const pb = placed(ts, b);
  return pa.size === pb.size && [...pa].every(([k, v]) => pb.get(k) === v);
};

export const hasTiles = (cel: TileCel): boolean =>
  Boolean((cel.cur ?? cel.base)?.cells.some((v) => (v & TILE_INDEX) !== 0));

const equalBytes = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** Indexes of the tiles the program added or changed. */
export const changedTiles = (ts: Tileset): number[] => {
  const out: number[] = [];
  for (let i = 1; i < ts.tiles.length; i += 1) {
    const b = ts.base[i];
    if (!b || !equalBytes(b.rgba, ts.tiles[i])) {
      out.push(i);
    }
  }
  return out;
};

/** A tile's RGBA for the program to change; index `tiles.length` adds a tile. Bumps the version. */
export const tileForWrite = (ts: Tileset, index: number): Uint8Array => {
  const n = ts.tiles.length;
  if (!Number.isInteger(index) || index < 1 || index > n) {
    throw new Error(
      `tileset: tile ${JSON.stringify(index)} does not exist; pass 1-${n - 1} to change a tile or ${n} to add one (tile 0 is always empty).`
    );
  }
  if (index === n) {
    ts.tiles.push(new Uint8Array(ts.grid[0] * ts.grid[1] * 4));
  }
  ts.version += 1;
  return ts.tiles[index];
};

/** Cells as Aseprite's TILEMAP Image.bytes: one little-endian uint32 per cell. */
export const cellBytes = (cells: Uint32Array): Uint8Array => {
  const out = new Uint8Array(cells.length * 4);
  const view = new DataView(out.buffer);
  for (const [i, v] of cells.entries()) {
    view.setUint32(i * 4, v, true);
  }
  return out;
};

export const cellsOf = (bytes: Uint8Array): Uint32Array => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Uint32Array(bytes.byteLength / 4);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = view.getUint32(i * 4, true);
  }
  return out;
};
