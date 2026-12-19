// Every per-pixel loop. A Canvas is one full-canvas RGBA cel; ops overwrite (no blending) and return the
// number of pixels whose visible value changed. All alpha-0 pixels count as the same colour.
import { MAX_CANVAS, wholeNumber } from "./check.ts";
import type { OptionKeys } from "./check.ts";
import {
  normHex,
  parseHex,
  formatHex,
  rgbToOklch,
  oklchToRgb,
  hueToward,
  nearestColor,
  SHADOW_HUE,
  colorList,
} from "./color.ts";
import { resample } from "./rotsprite.ts";
import type { Linear, Method } from "./rotsprite.ts";

/** One full-canvas RGBA cel, row-major. */
export interface Canvas {
  width: number;
  height: number;
  data: Uint8Array;
  /** Opaque pixels that drawing calls tried to put outside the canvas. */
  clipped?: number;
}
export type Rect = [x: number, y: number, w: number, h: number];
/** A rect clipped to the canvas: [x0, y0, x1, y1), possibly empty. */
export type Bounds = [x0: number, y0: number, x1: number, y1: number];
export type Rgba = readonly [r: number, g: number, b: number, a: number];
export type Flip = "h" | "v" | "hv";
/** One-character keys to colour strings. */
export type Palette = Record<string, string>;
export type OutlineMode = "selective" | "outside" | "inside";

export interface MapOptions {
  x?: number;
  y?: number;
  flip?: Flip;
}
export const MAP_OPTIONS = {
  flip: true,
  x: true,
  y: true,
} satisfies OptionKeys<MapOptions>;
export interface FillOptions {
  fill?: boolean;
}
export const FILL_OPTIONS = { fill: true } satisfies OptionKeys<FillOptions>;
export interface RectOptions {
  rect?: Rect;
}
export const RECT_OPTIONS = { rect: true } satisfies OptionKeys<RectOptions>;
export interface ShiftOptions extends RectOptions {
  /** Pixels that leave one edge of the rect (or canvas) come back on the other. */
  wrap?: boolean;
}
export const SHIFT_OPTIONS = {
  rect: true,
  wrap: true,
} satisfies OptionKeys<ShiftOptions>;
export interface OutlineOptions extends RectOptions {
  mode?: OutlineMode;
  strength?: number;
  /** selective: each derived colour becomes the nearest of these (OKLab). */
  palette?: readonly string[] | Palette;
  /** selective: where the light comes from, as [dx, dy]; [-1, -1] (top-left) by default. */
  light?: readonly [dx: number, dy: number];
}
export const OUTLINE_OPTIONS = {
  light: true,
  mode: true,
  palette: true,
  rect: true,
  strength: true,
} satisfies OptionKeys<OutlineOptions>;
/**
 * Transforms, applied in this order: flip, then rotate (degrees, clockwise), then scale. Right angles with
 * whole-number scales are exact; any other angle or scale resamples with `method` (default "rotsprite").
 */
export interface TransformOptions {
  flip?: Flip;
  rotate?: number;
  scale?: number | readonly [sx: number, sy: number];
  method?: Method;
}
export interface CopyOptions extends RectOptions, TransformOptions {
  x?: number;
  y?: number;
  /** A source pixel (sprite or image coordinates, like rect) to turn about; it lands on (x, y). */
  pivot?: readonly [x: number, y: number];
}
export const COPY_OPTIONS = {
  flip: true,
  method: true,
  pivot: true,
  rect: true,
  rotate: true,
  scale: true,
  x: true,
  y: true,
} satisfies OptionKeys<CopyOptions>;
export type DitherPattern = "bayer2" | "bayer4" | "bayer8" | "checker";
export interface DitherOptions {
  /** Share of pixels that get colorB, 0..1; default 0.5. */
  ratio?: number;
  /** Ramp from colorA to colorB across the rect: "h" left to right, "v" top to bottom. */
  gradient?: "h" | "v";
  pattern?: DitherPattern;
}
export const DITHER_OPTIONS = {
  gradient: true,
  pattern: true,
  ratio: true,
} satisfies OptionKeys<DitherOptions>;
export interface ReadOptions extends RectOptions {
  palette?: Palette;
}
export const READ_OPTIONS = {
  palette: true,
  rect: true,
} satisfies OptionKeys<ReadOptions>;
/** The `map` format: a palette and one string per row. */
export interface PixelRows {
  palette: Palette;
  rows: string[];
}
export type Point = [x: number, y: number, color: string];

const CLEAR: Rgba = [0, 0, 0, 0];
const OUTLINE_MODES = new Set<string>(["selective", "outside", "inside"]);
export const SKIP_CHARS = new Set([".", " "]);
// Keys that `read` hands out. Quote and backslash are absent so rows stay cheap to escape in JSON.
const MAP_KEYS = [
  ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#$%&*+-/:;<=>?@^_~!|()[]{},'`",
];

export const blank = (width: number, height: number): Canvas => ({
  data: new Uint8Array(width * height * 4),
  height,
  width,
});

// The colour may be anything a program passed; parseHex validates it.
const rgba = (c: unknown): Rgba => {
  const [r, g, b, a] = parseHex(c);
  return a === 0 ? CLEAR : [r, g, b, a];
};

const putRgba = (
  cv: Canvas,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number
): 0 | 1 => {
  if (x < 0 || y < 0 || x >= cv.width || y >= cv.height) {
    if (a !== 0) {
      cv.clipped = (cv.clipped ?? 0) + 1;
    }
    return 0;
  }
  const d = cv.data;
  const i = (y * cv.width + x) * 4;
  if (
    a === 0
      ? d[i + 3] === 0
      : d[i] === r && d[i + 1] === g && d[i + 2] === b && d[i + 3] === a
  ) {
    return 0;
  }
  d[i] = r;
  d[i + 1] = g;
  d[i + 2] = b;
  d[i + 3] = a;
  return 1;
};

const put = (cv: Canvas, x: number, y: number, [r, g, b, a]: Rgba): 0 | 1 =>
  putRgba(cv, x, y, r, g, b, a);

/** 32-bit key of the pixel at byte offset i (0xRRGGBBAA); every transparent pixel is 0. */
export const keyAt = (d: Uint8Array, i: number): number =>
  d[i + 3] === 0
    ? 0
    : ((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]) >>> 0;
const OPAQUE = 0xff;
const keyOf = ([r, g, b, a]: Rgba): number =>
  a === 0 ? 0 : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;

