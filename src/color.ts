// Pure colour text and OKLCH maths for shade ramps.
import type { OptionKeys } from "./check.ts";

export type Rgba = [number, number, number, number];
export type Oklch = [number, number, number];
export type Palette = Record<string, string>;

// "." and " " mean "leave the pixel alone" in pixel maps, so a palette may not use them as keys.
export const RESERVED_KEYS = new Set([".", " "]);

/** Any of #rgb, #rgba, #rrggbb, #rrggbbaa (the # is optional) to "rrggbbaa" in lower case. */
export const normHex = (c: unknown): string => {
  const m = /^#?(?<digits>[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu.exec(
    typeof c === "string" ? c.trim() : ""
  );
  if (!m) {
    throw new Error(
      `Not a colour: ${JSON.stringify(c)}. Use #rgb, #rgba, #rrggbb or #rrggbbaa.`
    );
  }
  let h = (m.groups?.digits ?? "").toLowerCase();
  if (h.length <= 4) {
    h = [...h].map((d) => d + d).join("");
  }
  return h.padEnd(8, "f");
};

export const parseHex = (c: unknown): Rgba => {
  const hex = normHex(c);
  const [r, g, b, a] = [0, 2, 4, 6].map((i) =>
    Number.parseInt(hex.slice(i, i + 2), 16)
  );
  return [r, g, b, a];
};

/** "#rrggbb" for opaque colours, "#rrggbbaa" otherwise. */
const hex = (v: number): string => Math.round(v).toString(16).padStart(2, "0");

export const formatHex = ([r, g, b, a = 255]: readonly number[]): string =>
  `#${hex(r)}${hex(g)}${hex(b)}${a === 255 ? "" : hex(a)}`;

// Oklab per Björn Ottosson, with sRGB transfer curves.
export const toLinear = (v: number): number =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
export const fromLinear = (v: number): number =>
  v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;

/** [L 0..1, a, b] */
export const rgbToOklab = (r: number, g: number, b: number): Oklch => {
  const [lr, lg, lb] = [r, g, b].map((v) => toLinear(v / 255));
  const l = Math.cbrt(
    0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb
  );
  const m = Math.cbrt(
    0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb
  );
  const s = Math.cbrt(
    0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb
  );
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
};

/** [L 0..1, chroma, hue in degrees 0..360) */
export const rgbToOklch = (r: number, g: number, b: number): Oklch => {
  const [L, a, bb] = rgbToOklab(r, g, b);
  const C = Math.hypot(a, bb);
  return [
    L,
    C,
    C < 1e-7 ? 0 : ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360,
  ];
};

/**
 * Index of the colour in `colors` nearest to (r, g, b, a) by OKLab distance, alpha as a fourth axis (0..1).
 * Fully transparent entries are never chosen; -1 when there is none to choose.
 */
export const nearestColor = (
  colors: readonly string[]
): ((r: number, g: number, b: number, a: number) => number) => {
  const entries = colors.flatMap((c, i) => {
    const [r, g, b, a] = parseHex(c);
    return a === 0 ? [] : [[i, ...rgbToOklab(r, g, b), a / 255]];
  });
  return (r, g, b, a) => {
    const [L, A, B] = rgbToOklab(r, g, b);
    const alpha = a / 255;
    let best = -1;
    let bestD = Infinity;
    for (const [i, eL, eA, eB, eAlpha] of entries) {
      const d =
        (eL - L) ** 2 + (eA - A) ** 2 + (eB - B) ** 2 + (eAlpha - alpha) ** 2;
      if (d < bestD) {
        [best, bestD] = [i, d];
      }
    }
    return best;
  };
};

const LMS_TO_LINEAR: readonly Oklch[] = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.707614701],
];

const linearFromOklch = (L: number, C: number, h: number): number[] => {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return LMS_TO_LINEAR.map(([kl, km, ks]) => kl * l + km * m + ks * s);
};

/** Colours outside sRGB keep lightness and hue and lose chroma. */
export const oklchToRgb = (L: number, C: number, h: number): Oklch => {
  const EPS = 5e-4;
  const inGamut = (rgb: number[]): boolean =>
    rgb.every((v) => v >= -EPS && v <= 1 + EPS);
  let rgb = linearFromOklch(L, C, h);
  if (!inGamut(rgb)) {
    let lo = 0;
    let hi = C;
    for (let i = 0; i < 24; i += 1) {
      const probe = (lo + hi) / 2;
      if (inGamut(linearFromOklch(L, probe, h))) {
        lo = probe;
      } else {
        hi = probe;
      }
    }
    rgb = linearFromOklch(L, lo, h);
  }
  const [r, g, b] = rgb.map((v) =>
    Math.round(
      Math.min(1, Math.max(0, fromLinear(Math.min(1, Math.max(0, v))))) * 255
    )
  );
  return [r, g, b];
};

