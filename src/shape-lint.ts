// Craft checks for s.lint(): line rhythm (jaggies), L-corners (doubles), banding, value contrast and near-duplicate
// colours on one cel, and parts that merge across layers. All report `info`: artists break each rule on purpose.
// Every threshold is a starting value, not a sourced number.
import { rgbToOklab } from "./color.ts";
import type { CelContext, Findings, Found } from "./lint.ts";
import { keyAt, keyHex } from "./raster.ts";
import type { Canvas } from "./raster.ts";

/** jaggies skips a chain of fewer runs than this. */
const JAGGY_MIN_RUNS = 4;
/** A run that differs by at least this much from both neighbours is a spike. */
const JAGGY_SPIKE = 2;
/** "One odd run among equal runs" needs this many equal runs on each side of it. */
const JAGGY_EQUAL_SIDE = 2;
/** Two touching pixels whose OKLab lightness differs by less than this read as one value. */
const SAME_VALUE_DL = 0.04;
/** merge reports a layer pair whose same-value border is at least this many pixel edges. */
const MERGE_MIN_PX = 6;
/** contrast reports a colour pair whose same-value border is at least this many pixel edges. */
const CONTRAST_MIN_PX = 6;
/** banding counts same-colour segments at least this long. */
const BANDING_MIN_LENGTH = 2;
/** banding names this many pairs, longest first. */
const BANDING_TOP = 3;
/** near-colors reports two colours closer than this in OKLab (black to white is 1). */
const NEAR_COLOR_DISTANCE = 0.03;
/** near-colors skips a cel with more colours than this; the colors check already names it. */
const NEAR_COLORS_MAX = 512;
/** doubles: a stroke pixel has at most this many same-colour 8-neighbours (the L's two and one more). */
const STROKE_MAX_NEIGHBOURS = 3;
/** doubles: passes over the cel until no L-corner is left. */
const DOUBLES_MAX_PASSES = 8;

type XY = [x: number, y: number];

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

/** OKLab of the pixel at byte offset i, cached per colour. */
const labCache = (d: Uint8Array): ((i: number) => readonly number[]) => {
  const labs = new Map<number, readonly number[]>();
  return (i) => {
    const key = keyAt(d, i);
    let lab = labs.get(key);
    if (!lab) {
      lab = rgbToOklab(d[i], d[i + 1], d[i + 2]);
      labs.set(key, lab);
    }
    return lab;
  };
};

/** The colour key at (x, y), 0 off the canvas. */
const keyGrid =
  ({ width: w, height: h, data: d }: Canvas) =>
  (x: number, y: number): number =>
    x < 0 || y < 0 || x >= w || y >= h ? 0 : keyAt(d, (y * w + x) * 4);

/** How many of the 8 pixels around (x, y) have key k. */
const sameAround = (
  key: (x: number, y: number) => number,
  x: number,
  y: number,
  k: number
): number => {
  let same = 0;
  for (let dy = -1; dy <= 1; dy += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      same += (dx || dy) && key(x + dx, y + dy) === k ? 1 : 0;
    }
  }
  return same;
};

/** Keeps the first `limit` findings of a list and counts all of them. */
const capped = (found: Found[], limit: number): Findings => ({
  count: found.length,
  found: found.slice(0, limit),
});

// ---- jaggies ----

/** A maximal run of one label along a line of the view. */
interface Run {
  v: number;
  u0: number;
  u1: number;
  label: number;
  /** Diagonal successors on the next line, toward +u and toward -u. */
  next: [Run | null, Run | null];
  /** True when the run is some run's successor in that direction. */
  linked: [boolean, boolean];
  /** A same-label run on the line above or below overlaps this one: not a clean step. */
  above: boolean;
  below: boolean;
}

/** A cel read along rows (u = x) or along columns (u = y). */
interface View {
  name: "row" | "column";
  along: number;
  across: number;
  xy: (u: number, v: number) => XY;
}

const views = (w: number, h: number): View[] => [
  { across: h, along: w, name: "row", xy: (u, v) => [u, v] },
  { across: w, along: h, name: "column", xy: (u, v) => [v, u] },
];

/** The maximal runs of each label on every line of the view. */
const runLines = (labels: Uint32Array, width: number, view: View): Run[][] =>
  Array.from({ length: view.across }, (_, v) => {
    const line: Run[] = [];
    for (let u = 0; u < view.along; u += 1) {
      const [x, y] = view.xy(u, v);
      const label = labels[y * width + x];
      const last = line.at(-1);
      if (label === 0) {
        continue;
      }
      if (last && last.u1 === u - 1 && last.label === label) {
        last.u1 = u;
        continue;
      }
      line.push({
        above: false,
        below: false,
        label,
        linked: [false, false],
        next: [null, null],
        u0: u,
        u1: u,
        v,
      });
    }
    return line;
  });

