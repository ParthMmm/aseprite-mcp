// Frame inspection for s.motion() and s.diff(): per-frame size, position and change counts, and short notes on
// common animation faults. A pixel is "opaque" when its alpha is above 0, as in c.bounds(). Two pixels with
// alpha 0 are the same pixel whatever their RGB.
import type { OptionKeys } from "./check.ts";
import { clip } from "./raster.ts";
import type { Bounds, Canvas, Rect } from "./raster.ts";
import type { SpriteDraft } from "./session.ts";

/** "No easing": the centre moves the same distance on at least this many frames in a row. */
const EASING_MIN_FRAMES = 4;
/** Steps whose lengths differ by at most this many pixels have the same spacing. */
const SPACING_TOLERANCE = 0.25;
/** A centre step shorter than this many pixels is not movement. */
const MIN_STEP = 0.5;
/** A change in opaque area between neighbouring frames above this share of the larger area gets a note. */
const AREA_SWING = 0.25;
/** A change of at most this many pixels that reverts on the next frame is a flicker. */
const FLICKER_MAX_PIXELS = 2;
/** A loop's wrap (last frame to first) above this multiple of the median step is a pop... */
export const LOOP_POP_RATIO = 3;
/** ...when it also changes at least this many pixels, so a loop of still frames stays quiet. */
const LOOP_POP_MIN_PIXELS = 4;
/** diff() keeps the rects of this many changed regions, largest first. */
const DIFF_MAX_RECTS = 20;

export interface MotionOptions {
  tag?: string;
  layer?: string;
  rect?: Rect;
}
export const MOTION_OPTIONS = {
  layer: true,
  rect: true,
  tag: true,
} satisfies OptionKeys<MotionOptions>;

export interface MotionFrame {
  /** Sprite frame number. */
  f: number;
  ms: number;
  bbox: Rect | null;
  /** Mean of the opaque pixels' coordinates, 1 decimal. */
  center: [x: number, y: number] | null;
  area: number;
  /** Pixels that differ from the previous frame of the range; null on the first. */
  changed: number | null;
  /** The first earlier frame of the range with the same pixels. */
  sameAs: number | null;
}

export interface MotionResult {
  frames: MotionFrame[];
  notes: string[];
}

export interface DiffOptions {
  frame: number;
  to: number;
  layer?: string;
}
export const DIFF_OPTIONS = {
  frame: true,
  layer: true,
  to: true,
} satisfies OptionKeys<DiffOptions>;

export interface DiffResult {
  pixels: number;
  /** Bounding rects of the 8-connected changed regions, largest first, at most DIFF_MAX_RECTS. */
  rects: Rect[];
}

const samePixel = (a: Uint8Array, b: Uint8Array, i: number): boolean =>
  (a[i + 3] === 0 && b[i + 3] === 0) ||
  (a[i] === b[i] &&
    a[i + 1] === b[i + 1] &&
    a[i + 2] === b[i + 2] &&
    a[i + 3] === b[i + 3]);

/** Calls fn(x, y, i) for each pixel in bounds; i is the byte offset of the pixel. */
const eachPixel = (
  cv: Canvas,
  [x0, y0, x1, y1]: Bounds,
  fn: (x: number, y: number, i: number) => void
): void => {
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      fn(x, y, (y * cv.width + x) * 4);
    }
  }
};

const changedIn = (a: Canvas, b: Canvas, bounds: Bounds): number => {
  let n = 0;
  eachPixel(a, bounds, (_x, _y, i) => {
    n += samePixel(a.data, b.data, i) ? 0 : 1;
  });
  return n;
};

const round1 = (v: number): number => Math.round(v * 10) / 10;

interface Shape {
  area: number;
  bbox: Rect | null;
  /** Unrounded, for spacing. */
  mean: [x: number, y: number] | null;
}

