// Deep Sprite Rendering & Export module: layer compositing, upscaled views, critique sheets,
// sprite-sheet layouts, and export artifact assembly. Binary PNG/GIF encoding lives in codecs.ts.
import { asepriteSheetJson, isTrimmed } from "./aseprite-json.ts";
import type { AsepriteSheetInput, SheetFrame } from "./aseprite-json.ts";
import { blendInto, mul } from "./blend.ts";
import type { BlendMode } from "./blend.ts";
import { wholeNumber } from "./check.ts";
import { encodeGif, encodePng, guardImage } from "./codecs.ts";
import { fromLinear, parseHex, rgbToOklab, toLinear } from "./color.ts";
import { crop as cropCanvas } from "./raster.ts";
import type { Canvas, Rect } from "./raster.ts";

export interface Rendered {
  png: Buffer;
  width: number;
  height: number;
  scale: number;
}
export interface Layer {
  data: Uint8Array;
  visible?: boolean;
  opacity?: number;
  blend?: BlendMode;
  /** The cel's own opacity (0-255), times the layer's. */
  celOpacity?: number;
  /** The cel's z-index: it draws as if its layer sat z places higher in `order`. */
  z?: number;
  /** The layer's place in Aseprite's render order; defaults to its index in the list. */
  order?: number;
}
export type CritiquePanel =
  | "color"
  | "gray"
  | "values"
  | "silhouette"
  | "squint"
  | "deutan"
  | "1x"
  | "2x";
export interface ExportTag {
  name: string;
  from: number;
  to: number;
  direction: string;
  color?: string;
  repeats?: number;
}
/** What Aseprite's own sheet JSON needs beyond the frames; given, the sheet JSON takes Aseprite's shape. */
export type AsepriteSheetMeta = Pick<
  AsepriteSheetInput,
  "title" | "version" | "layers" | "slices" | "layer"
>;
/** Aseprite's sheet options against texture bleeding and wasted space. */
export interface SheetOptions {
  /** Crop each frame to its opaque pixels. */
  trim?: boolean;
  /** Pixels between frames and at the sheet border. */
  padding?: number;
  /** Repeat each frame's edge pixels 1 px outward. */
  extrude?: boolean;
  /** Store identical frames once. */
  mergeDuplicates?: boolean;
  /** Leave out frames with no opaque pixel. */
  ignoreEmpty?: boolean;
}
export interface ExportInput extends SheetOptions {
  frames: readonly Canvas[];
  durations: readonly number[];
  tags: readonly ExportTag[];
  sheetImageName?: string;
  scale?: number;
  tag?: unknown;
  sheet?: boolean;
  gif?: boolean;
  columns?: number;
  aseprite?: AsepriteSheetMeta;
  /** Crops every frame to this rect, in sprite pixels, before scaling. */
  crop?: Rect;
}
export interface BuiltExport {
  frames: number;
  width: number;
  height: number;
  sheetPng?: Buffer;
  sheetJson?: string;
  gif?: Buffer;
}

type Rgb = [number, number, number];
/** A view's background colour, drawn instead of the checkerboard. */
type Backdrop = readonly [r: number, g: number, b: number];

const VIEW_DEFLATE_LEVEL = 3;

export const CRITIQUE_PANELS: readonly CritiquePanel[] = [
  "color",
  "gray",
  "values",
  "silhouette",
  "squint",
  "deutan",
  "1x",
  "2x",
];
/** `critique: true`: the panels a sheet shows when none are named. */
export const DEFAULT_CRITIQUE_PANELS: readonly CritiquePanel[] = [
  "color",
  "gray",
  "silhouette",
  "1x",
];
/** The values panel: OKLab L below 1/3 is dark, below 2/3 is mid, the rest is light. */
const VALUE_LEVELS: readonly number[] = [40, 128, 216];
const SHEET_GAP = 4;
const SHEET_BACKGROUND: readonly number[] = [96, 96, 104, 255];
// Machado et al. 2009, deuteranopia at full severity, applied to linear light.
const DEUTAN: readonly Rgb[] = [
  [0.367322, 0.860646, -0.227968],
  [0.280085, 0.672501, 0.047413],
  [-0.01182, 0.04294, 0.968881],
];

/**
 * Visible layers, bottom to top, in their blend mode at their opacity (0-255), as Aseprite renders them. A cel
 * draws at order + z; on a tie the lower z goes first, as in Aseprite's render plan.
 */
export const composite = (
  layers: Layer[],
  width: number,
  height: number
): Canvas => {
  const data = new Uint8Array(width * height * 4);
  const key = (l: Layer, i: number): number => (l.order ?? i) + (l.z ?? 0);
  const sorted = layers
    .map((l, i) => ({ k: key(l, i), l }))
    .toSorted((a, b) => a.k - b.k || (a.l.z ?? 0) - (b.l.z ?? 0))
    .map((x) => x.l);
  for (const {
    data: src,
    visible = true,
    opacity: layerOpacity = 255,
    celOpacity = 255,
    blend = "normal",
  } of sorted) {
    const opacity = mul(layerOpacity, celOpacity);
    if (visible && opacity > 0) {
      blendInto(data, src, blend, opacity);
    }
  }
  return { data, height, width };
};

/** `cv` repeated `nx` times across and `ny` times down, for checking that a tile repeats without a seam. */
export const tileCanvas = (cv: Canvas, nx: number, ny: number): Canvas => {
  const { width: w, height: h } = cv;
  const width = w * nx;
  const height = h * ny;
  guardImage(
    `A ${nx}x${ny} tiled view`,
    width,
    height,
    "; tile fewer times or pass a rect"
  );
  const data = new Uint8Array(width * height * 4);
  const rowBytes = w * 4;
  for (let y = 0; y < h; y += 1) {
    const row = cv.data.subarray(y * rowBytes, (y + 1) * rowBytes);
    for (let ty = 0; ty < ny; ty += 1) {
      const start = (ty * h + y) * width * 4;
      for (let tx = 0; tx < nx; tx += 1) {
        data.set(row, start + tx * rowBytes);
      }
    }
  }
  return { data, height, width };
};