/** Moves hue h towards `target` along the shorter arc, by at most `deg` degrees. */
export const hueToward = (h: number, target: number, deg: number): number => {
  const arc = ((target - h + 540) % 360) - 180;
  return (h + Math.sign(arc) * Math.min(Math.abs(arc), deg) + 360) % 360;
};

// Violet: shadows cool down.
export const SHADOW_HUE = 290;
// Yellow: highlights warm up.
export const LIGHT_HUE = 100;

export type RampChroma = "arc" | "flat";

// chroma: "arc" keeps this share of the base's chroma at the darkest and the lightest shade.
const ARC_DARK = 0.6;
const ARC_LIGHT = 0.35;

interface RampShape {
  hueShift: number;
  /** OKLCH L of the darkest and the lightest shade; default from the base's L. */
  range?: readonly [number, number];
  chroma: RampChroma;
}

/** `n` hex colours from dark to light; the base sits at index floor(n / 2). */
export const rampColors = (
  base: string,
  n: number,
  { hueShift, range, chroma }: RampShape
): string[] => {
  const baseRgba = parseHex(base);
  const { 3: alpha } = baseRgba;
  const [L, C, h] = rgbToOklch(baseRgba[0], baseRgba[1], baseRgba[2]);
  const mid = Math.floor(n / 2);
  const [darkest, lightest] = range ?? [L * 0.45, L + (0.96 - L) * 0.75];
  return Array.from({ length: n }, (_, i) => {
    if (i === mid) {
      return formatHex(baseRgba);
    }
    const below = i < mid;
    const t = below ? (mid - i) / mid : (i - mid) / (n - 1 - mid);
    const lum = below ? L + (darkest - L) * t : L + (lightest - L) * t;
    const hue = hueToward(h, below ? SHADOW_HUE : LIGHT_HUE, hueShift * t);
    const keep = below ? ARC_DARK : ARC_LIGHT;
    const chr = chroma === "arc" ? C * (1 - (1 - keep) * t * t) : C;
    return formatHex([...oklchToRgb(lum, chr, hue), alpha]);
  });
};

export interface RampOptions {
  hueShift?: number;
  range?: [dark: number, light: number];
  chroma?: RampChroma;
}
export const RAMP_OPTIONS = {
  chroma: true,
  hueShift: true,
  range: true,
} satisfies OptionKeys<RampOptions>;

const rampRange = (
  base: string,
  range: unknown
): readonly [number, number] | undefined => {
  if (range === undefined) {
    return undefined;
  }
  const ok =
    Array.isArray(range) &&
    range.length === 2 &&
    range.every((v) => typeof v === "number" && v >= 0 && v <= 1) &&
    range[0] < range[1];
  if (!ok) {
    throw new Error(
      `ramp: range is [dark, light], two OKLCH L values from 0 to 1 with dark < light, got ${JSON.stringify(range)}.`
    );
  }
  const [r, g, b] = parseHex(base);
  const [L] = rgbToOklch(r, g, b);
  if (L < range[0] || L > range[1]) {
    throw new Error(
      `ramp: range ${JSON.stringify(range)} must contain the base's L ${L.toFixed(3)}; the base sits in the middle of the ramp.`
    );
  }
  return [range[0], range[1]];
};

/** ramp("#b13e53", "rstu") gives { r, s, t, u }, dark to light. */
export const ramp = (
  base: string,
  keys: string,
  { hueShift = 20, range, chroma = "flat" }: RampOptions = {}
): Palette => {
  if (chroma !== "arc" && chroma !== "flat") {
    throw new Error(
      `ramp: chroma must be "arc" or "flat", got ${JSON.stringify(chroma)}.`
    );
  }
  const chars = [...String(keys)];
  const bad = chars.filter((k) => RESERVED_KEYS.has(k));
  if (bad.length) {
    throw new Error(
      `${bad.map((k) => JSON.stringify(k)).join(", ")} cannot be palette keys: they skip a pixel.`
    );
  }
  if (new Set(chars).size !== chars.length) {
    throw new Error(`Ramp keys must be distinct, got "${keys}".`);
  }
  const colors = rampColors(base, chars.length, {
    chroma,
    hueShift,
    range: rampRange(base, range),
  });
  return Object.fromEntries(chars.map((k, i) => [k, colors[i]]));
};

// The program's `color` global: OKLCH and OKLab maths on hex strings. Alpha rides along unchanged unless noted.

const rgbOf = (c: unknown): [number, number, number] => {
  const [r, g, b] = parseHex(c);
  return [r, g, b];
};

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

/** color.oklch("#b13e53") -> [L 0..1, C, h in degrees]; alpha is ignored. */
export const toOklch = (c: unknown): Oklch => rgbToOklch(...rgbOf(c));