const unpackKey = (key: number): [number, number, number, number] => [
  key >>> 24,
  (key >>> 16) & 0xff,
  (key >>> 8) & 0xff,
  key & 0xff,
];
/** The key keyAt gives a pixel of this colour. */
export const colorKey = (c: unknown): number => keyOf(rgba(c));
export const keyHex = (key: number): string => formatHex(unpackKey(key));

const checkRect = (r: unknown): Rect => {
  if (
    !Array.isArray(r) ||
    r.length !== 4 ||
    !r.every((v) => Number.isInteger(v))
  ) {
    throw new Error(
      `rect must be [x, y, width, height] in whole pixels, got ${JSON.stringify(r)}.`
    );
  }
  const [x, y, w, h]: number[] = r;
  return [x, y, w, h];
};

/** Clip a rect to the canvas; no rect means the whole canvas. */
export const clip = (cv: Canvas, r?: unknown): Bounds => {
  if (r === undefined || r === null) {
    return [0, 0, cv.width, cv.height];
  }
  const [x, y, w, h] = checkRect(r);
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  return [
    x0,
    y0,
    Math.max(x0, Math.min(cv.width, x + w)),
    Math.max(y0, Math.min(cv.height, y + h)),
  ];
};

export const flipRows = (rows: string[], flip?: Flip): string[] => {
  const horizontal = flip === "h" || flip === "hv";
  const vertical = flip === "v" || flip === "hv";
  const width = Math.max(0, ...rows.map((r) => [...r].length));
  const mirrored = horizontal
    ? rows.map((r) => [...r.padEnd(width, ".")].toReversed().join(""))
    : rows;
  return vertical ? mirrored.toReversed() : mirrored;
};

const missingPaletteKeys = (
  rows: string[],
  colors: Map<string, Rgba>
): Set<string> | undefined => {
  let missing: Set<string> | undefined;
  for (const row of rows) {
    for (const ch of row) {
      if (ch !== "." && ch !== " " && !colors.has(ch)) {
        missing ??= new Set();
        missing.add(ch);
      }
    }
  }
  return missing;
};

/**
 * Pixel map: one character per pixel. "." and " " leave the pixel; a key mapped to "#00000000" erases.
 * Validates every character before writing, so a bad map changes nothing.
 */
export const map = (
  cv: Canvas,
  palette: Palette | undefined,
  rows: string[],
  { x = 0, y = 0, flip }: MapOptions = {}
): number => {
  const colors = new Map<string, Rgba>();
  for (const [k, c] of Object.entries(palette ?? {})) {
    colors.set(k, rgba(c));
  }
  const oriented = flip ? flipRows(rows, flip) : rows;
  const missing = missingPaletteKeys(oriented, colors);
  if (missing?.size) {
    throw new Error(
      `Characters not in palette: ${[...missing].map((c) => JSON.stringify(c)).join(", ")}. ` +
        `Palette keys: ${[...colors.keys()].join("") || "(none)"}; use '.' or space for "leave unchanged".`
    );
  }
  let n = 0;
  for (let j = 0; j < oriented.length; j += 1) {
    const row = oriented[j];
    let i = 0;
    for (const ch of row) {
      if (ch !== "." && ch !== " ") {
        const c = colors.get(ch);
        if (c) {
          n += putRgba(cv, x + i, y + j, c[0], c[1], c[2], c[3]);
        }
      }
      i += 1;
    }
  }
  return n;
};

export const px = (cv: Canvas, points: Point[]): number => {
  const cache = new Map<string, Rgba>();
  const col = (c: string): Rgba => {
    let v = cache.get(c);
    if (!v) {
      v = rgba(c);
      cache.set(c, v);
    }
    return v;
  };
  for (const p of points) {
    col(p[2]);
  }
  let n = 0;
  for (const [x, y, c] of points) {
    n += put(cv, x, y, col(c));
  }
  return n;
};

export interface LineOptions {
  /** [run, rise]: draw equal steps of run px across and rise px down (one of them 1) instead of Bresenham. */
  slope?: [run: number, rise: number];
}
export const LINE_OPTIONS = { slope: true } satisfies OptionKeys<LineOptions>;

