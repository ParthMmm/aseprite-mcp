// Masked drawing: which pixels of a cel a drawing call may change. A mask is one byte per canvas pixel, 1 where
// the call may write. c.mask() builds one from a cel's colours; `mask:` on a drawing call clips to one.
import type { OptionKeys } from "./check.ts";
import { parseHex, rgbToOklab } from "./color.ts";
import { colorKey, keyAt } from "./raster.ts";
import type { Canvas, Rect } from "./raster.ts";

/** Pixels a call may write, one byte per canvas pixel, row-major. */
export interface Bits {
  width: number;
  height: number;
  bits: Uint8Array;
}

/** What `mask:` takes: "alpha", "selection", a Cel or { layer, frame? }, or a Mask from c.mask(). */
export type MaskArg =
  | "alpha"
  | "selection"
  | { layer?: string; frame?: number; sprite?: number; mask?: number };

export interface MaskOption {
  mask?: MaskArg;
}
export const MASK_OPTION = { mask: true } satisfies OptionKeys<MaskOption>;

/** A Mask as a program sees it; `mask` indexes the run's masks. */
export interface MaskHandle {
  mask: number;
  count: number;
  bounds: Rect | null;
}

export interface SelectOptions {
  color?: string | string[];
  tolerance?: number;
  contiguous?: boolean;
  at?: [x: number, y: number];
  alpha?: true;
  invert?: boolean;
}
export const SELECT_OPTIONS = {
  alpha: true,
  at: true,
  color: true,
  contiguous: true,
  invert: true,
  tolerance: true,
} satisfies OptionKeys<SelectOptions>;

/** Pixels with alpha > 0. */
export const opaqueBits = (cv: Canvas): Bits => {
  const bits = new Uint8Array(cv.width * cv.height);
  for (let p = 0; p < bits.length; p += 1) {
    bits[p] = cv.data[p * 4 + 3] === 0 ? 0 : 1;
  }
  return { bits, height: cv.height, width: cv.width };
};

/** A selection: `rows` over `rect` ("#" selected), or the whole rect without rows; clipped to the canvas. */
export const selectionBits = (
  width: number,
  height: number,
  [rx, ry, rw, rh]: Rect,
  rows: readonly string[] | null
): Bits => {
  const bits = new Uint8Array(width * height);
  for (let j = Math.max(0, -ry); j < rh && ry + j < height; j += 1) {
    const row = rows?.[j];
    for (let i = Math.max(0, -rx); i < rw && rx + i < width; i += 1) {
      if (!rows || row?.[i] === "#") {
        bits[(ry + j) * width + rx + i] = 1;
      }
    }
  }
  return { bits, height, width };
};

/** Pixels in both masks. */
export const intersect = (a: Bits, b: Bits): Bits => ({
  ...a,
  bits: a.bits.map((v, p) => (v && b.bits[p] ? 1 : 0)),
});

