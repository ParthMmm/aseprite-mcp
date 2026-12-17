// Lint: cheap checks for common pixel-art accidents. Checks read cels or sprite structure; only fix: ["doubles"]
// writes, through LintSprite.erase. Add a check by adding one entry to CEL_CHECKS, FRAME_CHECKS or SPRITE_CHECKS.
import type { OptionKeys } from "./check.ts";
import { rgbToOklab } from "./color.ts";
import { LOOP_POP_RATIO, loopWrap } from "./motion.ts";
import { clip, colorKey, keyAt, keyHex } from "./raster.ts";
import type { Canvas, Rect } from "./raster.ts";
import {
  banding,
  contrast,
  doubles,
  jaggies,
  merge,
  nearColors,
} from "./shape-lint.ts";
import type { FrameContext } from "./shape-lint.ts";

export type LintSeverity = "warning" | "info";

export interface LintIssue {
  check: string;
  severity: LintSeverity;
  /** null for checks on the whole sprite. */
  layer: string | null;
  frame: number | null;
  /** First pixel the issue applies to, or null. */
  at: [x: number, y: number] | null;
  /** Pixels (cel checks) or frames (sprite checks) the issue covers. */
  count: number;
  message: string;
}

export interface LintResult {
  /** Issues found before the cap. */
  total: number;
  /** Issues per check, before the cap. */
  counts: Record<string, number>;
  /** At most MAX_ISSUES, warnings first. */
  issues: LintIssue[];
  /** Pixels that fix removed; present only when fix was passed. */
  fixed?: number;
}

export interface LintOptions {
  frame?: number;
  layer?: string;
  checks?: string[];
  palette?: Record<string, string> | string[];
  /** The colors check reports a cel with more distinct colours than this; default 32. */
  maxColors?: number;
  /** Tile rects: seam checks each one; edges compares each variant's border with the first. */
  tiles?: Rect[];
  /** Checks whose findings lint also repairs; only "doubles". */
  fix?: string[];
}
export const LINT_OPTIONS = {
  checks: true,
  fix: true,
  frame: true,
  layer: true,
  maxColors: true,
  palette: true,
  tiles: true,
} satisfies OptionKeys<LintOptions>;

/** What lint reads from a sprite: drawable layers only (no groups). */
export interface LintSprite {
  width: number;
  height: number;
  layers: readonly string[];
  /** The drawable layers that show (in no hidden group), bottom to top. */
  shown: readonly string[];
  durations: readonly number[];
  tags: readonly {
    name: string;
    from: number;
    to: number;
    direction?: string;
  }[];
  cel: (layer: string, frame: number) => Uint8Array;
  /** The composite of the shown layers, as view() draws it. */
  flatten: (frame: number) => Canvas;
  /** Clears pixels of a cel as a normal draft edit; lint calls it only for fix. */
  erase?: (
    layer: string,
    frame: number,
    points: [x: number, y: number][]
  ) => void;
}

export const MAX_ISSUES = 50;
const DEFAULT_MAX_COLORS = 32;
/**
 * seam reports a wrap whose mean OKLab difference is over this many times the strongest boundary inside: the
 * largest mean difference between two neighbouring columns (or rows). A line along one edge, such as grout,
 * makes an inside boundary as strong as the wrap, so it does not count as a seam.
 */
export const SEAM_RATIO = 1.5;

/** The opaque or semi-transparent colours of a cel. Slot i holds one colour. */
interface ColorUses {
  keys: Uint32Array;
  counts: Int32Array;
  /** Pixel index (byte offset / 4) of the colour's first pixel. */
  firsts: Int32Array;
}

/** One cel plus colour counts computed on first use and shared by the checks. */
export interface CelContext {
  cv: Canvas;
  palette: Set<number> | null;
  maxColors: number;
  tiles: readonly Rect[] | null;
  uses: () => ColorUses;
  /** Set when fix asks to repair this check's findings: clears the given pixels. */
  erase: ((points: [x: number, y: number][]) => void) | null;
}

/** A finding; a frame check names its layer, other checks get theirs from lint. */
export type Found = Omit<
  LintIssue,
  "check" | "severity" | "layer" | "frame"
> & {
  layer?: string;
};

/** Every match is counted; only the first `limit` become issues, so a noisy cel stays cheap. */
export interface Findings {
  count: number;
  found: Found[];
}