const checkerColumns = (width: number, cell: number): Uint8Array => {
  const cols = new Uint8Array(width);
  for (let x = 0; x < width; x += 1) {
    cols[x] = Math.trunc(x / cell) & 1;
  }
  return cols;
};

/** Fills a `size x size` block at `(left, top)` in `out` (stride `rowBytes`) with one RGBA colour. */
const fillBlock = (
  out: Uint8Array,
  rowBytes: number,
  left: number,
  top: number,
  size: number,
  r: number,
  g: number,
  b: number,
  a: number
): void => {
  const start = top * rowBytes + left * 4;
  const widthBytes = size * 4;
  for (let o = start; o < start + widthBytes; o += 4) {
    out[o] = r;
    out[o + 1] = g;
    out[o + 2] = b;
    out[o + 3] = a;
  }
  for (let dy = 1; dy < size; dy += 1) {
    out.copyWithin(start + dy * rowBytes, start, start + widthBytes);
  }
};

/** Fills a `size x size` block over a checkerboard using two pre-blended RGB colours (dark=0, light=1). */
const fillCheckerBlock = (
  out: Uint8Array,
  rowBytes: number,
  cols: Uint8Array,
  panelX: number,
  panelY: number,
  dstLeft: number,
  dstTop: number,
  size: number,
  cell: number,
  r0: number,
  g0: number,
  b0: number,
  r1: number,
  g1: number,
  b1: number
): void => {
  const widthBytes = size * 4;
  let prevCy = -1;
  let prevRow = 0;
  for (let dy = 0; dy < size; dy += 1) {
    const rowStart = (dstTop + dy) * rowBytes + dstLeft * 4;
    const cy = Math.trunc((panelY + dy) / cell) & 1;
    if (cy === prevCy) {
      out.copyWithin(rowStart, prevRow, prevRow + widthBytes);
      continue;
    }
    for (let dx = 0; dx < size; dx += 1) {
      const o = rowStart + dx * 4;
      if ((cols[panelX + dx] ^ cy) === 1) {
        out[o] = r1;
        out[o + 1] = g1;
        out[o + 2] = b1;
      } else {
        out[o] = r0;
        out[o + 1] = g0;
        out[o + 2] = b0;
      }
      out[o + 3] = 255;
    }
    prevCy = cy;
    prevRow = rowStart;
  }
};

interface BlockTarget {
  out: Uint8Array;
  rowBytes: number;
  cols: Uint8Array | null;
  ground: readonly number[] | undefined;
  checker: boolean;
  size: number;
  cell: number;
}

/** Shared source-pixel upscaling for renderView and critiqueSheet panels. */
const drawScaledPixel = (
  target: BlockTarget,
  panelX: number,
  panelY: number,
  dstLeft: number,
  dstTop: number,
  r: number,
  g: number,
  b: number,
  a: number
): void => {
  const { out, rowBytes, cols, ground, checker, size, cell } = target;
  if (!checker || a === 255) {
    fillBlock(
      out,
      rowBytes,
      dstLeft,
      dstTop,
      size,
      Math.round(r),
      Math.round(g),
      Math.round(b),
      a
    );
    return;
  }
  const cover = a / 255;
  const inv = 1 - cover;
  if (ground) {
    fillBlock(
      out,
      rowBytes,
      dstLeft,
      dstTop,
      size,
      Math.round(r * cover + ground[0] * inv),
      Math.round(g * cover + ground[1] * inv),
      Math.round(b * cover + ground[2] * inv),
      255
    );
    return;
  }
  if (!cols) {
    return;
  }
  fillCheckerBlock(
    out,
    rowBytes,
    cols,
    panelX,
    panelY,
    dstLeft,
    dstTop,
    size,
    cell,
    a === 0 ? 204 : Math.round(r * cover + 204 * inv),
    a === 0 ? 204 : Math.round(g * cover + 204 * inv),
    a === 0 ? 204 : Math.round(b * cover + 204 * inv),
    a === 0 ? 255 : Math.round(r * cover + 255 * inv),
    a === 0 ? 255 : Math.round(g * cover + 255 * inv),
    a === 0 ? 255 : Math.round(b * cover + 255 * inv)
  );
};

const defaultScale = (w: number, h: number, target: number): number =>
  Math.max(1, Math.floor(target / Math.max(w, h)));

const guardSize = (W: number, H: number, scale: number): void =>
  guardImage(`A ${scale}x view`, W, H, "; use a smaller scale or a rect");

/** The smallest scale that gets a pixel grid; below it the lines would cover most of each pixel. */
export const GRID_MIN_SCALE = 4;
const GRID_MINOR_ALPHA = 72;
const GRID_MAJOR_ALPHA = 160;
const LUMA_MID = 128;

/** Preview aids drawn on a view: a pixel grid and coordinate rulers. */
export interface ViewAids {
  /** A stronger grid line every `grid` sprite pixels; 0 or undefined draws no grid. */
  grid?: number;
  rulers?: boolean;
  /** Sprite coordinates of the canvas's top-left pixel, for major grid lines and ruler labels. */
  origin?: readonly [x: number, y: number];
}

/** Per-row or per-column grid alpha: 0 off a boundary, else minor or major by the sprite coordinate. */
const gridWeights = (
  count: number,
  scale: number,
  start: number,
  major: number
): Uint8Array => {
  const weights = new Uint8Array(count * scale);
  for (let i = 1; i < count; i += 1) {
    const coord = start + i;
    weights[i * scale] =
      coord % major === 0 ? GRID_MAJOR_ALPHA : GRID_MINOR_ALPHA;
  }
  return weights;
};

/** Blends one pixel toward black on light pixels and toward white on dark ones, so lines read on any ground. */
const blendLine = (out: Uint8Array, o: number, alpha: number): void => {
  const luma = (out[o] * 77 + out[o + 1] * 150 + out[o + 2] * 29) >> 8;
  const target = luma >= LUMA_MID ? 0 : 255;
  for (let c = 0; c < 3; c += 1) {
    out[o + c] += Math.round(((target - out[o + c]) * alpha) / 255);
  }
};

