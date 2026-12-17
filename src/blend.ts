// Layer blend modes, ported from Aseprite's src/doc/blend_funcs.cpp (RGBA blenders with the default
// "new blending" method), so views match what Aseprite shows.
//
// This file is under the MIT license, unlike the rest of this repository (the Unlicense).
//
// Copyright (c) 2019-2025 Igara Studio S.A.
// Copyright (c) 2001-2017 David Capello
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation
// the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and
// to permit persons to whom the Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or substantial portions
// of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
// TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
// THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF
// CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
// DEALINGS IN THE SOFTWARE.
//
// mul() and div() port MUL_UN8 and DIV_UN8 from pixman's pixman/pixman-combine32.h, which Aseprite uses. pixman
// is also MIT-licensed; its copyright holders are listed in pixman's COPYING file
// (https://gitlab.freedesktop.org/pixman/pixman/-/blob/master/COPYING).

export const BLEND_MODES = [
  "normal",
  "multiply",
  "screen",
  "overlay",
  "darken",
  "lighten",
  "color_dodge",
  "color_burn",
  "hard_light",
  "soft_light",
  "difference",
  "exclusion",
  "hue",
  "saturation",
  "color",
  "luminosity",
  "addition",
  "subtract",
  "divide",
] as const;
export type BlendMode = (typeof BLEND_MODES)[number];

const MODE_SET: ReadonlySet<string> = new Set(BLEND_MODES);
export const isBlendMode = (v: unknown): v is BlendMode =>
  typeof v === "string" && MODE_SET.has(v);

/** A packed RGBA pixel: r | g << 8 | b << 16 plus a * 2^24, always a non-negative number below 2^32. */
type Pixel = number;
const ALPHA_UNIT = 16_777_216;
const pack = (r: number, g: number, b: number, a: number): Pixel =>
  (r | (g << 8) | (b << 16)) + a * ALPHA_UNIT;
const red = (p: Pixel): number => p & 255;
const green = (p: Pixel): number => (p >>> 8) & 255;
const blue = (p: Pixel): number => (p >>> 16) & 255;
const alpha = (p: Pixel): number => p >>> 24;

/** pixman MUL_UN8: a * b / 255, rounded; arithmetic shifts keep its rounding for negative a. */
export const mul = (a: number, b: number): number => {
  const t = a * b + 128;
  return ((t >> 8) + t) >> 8;
};
/** pixman DIV_UN8: a * 255 / b, rounded. */
const div = (a: number, b: number): number =>
  Math.trunc((a * 255 + Math.trunc(b / 2)) / b);

const screen = (b: number, s: number): number => b + s - mul(b, s);
const hardLight = (b: number, s: number): number =>
  s < 128 ? mul(b, s << 1) : screen(b, (s << 1) - 255);

const softLight = (b8: number, s8: number): number => {
  const b = b8 / 255;
  const s = s8 / 255;
  const d = b <= 0.25 ? ((16 * b - 12) * b + 4) * b : Math.sqrt(b);
  const r =
    s <= 0.5 ? b - (1 - 2 * s) * b * (1 - b) : b + (2 * s - 1) * (d - b);
  return Math.trunc(r * 255 + 0.5);
};

type Channel = (b: number, s: number) => number;
const SEPARABLE: Partial<Record<BlendMode, Channel>> = {
  addition: (b, s) => Math.min(b + s, 255),
  color_burn: (b, s) => {
    if (b === 255) {
      return 255;
    }
    return 255 - b >= s ? 0 : 255 - div(255 - b, s);
  },
  color_dodge: (b, s) => {
    if (b === 0) {
      return 0;
    }
    return b >= 255 - s ? 255 : div(b, 255 - s);
  },
  darken: Math.min,
  difference: (b, s) => Math.abs(b - s),
  divide: (b, s) => {
    if (b === 0) {
      return 0;
    }
    return b >= s ? 255 : div(b, s);
  },
  exclusion: (b, s) => b + s - 2 * mul(b, s),
  hard_light: hardLight,
  lighten: Math.max,
  multiply: mul,
  overlay: (b, s) => hardLight(s, b),
  screen,
  soft_light: softLight,
  subtract: (b, s) => Math.max(b - s, 0),
};

// The HSL modes work on channels in 0-1 and write their result to these registers, so a pixel allocates nothing.
let outR = 0;
let outG = 0;
let outB = 0;

const lum = (r: number, g: number, b: number): number =>
  0.3 * r + 0.59 * g + 0.11 * b;
const sat = (r: number, g: number, b: number): number =>
  Math.max(r, g, b) - Math.min(r, g, b);

/** SetLum then ClipColor; ClipColor keeps the luminosity and maximum it read before the first clip. */
const setLum = (r0: number, g0: number, b0: number, l0: number): void => {
  const d = l0 - lum(r0, g0, b0);
  let r = r0 + d;
  let g = g0 + d;
  let b = b0 + d;
  const l = lum(r, g, b);
  const n = Math.min(r, g, b);
  const x = Math.max(r, g, b);
  if (n < 0) {
    r = l + ((r - l) * l) / (l - n);
    g = l + ((g - l) * l) / (l - n);
    b = l + ((b - l) * l) / (l - n);
  }
  if (x > 1) {
    r = l + ((r - l) * (1 - l)) / (x - l);
    g = l + ((g - l) * (1 - l)) / (x - l);
    b = l + ((b - l) * (1 - l)) / (x - l);
  }
  outR = r;
  outG = g;
  outB = b;
};