interface Check<C> {
  severity: LintSeverity;
  /** Runs when the caller passes no checks list. */
  byDefault: boolean;
  run: (ctx: C, limit: number) => Findings;
}

const one = (f: Found): Findings => ({ count: 1, found: [f] });
const NONE: Findings = { count: 0, found: [] };

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

const EMPTY = -1;
const HASH = 0x9e_37_79_b1;
const MAX_TABLE_BITS = 20;

/** `to` with `from` copied into its start. */
const bigger = <T extends Uint32Array | Int32Array>(from: T, to: T): T => {
  to.set(from);
  return to;
};

/**
 * Counts colours with an open-addressing hash table that doubles when half full. A Map is several times slower
 * on noisy cels.
 */
const colorUses = (cv: Canvas): ColorUses => {
  const pixels = cv.width * cv.height;
  // Room for every pixel up front, up to a 4 MB table; larger cels grow it only when they need to.
  let bits = Math.min(
    MAX_TABLE_BITS,
    Math.max(8, Math.ceil(Math.log2(pixels * 2)))
  );
  let table = new Int32Array(1 << bits).fill(EMPTY);
  // Slot arrays hold up to half the table size.
  let keys = new Uint32Array(table.length / 2);
  let counts = new Int32Array(keys.length);
  let firsts = new Int32Array(keys.length);
  let used = 0;
  const find = (key: number): number => {
    const mask = table.length - 1;
    let h = Math.imul(key, HASH) >>> (32 - bits);
    while (table[h] !== EMPTY && keys[table[h]] !== key) {
      h = (h + 1) & mask;
    }
    return h;
  };
  const grow = (): void => {
    bits += 1;
    table = new Int32Array(1 << bits).fill(EMPTY);
    keys = bigger(keys, new Uint32Array(table.length / 2));
    counts = bigger(counts, new Int32Array(table.length / 2));
    firsts = bigger(firsts, new Int32Array(table.length / 2));
    for (let slot = 0; slot < used; slot += 1) {
      table[find(keys[slot])] = slot;
    }
  };
  const d = cv.data;
  for (let p = 0; p < pixels; p += 1) {
    const key = keyAt(d, p * 4);
    if (key === 0) {
      continue;
    }
    const h = find(key);
    if (table[h] !== EMPTY) {
      counts[table[h]] += 1;
      continue;
    }
    table[h] = used;
    keys[used] = key;
    counts[used] = 1;
    firsts[used] = p;
    used += 1;
    if (used === keys.length) {
      grow();
    }
  }
  return {
    counts: counts.subarray(0, used),
    firsts: firsts.subarray(0, used),
    keys: keys.subarray(0, used),
  };
};

/**
 * Colours matching `keep`, one issue per colour, most pixels first (ties in first-seen order). Counts every
 * match but builds issues only for the top `limit`.
 */
const byColor = (
  ctx: CelContext,
  limit: number,
  keep: (key: number, count: number) => boolean,
  message: (hex: string, count: number, at: [number, number]) => string
): Findings => {
  const { keys, counts, firsts } = ctx.uses();
  // Slots of the top `limit` matches, most pixels first.
  const top: number[] = [];
  let count = 0;
  for (let slot = 0; slot < keys.length; slot += 1) {
    const n = counts[slot];
    if (!keep(keys[slot], n)) {
      continue;
    }
    count += 1;
    if (top.length === limit && (limit === 0 || counts[top.at(-1) ?? 0] >= n)) {
      continue;
    }
    let i = top.length;
    while (i > 0 && counts[top[i - 1]] < n) {
      i -= 1;
    }
    top.splice(i, 0, slot);
    top.length = Math.min(top.length, limit);
  }
  const { width } = ctx.cv;
  const found = top.map((slot): Found => {
    const at: [number, number] = [
      firsts[slot] % width,
      Math.floor(firsts[slot] / width),
    ];
    const n = counts[slot];
    return { at, count: n, message: message(keyHex(keys[slot]), n, at) };
  });
  return { count, found };
};