/** Calls visit for each pixel of the Bresenham line, both ends inclusive. */
const bresenham = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  visit: (x: number, y: number) => void
): void => {
  const dx = Math.abs(x1 - x0);
  const dy = -Math.abs(y1 - y0);
  const sx = x0 < x1 ? 1 : -1;
  const sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  let x = x0;
  let y = y0;
  for (;;) {
    visit(x, y);
    if (x === x1 && y === y1) {
      return;
    }
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
};

/** Pixels per row (a shallow line) or per column (a steep one) of the line line() draws, in drawing order. */
export const lineRuns = (
  x0: number,
  y0: number,
  x1: number,
  y1: number
): number[] => {
  const steep = Math.abs(y1 - y0) > Math.abs(x1 - x0);
  const runs: number[] = [];
  let last = Number.NaN;
  bresenham(x0, y0, x1, y1, (x, y) => {
    const minor = steep ? x : y;
    if (minor === last) {
      runs[runs.length - 1] += 1;
    } else {
      runs.push(1);
      last = minor;
    }
  });
  return runs;
};

/** The most common value, the larger one on a tie. */
const commonest = (values: readonly number[]): number => {
  const counts = new Map<number, number>();
  for (const v of values) {
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  let [best] = values;
  for (const [v, n] of counts) {
    const top = counts.get(best) ?? 0;
    if (n > top || (n === top && v > best)) {
      best = v;
    }
  }
  return best;
};

/**
 * A warning when an end run of the line is shorter than every inner run ((0,0)-(6,3) has runs 1,2,2,2), with
 * an end point that gives equal runs, or the slope option when none does (3:1 and shallower); else null.
 */
export const lineWarning = (
  x0: number,
  y0: number,
  x1: number,
  y1: number
): string | null => {
  const runs = lineRuns(x0, y0, x1, y1);
  const inner = runs.slice(1, -1);
  const shortest = Math.min(...inner);
  if (
    inner.length === 0 ||
    (runs[0] >= shortest && (runs.at(-1) ?? 0) >= shortest)
  ) {
    return null;
  }
  const steep = Math.abs(y1 - y0) > Math.abs(x1 - x0);
  const step = commonest(inner);
  const sx = x1 < x0 ? -1 : 1;
  const sy = y1 < y0 ? -1 : 1;
  const has = `line (${x0},${y0})-(${x1},${y1}) has runs ${runs.join(",")}`;
  for (let d = 1; d <= step; d += 1) {
    for (const sign of [1, -1]) {
      const ex = steep ? x1 : x1 + sign * d * sx;
      const ey = steep ? y1 + sign * d * sy : y1;
      const better = lineRuns(x0, y0, ex, ey);
      if (better.length === runs.length && better.every((r) => r === step)) {
        return `${has}; (${x0},${y0})-(${ex},${ey}) gives ${better.join(",")}`;
      }
    }
  }
  const slope = steep ? `[1, ${step}]` : `[${step}, 1]`;
  return `${has}; no end point gives equal runs of ${step}, so pass { slope: ${slope} }`;
};

const slopeOf = (slope: unknown): [run: number, rise: number] => {
  if (
    !Array.isArray(slope) ||
    slope.length !== 2 ||
    !slope.every((v) => Number.isInteger(v) && v >= 1) ||
    Math.min(slope[0], slope[1]) !== 1
  ) {
    throw new Error(
      `line: slope must be [run, rise] with one of them 1, such as [2, 1] or [1, 3], got ${JSON.stringify(slope)}.`
    );
  }
  return [slope[0], slope[1]];
};

/**
 * Bresenham, both ends inclusive. With slope: [run, rise], equal steps of run px across and rise px down from
 * (x0, y0) toward (x1, y1), stopping at the last whole step inside the two ends.
 */
export const line = (
  cv: Canvas,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  color: string,
  o: LineOptions = {}
): number => {
  const c = rgba(color);
  let n = 0;
  if (o.slope === undefined) {
    bresenham(x0, y0, x1, y1, (x, y) => {
      n += put(cv, x, y, c);
    });
    return n;
  }
  const [run, rise] = slopeOf(o.slope);
  const sx = x1 < x0 ? -1 : 1;
  const sy = y1 < y0 ? -1 : 1;
  const steps = Math.min(
    Math.floor((Math.abs(x1 - x0) + 1) / run),
    Math.floor((Math.abs(y1 - y0) + 1) / rise)
  );
  if (steps === 0) {
    throw new Error(
      `line: slope [${run}, ${rise}] needs at least ${run} px across and ${rise} down; (${x0},${y0})-(${x1},${y1}) is ${Math.abs(x1 - x0) + 1} by ${Math.abs(y1 - y0) + 1}.`
    );
  }
  for (let k = 0; k < steps; k += 1) {
    for (let i = 0; i < run * rise; i += 1) {
      n += put(
        cv,
        x0 + sx * (k * run + (rise === 1 ? i : 0)),
        y0 + sy * (k * rise + (rise === 1 ? 0 : i)),
        c
      );
    }
  }
  return n;
};

export const rect = (
  cv: Canvas,
  r: Rect,
  color: string,
  { fill: filled = false }: FillOptions = {}
): number => {
  const c = rgba(color);
  const [x0, y0, x1, y1] = clip(cv, r);
  const [rx, ry, rw, rh] = r;
  let n = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (
        filled ||
        x === rx ||
        y === ry ||
        x === rx + rw - 1 ||
        y === ry + rh - 1
      ) {
        n += put(cv, x, y, c);
      }
    }
  }
  return n;
};

/** Zingl's ellipse-in-rectangle, the algorithm Aseprite's ellipse tool uses. Calls `plot` for every edge pixel. */
const ellipseEdge = (
  [x, y, w, h]: Rect,
  plot: (px: number, py: number) => void
): void => {
  let x0 = x;
  let x1 = x + w - 1;
  let y0 = y;
  let y1 = y + h - 1;
  const a = Math.abs(x1 - x0);
  const b = Math.abs(y1 - y0);
  const b1 = b & 1;
  let dx = 4 * (1 - a) * b * b;
  let dy = 4 * (b1 + 1) * a * a;
  let err = dx + dy + b1 * a * a;
  y0 += Math.floor((b + 1) / 2);
  y1 = y0 - b1;
  const stepX = 8 * a * a;
  const stepY = 8 * b * b;
  do {
    plot(x1, y0);
    plot(x0, y0);
    plot(x0, y1);
    plot(x1, y1);
    const e2 = 2 * err;
    if (e2 <= dy) {
      y0 += 1;
      y1 -= 1;
      dy += stepX;
      err += dy;
    }
    if (e2 >= dx || 2 * err > dy) {
      x0 += 1;
      x1 -= 1;
      dx += stepY;
      err += dx;
    }
  } while (x0 <= x1);
  // Flat ellipses (a = 1) stop early: finish the tips.
  while (y0 - y1 <= b) {
    plot(x0 - 1, y0);
    plot(x1 + 1, y0);
    y0 += 1;
    plot(x0 - 1, y1);
    plot(x1 + 1, y1);
    y1 -= 1;
  }
};

/** Ellipse inscribed in rect [x, y, w, h]. */
export const ellipse = (
  cv: Canvas,
  r: Rect,
  color: string,
  { fill: filled = false }: FillOptions = {}
): number => {
  const box = checkRect(r);
  const c = rgba(color);
  if (box[2] <= 0 || box[3] <= 0) {
    return 0;
  }
  const spans = new Map<number, [min: number, max: number]>();
  const points: [x: number, y: number][] = [];
  ellipseEdge(box, (x, y) => {
    points.push([x, y]);
    const s = spans.get(y);
    if (s) {
      s[0] = Math.min(s[0], x);
      s[1] = Math.max(s[1], x);
    } else {
      spans.set(y, [x, x]);
    }
  });
  let n = 0;
  if (filled) {
    for (const [y, [a, b]] of spans) {
      for (let x = a; x <= b; x += 1) {
        n += put(cv, x, y, c);
      }
    }
  } else {
    for (const [x, y] of points) {
      n += put(cv, x, y, c);
    }
  }
  return n;
};

/**
 * Contiguous (4-neighbour) flood fill of the exact colour at (x, y). With `within`, the flood never crosses its
 * 0 pixels; the caller checks that (x, y) is inside it.
 */
