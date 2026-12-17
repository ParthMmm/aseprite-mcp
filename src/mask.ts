// Masked drawing: which pixels of a cel a drawing call may change. A mask is one byte per canvas pixel, 1 where
// the call may write. c.mask() builds one from a cel's colours; `mask:` on a drawing call clips to one.
import type { OptionKeys } from "./check.ts";
import { parseHex, rgbToOklab } from "./color.ts";
import { keyAt } from "./raster.ts";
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
  bits: a.bits.map((v, p) => v & b.bits[p]),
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

const checkAt = (cv: Canvas, at: unknown): [number, number] => {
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
  return [x, y];
};

/** Tests a pixel key against the colours: exact keys at tolerance 0, else OKLab distance (alpha counts too). */
const colorTest = (
  colors: readonly number[],
  tolerance: number
): ((key: number) => boolean) => {
  if (tolerance === 0) {
    const keys = new Set(colors);
    return (key) => keys.has(key);
  }
  const lab = (key: number): number[] => {
    const a = key & 0xff;
    return [...rgbToOklab(key >>> 24, (key >>> 16) & 0xff, (key >>> 8) & 0xff), a / 255];
  };
  const targets = colors.map((k) => ({ clear: k === 0, lab: k === 0 ? [] : lab(k) }));
  const cache = new Map<number, boolean>();
  return (key) => {
    let hit = cache.get(key);
    if (hit === undefined) {
      const mine = key === 0 ? [] : lab(key);
      hit = targets.some((t) =>
        t.clear || key === 0
          ? t.clear && key === 0
          : Math.hypot(...t.lab.map((v, k) => v - mine[k])) <= tolerance
      );
      cache.set(key, hit);
    }
    return hit;
  };
};

const colorList = (color: unknown): number[] => {
  const list: unknown[] = Array.isArray(color) ? color : [color];
  if (list.length === 0) {
    throw new Error("mask: color must be a colour or a non-empty list of colours.");
  }
  return list.map((c) => {
    const [r, g, b, a] = parseHex(c);
    return a === 0 ? 0 : ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
  });
};

/** 4-neighbour flood from (x, y) over pixels that pass `test`. */
const flood = (cv: Canvas, x: number, y: number, test: (key: number) => boolean): Uint8Array => {
  const { width: w, height: h, data: d } = cv;
  const bits = new Uint8Array(w * h);
  const start = y * w + x;
  if (!test(keyAt(d, start * 4))) {
    return bits;
  }
  bits[start] = 1;
  const stack = [start];
  for (let p = stack.pop(); p !== undefined; p = stack.pop()) {
    const px = p % w;
    const next = [
      px + 1 < w ? p + 1 : -1,
      px > 0 ? p - 1 : -1,
      p + w < w * h ? p + w : -1,
      p - w,
    ];
    for (const q of next) {
      if (q >= 0 && !bits[q] && test(keyAt(d, q * 4))) {
        bits[q] = 1;
        stack.push(q);
      }
    }
  }
  return bits;
};

/**
 * c.mask(): pixels by colour (OKLab distance up to tolerance; 0 = exact), a magic wand from `at` (contiguous by
 * default; the colour at `at` unless color is given), or every opaque pixel with alpha: true. invert flips it.
 */
export const select = (cv: Canvas, o: SelectOptions): Bits => {
  const { color, at, alpha, invert = false } = o;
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
  if (o.contiguous !== undefined && at === undefined) {
    throw new Error("mask: contiguous needs at: [x, y], the pixel to start from.");
  }
  let out: Bits;
  if (alpha) {
    out = opaqueBits(cv);
  } else {
    const seed = at === undefined ? undefined : checkAt(cv, at);
    const colors = color === undefined && seed ? [keyAt(cv.data, (seed[1] * cv.width + seed[0]) * 4)] : colorList(color);
    const test = colorTest(colors, tolerance);
    const bits =
      seed && o.contiguous !== false
        ? flood(cv, seed[0], seed[1], test)
        : new Uint8Array(cv.width * cv.height).map((_, p) => (test(keyAt(cv.data, p * 4)) ? 1 : 0));
    out = { bits, height: cv.height, width: cv.width };
  }
  if (invert) {
    out.bits = out.bits.map((v) => v ^ 1);
  }
  return out;
};