const stray = ({ cv }: CelContext, limit: number): Findings => {
  const { width: w, height: h, data: d } = cv;
  const filled = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < w && y < h && d[(y * w + x) * 4 + 3] !== 0;
  const found: Found[] = [];
  let count = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (!filled(x, y)) {
        continue;
      }
      let lonely = true;
      for (let dy = -1; dy <= 1 && lonely; dy += 1) {
        for (let dx = -1; dx <= 1 && lonely; dx += 1) {
          lonely = (dx === 0 && dy === 0) || !filled(x + dx, y + dy);
        }
      }
      if (lonely) {
        count += 1;
      }
      if (lonely && found.length < limit) {
        const hex = keyHex(keyAt(d, (y * w + x) * 4));
        found.push({
          at: [x, y],
          count: 1,
          message: `Lone ${hex} pixel at (${x}, ${y}) touches no other pixel; remove it or connect it.`,
        });
      }
    }
  }
  return { count, found };
};

const tilePrefix = (tiles: readonly Rect[] | null, t: number): string =>
  tiles ? `Tile ${t} [${tiles[t].join(", ")}]: ` : "";

/** OKLab distance between two pixels; null when both are clear, 1 (black to white) when only one is. */
const pixelDelta = (
  d: Uint8Array,
  i: number,
  j: number,
  lab: (i: number) => readonly number[]
): number | null => {
  const clearI = d[i + 3] === 0;
  const clearJ = d[j + 3] === 0;
  if (clearI || clearJ) {
    return clearI && clearJ ? null : 1;
  }
  const [L1, a1, b1] = lab(i);
  const [L2, a2, b2] = lab(j);
  return Math.hypot(L1 - L2, a1 - a2, b1 - b2);
};

/** Below 3 pixels the pair that meets at the wrap is also a pair inside, so the ratio says nothing. */
const SEAM_MIN_SIZE = 3;

/** One axis of a tile: u runs along the axis that wraps, v across it; xy maps (u, v) to sprite coordinates. */
interface Axis {
  name: string;
  line: "column" | "row";
  along: number;
  across: number;
  xy: (u: number, v: number) => [x: number, y: number];
}

const tileAxes = ([x, y, w, h]: Rect): Axis[] => [
  {
    across: h,
    along: w,
    line: "column",
    name: "left and right",
    xy: (u, v) => [x + u, y + v],
  },
  {
    across: w,
    along: h,
    line: "row",
    name: "top and bottom",
    xy: (u, v) => [x + v, y + u],
  },
];

/** One seam issue for each axis of each tile (default: the whole cel) whose wrap stands out from its inside. */
const seam = ({ cv, tiles }: CelContext, limit: number): Findings => {
  const { data: d, width } = cv;
  const labs = new Map<number, readonly number[]>();
  const lab = (i: number): readonly number[] => {
    const key = keyAt(d, i);
    let v = labs.get(key);
    if (!v) {
      v = rgbToOklab(d[i], d[i + 1], d[i + 2]);
      labs.set(key, v);
    }
    return v;
  };
  const found: Found[] = [];
  let count = 0;
  const targets = tiles ?? [[0, 0, cv.width, cv.height] as Rect];
  for (const [t, tile] of targets.entries()) {
    for (const { name, line, along, across, xy } of tileAxes(tile)) {
      if (along < SEAM_MIN_SIZE) {
        continue;
      }
      const offset = (u: number, v: number): number => {
        const [px, py] = xy(u, v);
        return (py * width + px) * 4;
      };
      // Per inside boundary u | u + 1: the sum and count of its pixel pairs.
      const sums = Array.from({ length: along - 1 }, () => 0);
      const counts = Array.from({ length: along - 1 }, () => 0);
      // The pair that meets when the tile repeats, per line across the axis, or NaN when both pixels are clear.
      const wrap: number[] = [];
      for (let v = 0; v < across; v += 1) {
        for (let u = 0; u + 1 < along; u += 1) {
          const e = pixelDelta(d, offset(u, v), offset(u + 1, v), lab);
          if (e !== null) {
            sums[u] += e;
            counts[u] += 1;
          }
        }
        wrap.push(
          pixelDelta(d, offset(along - 1, v), offset(0, v), lab) ?? Number.NaN
        );
      }
      const met = wrap.filter((e) => !Number.isNaN(e));
      const wrapMean = met.length
        ? met.reduce((a, b) => a + b, 0) / met.length
        : 0;
      const insideMean = Math.max(
        0,
        ...sums.map((sum, u) => (counts[u] ? sum / counts[u] : 0))
      );
      if (wrapMean === 0 || wrapMean <= SEAM_RATIO * insideMean) {
        continue;
      }
      count += 1;
      if (found.length >= limit) {
        continue;
      }
      const pairs = met.filter((e) => e > SEAM_RATIO * insideMean).length;
      const worst = wrap.indexOf(Math.max(...met));
      const versus =
        insideMean > 0
          ? `${(wrapMean / insideMean).toFixed(1)}x the ${insideMean.toFixed(3)}`
          : "against 0";
      found.push({
        at: xy(along - 1, worst),
        count: pairs,
        message: `${tilePrefix(tiles, t)}The ${name} edges do not match when the tile repeats: mean OKLab difference ${wrapMean.toFixed(3)} from the last ${line} to the first, ${versus} of the strongest boundary between neighbouring ${line}s inside; ${plural(pairs, "pixel pair")} stand out. Look with view({ tile: 3 }); shift(dx, dy, { wrap: true }) brings the seam inside to repaint it.`,
      });
    }
  }
  return { count, found };
};