/** Links each run to the run on the next line that starts one step past its end, in either direction. */
const linkLines = (a: Run[], b: Run[]): void => {
  // Runs on one line are disjoint and sorted, so one sweep finds every overlap.
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    if (a[i].label === b[j].label && a[i].u0 <= b[j].u1 && b[j].u0 <= a[i].u1) {
      a[i].below = true;
      b[j].above = true;
    }
    if (a[i].u1 < b[j].u1) {
      i += 1;
    } else {
      j += 1;
    }
  }
  const byStart = new Map(b.map((r) => [r.u0, r]));
  const byEnd = new Map(b.map((r) => [r.u1, r]));
  for (const r of a) {
    const candidates = [byStart.get(r.u1 + 1), byEnd.get(r.u0 - 1)];
    for (const [dir, s] of candidates.entries()) {
      if (s && s.label === r.label && !r.below && !s.above) {
        r.next[dir] = s;
        s.linked[dir] = true;
      }
    }
  }
};

/** Every chain of runs that step diagonally in one direction, as run lengths and run starts. */
const chainsOf = (
  labels: Uint32Array,
  width: number,
  view: View
): { runs: number[]; starts: XY[] }[] => {
  const lines = runLines(labels, width, view);
  for (let v = 0; v + 1 < lines.length; v += 1) {
    linkLines(lines[v], lines[v + 1]);
  }
  const chains: { runs: number[]; starts: XY[] }[] = [];
  for (const first of lines.flat()) {
    for (const dir of [0, 1]) {
      if (first.linked[dir] || !first.next[dir]) {
        continue;
      }
      const runs: number[] = [];
      const starts: XY[] = [];
      for (let r: Run | null = first; r; r = r.next[dir]) {
        runs.push(r.u1 - r.u0 + 1);
        starts.push(view.xy(r.u0, r.v));
      }
      chains.push({ runs, starts });
    }
  }
  return chains;
};

/**
 * The first inner run that breaks the rhythm, or -1. A run counts only when it is longer or shorter than both
 * neighbours, and then when it differs by JAGGY_SPIKE from both (2,2,4,2,2), when the runs keep growing or
 * shrinking past it (4,2,3,1), or when it is the chain's only odd run among equal runs (2,2,1,2,2; a regular
 * pattern such as 1,1,2,1,1,2,1 passes). End runs may be cut short, so a run next to one counts only when it is
 * shorter than both neighbours.
 */
const jaggyAt = (runs: readonly number[]): number => {
  if (runs.length < JAGGY_MIN_RUNS) {
    return -1;
  }
  const n = runs.length;
  for (let i = 1; i < n - 1; i += 1) {
    const [a, r, b] = [runs[i - 1], runs[i], runs[i + 1]];
    const up = r > Math.max(a, b);
    const down = r < Math.min(a, b);
    if (!(up || down) || (up && (i === 1 || i === n - 2))) {
      continue;
    }
    const spike =
      Math.abs(r - a) >= JAGGY_SPIKE && Math.abs(r - b) >= JAGGY_SPIKE;
    const side = [
      ...runs.slice(i - JAGGY_EQUAL_SIDE, i),
      ...runs.slice(i + 1, i + 1 + JAGGY_EQUAL_SIDE),
    ];
    const oddOne =
      i >= JAGGY_EQUAL_SIDE &&
      i + JAGGY_EQUAL_SIDE < n &&
      side.every((s) => s === a) &&
      runs.every((s, j) => j === i || s === a);
    if (spike || a !== b || oddOne) {
      return i;
    }
  }
  return -1;
};

/**
 * Labels for the two kinds of line: the silhouette (opaque pixels with a clear 4-neighbour) and thin strokes (a
 * colour's pixels with at most 2 same-colour 8-neighbours).
 */
const lineLabels = (cv: Canvas): Uint32Array[] => {
  const { width: w, height: h } = cv;
  const contour = new Uint32Array(w * h);
  const strokes = new Uint32Array(w * h);
  const key = keyGrid(cv);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const k = key(x, y);
      if (k === 0) {
        continue;
      }
      if (!(key(x - 1, y) && key(x + 1, y) && key(x, y - 1) && key(x, y + 1))) {
        contour[y * w + x] = 1;
      }
      if (sameAround(key, x, y, k) <= 2) {
        strokes[y * w + x] = k;
      }
    }
  }
  return [contour, strokes];
};