export const fill = (
  cv: Canvas,
  x: number,
  y: number,
  color: string,
  within?: Uint8Array
): number => {
  const { width: w, height: h, data: d } = cv;
  if (x < 0 || y < 0 || x >= w || y >= h) {
    return 0;
  }
  const c = rgba(color);
  const target = keyAt(d, (y * w + x) * 4);
  if (target === keyOf(c)) {
    return 0;
  }
  const [cr, cg, cb, ca] = c;
  // Pixels outside `within` count as already seen, so the flood never crosses them.
  const seen = within ? within.map((v) => v ^ 1) : new Uint8Array(w * h);
  const stack = [y * w + x];
  seen[y * w + x] = 1;
  let n = 0;
  for (let p = stack.pop(); p !== undefined; p = stack.pop()) {
    const px0 = p % w;
    const py0 = (p - px0) / w;
    n += putRgba(cv, px0, py0, cr, cg, cb, ca);
    if (px0 + 1 < w) {
      const q = p + 1;
      if (!seen[q] && keyAt(d, q * 4) === target) {
        seen[q] = 1;
        stack.push(q);
      }
    }
    if (px0 > 0) {
      const q = p - 1;
      if (!seen[q] && keyAt(d, q * 4) === target) {
        seen[q] = 1;
        stack.push(q);
      }
    }
    if (py0 + 1 < h) {
      const q = p + w;
      if (!seen[q] && keyAt(d, q * 4) === target) {
        seen[q] = 1;
        stack.push(q);
      }
    }
    if (py0 > 0) {
      const q = p - w;
      if (!seen[q] && keyAt(d, q * 4) === target) {
        seen[q] = 1;
        stack.push(q);
      }
    }
  }
  return n;
};

const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;
const AROUND = [...SIDES, [1, 1], [-1, 1], [1, -1], [-1, -1]] as const;

/** outline({ palette }): each derived colour becomes its nearest palette entry; no palette keeps it. */
const snapper = (
  palette: readonly string[] | Palette | undefined
): ((c: Rgba) => Rgba) => {
  if (palette === undefined) {
    return (c) => c;
  }
  const list = colorList("outline: palette", palette);
  const nearest = nearestColor(list);
  if (nearest(0, 0, 0, 255) === -1) {
    throw new Error("outline: palette needs at least one visible colour.");
  }
  return ([r, g, b, a]) => rgba(list[nearest(r, g, b, a)]);
};

/** outline's `light` as two finite numbers, not both 0. */
const lightVector = (light: unknown): readonly [number, number] => {
  if (
    !Array.isArray(light) ||
    light.length !== 2 ||
    !light.every((v) => typeof v === "number" && Number.isFinite(v)) ||
    (light[0] === 0 && light[1] === 0)
  ) {
    throw new Error(
      `outline: light must be [dx, dy], the direction the light comes from, such as [-1, -1] for top-left; got ${JSON.stringify(light)}.`
    );
  }
  return [light[0], light[1]];
};

/**
 * 1 px outline around everything opaque (alpha >= 128 counts as solid).
 * selective: outside the shape, each pixel derived from the fill it borders (darker and cooler on the shadow side,
 * lighter facing the light, top-left unless `light` says otherwise); `color` is unused; with `palette`, each derived
 * colour snaps to its nearest entry. outside / inside: `color` outside or on the edge (`palette` and `light` do not
 * change it).
 */
export const outline = (
  cv: Canvas,
  color: string | undefined,
  {
    mode = "selective",
    rect: r,
    strength = 0.6,
    palette,
    light = [-1, -1],
  }: OutlineOptions = {}
): number => {
  if (!OUTLINE_MODES.has(mode)) {
    throw new Error(
      `outline mode must be selective, outside or inside, got ${JSON.stringify(mode)}.`
    );
  }
  const [lx, ly] = lightVector(light);
  const { width: w, height: h, data: d } = cv;
  const alphaAt = (x: number, y: number): number =>
    x < 0 || y < 0 || x >= w || y >= h ? 0 : d[(y * w + x) * 4 + 3];
  const isSolid = (x: number, y: number) => alphaAt(x, y) >= 128;
  const touchesEmpty = (x: number, y: number) =>
    SIDES.some(([dx, dy]) => !isSolid(x + dx, y + dy));
  const touchesSolid = (x: number, y: number) =>
    SIDES.some(([dx, dy]) => isSolid(x + dx, y + dy));
  const wanted =
    mode === "inside"
      ? (x: number, y: number) => isSolid(x, y) && touchesEmpty(x, y)
      : (x: number, y: number) => alphaAt(x, y) === 0 && touchesSolid(x, y);
  const flat = mode === "selective" ? null : rgba(color);
  const snap = snapper(palette);
  const [x0, y0, x1, y1] = clip(cv, r);

  // Derived from the fill the pixel borders: its commonest solid neighbour, shaded by which side the shape lies on.
  const votes = new Map<number, number>();
  const shadeCache = new Map<number, Rgba>();
  const shaded = (x: number, y: number): Rgba | null => {
    votes.clear();
    let pullX = 0;
    let pullY = 0;
    for (const [dx, dy] of AROUND) {
      if (!isSolid(x + dx, y + dy)) {
        continue;
      }
      const i = ((y + dy) * w + x + dx) * 4;
      const rgbKey = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
      votes.set(rgbKey, (votes.get(rgbKey) ?? 0) + 1);
      pullX += dx;
      pullY += dy;
    }
    let bestKey = -1;
    let bestCount = 0;
    for (const [rgbKey, count] of votes) {
      if (count > bestCount) {
        bestKey = rgbKey;
        bestCount = count;
      }
    }
    if (bestKey === -1) {
      return null;
    }
    // The shape lies away from the light, so this edge faces it. With [-1, -1]: the shape lies right or below.
    const towardLight = pullX * lx + pullY * ly < 0;
    const cacheKey = bestKey * 2 + (towardLight ? 1 : 0);
    const cached = shadeCache.get(cacheKey);
    if (cached) {
      return cached;
    }
    const [L, C, hue] = rgbToOklch(
      (bestKey >> 16) & 0xff,
      (bestKey >> 8) & 0xff,
      bestKey & 0xff
    );
    const factor = 1 - strength * (towardLight ? 0.35 : 0.85);
    const [sr, sg, sb] = oklchToRgb(
      L * factor,
      C * 1.1,
      towardLight ? hue : hueToward(hue, SHADOW_HUE, 20)
    );
    const out = snap([sr, sg, sb, 255]);
    shadeCache.set(cacheKey, out);
    return out;
  };

  const planned: [x: number, y: number, c: Rgba][] = [];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (!wanted(x, y)) {
        continue;
      }
      const c = flat ?? shaded(x, y);
      if (c) {
        planned.push([x, y, c]);
      }
    }
  }
  if (mode !== "inside") {
    // Solid pixels on the canvas edge want an outline pixel just outside it. Counted before the outline is
    // written, so the outline's own pixels on the edge do not count.
    const inRect = (x: number, y: number): boolean =>
      !r || (x >= r[0] && y >= r[1] && x < r[0] + r[2] && y < r[1] + r[3]);
    let lost = 0;
    const check = (sx: number, sy: number, x: number, y: number): void => {
      if (isSolid(sx, sy) && inRect(x, y)) {
        lost += 1;
      }
    };
    for (let x = 0; x < w; x += 1) {
      check(x, 0, x, -1);
      check(x, h - 1, x, h);
    }
    for (let y = 0; y < h; y += 1) {
      check(0, y, -1, y);
      check(w - 1, y, w, y);
    }
    if (lost) {
      cv.clipped = (cv.clipped ?? 0) + lost;
    }
  }
  // Applied after planning so one pixel's colour never feeds the next one's.
  let n = 0;
  for (const [x, y, c] of planned) {
    n += put(cv, x, y, c);
  }
  return n;
};