/** 1-px lines on the sprite-pixel boundaries of a `w x h` sprite drawn at `(left, top)`; each pixel blends once. */
const drawGrid = (
  out: Uint8Array,
  rowBytes: number,
  left: number,
  top: number,
  size: readonly [w: number, h: number, scale: number],
  major: number,
  origin: readonly [number, number]
): void => {
  const [w, h, scale] = size;
  const cols = gridWeights(w, scale, origin[0], major);
  const rows = gridWeights(h, scale, origin[1], major);
  const lineCols: number[] = [];
  for (const [x, alpha] of cols.entries()) {
    if (alpha > 0) {
      lineCols.push(x);
    }
  }
  for (const [y, rowAlpha] of rows.entries()) {
    const rowStart = (top + y) * rowBytes + left * 4;
    if (rowAlpha > 0) {
      for (const [x, colAlpha] of cols.entries()) {
        blendLine(out, rowStart + x * 4, Math.max(rowAlpha, colAlpha));
      }
      continue;
    }
    for (const x of lineCols) {
      blendLine(out, rowStart + x * 4, cols[x]);
    }
  }
};

// A 3x5 bitmap font for ruler and frame labels: five rows of three bits each, top row first.
const GLYPHS: Record<string, string> = {
  " ": "000000000000000",
  "-": "000000111000000",
  "0": "111101101101111",
  "1": "010110010010111",
  "2": "111001111100111",
  "3": "111001011001111",
  "4": "101101111001001",
  "5": "111100111001111",
  "6": "111100111101111",
  "7": "111001010010010",
  "8": "111101111101111",
  "9": "111101111001111",
};
const GLYPH_W = 3;
const GLYPH_H = 5;
const FONT_SCALE = 2;
const ADVANCE = (GLYPH_W + 1) * FONT_SCALE;
const TEXT_H = GLYPH_H * FONT_SCALE;
const RULER_PAD = 2;
const TICK_MAJOR = 5;
const TICK_MINOR = 2;
const LABEL_GAP = 4;
const RULER_TOP = TEXT_H + 2 * RULER_PAD + TICK_MAJOR;
const RULER_BG: Rgb = [40, 40, 46];
const RULER_INK: Rgb = [224, 224, 232];
const RULER_MINOR: Rgb = [130, 130, 140];
const NICE_STEPS = [1, 2, 5] as const;

const textWidth = (text: string): number => text.length * ADVANCE - FONT_SCALE;

const fillRect = (
  out: Uint8Array,
  rowBytes: number,
  [x, y, w, h]: readonly [number, number, number, number],
  [r, g, b]: Rgb
): void => {
  for (let row = y; row < y + h; row += 1) {
    for (
      let o = row * rowBytes + x * 4;
      o < row * rowBytes + (x + w) * 4;
      o += 4
    ) {
      out[o] = r;
      out[o + 1] = g;
      out[o + 2] = b;
      out[o + 3] = 255;
    }
  }
};

const drawText = (
  out: Uint8Array,
  rowBytes: number,
  x: number,
  y: number,
  text: string
): void => {
  const [r, g, b] = RULER_INK;
  for (const [n, ch] of [...text].entries()) {
    const bits = GLYPHS[ch];
    for (let i = 0; i < bits.length; i += 1) {
      if (bits[i] === "1") {
        const gx = x + n * ADVANCE + (i % GLYPH_W) * FONT_SCALE;
        const gy = y + Math.trunc(i / GLYPH_W) * FONT_SCALE;
        fillBlock(out, rowBytes, gx, gy, FONT_SCALE, r, g, b, 255);
      }
    }
  }
};

/** The smallest 1-2-5 step whose labels sit at least `needPx` apart at this scale. */
const labelStep = (scale: number, needPx: number): number => {
  for (let magnitude = 1; ; magnitude *= 10) {
    for (const n of NICE_STEPS) {
      if (n * magnitude * scale >= needPx) {
        return n * magnitude;
      }
    }
  }
};

/** The first coordinate, then multiples of the step that keep `needPx` from the previous label. */
const labelCoords = (
  start: number,
  count: number,
  scale: number,
  needPx: number
): number[] => {
  const step = labelStep(scale, needPx);
  const coords = [start];
  let last = start;
  for (let c = Math.ceil(start / step) * step; c < start + count; c += step) {
    if ((c - last) * scale >= needPx) {
      coords.push(c);
      last = c;
    }
  }
  return coords;
};

const rulerLeft = (origin: readonly [number, number], h: number): number =>
  Math.max(textWidth(String(origin[1])), textWidth(String(origin[1] + h - 1))) +
  2 * RULER_PAD +
  TICK_MAJOR;

/** Top and left margins with ticks on sprite-pixel boundaries and labels in sprite coordinates. */
const drawRulers = (
  out: Uint8Array,
  rowBytes: number,
  outSize: readonly [width: number, height: number],
  left: number,
  size: readonly [w: number, h: number, scale: number],
  origin: readonly [number, number]
): void => {
  const [outW, outH] = outSize;
  const [w, h, scale] = size;
  const top = RULER_TOP;
  fillRect(out, rowBytes, [0, 0, outW, top], RULER_BG);
  fillRect(out, rowBytes, [0, top, left, outH - top], RULER_BG);
  if (scale >= GRID_MIN_SCALE) {
    for (let i = 1; i < w; i += 1) {
      fillRect(
        out,
        rowBytes,
        [left + i * scale, top - TICK_MINOR, 1, TICK_MINOR],
        RULER_MINOR
      );
    }
    for (let i = 1; i < h; i += 1) {
      fillRect(
        out,
        rowBytes,
        [left - TICK_MINOR, top + i * scale, TICK_MINOR, 1],
        RULER_MINOR
      );
    }
  }
  const widestX = Math.max(
    textWidth(String(origin[0])),
    textWidth(String(origin[0] + w - 1))
  );
  for (const c of labelCoords(origin[0], w, scale, widestX + LABEL_GAP)) {
    const x = left + (c - origin[0]) * scale;
    const label = String(c);
    fillRect(out, rowBytes, [x, top - TICK_MAJOR, 1, TICK_MAJOR], RULER_INK);
    if (x + RULER_PAD + textWidth(label) <= outW) {
      drawText(out, rowBytes, x + RULER_PAD, RULER_PAD, label);
    }
  }
  for (const c of labelCoords(origin[1], h, scale, TEXT_H + LABEL_GAP)) {
    const y = top + (c - origin[1]) * scale;
    const label = String(c);
    fillRect(out, rowBytes, [left - TICK_MAJOR, y, TICK_MAJOR, 1], RULER_INK);
    if (y + 1 + TEXT_H <= outH) {
      const x = left - TICK_MAJOR - RULER_PAD - textWidth(label);
      drawText(out, rowBytes, x, y + 1, label);
    }
  }
};