/** The border of a w x h tile as [x, y] offsets, one list per edge. */
const borders = (w: number, h: number): [string, [number, number][]][] => [
  ["top row", Array.from({ length: w }, (_, i): [number, number] => [i, 0])],
  [
    "bottom row",
    Array.from({ length: w }, (_, i): [number, number] => [i, h - 1]),
  ],
  [
    "left column",
    Array.from({ length: h }, (_, i): [number, number] => [0, i]),
  ],
  [
    "right column",
    Array.from({ length: h }, (_, i): [number, number] => [w - 1, i]),
  ],
];

/** One edges issue per border row or column of a variant tile that differs from the first tile's. */
const edges = ({ cv, tiles }: CelContext, limit: number): Findings => {
  if (!tiles) {
    return NONE;
  }
  const { data: d, width } = cv;
  const [[bx, by, w, h], ...variants] = tiles;
  const found: Found[] = [];
  let count = 0;
  for (const [n, [tx, ty]] of variants.entries()) {
    for (const [name, offsets] of borders(w, h)) {
      let differ = 0;
      let first: [number, number] | null = null;
      for (const [ex, ey] of offsets) {
        const base = ((by + ey) * width + bx + ex) * 4;
        const mine = ((ty + ey) * width + tx + ex) * 4;
        if (keyAt(d, base) !== keyAt(d, mine)) {
          differ += 1;
          first ??= [tx + ex, ty + ey];
        }
      }
      if (!first) {
        continue;
      }
      count += 1;
      if (found.length < limit) {
        found.push({
          at: first,
          count: differ,
          message: `${tilePrefix(tiles, n + 1)}The ${name} differs from tile 0 in ${plural(differ, "pixel")}, first at (${first[0]}, ${first[1]}); a variant keeps tile 0's border so it fits wherever tile 0 does.`,
        });
      }
    }
  }
  return { count, found };
};

const CEL_CHECKS: Record<string, Check<CelContext>> = {
  banding: { byDefault: false, run: banding, severity: "info" },
  colors: {
    byDefault: true,
    run: (ctx) => {
      const n = ctx.uses().keys.length;
      return n > ctx.maxColors
        ? one({
            at: null,
            count: n,
            message: `${n} colours on this cel (more than ${ctx.maxColors}); merge near shades into a smaller palette.`,
          })
        : NONE;
    },
    severity: "info",
  },
  contrast: { byDefault: false, run: contrast, severity: "info" },
  doubles: { byDefault: false, run: doubles, severity: "info" },
  edges: { byDefault: false, run: edges, severity: "info" },
  jaggies: { byDefault: false, run: jaggies, severity: "info" },
  "near-colors": { byDefault: false, run: nearColors, severity: "info" },
  "off-palette": {
    byDefault: true,
    run: (ctx, limit) => {
      const { palette } = ctx;
      return palette
        ? byColor(
            ctx,
            limit,
            (key) => !palette.has(key),
            (hex, n, [x, y]) =>
              `${hex} is not in the palette: ${plural(n, "pixel")}, first at (${x}, ${y}).`
          )
        : NONE;
    },
    severity: "warning",
  },
  orphan: {
    byDefault: false,
    run: (ctx, limit) =>
      byColor(
        ctx,
        limit,
        (_key, n) => n === 1,
        (hex, _n, [x, y]) =>
          `${hex} is used by one pixel only, at (${x}, ${y}); a stray shade or a misclick?`
      ),
    severity: "info",
  },
  seam: { byDefault: false, run: seam, severity: "info" },
  "semi-alpha": {
    byDefault: true,
    run: (ctx, limit) =>
      byColor(
        ctx,
        limit,
        (key) => key % 256 !== 255,
        (hex, n, [x, y]) =>
          `${plural(n, "pixel")} of ${hex} ${n === 1 ? "is" : "are"} semi-transparent, first at (${x}, ${y}); pixel art uses alpha 0 or 255.`
      ),
    severity: "warning",
  },
  stray: { byDefault: true, run: stray, severity: "warning" },
};