/** How many pixels a mask holds, and their bounding [x, y, w, h] (null when none). */
export const summary = ({
  bits,
  width,
}: Bits): { count: number; bounds: Rect | null } => {
  let count = 0;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -1;
  let y1 = -1;
  for (let p = 0; p < bits.length; p += 1) {
    if (bits[p]) {
      count += 1;
      const x = p % width;
      const y = (p - x) / width;
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  }
  return {
    bounds: count ? [x0, y0, x1 - x0 + 1, y1 - y0 + 1] : null,
    count,
  };
};

/**
 * Runs a drawing op on `cv`, then puts back every pixel outside the mask. Returns the pixels inside it that
 * changed. Pixels the op put outside the canvas are outside the mask too, so they do not warn.
 */
export const clipTo = (
  cv: Canvas,
  { bits, width, height }: Bits,
  op: (c: Canvas) => number
): number => {
  if (width !== cv.width || height !== cv.height) {
    throw new Error(
      `mask is ${width}x${height}, but the canvas is ${cv.width}x${cv.height}; make the mask again after resize.`
    );
  }
  const d = cv.data;
  const before = new Uint8Array(d);
  op(cv);
  cv.clipped = 0;
  let n = 0;
  for (let p = 0; p < bits.length; p += 1) {
    const i = p * 4;
    if (bits[p]) {
      if (keyAt(before, i) !== keyAt(d, i)) {
        n += 1;
      }
    } else if (
      d[i] !== before[i] ||
      d[i + 1] !== before[i + 1] ||
      d[i + 2] !== before[i + 2] ||
      d[i + 3] !== before[i + 3]
    ) {
      d.set(before.subarray(i, i + 4), i);
    }
  }
  return n;
};

/** The byte offset of pixel `at`. */
const checkAt = (cv: Canvas, at: unknown): number => {
  if (
    !Array.isArray(at) ||
    at.length !== 2 ||
    !at.every((v) => Number.isInteger(v))
  ) {
    throw new Error(
      `mask: at must be [x, y] in whole pixels, got ${JSON.stringify(at)}.`
    );
  }
  const [x, y]: number[] = at;
  if (x < 0 || y < 0 || x >= cv.width || y >= cv.height) {
    throw new Error(
      `mask: at [${x}, ${y}] is outside the ${cv.width}x${cv.height} canvas.`
    );
  }
  return (y * cv.width + x) * 4;
};

interface Target {
  key: number;
  /** [L, a, b, alpha 0..1]; null for transparent. */
  lab: number[] | null;
}

const labOf = (rgba: ArrayLike<number>): number[] | null =>
  rgba[3] === 0
    ? null
    : [...rgbToOklab(rgba[0], rgba[1], rgba[2]), rgba[3] / 255];

/**
 * Tests the pixel at byte offset i against the targets: the same colour, or OKLab distance (alpha counts too)
 * up to tolerance. Transparent pixels match only a transparent target. Cached per colour.
 */
const colorTest = (
  d: Uint8Array,
  targets: readonly Target[],
  tolerance: number
): ((i: number) => boolean) => {
  const cache = new Map<number, boolean>();
  return (i) => {
    const key = keyAt(d, i);
    let hit = cache.get(key);
    if (hit === undefined) {
      const lab = tolerance > 0 ? labOf(d.subarray(i, i + 4)) : null;
      hit = targets.some(
        (t) =>
          t.key === key ||
          (lab !== null &&
            t.lab !== null &&
            Math.hypot(...t.lab.map((v, k) => v - lab[k])) <= tolerance)
      );
      cache.set(key, hit);
    }
    return hit;
  };
};

const colorTargets = (color: unknown): Target[] => {
  const list: unknown[] = Array.isArray(color) ? color : [color];
  if (list.length === 0) {
    throw new Error(
      "mask: color must be a colour or a non-empty list of colours."
    );
  }
  return list.map((c) => ({ key: colorKey(c), lab: labOf(parseHex(c)) }));
};

/** 4-neighbour flood from pixel `start` over pixels that pass `test`. */
const flood = (
  { width: w, height: h }: Canvas,
  start: number,
  test: (i: number) => boolean
): Uint8Array => {
  const bits = new Uint8Array(w * h);
  if (!test(start * 4)) {
    return bits;
  }
  bits[start] = 1;
  const stack = [start];
  for (let p = stack.pop(); p !== undefined; p = stack.pop()) {
    const x = p % w;
    const next = [
      x + 1 < w ? p + 1 : -1,
      x > 0 ? p - 1 : -1,
      p + w < w * h ? p + w : -1,
      p - w,
    ];
    for (const q of next) {
      if (q >= 0 && !bits[q] && test(q * 4)) {
        bits[q] = 1;
        stack.push(q);
      }
    }
  }
  return bits;
};

const checkSelect = (o: SelectOptions): number => {
  const { color, at, alpha, contiguous } = o;
  const tolerance = o.tolerance ?? 0;
  if (typeof tolerance !== "number" || !(tolerance >= 0)) {
    throw new Error(
      `mask: tolerance must be a number >= 0 (OKLab distance; black to white is 1), got ${JSON.stringify(o.tolerance)}.`
    );
  }
  if (alpha !== undefined && alpha !== true) {
    throw new Error(`mask: alpha takes true, got ${JSON.stringify(alpha)}.`);
  }
  if (alpha && (color !== undefined || at !== undefined)) {
    throw new Error("mask: pass alpha: true on its own, or color and/or at.");
  }
  if (!alpha && color === undefined && at === undefined) {
    throw new Error(
      "mask: pass color (and tolerance), at: [x, y] for a magic wand, or alpha: true for opaque pixels."
    );
  }
  if (contiguous !== undefined && at === undefined) {
    throw new Error(
      "mask: contiguous needs at: [x, y], the pixel to start from."
    );
  }
  return tolerance;
};

/** Pixels by colour, or a magic wand from `at`: its colour unless color is given, contiguous unless false. */
const byColor = (cv: Canvas, o: SelectOptions, tolerance: number): Bits => {
  // The wand's start pixel as a byte offset; -1 without at.
  const i = o.at === undefined ? -1 : checkAt(cv, o.at);
  const targets =
    o.color === undefined && i >= 0
      ? [{ key: keyAt(cv.data, i), lab: labOf(cv.data.subarray(i, i + 4)) }]
      : colorTargets(o.color);
  const test = colorTest(cv.data, targets, tolerance);
  const bits =
    i >= 0 && o.contiguous !== false
      ? flood(cv, i / 4, test)
      : new Uint8Array(cv.width * cv.height).map((_, p) =>
          test(p * 4) ? 1 : 0
        );
  return { bits, height: cv.height, width: cv.width };
};

/**
 * c.mask(): pixels by colour (OKLab distance up to tolerance; 0 = exact), a magic wand from `at`, or every opaque
 * pixel with alpha: true. invert flips the result.
 */
export const select = (cv: Canvas, o: SelectOptions): Bits => {
  const tolerance = checkSelect(o);
  const out = o.alpha ? opaqueBits(cv) : byColor(cv, o, tolerance);
  if (o.invert) {
    out.bits = out.bits.map((v) => 1 - v);
  }
  return out;
};