/** The pixels of rect as a new Canvas; parts outside the canvas are transparent. */
export const crop = (cv: Canvas, r: Rect): Canvas => {
  const [rx, ry, rw, rh] = checkRect(r);
  const out = blank(Math.max(0, rw), Math.max(0, rh));
  const [x0, y0, x1, y1] = clip(cv, r);
  for (let y = y0; y < y1; y += 1) {
    out.data.set(
      cv.data.subarray((y * cv.width + x0) * 4, (y * cv.width + x1) * 4),
      ((y - ry) * out.width + (x0 - rx)) * 4
    );
  }
  return out;
};

const FLIPS = new Set<unknown>(["h", "v", "hv"]);
const METHODS = new Set<unknown>(["rotsprite", "nearest"]);
// Keeps a size such as 5 * 1.2 (6.000000000000001) from rounding up to 7.
const SNUG = 1e-6;

interface Turn {
  flip: Flip | undefined;
  /** Degrees clockwise, 0 <= angle < 360. */
  angle: number;
  sx: number;
  sy: number;
  method: Method;
}

const shown = (v: unknown): string =>
  typeof v === "number" ? String(v) : JSON.stringify(v);
const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const positive = (v: unknown): v is number => finite(v) && v > 0;

/** A falsy option means "not set", so `flip: cond && "h"` and `rotate: swinging && 30` work. */
const turnOptions = (o: TransformOptions): Turn => {
  const flip = o.flip || undefined;
  const rotate: unknown = o.rotate || 0;
  const scale: unknown = o.scale || 1;
  const method = o.method || "rotsprite";
  if (flip !== undefined && !FLIPS.has(flip)) {
    throw new Error(
      `flip must be "h", "v" or "hv", got ${JSON.stringify(flip)}.`
    );
  }
  if (!finite(rotate)) {
    throw new Error(
      `rotate must be an angle in degrees (clockwise), got ${shown(rotate)}.`
    );
  }
  const [sx, sy]: unknown[] = Array.isArray(scale) ? scale : [scale, scale];
  if (
    (Array.isArray(scale) && scale.length !== 2) ||
    !positive(sx) ||
    !positive(sy)
  ) {
    throw new Error(
      `scale must be a number > 0 or [sx, sy] of numbers > 0, got ${shown(scale)}.`
    );
  }
  if (!METHODS.has(method)) {
    throw new Error(
      `method must be "rotsprite" or "nearest", got ${JSON.stringify(method)}.`
    );
  }
  return { angle: ((rotate % 360) + 360) % 360, flip, method, sx, sy };
};

/** Right angles with whole-number scales move whole pixels, with no resampling. */
const isExact = ({ angle, sx, sy }: Turn): boolean =>
  angle % 90 === 0 && Number.isInteger(sx) && Number.isInteger(sy);

const checkSize = (w: number, h: number): void => {
  if (w > MAX_CANVAS || h > MAX_CANVAS) {
    throw new Error(
      `rotate and scale would make the part ${w}x${h} pixels, over the ${MAX_CANVAS} limit per side.`
    );
  }
};

/** Flip, right-angle turn and whole-number scale, moving pixels exactly. Width and height swap at 90 and 270. */
const exactTransform = (cv: Canvas, { flip, angle, sx, sy }: Turn): Canvas => {
  const { width: w, height: h, data: d } = cv;
  const fh = flip === "h" || flip === "hv";
  const fv = flip === "v" || flip === "hv";
  const turned = angle === 90 || angle === 270;
  const ow = (turned ? h : w) * sx;
  const oh = (turned ? w : h) * sy;
  checkSize(ow, oh);
  const out = blank(ow, oh);
  for (let y = 0; y < oh; y += 1) {
    const ry = Math.floor(y / sy);
    for (let x = 0; x < ow; x += 1) {
      const rx = Math.floor(x / sx);
      // (rx, ry) in the rotated image -> (fx, fy) in the flipped image.
      let fx = rx;
      let fy = ry;
      if (angle === 90) {
        fx = ry;
        fy = h - 1 - rx;
      } else if (angle === 180) {
        fx = w - 1 - rx;
        fy = h - 1 - ry;
      } else if (angle === 270) {
        fx = w - 1 - ry;
        fy = rx;
      }
      const ix = fh ? w - 1 - fx : fx;
      const iy = fv ? h - 1 - fy : fy;
      out.data.set(
        d.subarray((iy * w + ix) * 4, (iy * w + ix) * 4 + 4),
        (y * ow + x) * 4
      );
    }
  }
  return out;
};

// cos and sin of 0, 90, 180 and 270 degrees, exact, so a right-angle turn moves whole pixels.
const RIGHT = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
] as const;

/** The forward map (scale · rotate · flip, y down so positive angles turn clockwise) and its inverse. */
const linear = ({
  angle,
  flip,
  sx,
  sy,
}: Turn): { fwd: Linear; inv: Linear } => {
  const r = (angle * Math.PI) / 180;
  const [c, s] =
    angle % 90 === 0 ? RIGHT[angle / 90] : [Math.cos(r), Math.sin(r)];
  const fx = flip === "h" || flip === "hv" ? -1 : 1;
  const fy = flip === "v" || flip === "hv" ? -1 : 1;
  return {
    fwd: [sx * c * fx, -sx * s * fy, sy * s * fx, sy * c * fy],
    inv: [(fx * c) / sx, (fx * s) / sy, (-fy * s) / sx, (fy * c) / sy],
  };
};