/**
 * Upscaled view; transparency shows a grey checkerboard, or `background` when given. Without `scale` the longer
 * side lands near 512 px. `grid` (scale 4 and up) and `rulers` add preview aids; see ViewAids.
 */
export const renderView = (
  cv: Canvas,
  {
    scale = defaultScale(cv.width, cv.height, 512),
    checker = true,
    background,
    grid = 0,
    rulers = false,
    origin = [0, 0],
  }: {
    scale?: number;
    checker?: boolean;
    background?: Backdrop;
  } & ViewAids = {}
): Rendered => {
  const { width: w, height: h, data } = cv;
  const W = w * scale;
  const H = h * scale;
  const left = rulers ? rulerLeft(origin, h) : 0;
  const top = rulers ? RULER_TOP : 0;
  const outW = W + left;
  const outH = H + top;
  guardSize(outW, outH, scale);
  const out = new Uint8Array(outW * outH * 4);
  const rowBytes = outW * 4;
  const cell = Math.max(2, scale >> 1);
  const target: BlockTarget = {
    cell,
    checker,
    cols: checker && !background ? checkerColumns(W, cell) : null,
    ground: background,
    out,
    rowBytes,
    size: scale,
  };
  for (let sy = 0; sy < h; sy += 1) {
    const y0 = sy * scale;
    for (let sx = 0; sx < w; sx += 1) {
      const s = (sy * w + sx) * 4;
      const x0 = sx * scale;
      drawScaledPixel(
        target,
        x0,
        y0,
        x0 + left,
        y0 + top,
        data[s],
        data[s + 1],
        data[s + 2],
        data[s + 3]
      );
    }
  }
  const size = [w, h, scale] as const;
  if (grid > 0 && scale >= GRID_MIN_SCALE) {
    drawGrid(out, rowBytes, left, top, size, grid, origin);
  }
  if (rulers) {
    drawRulers(out, rowBytes, [outW, outH], left, size, origin);
  }
  return {
    height: outH,
    png: encodePng(outW, outH, out, VIEW_DEFLATE_LEVEL),
    scale,
    width: outW,
  };
};

/** Neighbouring frames for onion skinning, nearest first. */
export interface OnionGhosts {
  before: readonly Canvas[];
  after: readonly Canvas[];
}
const ONION_OPACITY = 128;
const ONION_BEFORE: Rgb = [255, 48, 48];
const ONION_AFTER: Rgb = [48, 96, 255];

/** A ghost's opacity (0-255) at `distance` frames from the current one: 128, then half per further frame. */
export const onionOpacity = (distance: number): number =>
  ONION_OPACITY >> (distance - 1);

const tinted = (cv: Canvas, [tr, tg, tb]: Rgb): Uint8Array => {
  const data = new Uint8Array(cv.data);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = (data[i] + tr) >> 1;
    data[i + 1] = (data[i + 1] + tg) >> 1;
    data[i + 2] = (data[i + 2] + tb) >> 1;
  }
  return data;
};

/**
 * The current frame over faded, tinted ghosts of its neighbours: earlier frames red, later frames blue.
 * The farthest ghosts go down first, so nearer ones sit on top.
 */
export const withOnion = (current: Canvas, ghosts: OnionGhosts): Canvas => {
  const layers: Layer[] = [];
  const reach = Math.max(ghosts.before.length, ghosts.after.length);
  for (let d = reach; d >= 1; d -= 1) {
    const before = ghosts.before[d - 1];
    const after = ghosts.after[d - 1];
    if (before) {
      layers.push({
        data: tinted(before, ONION_BEFORE),
        opacity: onionOpacity(d),
      });
    }
    if (after) {
      layers.push({
        data: tinted(after, ONION_AFTER),
        opacity: onionOpacity(d),
      });
    }
  }
  layers.push({ data: current.data });
  return composite(layers, current.width, current.height);
};

const deutanRgb = (r: number, g: number, b: number): Rgb => {
  const lr = toLinear(r / 255);
  const lg = toLinear(g / 255);
  const lb = toLinear(b / 255);
  const [m0, m1, m2] = DEUTAN;
  return [
    255 *
      fromLinear(
        Math.min(1, Math.max(0, m0[0] * lr + m0[1] * lg + m0[2] * lb))
      ),
    255 *
      fromLinear(
        Math.min(1, Math.max(0, m1[0] * lr + m1[1] * lg + m1[2] * lb))
      ),
    255 *
      fromLinear(
        Math.min(1, Math.max(0, m2[0] * lr + m2[1] * lg + m2[2] * lb))
      ),
  ];
};

const valueRgb = (r: number, g: number, b: number): Rgb => {
  const [L] = rgbToOklab(Math.round(r), Math.round(g), Math.round(b));
  const v = VALUE_LEVELS[Math.min(2, Math.floor(L * 3))];
  return [v, v, v];
};

const shadePanel = (
  kind: CritiquePanel,
  r: number,
  g: number,
  b: number,
  cache?: Map<number, Rgb>
): Rgb => {
  if (kind === "gray") {
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    return [luma, luma, luma];
  }
  if (kind === "deutan" || kind === "values") {
    const key = (r << 16) | (g << 8) | b;
    const hit = cache?.get(key);
    if (hit) {
      return hit;
    }
    const rgb = kind === "deutan" ? deutanRgb(r, g, b) : valueRgb(r, g, b);
    cache?.set(key, rgb);
    return rgb;
  }
  return [r, g, b];
};