// Aseprite's SetSat scales every channel against the range, unlike the W3C mid-channel form.
const setSat = (r: number, g: number, b: number, s: number): void => {
  const lo = Math.min(r, g, b);
  const range = Math.max(r, g, b) - lo;
  if (range > 0) {
    outR = ((r - lo) * s) / range;
    outG = ((g - lo) * s) / range;
    outB = ((b - lo) * s) / range;
  } else {
    outR = 0;
    outG = 0;
    outB = 0;
  }
};

const HSL_MODES: ReadonlySet<BlendMode> = new Set([
  "color",
  "hue",
  "luminosity",
  "saturation",
]);

/** Writes the HSL mode's colour for backdrop (br, bg, bb) and source (sr, sg, sb) to the registers. */
const hsl = (mode: BlendMode, back: Pixel, src: Pixel): void => {
  const br = red(back) / 255;
  const bg = green(back) / 255;
  const bb = blue(back) / 255;
  const sr = red(src) / 255;
  const sg = green(src) / 255;
  const sb = blue(src) / 255;
  if (mode === "color") {
    setLum(sr, sg, sb, lum(br, bg, bb));
  } else if (mode === "luminosity") {
    setLum(br, bg, bb, lum(sr, sg, sb));
  } else if (mode === "hue") {
    setSat(sr, sg, sb, sat(br, bg, bb));
    setLum(outR, outG, outB, lum(br, bg, bb));
  } else {
    setSat(br, bg, bb, sat(sr, sg, sb));
    setLum(outR, outG, outB, lum(br, bg, bb));
  }
};

const toByte = (v: number): number =>
  Math.min(255, Math.max(0, Math.trunc(255 * v)));

const over = (bc: number, sc: number, sa: number, ra: number): number =>
  bc + Math.trunc(((sc - bc) * sa) / ra);
const mix = (bc: number, sc: number, opacity: number): number =>
  bc + mul(sc - bc, opacity);

/** rgba_blender_normal: source-over at `opacity`, Aseprite's integer form. */
const normal = (back: Pixel, src: Pixel, opacity: number): Pixel => {
  const sa0 = alpha(src);
  if (alpha(back) === 0) {
    return pack(red(src), green(src), blue(src), mul(sa0, opacity));
  }
  if (sa0 === 0) {
    return back;
  }
  const ba = alpha(back);
  const sa = mul(sa0, opacity);
  const ra = sa + ba - mul(ba, sa);
  return pack(
    over(red(back), red(src), sa, ra),
    over(green(back), green(src), sa, ra),
    over(blue(back), blue(src), sa, ra),
    ra
  );
};

/** rgba_blender_merge: linear mix of `back` towards `src` by `opacity`. */
const merge = (back: Pixel, src: Pixel, opacity: number): Pixel => {
  const ba = alpha(back);
  const sa = alpha(src);
  const ra = ba + mul(sa - ba, opacity);
  if (ra === 0) {
    return 0;
  }
  if (ba === 0) {
    return pack(red(src), green(src), blue(src), ra);
  }
  if (sa === 0) {
    return pack(red(back), green(back), blue(back), ra);
  }
  return pack(
    mix(red(back), red(src), opacity),
    mix(green(back), green(src), opacity),
    mix(blue(back), blue(src), opacity),
    ra
  );
};

/** The mode's colour for this pixel, carrying the source alpha. */
const blendColor = (mode: BlendMode, back: Pixel, src: Pixel): Pixel => {
  const channel = SEPARABLE[mode];
  if (channel) {
    return pack(
      channel(red(back), red(src)),
      channel(green(back), green(src)),
      channel(blue(back), blue(src)),
      alpha(src)
    );
  }
  if (!HSL_MODES.has(mode)) {
    return src;
  }
  hsl(mode, back, src);
  return pack(toByte(outR), toByte(outG), toByte(outB), alpha(src));
};

/**
 * One non-transparent pixel of `src` over `back` in `mode` at layer `opacity` (0-255), as Aseprite renders it.
 * Over a transparent backdrop every mode is normal; otherwise the blend mixes with normal by backdrop alpha.
 */
const blendPixel = (
  mode: BlendMode,
  back: Pixel,
  src: Pixel,
  opacity: number
): Pixel => {
  const ba = alpha(back);
  if (mode === "normal" || ba === 0) {
    return normal(back, src, opacity);
  }
  const blended = normal(back, blendColor(mode, back, src), opacity);
  const toBlend = merge(normal(back, src, opacity), blended, ba);
  return merge(toBlend, blended, mul(ba, mul(alpha(src), opacity)));
};

/** Draws `src` (RGBA) onto `dst` (RGBA, same size) in place. */
export const blendInto = (
  dst: Uint8Array,
  src: Uint8Array,
  mode: BlendMode,
  opacity: number
): void => {
  for (let i = 0; i < dst.length; i += 4) {
    const s = pack(src[i], src[i + 1], src[i + 2], src[i + 3]);
    // Aseprite skips the mask colour (all zero) entirely.
    if (s === 0) {
      continue;
    }
    const out = blendPixel(
      mode,
      pack(dst[i], dst[i + 1], dst[i + 2], dst[i + 3]),
      s,
      opacity
    );
    dst[i] = red(out);
    dst[i + 1] = green(out);
    dst[i + 2] = blue(out);
    dst[i + 3] = alpha(out);
  }
};