/** The part turned and scaled into its bounding box, rounded up to whole pixels and centred in it. */
const freeTransform = (
  cv: Canvas,
  t: Turn
): { out: Canvas; inside?: Uint8Array } => {
  const { width: w, height: h } = cv;
  if (!w || !h) {
    return { out: blank(0, 0) };
  }
  const { fwd, inv } = linear(t);
  const [a, b, c, d] = fwd;
  const ow = Math.ceil(Math.abs(a) * w + Math.abs(b) * h - SNUG);
  const oh = Math.ceil(Math.abs(c) * w + Math.abs(d) * h - SNUG);
  checkSize(ow, oh);
  return resample(
    cv,
    inv,
    [w / 2, h / 2],
    [ow / 2, oh / 2],
    [0, 0, ow, oh],
    t.method
  );
};

/**
 * A new canvas: `cv` flipped, then rotated clockwise, then scaled. Right angles with whole-number scales move
 * whole pixels (90 and 270 swap width and height). Any other angle or scale resamples into the bounding box of
 * the result, rounded up to whole pixels, with `method`; pixels outside the turned rect stay transparent.
 */
export const transform = (
  cv: Canvas,
  options: TransformOptions = {}
): Canvas => {
  const t = turnOptions(options);
  return isExact(t) ? exactTransform(cv, t) : freeTransform(cv, t).out;
};

const checkPivot = (p: unknown): readonly [number, number] => {
  if (!Array.isArray(p) || p.length !== 2 || !p.every(finite)) {
    throw new Error(
      `pivot must be [x, y], a pixel in the source (the same coordinates as rect), got ${JSON.stringify(p)}.`
    );
  }
  return [p[0], p[1]];
};

interface Placed {
  out: Canvas;
  /** Pixels of `out` that the turned rect covers; absent when it covers all of them. */
  inside?: Uint8Array;
  ox: number;
  oy: number;
}

/**
 * The part turned about `pivot` (crop coordinates) so that the pivot pixel lands on pixel `to`. An exact turn
 * puts the top-left pixel of the pivot's block there; a free turn puts the pivot pixel's centre on `to`'s centre.
 */
const pivotTransform = (
  cv: Canvas,
  t: Turn,
  pivot: readonly [number, number],
  to: readonly [number, number]
): Placed => {
  const { fwd, inv } = linear(t);
  const from = [pivot[0] + 0.5, pivot[1] + 0.5] as const;
  const [a, b, c, d] = fwd;
  const du = from[0] - cv.width / 2;
  const dv = from[1] - cv.height / 2;
  if (isExact(t)) {
    const out = exactTransform(cv, t);
    // The pivot's block, relative to the centre of the turned part.
    const bx = out.width / 2 + a * du + b * dv - t.sx / 2;
    const by = out.height / 2 + c * du + d * dv - t.sy / 2;
    return { out, ox: to[0] - Math.round(bx), oy: to[1] - Math.round(by) };
  }
  const at = [to[0] + 0.5, to[1] + 0.5] as const;
  const xs: number[] = [];
  const ys: number[] = [];
  for (const [u, v] of [
    [0, 0],
    [cv.width, 0],
    [0, cv.height],
    [cv.width, cv.height],
  ]) {
    xs.push(at[0] + a * (u - from[0]) + b * (v - from[1]));
    ys.push(at[1] + c * (u - from[0]) + d * (v - from[1]));
  }
  const ox = Math.floor(Math.min(...xs) + SNUG);
  const oy = Math.floor(Math.min(...ys) + SNUG);
  const w = Math.max(0, Math.ceil(Math.max(...xs) - SNUG) - ox);
  const h = Math.max(0, Math.ceil(Math.max(...ys) - SNUG) - oy);
  checkSize(w, h);
  return { ...resample(cv, inv, from, at, [ox, oy, w, h], t.method), ox, oy };
};

/**
 * Copy pixels of `rect` in `src` (any cel, this one included) to `dst`. The rect is cut first, then flipped,
 * rotated and scaled. Without a pivot, (x, y) is the top-left of the result and defaults to the rect's corner.
 * With `pivot`, a pixel in `src`, the part turns about that pixel, which lands on (x, y); x and y default to the
 * pivot, so the part turns in place. Overwrites, transparent pixels included, but leaves alone the corners of
 * the result's box that a free turn does not cover.
 */
export const copy = (
  dst: Canvas,
  src: Canvas,
  { rect: r, x, y, pivot, ...how }: CopyOptions = {}
): number => {
  const [sx0, sy0, sx1, sy1] = clip(src, r);
  const t = turnOptions(how);
  const piece = crop(src, [sx0, sy0, sx1 - sx0, sy1 - sy0]);
  let placed: Placed;
  if (pivot) {
    const [pvx, pvy] = checkPivot(pivot);
    placed = pivotTransform(
      piece,
      t,
      [pvx - sx0, pvy - sy0],
      [x ?? pvx, y ?? pvy]
    );
  } else {
    const turned = isExact(t)
      ? { out: exactTransform(piece, t) }
      : freeTransform(piece, t);
    placed = { ...turned, ox: x ?? sx0, oy: y ?? sy0 };
  }
  const { out, inside, ox, oy } = placed;
  const o = out.data;
  let n = 0;
  for (let j = 0; j < out.height; j += 1) {
    for (let i = 0; i < out.width; i += 1) {
      const k = j * out.width + i;
      if (!inside || inside[k]) {
        n += putRgba(
          dst,
          ox + i,
          oy + j,
          o[k * 4],
          o[k * 4 + 1],
          o[k * 4 + 2],
          o[k * 4 + 3]
        );
      }
    }
  }
  return n;
};

// Ordered-dither threshold maps: each value is the rank of that cell, 0..n*n-1.
const BAYER2 = [
  [0, 2],
  [3, 1],
];
const BAYER4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
];
const BAYER8 = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
];
// Two levels only: below 1/4 all A, above 3/4 all B, a checkerboard between.
const CHECKER = [
  [0, 1],
  [1, 0],
];
export const DITHER_PATTERNS: Record<DitherPattern, readonly number[][]> = {
  bayer2: BAYER2,
  bayer4: BAYER4,
  bayer8: BAYER8,
  checker: CHECKER,
};