const FRAME_CHECKS: Record<string, Check<FrameContext>> = {
  merge: { byDefault: false, run: merge, severity: "info" },
};

/** The frame ranges that loop: each forward or reverse tag, or the whole sprite when it has no tags. */
const loops = (
  sprite: LintSprite
): { name: string | null; from: number; to: number }[] => {
  if (sprite.tags.length === 0) {
    return [{ from: 0, name: null, to: sprite.durations.length - 1 }];
  }
  return sprite.tags.filter((t) => !t.direction?.startsWith("pingpong"));
};

/** One issue per loop whose last frame repeats the first, or whose wrap changes far more than its steps. */
const loop = (sprite: LintSprite, limit: number): Findings => {
  const found: Found[] = [];
  for (const { name, from, to } of loops(sprite)) {
    if (to <= from) {
      continue;
    }
    const pictures = Array.from({ length: to - from + 1 }, (_, k) =>
      sprite.flatten(from + k)
    );
    const { wrap, median, pop } = loopWrap(pictures, clip(pictures[0]));
    const where =
      name === null ? "The animation" : `Tag ${JSON.stringify(name)}`;
    if (wrap === 0) {
      found.push({
        at: null,
        count: to - from + 1,
        message: `${where}: frame ${to} is identical to frame ${from}, so the pose shows twice when the loop wraps; remove frame ${to} or change it.`,
      });
    } else if (pop) {
      found.push({
        at: null,
        count: to - from + 1,
        message: `${where}: frame ${to} -> ${from} changes ${wrap} px, over ${LOOP_POP_RATIO}x the median step (${median} px); the loop jumps where it wraps. Add an in-between or make frame ${to} lead into frame ${from}.`,
      });
    }
  }
  return { count: found.length, found: found.slice(0, limit) };
};

/** "0-2, 5" from sorted frame numbers. */
const ranges = (frames: number[]): string => {
  const parts: string[] = [];
  for (let i = 0; i < frames.length;) {
    let j = i;
    while (j + 1 < frames.length && frames[j + 1] === frames[j] + 1) {
      j += 1;
    }
    parts.push(i === j ? `${frames[i]}` : `${frames[i]}-${frames[j]}`);
    i = j + 1;
  }
  return parts.join(", ");
};

const SPRITE_CHECKS: Record<string, Check<LintSprite>> = {
  durations: {
    byDefault: true,
    run: ({ durations }) =>
      durations.length > 1 && durations.every((ms) => ms === durations[0])
        ? one({
            at: null,
            count: durations.length,
            message: `All ${durations.length} frames last ${durations[0]} ms; hold key poses longer for timing (setFrames duration array).`,
          })
        : NONE,
    severity: "info",
  },
  loop: { byDefault: false, run: loop, severity: "info" },
  untagged: {
    byDefault: true,
    run: ({ durations, tags }) => {
      if (durations.length < 2) {
        return NONE;
      }
      const loose = durations
        .map((_, f) => f)
        .filter((f) => !tags.some((t) => f >= t.from && f <= t.to));
      return loose.length
        ? one({
            at: null,
            count: loose.length,
            message: `${loose.length === 1 ? "Frame" : "Frames"} ${ranges(loose)} ${loose.length === 1 ? "is" : "are"} in no tag; name animations with s.tag().`,
          })
        : NONE;
    },
    severity: "info",
  },
};

const ALL_CHECKS = [
  ...Object.entries(CEL_CHECKS),
  ...Object.entries(FRAME_CHECKS),
  ...Object.entries(SPRITE_CHECKS),
];

