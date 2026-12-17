// Free-angle rotation and fractional scale for copy(): a nearest-neighbour sampler and RotSprite.
//
// RotSprite is Xenowhirl's pixel-art rotation: scale the sprite up 8x with three Scale2x passes, rotate and scale
// that with nearest neighbour, then shrink it back with nearest neighbour. Aseprite does the same in
// https://github.com/aseprite/aseprite/blob/main/src/doc/algorithm/rotsprite.cpp; this is our own implementation
// of the published algorithm (Scale2x rules from https://www.scale2x.it/algorithm). Rotating at 8x and then
// point-sampling back down is the same as reading the 8x image once at each output pixel's centre, so no 8x
// output buffer is built. Every output pixel is a copy of one source pixel, so no new colours or alpha values.
import type { Canvas } from "./raster.ts";

export type Method = "rotsprite" | "nearest";
/** Inverse linear map, output offset to source offset: u = a*dx + b*dy, v = c*dx + d*dy. */
export type Linear = readonly [a: number, b: number, c: number, d: number];
export type Point2 = readonly [x: number, y: number];

const UP = 8;
/** RotSprite works on at most this many source pixels (256x256) at a time; 8x that is 4M pixels. */
export const ROTSPRITE_MAX_AREA = 256 * 256;
// A sample point on the edge between two source pixels reads the top or left one; the bias also keeps float
// noise from flipping such ties.
const TIE = 1e-9;

const keyOf = (d: Uint8Array, i: number): number =>
  d[i + 3] === 0
    ? 0
    : ((d[i] << 24) | (d[i + 1] << 16) | (d[i + 2] << 8) | d[i + 3]) >>> 0;

/** One Scale2x pass: w x h keys to 2w x 2h. Pixels past the edge repeat the edge pixel. */
const scale2x = (src: Uint32Array, w: number, h: number): Uint32Array => {
  const out = new Uint32Array(w * h * 4);
  const ow = w * 2;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const p = src[y * w + x];
      const a = y > 0 ? src[(y - 1) * w + x] : p;
      const b = x < w - 1 ? src[y * w + x + 1] : p;
      const c = x > 0 ? src[y * w + x - 1] : p;
      const d = y < h - 1 ? src[(y + 1) * w + x] : p;
      const o = y * 2 * ow + x * 2;
      out[o] = c === a && c !== d && a !== b ? a : p;
      out[o + 1] = a === b && a !== c && b !== d ? b : p;
      out[o + ow] = d === c && d !== b && c !== a ? c : p;
      out[o + ow + 1] = b === d && b !== a && d !== c ? d : p;
    }
  }
  return out;
};

/** The source as keys, over a window: [x0, y0, w, h]. */
const keysOf = (
  cv: Canvas,
  [x0, y0, w, h]: readonly number[]
): Uint32Array => {
  const out = new Uint32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      out[y * w + x] = keyOf(cv.data, ((y0 + y) * cv.width + x0 + x) * 4);
    }
  }
  return out;
};

/** The non-transparent pixels' bounds grown by 1 and clipped to the canvas, or undefined when all are clear. */
const contentBox = (cv: Canvas): [number, number, number, number] | undefined => {
  let x0 = cv.width;
  let y0 = cv.height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < cv.height; y += 1) {
    for (let x = 0; x < cv.width; x += 1) {
      if (cv.data[(y * cv.width + x) * 4 + 3] !== 0) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
    }
  }
  if (x1 < 0) {
    return undefined;
  }
  // Scale2x copies a pixel's colour at most half a pixel of its own pass, so three passes spread a colour less
  // than one source pixel. With one clear pixel of margin, the 8x image inside the box is the same as upscaling
  // the whole canvas would give, and every pixel outside it stays clear.
  const bx = Math.max(0, x0 - 1);
  const by = Math.max(0, y0 - 1);
  return [
    bx,
    by,
    Math.min(cv.width, x1 + 2) - bx,
    Math.min(cv.height, y1 + 2) - by,
  ];
};

/** Reads the key at a source point (u, v), or -1 when the point is outside the source. */
type Sampler = (u: number, v: number) => number;

/** The pixel a coordinate falls in; a point on the edge between two pixels reads the top or left one. */
const cell = (t: number): number => Math.max(0, Math.ceil(t - TIE) - 1);
const outside = (cv: Canvas, u: number, v: number): boolean =>
  u < 0 || v < 0 || u > cv.width || v > cv.height;

const nearest = (cv: Canvas): Sampler => {
  const keys = keysOf(cv, [0, 0, cv.width, cv.height]);
  return (u, v) =>
    outside(cv, u, v) ? -1 : keys[cell(v) * cv.width + cell(u)];
};

const rotsprite = (cv: Canvas): Sampler => {
  const box = contentBox(cv);
  if (!box) {
    return (u, v) => (outside(cv, u, v) ? -1 : 0);
  }
  const [bx, by, bw, bh] = box;
  if (bw * bh > ROTSPRITE_MAX_AREA) {
    throw new Error(
      `method "rotsprite" turns parts of up to ${ROTSPRITE_MAX_AREA} pixels (256x256); this part's art covers ${bw}x${bh}. Pass a smaller rect, or method: "nearest".`
    );
  }
  let big = keysOf(cv, box);
  for (let pass = 1; pass < UP; pass *= 2) {
    big = scale2x(big, bw * pass, bh * pass);
  }
  const W = bw * UP;
  const H = bh * UP;
  return (u, v) => {
    if (outside(cv, u, v)) {
      return -1;
    }
    const x = (u - bx) * UP;
    const y = (v - by) * UP;
    return x < 0 || y < 0 || x > W || y > H ? 0 : big[cell(y) * W + cell(x)];
  };
};

/**
 * Draws `src` through an inverse linear map into a new w x h canvas whose top-left is (x0, y0) in output space.
 * Output pixel (i, j) reads the source point `from + inv · ((x0 + i + 0.5, y0 + j + 0.5) - to)`, so the source
 * point `from` lands on the output point `to`. `inside` marks the pixels whose point falls inside the source.
 */
export const resample = (
  src: Canvas,
  inv: Linear,
  from: Point2,
  to: Point2,
  [x0, y0, w, h]: readonly [number, number, number, number],
  method: Method
): { out: Canvas; inside: Uint8Array } => {
  const sample = method === "nearest" ? nearest(src) : rotsprite(src);
  const [a, b, c, d] = inv;
  const out: Canvas = { data: new Uint8Array(w * h * 4), height: h, width: w };
  const inside = new Uint8Array(w * h);
  for (let j = 0; j < h; j += 1) {
    const dy = y0 + j + 0.5 - to[1];
    for (let i = 0; i < w; i += 1) {
      const dx = x0 + i + 0.5 - to[0];
      const key = sample(
        from[0] + a * dx + b * dy,
        from[1] + c * dx + d * dy
      );
      if (key < 0) {
        continue;
      }
      inside[j * w + i] = 1;
      const o = (j * w + i) * 4;
      out.data[o] = key >>> 24;
      out.data[o + 1] = (key >>> 16) & 0xff;
      out.data[o + 2] = (key >>> 8) & 0xff;
      out.data[o + 3] = key & 0xff;
    }
  }
  return { inside, out };
};