const shapeOf = (cv: Canvas, bounds: Bounds): Shape => {
  let area = 0;
  let sx = 0;
  let sy = 0;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -1, -1];
  eachPixel(cv, bounds, (x, y, i) => {
    if (cv.data[i + 3] === 0) {
      return;
    }
    area += 1;
    sx += x;
    sy += y;
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  });
  return area
    ? {
        area,
        bbox: [x0, y0, x1 - x0 + 1, y1 - y0 + 1],
        mean: [sx / area, sy / area],
      }
    : { area, bbox: null, mean: null };
};

const median = (values: readonly number[]): number => {
  const s = values.toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};

// A frame equal to the one before it is a hold; one equal to an older frame is a repeated pose.
const identicalNotes = (frames: readonly MotionFrame[]): string[] =>
  frames.flatMap(({ f, sameAs, changed }) => {
    if (sameAs === null) {
      return [];
    }
    return changed === 0
      ? `Frame ${f} is identical to frame ${sameAs}; remove it and hold the frame before longer with its duration.`
      : `Frame ${f} is identical to frame ${sameAs}; the cycle returns to an earlier pose, so draw a new pose or an in-between.`;
  });

const durationNotes = (frames: readonly MotionFrame[]): string[] =>
  frames.length > 1 && frames.every(({ ms }) => ms === frames[0].ms)
    ? [
        `All ${frames.length} frames last ${frames[0].ms} ms; hold key poses longer (frame(i, { duration })).`,
      ]
    : [];

interface Step {
  /** Index in the range of the frame the step ends on. */
  k: number;
  dx: number;
  dy: number;
  len: number;
}

const easingNotes = (
  frames: readonly MotionFrame[],
  shapes: readonly Shape[]
): string[] => {
  const notes: string[] = [];
  let run: Step[] = [];
  const flush = (): void => {
    if (run.length + 1 >= EASING_MIN_FRAMES) {
      const from = frames[run[0].k - 1].f;
      // Steps in a run are consecutive, so the last one ends run.length frames after the first starts.
      const to = frames[run[0].k - 1 + run.length].f;
      const mean = run.reduce((sum, s) => sum + s.len, 0) / run.length;
      notes.push(
        `Frames ${from}-${to}: the centre moves ${mean.toFixed(1)} px every frame; constant spacing reads as no easing.`
      );
    }
    run = [];
  };
  for (let k = 1; k < shapes.length; k += 1) {
    const a = shapes[k - 1].mean;
    const b = shapes[k].mean;
    const step =
      a && b
        ? {
            dx: b[0] - a[0],
            dy: b[1] - a[1],
            k,
            len: Math.hypot(b[0] - a[0], b[1] - a[1]),
          }
        : null;
    if (!step || step.len < MIN_STEP) {
      flush();
      continue;
    }
    const prev = run.at(-1);
    const fits =
      prev !== undefined &&
      Math.abs(step.len - run[0].len) <= SPACING_TOLERANCE &&
      prev.dx * step.dx + prev.dy * step.dy > 0;
    if (!fits) {
      flush();
    }
    run.push(step);
  }
  flush();
  return notes;
};

const areaNotes = (frames: readonly MotionFrame[]): string[] => {
  const notes: string[] = [];
  for (let k = 1; k < frames.length; k += 1) {
    const a = frames[k - 1];
    const b = frames[k];
    if (Math.abs(b.area - a.area) > AREA_SWING * Math.max(a.area, b.area)) {
      notes.push(
        `Frames ${a.f} -> ${b.f}: opaque area ${a.area} -> ${b.area} px, over ${AREA_SWING * 100}% change; squash and stretch should keep the mass.`
      );
    }
  }
  return notes;
};