/** Share of colorB at step i of n: 0 at the first step, 1 at the last; a single step is the 50% mix. */
const ramp = (i: number, n: number): number => (n > 1 ? i / (n - 1) : 0.5);

/**
 * Fill rect with an ordered-dither mix of colorA and colorB. A pixel takes colorB when its threshold
 * (rank + 0.5) / levels is below the ratio. The map is indexed by canvas x and y, so neighbouring dithers tile.
 */
export const dither = (
  cv: Canvas,
  r: Rect,
  colorA: string,
  colorB: string,
  { ratio, gradient, pattern = "bayer4" }: DitherOptions = {}
): number => {
  const box = checkRect(r);
  const matrix = Object.hasOwn(DITHER_PATTERNS, pattern)
    ? DITHER_PATTERNS[pattern]
    : undefined;
  if (!matrix) {
    throw new Error(
      `dither pattern must be bayer2, bayer4, bayer8 or checker, got ${JSON.stringify(pattern)}.`
    );
  }
  if (gradient !== undefined && gradient !== "h" && gradient !== "v") {
    throw new Error(
      `dither gradient must be "h" or "v", got ${JSON.stringify(gradient)}.`
    );
  }
  if (gradient !== undefined && ratio !== undefined) {
    throw new Error("dither: pass ratio or gradient, not both.");
  }
  const flat = ratio ?? 0.5;
  if (typeof flat !== "number" || !(flat >= 0 && flat <= 1)) {
    throw new Error(
      `dither ratio must be a number from 0 to 1, got ${JSON.stringify(ratio)}.`
    );
  }
  const a = rgba(colorA);
  const b = rgba(colorB);
  const n = matrix.length;
  const levels = Math.max(...matrix.flat()) + 1;
  const [bx, by, bw, bh] = box;
  const [x0, y0, x1, y1] = clip(cv, box);
  let changed = 0;
  for (let y = y0; y < y1; y += 1) {
    const row = matrix[y % n];
    for (let x = x0; x < x1; x += 1) {
      let share = flat;
      if (gradient === "h") {
        share = ramp(x - bx, bw);
      } else if (gradient === "v") {
        share = ramp(y - by, bh);
      }
      changed += put(cv, x, y, (row[x % n] + 0.5) / levels < share ? b : a);
    }
  }
  return changed;
};

const clearRaw = (cv: Canvas, [x0, y0, x1, y1]: Bounds): void => {
  for (let y = y0; y < y1; y += 1) {
    cv.data.fill(0, (y * cv.width + x0) * 4, (y * cv.width + x1) * 4);
  }
};
const copyRaw = (dst: Canvas, src: Canvas, ox: number, oy: number): void => {
  const s = src.data;
  for (let j = 0; j < src.height; j += 1) {
    const row = j * src.width;
    for (let i = 0; i < src.width; i += 1) {
      const k = (row + i) * 4;
      putRgba(dst, ox + i, oy + j, s[k], s[k + 1], s[k + 2], s[k + 3]);
    }
  }
};

/** Moves the pixels of the bounds by (dx, dy), each coming back on the far side; returns pixels changed. */
const wrapShift = (
  cv: Canvas,
  dx: number,
  dy: number,
  [x0, y0, x1, y1]: Bounds
): number => {
  if (!(Number.isInteger(dx) && Number.isInteger(dy))) {
    throw new TypeError(
      `shift: with wrap, dx and dy must be whole numbers, got ${JSON.stringify(dx)}, ${JSON.stringify(dy)}.`
    );
  }
  const w = x1 - x0;
  const h = y1 - y0;
  if (w === 0 || h === 0) {
    return 0;
  }
  const d = cv.data;
  const before = new Uint8Array(d);
  const ox = ((dx % w) + w) % w;
  const oy = ((dy % h) + h) % h;
  let n = 0;
  for (let j = 0; j < h; j += 1) {
    const from = y0 + ((j - oy + h) % h);
    for (let i = 0; i < w; i += 1) {
      const s = (from * cv.width + x0 + ((i - ox + w) % w)) * 4;
      const t = ((y0 + j) * cv.width + x0 + i) * 4;
      if (keyAt(before, s) !== keyAt(d, t)) {
        n += 1;
      }
      d.set(before.subarray(s, s + 4), t);
    }
  }
  return n;
};

/**
 * Move the pixels inside rect by (dx, dy); vacated pixels become transparent, moved pixels land anywhere on the canvas.
 * With wrap, pixels that leave one edge of the rect (default: the canvas) come back on the other, so none are lost.
 */
export const shift = (
  cv: Canvas,
  dx: number,
  dy: number,
  { rect: r, wrap = false }: ShiftOptions = {}
): number => {
  if (wrap) {
    return wrapShift(cv, dx, dy, clip(cv, r));
  }
  const [x0, y0, x1, y1] = clip(cv, r);
  const moved = crop(cv, [x0, y0, x1 - x0, y1 - y0]);
  const next = { ...cv, data: new Uint8Array(cv.data) };
  clearRaw(next, [x0, y0, x1, y1]);
  copyRaw(next, moved, x0 + dx, y0 + dy);
  cv.clipped = next.clipped;
  let n = 0;
  for (let i = 0; i < cv.data.length; i += 4) {
    if (keyAt(cv.data, i) !== keyAt(next.data, i)) {
      n += 1;
    }
  }
  cv.data.set(next.data);
  return n;
};

/** Replace exact colours: { "#from": "#to" }. */
export const recolor = (
  cv: Canvas,
  mapping: Record<string, string>,
  { rect: r }: RectOptions = {}
): number => {
  const table = new Map(
    Object.entries(mapping).map(([from, to]) => [keyOf(rgba(from)), rgba(to)])
  );
  const [x0, y0, x1, y1] = clip(cv, r);
  let n = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const to = table.get(keyAt(cv.data, (y * cv.width + x) * 4));
      if (to) {
        n += put(cv, x, y, to);
      }
    }
  }
  return n;
};

/** Make rect (default: the whole canvas) transparent. */
export const clear = (cv: Canvas, r?: Rect): number => {
  const [x0, y0, x1, y1] = clip(cv, r);
  let n = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      n += put(cv, x, y, CLEAR);
    }
  }
  return n;
};