const drawPanel = (
  out: Uint8Array,
  rowBytes: number,
  cv: Canvas,
  kind: CritiquePanel,
  s: number,
  left: number,
  background?: Backdrop,
  top = SHEET_GAP
): void => {
  const { width: w, height: h, data } = cv;
  const cell = Math.max(2, s >> 1);
  const deutanCache =
    kind === "deutan" || kind === "values" ? new Map<number, Rgb>() : undefined;
  const ground = background
    ? shadePanel(kind, background[0], background[1], background[2], deutanCache)
    : undefined;
  const target: BlockTarget = {
    cell,
    checker: true,
    cols: kind === "silhouette" || ground ? null : checkerColumns(w * s, cell),
    ground,
    out,
    rowBytes,
    size: s,
  };
  for (let sy = 0; sy < h; sy += 1) {
    const py = sy * s;
    const dstTop = top + py;
    for (let sx = 0; sx < w; sx += 1) {
      const i = (sy * w + sx) * 4;
      const a = data[i + 3];
      const px = sx * s;
      const dstLeft = left + px;
      if (kind === "silhouette") {
        const v = a >= 128 ? 0 : 255;
        fillBlock(out, rowBytes, dstLeft, dstTop, s, v, v, v, 255);
        continue;
      }
      const [pr, pg, pb] = shadePanel(
        kind,
        data[i],
        data[i + 1],
        data[i + 2],
        deutanCache
      );
      drawScaledPixel(target, px, py, dstLeft, dstTop, pr, pg, pb, a);
    }
  }
};

/** The squint panel's scale: half the sheet's, so it reads small. */
const squintScale = (scale: number): number => Math.max(1, scale >> 1);

/**
 * Separable box blur on premultiplied RGBA floats, `radius` px each way, edges clamped. Premultiplied, so
 * transparent pixels add no black at the edges.
 */
const boxBlur = (
  src: Float32Array,
  w: number,
  h: number,
  radius: number,
  horizontal: boolean
): Float32Array => {
  const out = new Float32Array(src.length);
  const [len, lines] = horizontal ? [w, h] : [h, w];
  const at = (line: number, k: number) =>
    horizontal ? (line * w + k) * 4 : (k * w + line) * 4;
  const span = 2 * radius + 1;
  for (let line = 0; line < lines; line += 1) {
    for (let k = 0; k < len; k += 1) {
      const o = at(line, k);
      for (let j = -radius; j <= radius; j += 1) {
        const i = at(line, Math.min(len - 1, Math.max(0, k + j)));
        out[o] += src[i] / span;
        out[o + 1] += src[i + 1] / span;
        out[o + 2] += src[i + 2] / span;
        out[o + 3] += src[i + 3] / span;
      }
    }
  }
  return out;
};

/**
 * The sprite at scale `s`, blurred by about half a sprite pixel each way (two box passes per axis), over the
 * checkerboard or `background`: the large clusters of light and dark stay, the detail goes.
 */
const drawSquint = (
  out: Uint8Array,
  rowBytes: number,
  cv: Canvas,
  s: number,
  left: number,
  background?: Backdrop,
  top = SHEET_GAP
): void => {
  const W = cv.width * s;
  const H = cv.height * s;
  let buf: Float32Array = new Float32Array(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (Math.trunc(y / s) * cv.width + Math.trunc(x / s)) * 4;
      const a = cv.data[i + 3] / 255;
      const o = (y * W + x) * 4;
      buf[o] = cv.data[i] * a;
      buf[o + 1] = cv.data[i + 1] * a;
      buf[o + 2] = cv.data[i + 2] * a;
      buf[o + 3] = a;
    }
  }
  const radius = Math.max(1, Math.round(s / 2));
  for (const horizontal of [true, true, false, false]) {
    buf = boxBlur(buf, W, H, radius, horizontal);
  }
  const cell = Math.max(2, s >> 1);
  const target: BlockTarget = {
    cell,
    checker: true,
    cols: background ? null : checkerColumns(W, cell),
    ground: background,
    out,
    rowBytes,
    size: 1,
  };
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const o = (y * W + x) * 4;
      const a = buf[o + 3];
      const alpha = Math.min(255, Math.round(a * 255));
      const un = a > 0 ? 1 / a : 0;
      drawScaledPixel(
        target,
        x,
        y,
        left + x,
        top + y,
        Math.min(255, buf[o] * un),
        Math.min(255, buf[o + 1] * un),
        Math.min(255, buf[o + 2] * un),
        alpha
      );
    }
  }
};

/** A panel's pixel scale on a sheet of scale `scale`. */
const panelScale = (kind: CritiquePanel, scale: number): number => {
  if (kind === "1x") {
    return 1;
  }
  if (kind === "2x") {
    return 2;
  }
  return kind === "squint" ? squintScale(scale) : scale;
};

/** A `W x H` RGBA buffer filled with the sheet background. */
const sheetBuffer = (W: number, H: number): Uint8Array => {
  const out = new Uint8Array(W * H * 4);
  const rowBytes = W * 4;
  for (let o = 0; o < rowBytes; o += 4) {
    out.set(SHEET_BACKGROUND, o);
  }
  for (let y = 1; y < H; y += 1) {
    out.copyWithin(y * rowBytes, 0, rowBytes);
  }
  return out;
};

/**
 * Panels side by side for judging a sprite, by default colour, values (gray), silhouette and true size (1x).
 * Others: values (3 lightness levels), squint (blurred, half scale), deutan (deuteranopia), 2x (twice true size).
 * Without `scale`, a panel's longer side lands near 200 px: big enough to judge, small enough to read cheaply.
 */