const flickerNotes = (
  frames: readonly MotionFrame[],
  pictures: readonly Canvas[],
  bounds: Bounds
): string[] => {
  const notes: string[] = [];
  for (let k = 1; k + 1 < frames.length; k += 1) {
    const changed = frames[k].changed ?? 0;
    if (changed < 1 || changed > FLICKER_MAX_PIXELS) {
      continue;
    }
    const [prev, cur, next] = [pictures[k - 1], pictures[k], pictures[k + 1]];
    let reverted = 0;
    let at = "";
    eachPixel(cur, bounds, (x, y, i) => {
      if (
        !samePixel(prev.data, cur.data, i) &&
        samePixel(prev.data, next.data, i)
      ) {
        reverted += 1;
        at ||= `(${x}, ${y})`;
      }
    });
    if (reverted === changed) {
      notes.push(
        `Frame ${frames[k].f}: ${changed} px at ${at} change for this frame only and revert in frame ${frames[k + 1].f} (flicker).`
      );
    }
  }
  return notes;
};

/** Pixels changed from the last picture to the first, the median change between neighbours, and whether the wrap pops. */
export const loopWrap = (
  pictures: readonly Canvas[],
  bounds: Bounds
): { wrap: number; median: number; pop: boolean } => {
  const steps = pictures
    .slice(1)
    .map((p, k) => changedIn(pictures[k], p, bounds));
  const wrap = changedIn(pictures.at(-1) ?? pictures[0], pictures[0], bounds);
  const mid = median(steps);
  return {
    median: mid,
    pop: wrap >= LOOP_POP_MIN_PIXELS && wrap > LOOP_POP_RATIO * mid,
    wrap,
  };
};

const loopNotes = (
  frames: readonly MotionFrame[],
  pictures: readonly Canvas[],
  bounds: Bounds
): string[] => {
  const last = frames.length - 1;
  const { wrap, median: steps, pop } = loopWrap(pictures, bounds);
  const ends = `frame ${frames[last].f} -> ${frames[0].f}`;
  if (pop) {
    return [
      `Loop pop: ${ends} changes ${wrap} px, over ${LOOP_POP_RATIO}x the median step (${steps} px); the loop jumps where it wraps.`,
    ];
  }
  return [`Loop: ${ends} changes ${wrap} px (median step ${steps} px).`];
};

/** Analyses consecutive frames; `loop` adds the wrap from the last frame to the first. */
export const motionOf = (
  input: readonly { f: number; ms: number; picture: Canvas }[],
  { bounds, loop }: { bounds: Bounds; loop: boolean }
): MotionResult => {
  const pictures = input.map(({ picture }) => picture);
  const shapes = pictures.map((p) => shapeOf(p, bounds));
  const frames = input.map(({ f, ms }, k): MotionFrame => {
    const { area, bbox, mean } = shapes[k];
    const earlier = pictures
      .slice(0, k)
      .findIndex(
        (p, j) =>
          shapes[j].area === area && changedIn(p, pictures[k], bounds) === 0
      );
    return {
      area,
      bbox,
      center: mean && [round1(mean[0]), round1(mean[1])],
      changed: k ? changedIn(pictures[k - 1], pictures[k], bounds) : null,
      f,
      ms,
      sameAs: earlier === -1 ? null : input[earlier].f,
    };
  });
  return {
    frames,
    notes: [
      ...identicalNotes(frames),
      ...durationNotes(frames),
      ...easingNotes(frames, shapes),
      ...areaNotes(frames),
      ...flickerNotes(frames, pictures, bounds),
      ...(loop && frames.length > 1 ? loopNotes(frames, pictures, bounds) : []),
    ],
  };
};