export const jaggies = ({ cv }: CelContext, limit: number): Findings => {
  const found: Found[] = [];
  const seen = new Set<string>();
  for (const labels of lineLabels(cv)) {
    for (const view of views(cv.width, cv.height)) {
      for (const { runs, starts } of chainsOf(labels, cv.width, view)) {
        const i = jaggyAt(runs);
        const at = starts[i];
        if (i < 0 || seen.has(`${at}`)) {
          continue;
        }
        seen.add(`${at}`);
        const what = runs[i] > runs[i - 1] ? "long" : "short";
        found.push({
          at,
          count: runs[i],
          message: `Jaggy at (${at[0]}, ${at[1]}): ${view.name} runs ${runs.join(",")} along this edge; the ${runs[i]} is too ${what} for the runs around it. Keep runs equal on straight lines (2:1 is 2,2,2) and growing or shrinking steadily on curves.`,
        });
      }
    }
  }
  return capped(found, limit);
};

// ---- doubles ----

const SIDES: XY[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

/**
 * True when (x, y) is the corner of an L on a 1-px stroke: exactly two same-colour 4-neighbours, one across and
 * one up or down, with the fourth pixel of their 2x2 block another colour. A corner where the stroke goes on
 * straight past both neighbours (a rect corner) is not a double.
 */
const isDouble = (
  key: (x: number, y: number) => number,
  x: number,
  y: number
): boolean => {
  const k = key(x, y);
  if (k === 0) {
    return false;
  }
  const near = SIDES.filter(([dx, dy]) => key(x + dx, y + dy) === k);
  if (near.length !== 2) {
    return false;
  }
  const [[ax, ay], [bx, by]] = near;
  const across = ax === 0 ? bx : ax;
  const upDown = ay === 0 ? by : ay;
  if ((ax === 0) === (bx === 0) || key(x + across, y + upDown) === k) {
    return false;
  }
  const straight = key(x + 2 * across, y) === k && key(x, y + 2 * upDown) === k;
  return sameAround(key, x, y, k) <= STROKE_MAX_NEIGHBOURS && !straight;
};

/**
 * The L-corner pixels whose removal leaves clean 1-px strokes, in the order a fix removes them: each removal is
 * made on a copy before the next pixel is judged, so a staircase loses every other pixel, not all of them.
 */
const doublePixels = (cv: Canvas): XY[] => {
  const { width: w, height: h } = cv;
  const d = new Uint8Array(cv.data);
  const key = keyGrid({ data: d, height: h, width: w });
  const out: XY[] = [];
  for (let pass = 0; pass < DOUBLES_MAX_PASSES; pass += 1) {
    const before = out.length;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        if (isDouble(key, x, y)) {
          d.fill(0, (y * w + x) * 4, (y * w + x) * 4 + 4);
          out.push([x, y]);
        }
      }
    }
    if (out.length === before) {
      break;
    }
  }
  return out;
};

export const doubles = (ctx: CelContext, limit: number): Findings => {
  const { cv, erase } = ctx;
  const points = doublePixels(cv);
  const found = points.map(([x, y]): Found => ({
    at: [x, y],
    count: 1,
    message: erase
      ? `Removed the doubled pixel at (${x}, ${y}), an L-corner on a 1-px line.`
      : `Doubled pixel at (${x}, ${y}): an L-corner on a 1-px line makes it look thick; remove it (fix: ["doubles"]) unless the corner is meant.`,
  }));
  erase?.(points);
  return capped(found, limit);
};

// ---- banding ----

interface Band {
  at: XY;
  length: number;
  a: number;
  b: number;
  side: "over" | "beside";
}

/**
 * Pixel Fixer's banding pairs: two segments (same-colour runs of BANDING_MIN_LENGTH or more) of different colours
 * on neighbouring lines that start and end together. An outline along a flat edge of its fill is not banding: a
 * pair is skipped when one segment has only clear pixels on its far side and the other's far side is its own colour.
 */