export const LINT_CHECKS: readonly string[] = ALL_CHECKS.map(([name]) => name);

/** Checks that fix can repair. */
const FIXABLE = ["doubles"];

const pickFixes = (o: LintOptions, chosen: Set<string>): Set<string> => {
  if (o.fix === undefined) {
    return new Set();
  }
  if (!Array.isArray(o.fix) || o.fix.some((c) => !FIXABLE.includes(c))) {
    throw new Error(
      `lint: fix takes an array of ${FIXABLE.map((c) => JSON.stringify(c)).join(", ")}, got ${JSON.stringify(o.fix)}.`
    );
  }
  const missing = o.fix.filter((c) => !chosen.has(c));
  if (missing.length) {
    throw new Error(
      `lint: fix ${missing.map((c) => JSON.stringify(c)).join(", ")} needs that check in checks, for example s.lint({ checks: ["doubles"], fix: ["doubles"] }).`
    );
  }
  return new Set(o.fix);
};

const pickChecks = (o: LintOptions): Set<string> => {
  if (o.checks === undefined) {
    return new Set(
      ALL_CHECKS.filter(([, c]) => c.byDefault).map(([name]) => name)
    );
  }
  if (!Array.isArray(o.checks)) {
    throw new TypeError(`lint: checks must be an array of check names.`);
  }
  const unknown = o.checks.filter((c) => !LINT_CHECKS.includes(c));
  if (unknown.length) {
    throw new Error(
      `lint: unknown check ${unknown.map((c) => JSON.stringify(c)).join(", ")}. Checks: ${LINT_CHECKS.join(", ")}.`
    );
  }
  if (o.checks.includes("off-palette") && o.palette === undefined) {
    throw new Error("lint: the off-palette check needs a palette.");
  }
  if (o.checks.includes("edges") && (o.tiles?.length ?? 0) < 2) {
    throw new Error(
      "lint: the edges check needs tiles: [[x, y, w, h], ...], the first tile and at least one variant of the same size."
    );
  }
  return new Set(o.checks);
};

const rectSize = (r: Rect): string => `${r[2]}x${r[3]}`;

/** tiles as rects inside the canvas; every tile the first one's size when the edges check compares them. */
const checkTiles = (
  sprite: LintSprite,
  tiles: unknown,
  sameSize: boolean
): Rect[] | null => {
  if (tiles === undefined) {
    return null;
  }
  if (!Array.isArray(tiles) || tiles.length === 0) {
    throw new TypeError(
      "lint: tiles must be a non-empty array of [x, y, w, h] rects."
    );
  }
  const rects = tiles.map((r: unknown, t): Rect => {
    if (
      !Array.isArray(r) ||
      r.length !== 4 ||
      !r.every((v) => Number.isInteger(v)) ||
      r[0] < 0 ||
      r[1] < 0 ||
      r[2] < 1 ||
      r[3] < 1 ||
      r[0] + r[2] > sprite.width ||
      r[1] + r[3] > sprite.height
    ) {
      throw new Error(
        `lint: tile ${t} must be [x, y, w, h] in whole numbers inside the ${sprite.width}x${sprite.height} canvas, got ${JSON.stringify(r)}.`
      );
    }
    return [r[0], r[1], r[2], r[3]];
  });
  const odd = rects.findIndex((r) => rectSize(r) !== rectSize(rects[0]));
  if (sameSize && odd > 0) {
    throw new Error(
      `lint: tile ${odd} is ${rectSize(rects[odd])}, but tile 0 is ${rectSize(rects[0])}; edges compares variants of one size.`
    );
  }
  return rects;
};

const paletteKeys = (p: LintOptions["palette"]): Set<number> | null => {
  if (p === undefined) {
    return null;
  }
  const colors = Array.isArray(p) ? p : Object.values(p ?? {});
  return new Set(colors.map(colorKey).filter((k) => k !== 0));
};

/** A full path, or a bare name that exactly one drawable layer ends with ("arm" -> "body/arm"), as s.cel() takes. */
const layerPath = (layers: readonly string[], name: string): string => {
  if (layers.includes(name)) {
    return name;
  }
  const named = layers.filter((p) => p.endsWith(`/${name}`));
  if (named.length > 1) {
    throw new Error(
      `lint: '${name}' matches ${named.length} layers: ${named.join(", ")}. Pass the full path.`
    );
  }
  const [path] = named;
  if (path === undefined) {
    throw new Error(
      `lint: no drawable layer ${JSON.stringify(name)}. Drawable layers: ${layers.join(", ") || "(none)"}.`
    );
  }
  return path;
};

