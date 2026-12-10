// Lint: cheap checks for common pixel-art accidents. Each check reads cels or sprite structure and never writes.
// Add a check by adding one entry to CEL_CHECKS or SPRITE_CHECKS.
import { colorKey, keyAt, keyHex } from "./raster.ts";
import type { Canvas } from "./raster.ts";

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
}

export interface LintOptions {
  frame?: number;
  layer?: string;
  checks?: string[];
  palette?: Record<string, string> | string[];
  /** The colors check reports a cel with more distinct colours than this; default 32. */
  maxColors?: number;
}

/** What lint reads from a sprite: drawable layers only (no groups). */
export interface LintSprite {
  width: number;
  height: number;
  layers: readonly string[];
  durations: readonly number[];
  tags: readonly { name: string; from: number; to: number }[];
  cel: (layer: string, frame: number) => Uint8Array;
}

export const MAX_ISSUES = 50;
const DEFAULT_MAX_COLORS = 32;

interface ColorUse {
  count: number;
  /** Byte offset / 4 of the first pixel. */
  first: number;
}

/** One cel plus colour counts computed on first use and shared by the checks. */
interface CelContext {
  cv: Canvas;
  palette: Set<number> | null;
  maxColors: number;
  uses: () => Map<number, ColorUse>;
}

type Found = Omit<LintIssue, "check" | "severity" | "layer" | "frame">;

interface Check<C> {
  severity: LintSeverity;
  /** Runs when the caller passes no checks list. */
  byDefault: boolean;
  run: (ctx: C) => Found[];
}

const plural = (n: number, word: string): string =>
  `${n} ${word}${n === 1 ? "" : "s"}`;

const colorUses = (cv: Canvas): Map<number, ColorUse> => {
  const uses = new Map<number, ColorUse>();
  const d = cv.data;
  for (let p = 0; p < cv.width * cv.height; p += 1) {
    const key = keyAt(d, p * 4);
    if (key === 0) {
      continue;
    }
    const u = uses.get(key);
    if (u) {
      u.count += 1;
    } else {
      uses.set(key, { count: 1, first: p });
    }
  }
  return uses;
};

/** Colours matching `keep`, one issue per colour, most pixels first. */
const byColor = (
  ctx: CelContext,
  keep: (key: number, use: ColorUse) => boolean,
  message: (hex: string, use: ColorUse, at: [number, number]) => string
): Found[] =>
  [...ctx.uses()]
    .filter(([key, use]) => keep(key, use))
    .toSorted((a, b) => b[1].count - a[1].count)
    .map(([key, use]) => {
      const at: [number, number] = [
        use.first % ctx.cv.width,
        Math.floor(use.first / ctx.cv.width),
      ];
      return { at, count: use.count, message: message(keyHex(key), use, at) };
    });

const stray = ({ cv }: CelContext): Found[] => {
  const { width: w, height: h, data: d } = cv;
  const filled = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < w && y < h && d[(y * w + x) * 4 + 3] !== 0;
  const out: Found[] = [];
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
        const hex = keyHex(keyAt(d, (y * w + x) * 4));
        out.push({
          at: [x, y],
          count: 1,
          message: `Lone ${hex} pixel at (${x}, ${y}) touches no other pixel; remove it or connect it.`,
        });
      }
    }
  }
  return out;
};