export const banding = ({ cv }: CelContext, limit: number): Findings => {
  const { width: w, height: h, data: d } = cv;
  const bands: Band[] = [];
  for (const view of views(w, h)) {
    /** True when line v exists and every pixel from u0 to u1 has key k (0: clear). */
    const all = (v: number, u0: number, u1: number, k: number): boolean => {
      if (v < 0 || v >= view.across) {
        return false;
      }
      for (let u = u0; u <= u1; u += 1) {
        const [x, y] = view.xy(u, v);
        if (keyAt(d, (y * w + x) * 4) !== k) {
          return false;
        }
      }
      return true;
    };
    /** Segment a on line v - 1 and b on line v: an outline (clear beyond it) on its fill (more fill beyond). */
    const outline = (v: number, u0: number, u1: number, a: number, b: number) =>
      (all(v - 2, u0, u1, 0) && all(v + 1, u0, u1, b)) ||
      (all(v + 1, u0, u1, 0) && all(v - 2, u0, u1, a));
    // Segments of each line, keyed by start, then compared with the next line's segment of the same start.
    let previous = new Map<number, { u1: number; key: number }>();
    for (let v = 0; v < view.across; v += 1) {
      const current = new Map<number, { u1: number; key: number }>();
      const keyOf = (t: number): number => {
        const [x, y] = view.xy(t, v);
        return keyAt(d, (y * w + x) * 4);
      };
      let u0 = 0;
      for (let u = 1; u <= view.along; u += 1) {
        const k = keyOf(u0);
        if (u < view.along && keyOf(u) === k) {
          continue;
        }
        const u1 = u - 1;
        if (k !== 0 && u1 - u0 + 1 >= BANDING_MIN_LENGTH) {
          current.set(u0, { key: k, u1 });
          const above = previous.get(u0);
          if (
            above &&
            above.u1 === u1 &&
            above.key !== k &&
            !outline(v, u0, u1, above.key, k)
          ) {
            bands.push({
              a: above.key,
              at: view.xy(u0, v - 1),
              b: k,
              length: u1 - u0 + 1,
              side: view.name === "row" ? "over" : "beside",
            });
          }
        }
        u0 = u;
      }
      previous = current;
    }
  }
  if (bands.length === 0 || limit === 0) {
    return { count: bands.length ? 1 : 0, found: [] };
  }
  const top = bands
    .toSorted((p, q) => q.length - p.length)
    .slice(0, BANDING_TOP);
  const named = top
    .map(
      ({ a, b, at, length, side }) =>
        `${length} px of ${keyHex(a)} ${side} ${keyHex(b)} at (${at[0]}, ${at[1]})`
    )
    .join("; ");
  return {
    count: 1,
    found: [
      {
        at: top[0].at,
        count: bands.length,
        message: `${plural(bands.length, "banding pair")}: runs of two colours side by side that start and end together, so they read as stripes. Longest: ${named}. Move one end of a run a pixel or two.`,
      },
    ],
  };
};

// ---- contrast and merge ----

/** The same-value border between a pair of colours or layers. */
interface Border {
  pair: [number, number];
  edges: number;
  at: XY;
  dl: number;
}

/** Calls pair(i, j, x, y) for each pixel and its right and lower neighbour; i and j are pixel indexes. */
const eachEdge = (
  w: number,
  h: number,
  pair: (i: number, j: number, x: number, y: number) => void
): void => {
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      if (x + 1 < w) {
        pair(i, i + 1, x, y);
      }
      if (y + 1 < h) {
        pair(i, i + w, x, y);
      }
    }
  }
};

const addBorder = (
  borders: Map<string, Border>,
  pair: [number, number],
  at: XY,
  dl: number
): void => {
  const id = `${pair}`;
  const b = borders.get(id);
  if (b) {
    b.edges += 1;
    b.dl = Math.max(b.dl, dl);
  } else {
    borders.set(id, { at, dl, edges: 1, pair });
  }
};

/** Borders of at least min edges, longest first. */
const longBorders = (borders: Map<string, Border>, min: number): Border[] =>
  [...borders.values()]
    .filter((b) => b.edges >= min)
    .toSorted((p, q) => q.edges - p.edges);

export const contrast = ({ cv }: CelContext, limit: number): Findings => {
  const { width: w, height: h, data: d } = cv;
  const lab = labCache(d);
  const borders = new Map<string, Border>();
  eachEdge(w, h, (i, j, x, y) => {
    const [ki, kj] = [keyAt(d, i * 4), keyAt(d, j * 4)];
    if (ki === 0 || kj === 0 || ki === kj) {
      return;
    }
    const dl = Math.abs(lab(i * 4)[0] - lab(j * 4)[0]);
    if (dl < SAME_VALUE_DL) {
      addBorder(borders, [Math.min(ki, kj), Math.max(ki, kj)], [x, y], dl);
    }
  });
  const long = longBorders(borders, CONTRAST_MIN_PX);
  return {
    count: long.length,
    found: long.slice(0, limit).map(({ at, dl, edges, pair }) => {
      const [a, b] = pair.map(keyHex);
      return {
        at,
        count: edges,
        message: `${a} and ${b} touch along ${edges} px from (${at[0]}, ${at[1]}) with almost the same lightness (OKLab L differs by at most ${dl.toFixed(3)}); in grayscale they read as one shape. Make one lighter or darker.`,
      };
    }),
  };
};