export const critiqueSheet = (
  cv: Canvas,
  {
    panels = DEFAULT_CRITIQUE_PANELS,
    scale = defaultScale(cv.width, cv.height, 200),
    background,
  }: {
    panels?: readonly CritiquePanel[];
    scale?: number;
    background?: Backdrop;
  } = {}
): Rendered => {
  if (!Array.isArray(panels) || panels.length === 0) {
    throw new Error(
      `critique panels must be a list of names from ${CRITIQUE_PANELS.join(", ")}; got ${JSON.stringify(panels)}.`
    );
  }
  for (const p of panels) {
    if (!CRITIQUE_PANELS.includes(p)) {
      throw new Error(
        `Unknown critique panel ${JSON.stringify(p)}. Choose from ${CRITIQUE_PANELS.join(", ")}.`
      );
    }
  }
  const { width: w, height: h } = cv;
  const scales = panels.map((p) => panelScale(p, scale));
  const W = scales.reduce(
    (sum, s) => sum + w * s,
    SHEET_GAP * (panels.length + 1)
  );
  const H = h * Math.max(...scales) + 2 * SHEET_GAP;
  guardSize(W, H, scale);
  const out = sheetBuffer(W, H);
  const rowBytes = W * 4;
  let left = SHEET_GAP;
  for (const [n, kind] of panels.entries()) {
    const s = scales[n];
    if (kind === "squint") {
      drawSquint(out, rowBytes, cv, s, left, background);
    } else {
      drawPanel(out, rowBytes, cv, kind, s, left, background);
    }
    left += w * s + SHEET_GAP;
  }
  return {
    height: H,
    png: encodePng(W, H, out, VIEW_DEFLATE_LEVEL),
    scale,
    width: W,
  };
};

const CELL_TARGET = 256;
const SHEET_MAX = 1500;
const LABEL_H = TEXT_H + 2 * RULER_PAD;
const DIFF_MARK: readonly number[] = [255, 0, 255, 255];
const DIFF_DIM = 0.3;

/** The column count whose grid has the shortest long edge in frame pixels; a tie goes to more columns. */
const squareColumns = (count: number, w: number, h: number): number => {
  let best = 1;
  let bestEdge = Number.POSITIVE_INFINITY;
  for (let c = 1; c <= count; c += 1) {
    const edge = Math.max(c * w, Math.ceil(count / c) * h);
    if (edge <= bestEdge) {
      best = c;
      bestEdge = edge;
    }
  }
  return best;
};

export interface ContactSheetOptions {
  scale?: number;
  columns?: number;
  /** One label per frame, drawn in a bar above its cell. */
  labels?: readonly string[];
  background?: Backdrop;
  grid?: number;
  origin?: readonly [x: number, y: number];
}

/**
 * Frames in a grid that wraps, each in its own cell on the sheet background, with an optional label bar per cell.
 * Without `columns` the grid is near square; without `scale` each cell is up to 256 px and the sheet's long edge
 * stays within 1,500 px, never below 1x. `grid` draws in each cell.
 */
export const contactSheet = (
  frames: readonly Canvas[],
  o: ContactSheetOptions = {}
): Rendered => {
  const [{ width: w, height: h }] = frames;
  const columns = Math.min(
    o.columns ?? squareColumns(frames.length, w, h),
    frames.length
  );
  const rows = Math.ceil(frames.length / columns);
  const labelH = o.labels ? LABEL_H : 0;
  const labelW = o.labels
    ? Math.max(...o.labels.map((label) => textWidth(label))) + 2 * RULER_PAD
    : 0;
  const layout = (s: number) => {
    const cw = Math.max(w * s, labelW);
    const ch = h * s + labelH;
    return {
      H: rows * (ch + SHEET_GAP) + SHEET_GAP,
      W: columns * (cw + SHEET_GAP) + SHEET_GAP,
      ch,
      cw,
    };
  };
  const fits = (s: number) => {
    const { W, H } = layout(s);
    return Math.max(W, H) <= SHEET_MAX;
  };
  let scale = o.scale ?? defaultScale(w, h, CELL_TARGET);
  while (o.scale === undefined && scale > 1 && !fits(scale)) {
    scale -= 1;
  }
  const { ch, cw, H, W } = layout(scale);
  guardSize(W, H, scale);
  const out = sheetBuffer(W, H);
  const rowBytes = W * 4;
  for (const [n, frame] of frames.entries()) {
    const left = SHEET_GAP + (n % columns) * (cw + SHEET_GAP);
    const top = SHEET_GAP + Math.trunc(n / columns) * (ch + SHEET_GAP);
    if (o.labels) {
      fillRect(out, rowBytes, [left, top, cw, labelH], RULER_BG);
      drawText(out, rowBytes, left + RULER_PAD, top + RULER_PAD, o.labels[n]);
    }
    drawPanel(
      out,
      rowBytes,
      frame,
      "color",
      scale,
      left,
      o.background,
      top + labelH
    );
    if (o.grid && scale >= GRID_MIN_SCALE) {
      const size = [w, h, scale] as const;
      drawGrid(
        out,
        rowBytes,
        left,
        top + labelH,
        size,
        o.grid,
        o.origin ?? [0, 0]
      );
    }
  }
  return {
    height: H,
    png: encodePng(W, H, out, VIEW_DEFLATE_LEVEL),
    scale,
    width: W,
  };
};

/**
 * Pixels that differ between two same-size canvases, as a canvas: changed pixels in magenta, unchanged ones as faint
 * gray. Two fully transparent pixels are equal whatever their RGB.
 */
const diffCanvas = (a: Canvas, b: Canvas): { cv: Canvas; changed: number } => {
  const data = new Uint8Array(a.data.length);
  let changed = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = a.data[i + 3];
    const clear = alpha === 0 && b.data[i + 3] === 0;
    const same =
      clear ||
      (a.data[i] === b.data[i] &&
        a.data[i + 1] === b.data[i + 1] &&
        a.data[i + 2] === b.data[i + 2] &&
        alpha === b.data[i + 3]);
    if (!same) {
      changed += 1;
      data.set(DIFF_MARK, i);
    } else if (!clear) {
      const luma = Math.round(
        0.299 * a.data[i] + 0.587 * a.data[i + 1] + 0.114 * a.data[i + 2]
      );
      data.fill(luma, i, i + 3);
      data[i + 3] = Math.round(alpha * DIFF_DIM);
    }
  }
  return { changed, cv: { data, height: a.height, width: a.width } };
};