/** Changed pixels between two canvases inside bounds, and the bounding rects of the changed regions. */
export const diffOf = (a: Canvas, b: Canvas, bounds: Bounds): DiffResult => {
  const { width, height } = a;
  // 0 = same, 1 = changed, 2 = changed and already in a region.
  const mask = new Uint8Array(width * height);
  let pixels = 0;
  eachPixel(a, bounds, (x, y, i) => {
    if (!samePixel(a.data, b.data, i)) {
      mask[y * width + x] = 1;
      pixels += 1;
    }
  });
  const regions: { n: number; rect: Rect }[] = [];
  for (let p = 0; p < mask.length; p += 1) {
    if (mask[p] !== 1) {
      continue;
    }
    mask[p] = 2;
    const stack = [p];
    let n = 0;
    let [x0, y0, x1, y1] = [width, height, -1, -1];
    while (stack.length) {
      const q = stack.pop() ?? 0;
      const qx = q % width;
      const qy = Math.floor(q / width);
      n += 1;
      x0 = Math.min(x0, qx);
      y0 = Math.min(y0, qy);
      x1 = Math.max(x1, qx);
      y1 = Math.max(y1, qy);
      for (
        let ny = Math.max(0, qy - 1);
        ny <= Math.min(height - 1, qy + 1);
        ny += 1
      ) {
        for (
          let nx = Math.max(0, qx - 1);
          nx <= Math.min(width - 1, qx + 1);
          nx += 1
        ) {
          const r = ny * width + nx;
          if (mask[r] === 1) {
            mask[r] = 2;
            stack.push(r);
          }
        }
      }
    }
    regions.push({ n, rect: [x0, y0, x1 - x0 + 1, y1 - y0 + 1] });
  }
  // A stable sort keeps regions of equal size in reading order.
  regions.sort((r, s) => s.n - r.n);
  return {
    pixels,
    rects: regions.slice(0, DIFF_MAX_RECTS).map(({ rect }) => rect),
  };
};

/** `value` as a frame number of the draft, or an error worded like view()'s. */
export const frameArg = (
  draft: SpriteDraft,
  label: string,
  value: unknown
): number => {
  const n = draft.frames();
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value >= n
  ) {
    throw new Error(
      `${label} ${JSON.stringify(value)} does not exist; the sprite has ${n} frame(s) (0-${n - 1}).`
    );
  }
  return value;
};

/** The composite of the visible layers, or one layer's cel when `layer` is given. */
export const pictureOf =
  (draft: SpriteDraft, label: string, layer: unknown) =>
  (f: number): Canvas => {
    if (layer === undefined) {
      return draft.flatten(f);
    }
    if (typeof layer !== "string") {
      throw new TypeError(
        `${label}: layer must be a layer path such as "body", got ${JSON.stringify(layer)}.`
      );
    }
    return {
      data: draft.readable(layer, f),
      height: draft.height,
      width: draft.width,
    };
  };

/** s.motion(): the frames of `tag` (default all), over the composite or one layer, inside `rect`. */
export const spriteMotion = (
  draft: SpriteDraft,
  o: MotionOptions = {}
): MotionResult => {
  let from = 0;
  let to = draft.frames() - 1;
  // Without a tag the whole sprite loops only when it has no tags; with tags, the last-to-first wrap is not played.
  let loop = draft.tags.length === 0;
  if (o.tag !== undefined) {
    const tag = draft.tags.find(({ name }) => name === o.tag);
    if (!tag) {
      const names = draft.tags.map(({ name }) => JSON.stringify(name));
      throw new Error(
        `motion: no tag ${JSON.stringify(o.tag)}. Tags: ${names.join(", ") || "none"}.`
      );
    }
    ({ from, to } = tag);
    // A pingpong tag turns around at its ends, so it never jumps from the last frame to the first.
    loop = !tag.direction.startsWith("pingpong");
  }
  const picture = pictureOf(draft, "motion", o.layer);
  const input = Array.from({ length: to - from + 1 }, (_, k) => ({
    f: from + k,
    ms: draft.durations[from + k],
    picture: picture(from + k),
  }));
  return motionOf(input, { bounds: clip(input[0].picture, o.rect), loop });
};

/** s.diff(): changed pixels between two frames of the composite or one layer. */
export const spriteDiff = (draft: SpriteDraft, o: DiffOptions): DiffResult => {
  if (!o || typeof o !== "object") {
    throw new Error(
      "diff: pass { frame, to }, for example s.diff({ frame: 0, to: 1 })."
    );
  }
  const picture = pictureOf(draft, "diff", o.layer);
  const a = picture(frameArg(draft, "diff: frame", o.frame));
  const b = picture(frameArg(draft, "diff: to frame", o.to));
  return diffOf(a, b, clip(a));
};