/**
 * Reads pixels back in the `map` format. Keys from `palette` stay for the colours they name; other colours get
 * fresh one-character keys. "." is transparent and trailing dots are cut. The result lists only keys it used.
 */
export const read = (
  cv: Canvas,
  { rect: r, palette: preferred }: ReadOptions = {}
): PixelRows => {
  const keyByHex = new Map<string, string>();
  for (const [key, color] of Object.entries(preferred ?? {})) {
    const hex = normHex(color);
    const usable =
      !SKIP_CHARS.has(key) && [...key].length === 1 && !hex.endsWith("00");
    if (usable && !keyByHex.has(hex)) {
      keyByHex.set(hex, key);
    }
  }
  const reserved = new Set(keyByHex.values());
  const spare = MAP_KEYS.filter((k) => !reserved.has(k)).values();
  const [x0, y0, x1, y1] = clip(cv, r);
  const d = cv.data;
  const palette: Palette = {};
  const rows: string[] = [];
  for (let y = y0; y < y1; y += 1) {
    const cells: string[] = [];
    for (let x = x0; x < x1; x += 1) {
      const i = (y * cv.width + x) * 4;
      if (d[i + 3] === 0) {
        cells.push(".");
        continue;
      }
      const color = formatHex([d[i], d[i + 1], d[i + 2], d[i + 3]]);
      const hex = normHex(color);
      let key = keyByHex.get(hex);
      if (key === undefined) {
        const next = spare.next();
        if (next.done) {
          throw new Error(
            `Region has more than ${MAP_KEYS.length} colours; read a smaller rect or use view().`
          );
        }
        key = next.value;
        keyByHex.set(hex, key);
      }
      palette[key] ??= color;
      cells.push(key);
    }
    // No regex: /\.+$/ goes quadratic on long rows.
    let end = cells.length;
    while (end > 0 && cells[end - 1] === ".") {
      end -= 1;
    }
    rows.push(cells.slice(0, end).join(""));
  }
  return { palette, rows };
};

const tally = (counts: Map<number, number>, key: number): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1);
};

/** The colour with the highest count; the first one seen wins a tie. */
const mostCommon = (counts: Map<number, number>): number => {
  let best = 0;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  return best;
};

/**
 * Shrink by a whole factor: each factor x factor block becomes its most common visible colour, or transparent when
 * the block has none. Partial blocks at the right and bottom edges count too.
 */
export const downscale = (cv: Canvas, factor: number): Canvas => {
  wholeNumber("downscale(factor): factor", factor);
  const out = blank(
    Math.ceil(cv.width / factor),
    Math.ceil(cv.height / factor)
  );
  const counts = new Map<number, number>();
  for (let by = 0; by < out.height; by += 1) {
    for (let bx = 0; bx < out.width; bx += 1) {
      counts.clear();
      const y1 = Math.min(cv.height, (by + 1) * factor);
      const x1 = Math.min(cv.width, (bx + 1) * factor);
      for (let y = by * factor; y < y1; y += 1) {
        for (let x = bx * factor; x < x1; x += 1) {
          const key = keyAt(cv.data, (y * cv.width + x) * 4);
          if (key !== 0) {
            tally(counts, key);
          }
        }
      }
      const key = mostCommon(counts);
      const o = (by * out.width + bx) * 4;
      out.data.set(unpackKey(key), o);
    }
  }
  return out;
};

/** Distinct visible colours, most frequent first, at most `max`. */
/** Every visible colour in the canvases with its pixel count, most pixels first; alpha-0 pixels are left out. */
export const countColors = (
  cvs: readonly Canvas[]
): { color: string; count: number }[] => {
  const counts = new Map<number, number>();
  for (const cv of cvs) {
    for (let i = 0; i < cv.data.length; i += 4) {
      const key = keyAt(cv.data, i);
      if (key !== 0) {
        tally(counts, key);
      }
    }
  }
  return [...counts]
    .toSorted((x, y) => y[1] - x[1])
    .map(([key, count]) => ({ color: formatHex(unpackKey(key)), count }));
};

export const colors = (cv: Canvas, max = 32): string[] => {
  wholeNumber("colors(max): max", max);
  return countColors([cv])
    .slice(0, max)
    .map(({ color }) => color);
};

/** Maps a visible pixel key to the key of its nearest palette colour; built once per palette. */
export type Snap = (key: number) => number;

/**
 * The nearest-colour lookup for quantize(), by OKLab distance; it caches each source colour. When no palette entry
 * is semi-transparent, pixels match on colour alone and keep their own alpha; otherwise alpha counts in the match.
 */
export const snapTo = (palette: readonly string[]): Snap => {
  const keys = palette.map((c) => keyOf(rgba(c)));
  const nearest = nearestColor(palette);
  if (!keys.some((k) => k !== 0)) {
    throw new Error("quantize: the palette needs at least one visible colour.");
  }
  const matchAlpha = keys.some((k) => k !== 0 && (k & 0xff) !== OPAQUE);
  const exact = new Set(keys);
  const cache = new Map<number, number>();
  return (key) => {
    const probe = matchAlpha ? key : (key | OPAQUE) >>> 0;
    let to = cache.get(probe);
    if (to === undefined) {
      to = exact.has(probe) ? probe : keys[nearest(...unpackKey(probe))];
      cache.set(probe, to);
    }
    return matchAlpha ? to : ((to & ~OPAQUE) | (key & OPAQUE)) >>> 0;
  };
};

/** Pixels per source colour that quantize() moved: from key -> { to key, pixels }. */
export type OffPalette = Map<number, { to: number; pixels: number }>;

/**
 * Snap every visible pixel to its nearest palette colour. Counts each moved pixel in `off` under its old colour;
 * with apply false it only counts. Returns the pixels that changed (or would change).
 */
export const quantize = (
  cv: Canvas,
  snap: Snap,
  off: OffPalette,
  apply = true
): number => {
  const d = cv.data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    const key = keyAt(d, i);
    if (key === 0) {
      continue;
    }
    const to = snap(key);
    if (to === key) {
      continue;
    }
    n += 1;
    const seen = off.get(key);
    if (seen) {
      seen.pixels += 1;
    } else {
      off.set(key, { pixels: 1, to });
    }
    if (apply) {
      d.set(unpackKey(to), i);
    }
  }
  return n;
};

/** "#rrggbb" (or "#rrggbbaa") of a pixel key. */
export const hexOfKey = (key: number): string => formatHex(unpackKey(key));
