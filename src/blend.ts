// Layer blend modes, ported from Aseprite's src/doc/blend_funcs.cpp (RGBA blenders with the default
// "new blending" method), so views match what Aseprite shows. Integer rounding follows pixman's MUL_UN8/DIV_UN8.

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
const mul = (a: number, b: number): number => {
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

type Rgb = [number, number, number];
const lum = ([r, g, b]: Rgb): number => 0.3 * r + 0.59 * g + 0.11 * b;
const sat = (c: Rgb): number => Math.max(...c) - Math.min(...c);

const clipColor = (c: Rgb): Rgb => {
  const l = lum(c);
  const n = Math.min(...c);
  const x = Math.max(...c);
  let out = c;
  if (n < 0) {
    out = out.map((v) => l + ((v - l) * l) / (l - n)) as Rgb;
  }
  if (x > 1) {
    out = out.map((v) => l + ((v - l) * (1 - l)) / (x - l)) as Rgb;
  }
  return out;
};
const setLum = (c: Rgb, l: number): Rgb => {
  const d = l - lum(c);
  return clipColor([c[0] + d, c[1] + d, c[2] + d]);
};
// Aseprite's SetSat scales every channel against the range, unlike the W3C mid-channel form.
const setSat = (c: Rgb, s: number): Rgb => {
  const lo = Math.min(...c);
  const range = Math.max(...c) - lo;
  return range > 0 ? (c.map((v) => ((v - lo) * s) / range) as Rgb) : [0, 0, 0];
};

type NonSeparable = (b: Rgb, s: Rgb) => Rgb;
const HSL: Partial<Record<BlendMode, NonSeparable>> = {
  color: (b, s) => setLum(s, lum(b)),
  hue: (b, s) => setLum(setSat(s, sat(b)), lum(b)),
  luminosity: (b, s) => setLum(b, lum(s)),
  saturation: (b, s) => setLum(setSat(b, sat(s)), lum(b)),
};

const unit = (p: Pixel): Rgb => [red(p) / 255, green(p) / 255, blue(p) / 255];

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
  const over = (bc: number, sc: number): number =>
    bc + Math.trunc(((sc - bc) * sa) / ra);
  return pack(
    over(red(back), red(src)),
    over(green(back), green(src)),
    over(blue(back), blue(src)),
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
  const mix = (bc: number, sc: number): number => bc + mul(sc - bc, opacity);
  return pack(
    mix(red(back), red(src)),
    mix(green(back), green(src)),
    mix(blue(back), blue(src)),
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
  const hsl = HSL[mode];
  if (!hsl) {
    return src;
  }
  const [r, g, b] = hsl(unit(back), unit(src)).map((v) =>
    Math.min(255, Math.max(0, Math.trunc(255 * v)))
  );
  return pack(r, g, b, alpha(src));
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