/** color.hex(L, C, h, alpha 0..1 = 1): out-of-gamut colours keep L and h and lose chroma. */
export const fromOklch = (
  L: unknown,
  C: unknown,
  h: unknown,
  alpha: unknown = 1
): string => {
  const nums = [L, C, h, alpha];
  if (nums.some((v) => typeof v !== "number" || !Number.isFinite(v))) {
    throw new TypeError(
      `color.hex(L, C, h, alpha?) takes numbers, got ${JSON.stringify(nums)}.`
    );
  }
  const [l, c, hue, a] = nums as number[];
  return formatHex([
    ...oklchToRgb(clamp01(l), Math.max(0, c), ((hue % 360) + 360) % 360),
    Math.round(clamp01(a) * 255),
  ]);
};

/** color.mix(a, b, t): t = 0 is a, 1 is b, mixed in OKLab; alpha mixes linearly. */
export const mixColors = (a: unknown, b: unknown, t: unknown): string => {
  if (typeof t !== "number" || !Number.isFinite(t)) {
    throw new TypeError(
      `color.mix(a, b, t): t must be a number (0 = a, 1 = b), got ${JSON.stringify(t)}.`
    );
  }
  const [ar, ag, ab, aa] = parseHex(a);
  const [br, bg, bb, ba] = parseHex(b);
  const p = rgbToOklab(ar, ag, ab);
  const q = rgbToOklab(br, bg, bb);
  const [L, A, B] = p.map((v, i) => v + (q[i] - v) * t);
  const C = Math.hypot(A, B);
  const h = ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360;
  return formatHex([
    ...oklchToRgb(clamp01(L), C, h),
    Math.round(clamp01((aa + (ba - aa) * t) / 255) * 255),
  ]);
};

export interface ShiftColorOptions {
  /** Added to OKLCH L (0..1). */
  l?: number;
  /** Added to chroma. */
  c?: number;
  /** Added to the hue, in degrees. */
  h?: number;
}
export const SHIFT_COLOR_OPTIONS = {
  c: true,
  h: true,
  l: true,
} satisfies OptionKeys<ShiftColorOptions>;

/** color.shift("#b13e53", { l: -0.1, h: 15 }): adds the deltas in OKLCH; L and chroma stop at their limits. */
export const shiftColor = (
  c: unknown,
  { l = 0, c: dc = 0, h = 0 }: ShiftColorOptions = {}
): string => {
  const deltas = { c: dc, h, l };
  for (const [key, v] of Object.entries(deltas)) {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new TypeError(
        `color.shift: ${key} must be a number (a change to OKLCH ${key.toUpperCase()}), got ${JSON.stringify(v)}.`
      );
    }
  }
  const [r, g, b, a] = parseHex(c);
  const [L, C, hue] = rgbToOklch(r, g, b);
  return fromOklch(L + l, C + dc, hue + h, a / 255);
};

/** OKLab distance (ΔE) between two colours, alpha ignored: about 0.02 is a just-visible step, 1 black to white. */
export const colorDistance = (a: unknown, b: unknown): number => {
  const p = rgbToOklab(...rgbOf(a));
  const q = rgbToOklab(...rgbOf(b));
  return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
};

/** A list of colours, or a palette's values in key order. */
export const colorList = (label: string, colors: unknown): string[] => {
  let list: unknown[] | null = null;
  if (Array.isArray(colors)) {
    list = colors;
  } else if (colors && typeof colors === "object") {
    list = Object.values(colors);
  }
  if (!list?.length) {
    throw new Error(
      `${label}: pass a non-empty list of colours or a palette, got ${JSON.stringify(colors)}.`
    );
  }
  for (const c of list) {
    normHex(c);
  }
  return list as string[];
};

/** color.nearest(c, colors): the entry of colors nearest to c by OKLab distance (alpha counts); never a clear one. */
export const nearestOf = (c: unknown, colors: unknown): string => {
  const list = colorList("color.nearest", colors);
  const i = nearestColor(list)(...parseHex(c));
  if (i === -1) {
    throw new Error(
      "color.nearest: every colour in the list is fully transparent."
    );
  }
  return list[i];
};

/**
 * Old palette index -> new index that shows the same colour, so indexed pixels keep their look when the palette
 * changes: the same index when its colour is unchanged, else the first exact match, else the nearest colour.
 * The transparent index and transparent colours map to the transparent index.
 */
export const remapIndices = (
  old: readonly string[],
  next: readonly string[],
  transparentIndex: number
): number[] => {
  const hexes = next.map((c, i) =>
    i === transparentIndex ? "00000000" : normHex(c)
  );
  const nearest = nearestColor(hexes);
  return old.map((c, i) => {
    const want = normHex(c);
    if (i === transparentIndex || want.endsWith("00")) {
      return transparentIndex;
    }
    if (hexes[i] === want) {
      return i;
    }
    const exact = hexes.indexOf(want);
    if (exact !== -1) {
      return exact;
    }
    const [r, g, b, a] = parseHex(want);
    const to = nearest(r, g, b, a);
    return to === -1 ? transparentIndex : to;
  });
};