const CEL_CHECKS: Record<string, Check<CelContext>> = {
  colors: {
    byDefault: true,
    run: (ctx) => {
      const n = ctx.uses().size;
      return n > ctx.maxColors
        ? [
            {
              at: null,
              count: n,
              message: `${n} colours on this cel (more than ${ctx.maxColors}); merge near shades into a smaller palette.`,
            },
          ]
        : [];
    },
    severity: "info",
  },
  "off-palette": {
    byDefault: true,
    run: (ctx) => {
      const { palette } = ctx;
      return palette
        ? byColor(
            ctx,
            (key) => !palette.has(key),
            (hex, use, [x, y]) =>
              `${hex} is not in the palette: ${plural(use.count, "pixel")}, first at (${x}, ${y}).`
          )
        : [];
    },
    severity: "warning",
  },
  orphan: {
    byDefault: false,
    run: (ctx) =>
      byColor(
        ctx,
        (_key, use) => use.count === 1,
        (hex, _use, [x, y]) =>
          `${hex} is used by one pixel only, at (${x}, ${y}); a stray shade or a misclick?`
      ),
    severity: "info",
  },
  "semi-alpha": {
    byDefault: true,
    run: (ctx) =>
      byColor(
        ctx,
        (key) => key % 256 !== 255,
        (hex, use, [x, y]) =>
          `${plural(use.count, "pixel")} of ${hex} ${use.count === 1 ? "is" : "are"} semi-transparent, first at (${x}, ${y}); pixel art uses alpha 0 or 255.`
      ),
    severity: "warning",
  },
  stray: { byDefault: true, run: stray, severity: "warning" },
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
        ? [
            {
              at: null,
              count: durations.length,
              message: `All ${durations.length} frames last ${durations[0]} ms; hold key poses longer for timing (setFrames duration array).`,
            },
          ]
        : [],
    severity: "info",
  },
  untagged: {
    byDefault: true,
    run: ({ durations, tags }) => {
      if (durations.length < 2) {
        return [];
      }
      const loose = durations
        .map((_, f) => f)
        .filter((f) => !tags.some((t) => f >= t.from && f <= t.to));
      return loose.length
        ? [
            {
              at: null,
              count: loose.length,
              message: `${loose.length === 1 ? "Frame" : "Frames"} ${ranges(loose)} ${loose.length === 1 ? "is" : "are"} in no tag; name animations with s.tag().`,
            },
          ]
        : [];
    },
    severity: "info",
  },
};

export const LINT_CHECKS: readonly string[] = [
  ...Object.keys(CEL_CHECKS),
  ...Object.keys(SPRITE_CHECKS),
];

const pickChecks = (o: LintOptions): Set<string> => {
  if (o.checks === undefined) {
    return new Set(
      [...Object.entries(CEL_CHECKS), ...Object.entries(SPRITE_CHECKS)]
        .filter(([, c]) => c.byDefault)
        .map(([name]) => name)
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
  return new Set(o.checks);
};

const paletteKeys = (p: LintOptions["palette"]): Set<number> | null => {
  if (p === undefined) {
    return null;
  }
  const colors = Array.isArray(p) ? p : Object.values(p ?? {});
  return new Set(colors.map(colorKey).filter((k) => k !== 0));
};

/** Runs the chosen checks over every drawable layer and frame (or the ones named) and caps the list. */
export const lint = (sprite: LintSprite, o: LintOptions = {}): LintResult => {
  const chosen = pickChecks(o);
  const nFrames = sprite.durations.length;
  if (
    o.frame !== undefined &&
    (!Number.isInteger(o.frame) || o.frame < 0 || o.frame >= nFrames)
  ) {
    throw new Error(
      `lint: frame ${JSON.stringify(o.frame)} does not exist; the sprite has ${plural(nFrames, "frame")}.`
    );
  }
  if (o.layer !== undefined && !sprite.layers.includes(o.layer)) {
    throw new Error(
      `lint: no drawable layer ${JSON.stringify(o.layer)}. Layers: ${sprite.layers.join(", ")}.`
    );
  }
  const maxColors = o.maxColors ?? DEFAULT_MAX_COLORS;
  const palette = paletteKeys(o.palette);
  const layers = o.layer === undefined ? sprite.layers : [o.layer];
  const frames =
    o.frame === undefined ? sprite.durations.map((_, f) => f) : [o.frame];
  const issues: LintIssue[] = [];
  const celChecks = Object.entries(CEL_CHECKS).filter(([n]) => chosen.has(n));
  for (const layer of layers) {
    for (const frame of frames) {
      const cv: Canvas = {
        data: sprite.cel(layer, frame),
        height: sprite.height,
        width: sprite.width,
      };
      let uses: Map<number, ColorUse> | undefined;
      const ctx: CelContext = {
        cv,
        maxColors,
        palette,
        uses: () => {
          uses ??= colorUses(cv);
          return uses;
        },
      };
      for (const [check, { run, severity }] of celChecks) {
        for (const f of run(ctx)) {
          issues.push({ check, frame, layer, severity, ...f });
        }
      }
    }
  }
  for (const [check, { run, severity }] of Object.entries(SPRITE_CHECKS)) {
    if (chosen.has(check)) {
      for (const f of run(sprite)) {
        issues.push({ check, frame: null, layer: null, severity, ...f });
      }
    }
  }
  const counts: Record<string, number> = {};
  for (const i of issues) {
    counts[i.check] = (counts[i.check] ?? 0) + 1;
  }
  const rank = (i: LintIssue): number => (i.severity === "warning" ? 0 : 1);
  return {
    counts,
    issues: issues.toSorted((a, b) => rank(a) - rank(b)).slice(0, MAX_ISSUES),
    total: issues.length,
  };
};