/**
 * Three panels side by side: `a`, `b`, and their difference (changed pixels magenta, the rest dimmed).
 * `changed` counts the pixels that differ. Throws when the sizes differ.
 */
export const compareSheet = (
  a: Canvas,
  b: Canvas,
  o: Omit<ContactSheetOptions, "columns" | "labels"> = {}
): Rendered & { changed: number } => {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(
      `view: compare needs the same size; this is ${a.width}x${a.height}, the other is ${b.width}x${b.height}.`
    );
  }
  const { changed, cv } = diffCanvas(a, b);
  return { ...contactSheet([a, b, cv], { ...o, columns: 3 }), changed };
};

const frameStrip = (frames: readonly Canvas[], gap = 1): Canvas => {
  const width = frames.reduce(
    (sum, f) => sum + f.width,
    gap * (frames.length - 1)
  );
  const height = Math.max(...frames.map((f) => f.height));
  const data = new Uint8Array(width * height * 4);
  let left = 0;
  for (const f of frames) {
    for (let y = 0; y < f.height; y += 1) {
      data.set(
        f.data.subarray(y * f.width * 4, (y + 1) * f.width * 4),
        (y * width + left) * 4
      );
    }
    left += f.width + gap;
  }
  return { data, height, width };
};

const upscale = (cv: Canvas, scale: number): Canvas => {
  if (scale === 1) {
    return cv;
  }
  const W = cv.width * scale;
  const H = cv.height * scale;
  guardImage(`A frame at ${scale}x`, W, H);
  const data = new Uint8Array(W * H * 4);
  const rowBytes = W * 4;
  for (let sy = 0; sy < cv.height; sy += 1) {
    const top = sy * scale * rowBytes;
    for (let x = 0; x < W; x += 1) {
      const s = (sy * cv.width + Math.trunc(x / scale)) * 4;
      const o = top + x * 4;
      data[o] = cv.data[s];
      data[o + 1] = cv.data[s + 1];
      data[o + 2] = cv.data[s + 2];
      data[o + 3] = cv.data[s + 3];
    }
    for (let r = 1; r < scale; r += 1) {
      data.copyWithin(top + r * rowBytes, top, top + rowBytes);
    }
  }
  return { data, height: H, width: W };
};

/** A view's `background` option as a backdrop colour. */
export const parseBackdrop = (
  hex: string | undefined
): Backdrop | undefined => {
  const rgb = hex === undefined ? undefined : parseHex(hex);
  return rgb && ([rgb[0], rgb[1], rgb[2]] as const);
};

/**
 * Renders one or more flattened frames as a single PNG view, contact sheet or critique sheet. A critique sheet
 * ignores the preview aids, ghosts and labels, and puts several frames side by side in one strip. A contact sheet
 * (several frames, or `labels`) keeps the grid but ignores rulers and ghosts.
 */
export const renderSpriteView = (
  frames: readonly Canvas[],
  o: {
    scale?: number;
    /** true for the default panels, or the panels to show. */
    critique?: boolean | readonly CritiquePanel[];
    background?: string;
    ghosts?: OnionGhosts;
    columns?: number;
    labels?: readonly string[];
  } & ViewAids = {}
): Rendered => {
  const several = frames.length > 1;
  const background = parseBackdrop(o.background);
  if (o.critique) {
    const cv = several ? frameStrip(frames) : frames[0];
    const panels = o.critique === true ? undefined : o.critique;
    return critiqueSheet(cv, { background, panels, scale: o.scale });
  }
  if (several || o.labels) {
    return contactSheet(frames, {
      background,
      columns: o.columns,
      grid: o.grid,
      labels: o.labels,
      origin: o.origin,
      scale: o.scale,
    });
  }
  const cv = o.ghosts ? withOnion(frames[0], o.ghosts) : frames[0];
  return renderView(cv, {
    background,
    grid: o.grid,
    origin: o.origin,
    rulers: o.rulers,
    scale: o.scale,
  });
};

const wholeOption = (name: string, value: unknown, fallback: number): number =>
  value === undefined ? fallback : wholeNumber(`export: ${name}`, value);

const exportRange = (
  frameCount: number,
  tags: readonly ExportTag[],
  tag: unknown
): { from: number; to: number } => {
  if (tag === undefined) {
    return { from: 0, to: frameCount - 1 };
  }
  const found = tags.find((t) => t.name === tag);
  if (!found) {
    const names = tags.map((t) => t.name);
    throw new Error(
      `export: no tag '${String(tag)}'. Tags: ${names.join(", ") || "none"}.`
    );
  }
  return found;
};

const flagOption = (name: string, value: unknown): boolean => {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(
      `export: ${name} must be true or false, got ${JSON.stringify(value)}.`
    );
  }
  return value === true;
};

const isEmpty = (cv: Canvas): boolean => {
  for (let i = 3; i < cv.data.length; i += 4) {
    if (cv.data[i] !== 0) {
      return false;
    }
  }
  return true;
};