/** Runs the chosen checks over every drawable layer and frame (or the ones named) and caps the list. */
/** The frames to check: the one named, or all. */
const pickFrames = (sprite: LintSprite, frame: unknown): number[] => {
  const n = sprite.durations.length;
  if (frame === undefined) {
    return sprite.durations.map((_, f) => f);
  }
  if (
    typeof frame !== "number" ||
    !Number.isInteger(frame) ||
    frame < 0 ||
    frame >= n
  ) {
    throw new Error(
      `lint: frame ${JSON.stringify(frame)} does not exist; the sprite has ${plural(n, "frame")}.`
    );
  }
  return [frame];
};

export const lint = (sprite: LintSprite, o: LintOptions = {}): LintResult => {
  const chosen = pickChecks(o);
  const fixes = pickFixes(o, chosen);
  const frames = pickFrames(sprite, o.frame);
  let fixed = 0;
  const eraser =
    (layer: string, frame: number) =>
    (points: [number, number][]): void => {
      fixed += points.length;
      if (points.length) {
        sprite.erase?.(layer, frame, points);
      }
    };
  const only = o.layer === undefined ? null : layerPath(sprite.layers, o.layer);
  const maxColors = o.maxColors ?? DEFAULT_MAX_COLORS;
  const palette = paletteKeys(o.palette);
  const tiles = checkTiles(sprite, o.tiles, chosen.has("edges"));
  const layers = only === null ? sprite.layers : [only];
  // The result lists warnings, then infos, each in the order found; neither list needs more than MAX_ISSUES.
  const kept: Record<LintSeverity, LintIssue[]> = { info: [], warning: [] };
  const counts: Record<string, number> = {};
  const add = (
    check: string,
    severity: LintSeverity,
    layer: string | null,
    frame: number | null,
    { count, found }: Findings
  ): void => {
    if (count > 0) {
      counts[check] = (counts[check] ?? 0) + count;
    }
    for (const f of found.slice(0, MAX_ISSUES - kept[severity].length)) {
      kept[severity].push({ check, frame, layer, severity, ...f });
    }
  };
  const room = (severity: LintSeverity): number =>
    MAX_ISSUES - kept[severity].length;
  const celChecks = Object.entries(CEL_CHECKS).filter(([n]) => chosen.has(n));
  for (const layer of layers) {
    for (const frame of frames) {
      const cv: Canvas = {
        data: sprite.cel(layer, frame),
        height: sprite.height,
        width: sprite.width,
      };
      let uses: ColorUses | undefined;
      const ctx: CelContext = {
        cv,
        erase: null,
        maxColors,
        palette,
        tiles,
        uses: () => {
          uses ??= colorUses(cv);
          return uses;
        },
      };
      for (const [check, { run, severity }] of celChecks) {
        const erase = fixes.has(check) ? eraser(layer, frame) : null;
        add(
          check,
          severity,
          layer,
          frame,
          run({ ...ctx, erase }, room(severity))
        );
      }
    }
  }
  const frameChecks = Object.entries(FRAME_CHECKS).filter(([n]) =>
    chosen.has(n)
  );
  for (const frame of frameChecks.length ? frames : []) {
    const fctx: FrameContext = {
      cel: (layer) => sprite.cel(layer, frame),
      composite: sprite.flatten(frame),
      layers: sprite.shown,
      only,
    };
    for (const [check, { run, severity }] of frameChecks) {
      // Each finding names its own layer.
      add(check, severity, null, frame, run(fctx, room(severity)));
    }
  }
  for (const [check, { run, severity }] of Object.entries(SPRITE_CHECKS)) {
    if (chosen.has(check)) {
      add(check, severity, null, null, run(sprite, room(severity)));
    }
  }
  return {
    counts,
    ...(o.fix === undefined ? {} : { fixed }),
    issues: [...kept.warning, ...kept.info].slice(0, MAX_ISSUES),
    total: Object.values(counts).reduce((sum, n) => sum + n, 0),
  };
};