/** What merge reads for one frame: shown layers bottom to top, their cels, and the composite. */
export interface FrameContext {
  layers: readonly string[];
  /** Only pairs that include this layer, or null for all. */
  only: string | null;
  cel: (layer: string) => Uint8Array;
  composite: Canvas;
}

/** One finding per layer pair whose touching pixels have the same value in the composite for MERGE_MIN_PX edges. */
export const merge = (ctx: FrameContext, limit: number): Findings => {
  const { width: w, height: h, data: d } = ctx.composite;
  // The top shown layer with a pixel at each point, or -1.
  const owner = new Int32Array(w * h).fill(-1);
  for (const [n, layer] of ctx.layers.entries()) {
    const cel = ctx.cel(layer);
    for (let p = 0; p < w * h; p += 1) {
      if (cel[p * 4 + 3] !== 0) {
        owner[p] = n;
      }
    }
  }
  const lab = labCache(d);
  const borders = new Map<string, Border>();
  eachEdge(w, h, (i, j) => {
    const [oi, oj] = [owner[i], owner[j]];
    if (
      oi < 0 ||
      oj < 0 ||
      oi === oj ||
      d[i * 4 + 3] === 0 ||
      d[j * 4 + 3] === 0
    ) {
      return;
    }
    const dl = Math.abs(lab(i * 4)[0] - lab(j * 4)[0]);
    if (dl >= SAME_VALUE_DL) {
      return;
    }
    const upper = oi > oj ? i : j;
    addBorder(
      borders,
      [Math.max(oi, oj), Math.min(oi, oj)],
      [upper % w, Math.floor(upper / w)],
      dl
    );
  });
  const long = longBorders(borders, MERGE_MIN_PX).filter(
    ({ pair }) =>
      ctx.only === null || pair.some((n) => ctx.layers[n] === ctx.only)
  );
  return {
    count: long.length,
    found: long.slice(0, limit).map(({ at, dl, edges, pair }) => {
      const [upper, lower] = pair.map((n) => ctx.layers[n]);
      return {
        at,
        count: edges,
        layer: upper,
        message: `${JSON.stringify(upper)} merges into ${JSON.stringify(lower)} for ${edges} px from (${at[0]}, ${at[1]}): touching pixels differ in OKLab lightness by at most ${dl.toFixed(3)}. Add a dark line between them or shade one part lighter or darker.`,
      };
    }),
  };
};

// ---- near-colors ----

export const nearColors = (ctx: CelContext, limit: number): Findings => {
  const { keys, counts, firsts } = ctx.uses();
  if (keys.length > NEAR_COLORS_MAX) {
    return { count: 0, found: [] };
  }
  const { data: d, width } = ctx.cv;
  const rgba = Array.from(firsts, (p) => d.subarray(p * 4, p * 4 + 4));
  const labs = rgba.map(([r, g, b]) => rgbToOklab(r, g, b));
  const pairs: { s: number; t: number; dist: number }[] = [];
  for (let s = 0; s < keys.length; s += 1) {
    for (let t = s + 1; t < keys.length; t += 1) {
      const dist = Math.hypot(
        labs[s][0] - labs[t][0],
        labs[s][1] - labs[t][1],
        labs[s][2] - labs[t][2]
      );
      // Two alphas of one colour are semi-alpha's business, not a near pair.
      if (dist < NEAR_COLOR_DISTANCE && rgba[s][3] === rgba[t][3]) {
        pairs.push({ dist, s, t });
      }
    }
  }
  pairs.sort((p, q) => p.dist - q.dist);
  return {
    count: pairs.length,
    found: pairs.slice(0, limit).map(({ s, t, dist }) => {
      // Point at the colour with fewer pixels: it is the one to change.
      const [few, many] = counts[s] <= counts[t] ? [s, t] : [t, s];
      const at: XY = [firsts[few] % width, Math.floor(firsts[few] / width)];
      return {
        at,
        count: counts[few],
        message: `${keyHex(keys[few])} (${plural(counts[few], "pixel")}, first at (${at[0]}, ${at[1]})) and ${keyHex(keys[many])} (${plural(counts[many], "pixel")}) are ${dist.toFixed(3)} apart in OKLab, too close to tell apart; recolor one to the other unless the difference is meant.`,
      };
    }),
  };
};