/** The opaque bounds, or Aseprite's 1x1 rect at 0,0 for an empty frame. */
const opaqueRect = (cv: Canvas): Rect => {
  let [x0, y0, x1, y1] = [cv.width, cv.height, -1, -1];
  for (let y = 0; y < cv.height; y += 1) {
    for (let x = 0; x < cv.width; x += 1) {
      if (cv.data[(y * cv.width + x) * 4 + 3] !== 0) {
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
      }
    }
  }
  return x1 < 0 ? [0, 0, 1, 1] : [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
};

/**
 * Aseprite's "rows" sheet: images left to right, `columns` to a row, each row as tall as its tallest image.
 * `padding` goes at the border and between images; `extrude` repeats each image's edge 1 px outward.
 */
const packSheet = (
  images: readonly Canvas[],
  columns: number,
  padding: number,
  extrude: number
): { sheet: Canvas; cells: [x: number, y: number][] } => {
  const cells: [number, number][] = [];
  let [x, y, rowH, width] = [padding + extrude, padding + extrude, 0, 0];
  for (const [n, im] of images.entries()) {
    if (n > 0 && n % columns === 0) {
      y += rowH + 2 * extrude + padding;
      [x, rowH] = [padding + extrude, 0];
    }
    cells.push([x, y]);
    width = Math.max(width, x + im.width + extrude + padding);
    rowH = Math.max(rowH, im.height);
    x += im.width + 2 * extrude + padding;
  }
  const height = y + rowH + extrude + padding;
  guardImage("The sheet", width, height);
  const data = new Uint8Array(width * height * 4);
  for (const [n, im] of images.entries()) {
    const [left, top] = cells[n];
    for (let dy = -extrude; dy < im.height + extrude; dy += 1) {
      const sy = Math.min(Math.max(dy, 0), im.height - 1);
      for (let dx = -extrude; dx < im.width + extrude; dx += 1) {
        const sx = Math.min(Math.max(dx, 0), im.width - 1);
        const s = (sy * im.width + sx) * 4;
        data.set(
          im.data.subarray(s, s + 4),
          ((top + dy) * width + left + dx) * 4
        );
      }
    }
  }
  return { cells, sheet: { data, height, width } };
};

/**
 * Builds pure sprite-sheet (PNG + JSON) and/or looping GIF89a buffers from flattened frames. Sheet frames are
 * placed as Aseprite's CLI places them for the same --trim, --shape-padding, --border-padding, --extrude,
 * --merge-duplicates and --ignore-empty options.
 */
export const buildSpriteExport = ({
  frames: allFrames,
  durations,
  tags,
  sheetImageName = "sheet.png",
  scale: rawScale,
  tag,
  sheet = true,
  gif = false,
  columns: rawColumns,
  aseprite,
  crop,
  ...o
}: ExportInput): BuiltExport => {
  if (!sheet && !gif) {
    throw new Error("export: sheet and gif are both false; nothing to write.");
  }
  const scale = wholeOption("scale", rawScale, 1);
  const padding =
    o.padding === undefined ? 0 : wholeNumber("export: padding", o.padding, 0);
  const trim = flagOption("trim", o.trim);
  const extrude = flagOption("extrude", o.extrude) ? 1 : 0;
  const merge = flagOption("mergeDuplicates", o.mergeDuplicates);
  const ignoreEmpty = flagOption("ignoreEmpty", o.ignoreEmpty);
  const { from, to } = exportRange(allFrames.length, tags, tag);
  const range = Array.from({ length: to - from + 1 }, (_, n) => {
    const f = allFrames[from + n];
    return crop ? cropCanvas(f, crop) : f;
  });
  const kept = range.flatMap((cv, n) =>
    ignoreEmpty && isEmpty(cv) ? [] : [n]
  );
  const width = range[0].width * scale;
  const height = range[0].height * scale;
  const out: BuiltExport = { frames: kept.length, height, width };
  // ignoreEmpty left nothing: the caller decides whether that is an error.
  if (kept.length === 0) {
    return out;
  }
  // Every scaled frame is held at once, so the limit applies to all of them together.
  guardImage(
    `${range.length} frames at ${scale}x`,
    width,
    height * range.length
  );
  const all = range.map((cv) => upscale(cv, scale));
  const scaled = kept.map((n) => all[n]);
  if (sheet) {
    const sources = scaled.map((cv): Rect =>
      trim ? opaqueRect(cv) : [0, 0, width, height]
    );
    const images: Canvas[] = [];
    const imageOf = new Map<string, number>();
    const slot = scaled.map((cv, i) => {
      const im = trim ? cropCanvas(cv, sources[i]) : cv;
      const key = merge
        ? `${im.width}x${im.height}:${Buffer.from(im.data.buffer, im.data.byteOffset, im.data.byteLength).toString("base64")}`
        : String(i);
      let at = imageOf.get(key);
      if (at === undefined) {
        at = images.push(im) - 1;
        imageOf.set(key, at);
      }
      return at;
    });
    const columns = wholeOption("columns", rawColumns, images.length);
    const { sheet: cv, cells } = packSheet(images, columns, padding, extrude);
    const entries: SheetFrame[] = kept.map((n, i) => {
      const im = images[slot[i]];
      return {
        duration: durations[from + n],
        frame: [...cells[slot[i]], im.width, im.height],
        n,
        source: sources[i],
      };
    });
    const size = { h: cv.height, w: cv.width };
    const data = aseprite
      ? asepriteSheetJson({
          ...aseprite,
          count: range.length,
          frames: entries,
          height,
          image: sheetImageName,
          scale,
          size,
          tags,
          width,
          ...(typeof tag === "string" && { tag }),
        })
      : {
          frames: entries.map(({ frame: [x, y, w, h], ...e }) => ({
            duration: e.duration,
            h,
            w,
            x,
            y,
            ...(ignoreEmpty && { frame: e.n }),
            ...(trim && {
              sourceSize: { h: height, w: width },
              spriteSourceSize: {
                h: e.source[3],
                w: e.source[2],
                x: e.source[0],
                y: e.source[1],
              },
              trimmed: isTrimmed(e.source, width, height),
            }),
          })),
          image: sheetImageName,
          scale,
          size,
          tags: tags
            .filter((t) => t.from >= from && t.to <= to)
            .map((t) => ({
              direction: t.direction,
              from: t.from - from,
              name: t.name,
              to: t.to - from,
            })),
        };
    out.sheetPng = encodePng(cv.width, cv.height, cv.data);
    out.sheetJson = `${JSON.stringify(data, null, 2)}\n`;
  }
  // The GIF keeps every frame, so ignoreEmpty does not change an animation's timing.
  if (gif) {
    const delays = all.map((_, n) =>
      Math.max(2, Math.round(durations[from + n] / 10))
    );
    out.gif = encodeGif(all, delays);
  }
  return out;
};
