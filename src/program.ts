// The code-mode runtime: one execute() runs one agent program against a SpriteSession, then commits what is
// left as one undo step per sprite. Globals: sprite, sprites, image, ramp, color, palette, palettes, lib, use, help, backups. Handles are plain objects of
// closures; mutable state is behind methods because psychoscript copies plain fields once at the boundary.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import nodePath from "node:path";

import { createKit, defineServer, KitError } from "codemode-kit";
import type {
  Envelope,
  FunctionContext,
  Kit,
  ProgramExtras,
  Server,
  ServerDefinition,
} from "codemode-kit";
import type { Diagnostic } from "psychoscript";

import { checkOptions, messageOf, wholeNumber } from "./check.ts";
import type { OptionKeys } from "./check.ts";
import { decodePng } from "./codecs.ts";
import {
  colorDistance,
  fromOklch,
  mixColors,
  nearestOf,
  RAMP_OPTIONS,
  ramp,
  SHIFT_COLOR_OPTIONS,
  shiftColor,
  toOklch,
} from "./color.ts";
import type { RampOptions, ShiftColorOptions } from "./color.ts";
import { EVENTS } from "./events.ts";
import { submitFeedback } from "./feedback.ts";
import type { FeedbackKind } from "./feedback.ts";
import type { SavedCopy } from "./files.ts";
import { DESCRIPTION as PROGRAM_DESCRIPTION, help, TOPICS } from "./help.ts";
import { listLibs, mapError, prepare, readLib, saveLib } from "./library.ts";
import type { MappedError, Prepared } from "./library.ts";
import type { Link, LinkReply } from "./link.ts";
import { LINT_OPTIONS, lint } from "./lint.ts";
import type { LintOptions, LintResult } from "./lint.ts";
import {
  clipTo,
  intersect,
  MASK_OPTION,
  opaqueBits,
  select,
  SELECT_OPTIONS,
  selectionBits,
  summary,
} from "./mask.ts";
import type { Bits, MaskHandle, MaskOption, SelectOptions } from "./mask.ts";
import {
  DIFF_OPTIONS,
  diffOf,
  frameArg,
  MOTION_OPTIONS,
  pictureOf,
  spriteDiff,
  spriteMotion,
} from "./motion.ts";
import type {
  DiffOptions,
  DiffResult,
  MotionOptions,
  MotionResult,
} from "./motion.ts";
import { BUILTIN_PALETTES, findBuiltin, keyedPalette } from "./palettes.ts";
import * as R from "./raster.ts";
import type { CritiquePanel, OnionGhosts, SheetOptions } from "./render.ts";
import {
  CRITIQUE_PANELS,
  buildSpriteExport,
  compareSheet,
  parseBackdrop,
  renderSpriteView,
  tileCanvas,
} from "./render.ts";
import {
  DEFAULT_LIMITS,
  PROGRAM_WORKSPACE_METHODS,
  runLimit,
} from "./runtime-options.ts";
import type {
  ExecuteOptions,
  Limits,
  ProgramWorkspace,
  RuntimeOptions,
} from "./runtime-options.ts";
import { createProgramService } from "./service.ts";
import type { ProgramService, Service, ServiceContext } from "./service.ts";
import {
  CEL_OPTIONS,
  CLOSE_OPTIONS,
  createSpriteStore,
  DUPLICATE_OPTIONS,
  packDraft,
  FRAME_OPTIONS,
  LAYER_OPTIONS,
  QUANTIZE_OPTIONS,
  TAG_OPTIONS,
  UNDO_OPTIONS,
  unpackDraft,
} from "./session.ts";
import type {
  ArtistChange,
  CelOptions,
  CelProps,
  CloseOptions,
  CommitInfo,
  DiscardedSprite,
  Dither,
  DuplicateOptions,
  FrameOptions,
  LayerInfo,
  LayerOptions,
  QuantizeOptions,
  QuantizeResult,
  SelectionMask,
  SpriteDraft,
  SpriteReader,
  SpriteSession,
  SpriteSummary,
  StoreMemory,
  Tag,
  TagOptions,
  UndoHistory,
  UndoOptions,
  UndoResult,
  TilesetAccess,
} from "./session.ts";
import { SKILL_FOLDER, SKILL_NAME, SKILL_URI } from "./skill.ts";
import { SLICE_OPTIONS } from "./slices.ts";
import type { Slice, SliceOptions } from "./slices.ts";
import { TILES_OPTIONS } from "./tilemap.ts";
import type { TileKey, TileRows, TilesOptions } from "./tilemap.ts";
import type { ColorMode } from "./wire.ts";

export { DESCRIPTION } from "./help.ts";
export { DEFAULT_LIMITS } from "./runtime-options.ts";
export type {
  ExecuteOptions,
  Limits,
  RuntimeOptions,
} from "./runtime-options.ts";
export type { ArtistChange, CommitInfo } from "./session.ts";

export interface RunOptions extends ExecuteOptions {
  /** Called once the program has returned and its final commit starts. */
  onCommitStart?: () => void;
  /** Hear each commit and saved view as it lands, so a run that is ended early can still report them. */
  onCommit?: (info: CommitInfo) => void;
  onImage?: (path: string) => void;
}

/** A rect, or "selection" for the artist's selection. */
type RectArg = R.Rect | "selection";
type WithRect<O> = Omit<O, "rect"> & { rect?: RectArg };
/** A drawing call's options with `mask`, which limits the pixels it may change. */
type Masked<O> = O & MaskOption;
const MASKED = {
  copy: { ...R.COPY_OPTIONS, ...MASK_OPTION },
  dither: { ...R.DITHER_OPTIONS, ...MASK_OPTION },
  ellipse: { ...R.FILL_OPTIONS, ...MASK_OPTION },
  line: { ...R.LINE_OPTIONS, ...MASK_OPTION },
  map: { ...R.MAP_OPTIONS, ...MASK_OPTION },
  outline: { ...R.OUTLINE_OPTIONS, ...MASK_OPTION },
  recolor: { ...R.RECT_OPTIONS, ...MASK_OPTION },
  rect: { ...R.FILL_OPTIONS, ...MASK_OPTION },
  shift: { ...R.SHIFT_OPTIONS, ...MASK_OPTION },
};

/**
 * What a program passes as `from` to copy(): a CelHandle, an ImageHandle, { layer, frame?, sprite? }, or { image }.
 * With translate.functions = "drop", handles cross as their plain data fields.
 */
interface CelRef {
  layer?: string;
  frame?: number;
  sprite?: number;
  image?: number;
}

/** A PNG loaded by image(); `image` indexes the run's loaded pictures. */
export interface ImageHandle {
  image: number;
  width: number;
  height: number;
  colors: (max?: number) => string[];
  downscale: (factor: number) => ImageHandle;
  read: (o?: R.ReadOptions) => R.PixelRows;
}

export type ExportSplit = "tags" | "layers" | "slices";
export interface ExportOptions extends SheetOptions {
  scale?: number;
  tag?: string;
  sheet?: boolean;
  gif?: boolean;
  columns?: number;
  json?: "default" | "aseprite";
  /** One sheet (and JSON and GIF) per tag, visible layer or slice. */
  split?: ExportSplit;
  /** Only these layer paths; a group brings its children. */
  layers?: string[];
}
const EXPORT_OPTIONS = {
  columns: true,
  extrude: true,
  gif: true,
  ignoreEmpty: true,
  json: true,
  layers: true,
  mergeDuplicates: true,
  padding: true,
  scale: true,
  sheet: true,
  split: true,
  tag: true,
  trim: true,
} satisfies OptionKeys<ExportOptions>;
const EXPORT_SPLITS: ReadonlySet<unknown> = new Set([
  "tags",
  "layers",
  "slices",
]);

/** Absolute paths of the files written; width and height are one frame's size in them. */
export interface ExportFiles {
  sheet?: string;
  json?: string;
  gif?: string;
  frames: number;
  width: number;
  height: number;
  /** Download URLs (GET /files/...) for the files above that the daemon serves. */
  urls?: { sheet?: string; json?: string; gif?: string };
}

/** s.save(): the file Aseprite wrote, and its download URL when the daemon serves it. */
export interface SaveResult {
  path: string;
  url?: string;
}
/** With split, the files are in parts, and frames, width and height cover them all. */
export interface ExportResult extends ExportFiles {
  parts?: (ExportFiles & { name: string })[];
}

/** One output of export: the whole sprite, or one tag, layer or slice of it. */
interface ExportPart {
  name?: string;
  tag?: unknown;
  /** Layer paths to composite; undefined means the visible layers. */
  only?: readonly string[];
  slice?: Slice;
}

const exportLayers = (draft: SpriteDraft, layers: unknown): string[] => {
  const all = draft.layers();
  if (
    !Array.isArray(layers) ||
    layers.length === 0 ||
    layers.some((l) => typeof l !== "string" || !all.includes(l))
  ) {
    throw new Error(
      `export: layers must be layer paths from s.layers(), got ${JSON.stringify(layers)}. Layers: ${all.join(", ")}.`
    );
  }
  return layers as string[];
};

const under = (path: string, root: string): boolean =>
  path === root || path.startsWith(`${root}/`);

/** The parts to export: one, or one per tag, layer (pixel layers that show, or of `only`) or slice. */
const exportParts = (
  draft: SpriteDraft,
  split: unknown,
  tag: unknown,
  only: readonly string[] | undefined
): ExportPart[] => {
  if (split === undefined) {
    return [{ only, tag }];
  }
  if (!EXPORT_SPLITS.has(split)) {
    throw new Error(
      `export: split must be "tags", "layers" or "slices", got ${JSON.stringify(split)}.`
    );
  }
  if (tag !== undefined) {
    throw new Error(
      'export: pass tag or split, not both; split: "tags" writes one sheet per tag.'
    );
  }
  let parts: ExportPart[];
  if (split === "tags") {
    parts = draft.tags.map((t) => ({ name: t.name, only, tag: t.name }));
  } else if (split === "slices") {
    parts = draft
      .slices('export({ split: "slices" })')
      .map((slice) => ({ name: slice.name, only, slice }));
  } else {
    // As in flatten: a named layer shows; below a named group, each layer and group keeps its visibility.
    const info = draft.layerInfo();
    const visible = new Map(info.map((l) => [l.path, l.visible]));
    const shown = (path: string): boolean => {
      for (let p = path; p; p = p.slice(0, Math.max(0, p.lastIndexOf("/")))) {
        if (only?.includes(p)) {
          return true;
        }
        if (!visible.get(p)) {
          return false;
        }
      }
      return only === undefined;
    };
    parts = info
      .filter(
        (l) => (l.kind === "image" || l.kind === "tilemap") && shown(l.path)
      )
      .map((l) => ({ name: l.path, only: [l.path] }));
  }
  if (parts.length === 0) {
    throw new Error(
      `export: split: "${split}" found no ${split === "layers" ? "pixel layers" : split} to export.`
    );
  }
  return parts;
};

export interface CelHandle {
  layer: string;
  frame: number;
  sprite: number;
  clear: (r?: RectArg | MaskOption, o?: MaskOption) => number;
  copy: (
    from: CelRef | undefined,
    o?: Masked<WithRect<R.CopyOptions>>
  ) => number;
  dither: (
    r: RectArg,
    colorA: string,
    colorB: string,
    o?: Masked<R.DitherOptions>
  ) => number;
  ellipse: (r: RectArg, color: string, o?: Masked<R.FillOptions>) => number;
  fill: (x: number, y: number, color: string, o?: MaskOption) => number;
  line: (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: string,
    o?: Masked<R.LineOptions>
  ) => number;
  map: (
    palette: R.Palette | undefined,
    rows: unknown,
    o?: Masked<R.MapOptions>
  ) => number;
  mask: (o: SelectOptions) => MaskHandle;
  outline: (
    color?: string | Masked<WithRect<R.OutlineOptions>>,
    o?: Masked<WithRect<R.OutlineOptions>>
  ) => number;
  px: (points: R.Point[], o?: MaskOption) => number;
  bounds: () => R.Rect | null;
  read: (o?: WithRect<R.ReadOptions>) => R.PixelRows;
  /** Sets opacity, z-index and user data; returns the cel's properties. No argument only reads them. */
  set: (o?: CelOptions) => CelProps;
  /** Tilemap cels: places tiles, one key per grid cell; returns cells changed. */
  tiles: (
    keys: Record<string, TileKey>,
    rows: string[],
    o?: TilesOptions
  ) => number;
  readTiles: () => TileRows;
  recolor: (
    mapping: Record<string, string>,
    o?: Masked<WithRect<R.RectOptions>>
  ) => number;
  rect: (r: RectArg, color: string, o?: Masked<R.FillOptions>) => number;
  shift: (
    dx: number,
    dy: number,
    o?: Masked<WithRect<R.ShiftOptions>>
  ) => number;
}

/** What view({ compare }) draws next to this sprite: another sprite, a loaded image, or another frame. */
interface CompareRef {
  sprite?: number;
  /** A Sprite handle's id stands for { sprite: id }. */
  id?: number;
  image?: number;
  frame?: number;
  /** A checkpoint of this sprite, by name. */
  checkpoint?: string;
}

export interface ViewOptions {
  frame?: number | "all" | string | [from: number, to: number];
  columns?: number;
  labels?: boolean;
  compare?: CompareRef;
  rect?: RectArg;
  scale?: number;
  critique?: boolean | { panels: CritiquePanel[] };
  background?: string;
  grid?: boolean | number;
  rulers?: boolean;
  onion?: number | [before: number, after: number];
  tile?: boolean | number | [nx: number, ny: number];
}
const VIEW_OPTIONS = {
  background: true,
  columns: true,
  compare: true,
  critique: true,
  frame: true,
  grid: true,
  labels: true,
  onion: true,
  rect: true,
  rulers: true,
  scale: true,
  tile: true,
} satisfies OptionKeys<ViewOptions>;

export interface ResizeOptions {
  x?: number;
  y?: number;
}
const RESIZE_OPTIONS = { x: true, y: true } satisfies OptionKeys<ResizeOptions>;
export interface ColorModeOptions {
  dither?: Dither;
}
const COLOR_MODE_OPTIONS = {
  dither: true,
} satisfies OptionKeys<ColorModeOptions>;
export interface SetFramesOptions {
  duration?: unknown;
}
const SET_FRAMES_OPTIONS = {
  duration: true,
} satisfies OptionKeys<SetFramesOptions>;
export interface PaletteFromArt {
  from: "art";
  max?: number;
}
const PALETTE_FROM_ART = {
  from: true,
  max: true,
} satisfies OptionKeys<PaletteFromArt>;
export interface SetPaletteOptions {
  remap?: boolean;
}
const SET_PALETTE_OPTIONS = {
  remap: true,
} satisfies OptionKeys<SetPaletteOptions>;
export interface LayersOptions {
  info?: boolean;
}
const LAYERS_OPTIONS = { info: true } satisfies OptionKeys<LayersOptions>;
/** A layer as s.layers({ info: true }) lists it. */
export type LayerSummary = Omit<LayerInfo, "cels" | "group">;

export interface ViewResult {
  path: string;
  /** Download URL (GET /files/views/...), when the caller's origin is known. */
  url?: string;
  width: number;
  height: number;
  /** compare only: pixels that differ. */
  changed?: number;
}

/** s.read(): the composite of one frame. */
export interface SpriteReadOptions extends R.ReadOptions {
  frame?: number;
}
const SPRITE_READ_OPTIONS = {
  frame: true,
  palette: true,
  rect: true,
} satisfies OptionKeys<SpriteReadOptions>;

export interface SelectionOptions {
  mask?: boolean;
}
const SELECTION_OPTIONS = { mask: true } satisfies OptionKeys<SelectionOptions>;
export interface ColorsOptions {
  layer?: string;
  frame?: number;
}
const COLORS_OPTIONS = {
  frame: true,
  layer: true,
} satisfies OptionKeys<ColorsOptions>;

/** A tag as s.tags() lists it; color is null until Aseprite reports one; repeats 0 plays forever. */
export type TagInfo = Omit<Tag, "color" | "repeats"> & {
  color: string | null;
  repeats: number;
};

/** A tilemap layer's tileset: tile pixels in the map format. Tile 0 is the empty tile. */
export interface TilesetHandle {
  grid: [w: number, h: number];
  count: () => number;
  read: (index: number, o?: { palette?: R.Palette }) => R.PixelRows;
  /** Changes tile `index`'s pixels like c.map; index count() adds a tile. Returns pixels changed. */
  map: (
    index: number,
    palette: R.Palette,
    rows: string[],
    o?: R.MapOptions
  ) => number;
}
const TILE_READ_OPTIONS = { palette: true } satisfies OptionKeys<{
  palette?: R.Palette;
}>;
const TILE_MAP_OPTIONS = {
  flip: true,
  x: true,
  y: true,
} satisfies OptionKeys<R.MapOptions>;

export interface SpriteHandle {
  id: number;
  name: string;
  width: number;
  height: number;
  colorMode: ColorMode;
  cel: (layer: string, frame?: number) => CelHandle;
  cels: (layer: string) => CelHandle[];
  changes: () => Promise<ArtistChange[]>;
  close: (o?: CloseOptions) => Promise<void>;
  colors: (o?: ColorsOptions) => { color: string; count: number }[];
  commit: (label?: unknown) => Promise<CommitInfo>;
  diff: (
    o: DiffOptions | CheckpointDiffOptions
  ) => DiffResult | Promise<DiffResult>;
  history: () => Promise<UndoHistory>;
  checkpoint: (name: string) => Promise<SavedCopy>;
  checkpoints: () => Promise<SavedCopy[]>;
  restore: (name: string) => Promise<{ cels: number; pixels: number }>;
  duplicate: (o?: DuplicateOptions) => Promise<SpriteHandle>;
  durations: () => number[];
  export: (nameOrPath: unknown, o?: ExportOptions) => Promise<ExportResult>;
  frame: (index: number, o?: FrameOptions) => void;
  frames: () => number;
  layer: (name: string, o?: LayerOptions) => void;
  layers: (o?: LayersOptions) => string[] | LayerSummary[];
  lint: (o?: LintOptions) => LintResult;
  motion: (o?: WithRect<MotionOptions>) => MotionResult;
  palette: () => string[];
  quantize: (
    colors: readonly string[] | R.Palette,
    o?: QuantizeOptions
  ) => QuantizeResult;
  /** The composite of the visible layers on one frame, in the map format. */
  read: (o?: WithRect<SpriteReadOptions>) => R.PixelRows;
  slice: (name: string, o?: SliceOptions) => void;
  slices: () => Slice[];
  redo: (n?: number) => Promise<UndoResult>;
  resize: (width: number, height: number, o?: ResizeOptions) => SpriteHandle;
  save: (path?: unknown) => Promise<SaveResult>;
  selection: (o?: SelectionOptions) => R.Rect | SelectionMask | null;
  setColorMode: (
    mode: ColorMode,
    o?: ColorModeOptions
  ) => Promise<SpriteHandle>;
  setFrames: (count: number, o?: SetFramesOptions) => void;
  setPalette: (
    colors: readonly string[] | PaletteFromArt,
    o?: SetPaletteOptions
  ) => Promise<string[]>;
  tag: (
    name: string,
    from?: number | TagOptions,
    to?: number,
    o?: TagOptions
  ) => void;
  tags: () => TagInfo[];
  tileset: (layer: string) => TilesetHandle;
  undo: (n?: number | UndoOptions, o?: UndoOptions) => Promise<UndoResult>;
  view: (o?: ViewOptions) => Promise<ViewResult>;
}

/** s.diff({ checkpoint }): this sprite's frame against the same frame of a checkpoint. */
interface CheckpointDiffOptions {
  checkpoint: string;
  frame?: number;
  layer?: string;
}
const CHECKPOINT_DIFF_OPTIONS = {
  checkpoint: true,
  frame: true,
  layer: true,
} satisfies OptionKeys<CheckpointDiffOptions>;

interface Run {
  session: SpriteSession;
  handles: Map<number, SpriteHandle>;
  /** Pictures loaded by image() in this run, indexed by ImageHandle.image. */
  loaded: R.Canvas[];
  /** Masks made by c.mask() in this run, indexed by MaskHandle.mask. */
  masks: Bits[];
  images: string[];
  onImage?: (path: string) => void;
  /** "map on \"body\"@0" -> opaque pixels dropped outside the canvas and the canvas size then. */
  clips: Map<string, { pixels: number; size: string }>;
  /** Drawing warnings other than clipping, such as uneven line() runs; each once. */
  notes: Set<string>;
  /** Libraries prepended to this run's program. */
  libraries: Set<string>;
  /** The caller's origin for the daemon; download URLs start with it. */
  baseUrl?: string;
}

export interface SpriteOptions {
  new?: [w: number, h: number];
  colorMode?: ColorMode;
  open?: unknown;
  id?: number;
  name?: string;
  activate?: boolean;
}
const SPRITE_OPTIONS = {
  activate: true,
  colorMode: true,
  id: true,
  name: true,
  new: true,
  open: true,
} satisfies OptionKeys<SpriteOptions>;

interface EnvelopeBase {
  commit: CommitInfo[];
  images: string[];
  logs?: readonly string[];
  ms: number;
}
export interface ExecuteSuccess extends EnvelopeBase {
  ok: true;
  value: unknown;
  /** Runtime diagnostics, one line per drawing call that dropped pixels outside the canvas, then line() notes. */
  warnings?: readonly (Diagnostic | string)[];
}
export interface ExecuteFailure extends EnvelopeBase {
  ok: false;
  /** line is in the program, or in `library` when the error is inside a used library. */
  error: MappedError;
  discarded?: DiscardedSprite[];
}
/** What execute() hands back to the agent; it never rejects. */
export type ExecuteResult = ExecuteSuccess | ExecuteFailure;

/** The result lists this many uneven-line warnings, then a count of the rest. */
const MAX_LINE_NOTES = 5;

const noteClip = (
  run: Run,
  call: string,
  pixels: number,
  draft: SpriteDraft
): void => {
  const seen = run.clips.get(call);
  run.clips.set(call, {
    pixels: (seen?.pixels ?? 0) + pixels,
    size: `${draft.width}x${draft.height}`,
  });
};

const selectionRect = (draft: SpriteDraft): R.Rect => {
  const sel = draft.selection;
  if (!sel) {
    throw new Error(
      `No selection in '${draft.name}'; pass a rect [x, y, w, h] instead.`
    );
  }
  return sel;
};
const rectOf = (draft: SpriteDraft, r: RectArg): R.Rect =>
  r === "selection" ? selectionRect(draft) : r;
const rectIn = (
  draft: SpriteDraft,
  o?: { rect?: RectArg }
): R.Rect | undefined =>
  o?.rect === undefined ? undefined : rectOf(draft, o.rect);

const DEFAULT_GRID_MAJOR = 8;

/** view grid: true = major line every 8 pixels, a number = every N, false or absent = no grid. */
const gridOption = (grid: unknown): number => {
  if (grid === undefined || grid === false) {
    return 0;
  }
  return grid === true ? DEFAULT_GRID_MAJOR : wholeNumber("view: grid", grid);
};

const DEFAULT_TILE = 3;

/** view tile: true = 3 x 3, n = n x n, [nx, ny] = nx across and ny down; false or absent = no tiling. */
const tileOption = (tile: unknown): [nx: number, ny: number] | null => {
  if (tile === undefined || tile === false) {
    return null;
  }
  if (tile === true) {
    return [DEFAULT_TILE, DEFAULT_TILE];
  }
  if (Array.isArray(tile) && tile.length === 2) {
    return [
      wholeNumber("view: tile[0]", tile[0]),
      wholeNumber("view: tile[1]", tile[1]),
    ];
  }
  if (typeof tile !== "number") {
    throw new TypeError(
      `view: tile takes true, a whole number or [nx, ny], got ${JSON.stringify(tile)}.`
    );
  }
  const n = wholeNumber("view: tile", tile);
  return [n, n];
};

/** view critique: true = the default panels, { panels } = those panels in that order; false, null or absent = none. */
const critiqueOption = (
  critique: unknown
): boolean | readonly CritiquePanel[] => {
  if (
    critique === undefined ||
    critique === null ||
    typeof critique === "boolean"
  ) {
    return critique === true;
  }
  checkOptions("view: critique", critique, { panels: true });
  const { panels } = critique as { panels?: unknown };
  const valid = CRITIQUE_PANELS.join(", ");
  if (!Array.isArray(panels) || panels.length === 0) {
    throw new TypeError(
      `view: critique takes true or { panels: [...] } with names from ${valid}; got ${JSON.stringify(critique)}.`
    );
  }
  for (const p of panels) {
    if (!CRITIQUE_PANELS.includes(p)) {
      throw new Error(
        `view: unknown critique panel ${JSON.stringify(p)}. Choose from ${valid}.`
      );
    }
  }
  return panels as CritiquePanel[];
};

/** Neighbour frames for view onion skinning, nearest first, clamped to the sprite's frames. */
const onionGhosts = (
  frame: number,
  frameCount: number,
  onion: unknown,
  picture: (f: number) => R.Canvas
): OnionGhosts => {
  const [before, after] = Array.isArray(onion)
    ? [onion[0], onion[1]]
    : [onion, onion];
  const reach = (label: string, v: unknown, sign: number): number[] => {
    const count = wholeNumber(`view: onion ${label}`, v, 0);
    const out: number[] = [];
    for (let d = 1; d <= count; d += 1) {
      const f = frame + sign * d;
      if (f < 0 || f >= frameCount) {
        break;
      }
      out.push(f);
    }
    return out;
  };
  return {
    after: reach("after", after, 1).map(picture),
    before: reach("before", before, -1).map(picture),
  };
};

const FRAME_FORMS = 'a frame number, "all", a tag name or [from, to]';

const frameRange = (from: number, to: number): number[] =>
  Array.from({ length: to - from + 1 }, (_, k) => from + k);

/** The frames view() draws, and whether they make a contact sheet (anything but one frame number). */
const viewFrames = (
  draft: SpriteDraft,
  frame: unknown
): { frames: number[]; sheet: boolean } => {
  const n = draft.frames();
  const check = (f: unknown): number => {
    if (typeof f !== "number" || !Number.isInteger(f) || f < 0 || f >= n) {
      throw new Error(
        `view: frame ${JSON.stringify(f)} does not exist; the sprite has ${n} frame(s) (0-${n - 1}). frame takes ${FRAME_FORMS}.`
      );
    }
    return f;
  };
  if (frame === undefined) {
    return { frames: [0], sheet: false };
  }
  if (frame === "all") {
    return { frames: frameRange(0, n - 1), sheet: true };
  }
  if (typeof frame === "string") {
    const tag = draft.tags.find((t) => t.name === frame);
    if (!tag) {
      const tags = draft.tags.map((t) => `${t.name} (${t.from}-${t.to})`);
      throw new Error(
        `view: no tag '${frame}'. Tags: ${tags.join(", ") || "none"}. frame takes ${FRAME_FORMS}.`
      );
    }
    return { frames: frameRange(tag.from, tag.to), sheet: true };
  }
  if (Array.isArray(frame)) {
    if (frame.length !== 2) {
      throw new Error(
        `view: a frame range is [from, to], got ${JSON.stringify(frame)}.`
      );
    }
    const from = check(frame[0]);
    const to = check(frame[1]);
    if (from > to) {
      throw new Error(
        `view: frame range [${from}, ${to}] runs backwards; pass [from, to] with from <= to.`
      );
    }
    return { frames: frameRange(from, to), sheet: true };
  }
  return { frames: [check(frame)], sheet: false };
};

/** `picture` at `w x h`: as it is, or shrunk by the whole factor it was scaled up by; null when neither fits. */
const fitImage = (picture: R.Canvas, w: number, h: number): R.Canvas | null => {
  if (picture.width === w && picture.height === h) {
    return picture;
  }
  const k = picture.width / w;
  return Number.isInteger(k) && picture.height === h * k
    ? R.downscale(picture, k)
    : null;
};

/** A loaded image the size of the sprite (then cropped to `r`) or of `r`, shrunk first when scaled up. */
const compareImage = (
  picture: R.Canvas | undefined,
  draft: SpriteDraft,
  r: R.Rect | null
): R.Canvas => {
  if (!picture) {
    throw new Error("view: compare takes an image handle from image(path).");
  }
  const full = fitImage(picture, draft.width, draft.height);
  if (full) {
    return r ? R.crop(full, r) : full;
  }
  const part = r && fitImage(picture, r[2], r[3]);
  if (part) {
    return part;
  }
  throw new Error(
    `view: compare image is ${picture.width}x${picture.height}, but the sprite is ${draft.width}x${draft.height}${r ? ` and the rect is ${r[2]}x${r[3]}` : ""}. Use an image of that size or a whole multiple of it; img.downscale(factor) shrinks a scaled-up reference.`
  );
};

/** A checkpoint's frame `f` (one layer's cel with `layer`), checked against this sprite's size. */
const checkpointPicture = (
  cp: SpriteReader,
  draft: SpriteDraft,
  label: string,
  f: number,
  layer?: unknown
): R.Canvas => {
  if (cp.width !== draft.width || cp.height !== draft.height) {
    throw new Error(
      `${label}: checkpoint '${cp.name}' is ${cp.width}x${cp.height}, but the sprite is ${draft.width}x${draft.height}.`
    );
  }
  const m = cp.frames();
  if (f >= m) {
    throw new Error(
      `${label}: frame ${f} does not exist in checkpoint '${cp.name}'; it has ${m} frame(s).`
    );
  }
  if (layer === undefined) {
    return cp.flatten(f);
  }
  return {
    data: cp.readable(String(layer), f),
    height: cp.height,
    width: cp.width,
  };
};

const spriteRef = (draft: SpriteDraft) => ({
  name: draft.name,
  sprite: draft.id,
});

/** What view({ compare }) draws next to this sprite's frame: the same rect of an image, a sprite or a frame. */
const compareWith = (
  run: Run,
  draft: SpriteDraft,
  ref: CompareRef | null,
  frame: number,
  r: R.Rect | null
): R.Canvas => {
  const crop = (cv: R.Canvas) => (r ? R.crop(cv, r) : cv);
  // A Sprite handle arrives with its methods, so its frame() is a function: read number fields only.
  const field = (key: keyof CompareRef): number | undefined => {
    const v: unknown = ref?.[key];
    return typeof v === "number" ? v : undefined;
  };
  const image = field("image");
  if (image !== undefined) {
    return compareImage(run.loaded[image], draft, r);
  }
  const id = field("sprite") ?? field("id");
  const ownFrame = field("frame");
  if (id === undefined && ownFrame === undefined) {
    throw new Error(
      "view: compare takes { sprite: id, frame? }, an image from image(path), or { frame: n }."
    );
  }
  const other = id === undefined ? draft : run.session.get(id);
  if (!other) {
    throw new Error(
      `view: compare sprite ${id} is not open in this program; call sprite({ id: ${id} }) first.`
    );
  }
  const f = ownFrame ?? frame;
  const m = other.frames();
  if (!Number.isInteger(f) || f < 0 || f >= m) {
    throw new Error(
      `view: compare frame ${JSON.stringify(f)} does not exist in '${other.name}'; it has ${m} frame(s) (0-${m - 1}).`
    );
  }
  return crop(other.flatten(f));
};

const checkMap: (
  palette: R.Palette | undefined,
  rows: unknown
) => asserts rows is string[] = (palette, rows) => {
  if (!Array.isArray(rows) || rows.some((r) => typeof r !== "string")) {
    throw new Error("map: rows must be an array of strings.");
  }
  const keys = new Set(Object.keys(palette ?? {}));
  for (const [j, row] of rows.entries()) {
    for (const ch of row) {
      if (ch === "." || ch === " " || keys.has(ch)) {
        continue;
      }
      throw new Error(
        `map: row ${j} uses key ${JSON.stringify(ch)}, which is not in the palette (keys: ${[...keys].join("") || "none"}). Use "." or space to skip a pixel.`
      );
    }
  }
};

type Finish = FunctionContext["finish"];
const FINISHED = Symbol.for("aseprite-mcp.finished");

/** Wraps every function so a promise it returns keeps the program's process alive. */
const finishing = <T extends object>(value: T, finish: Finish): T =>
  Object.fromEntries(
    Object.entries(value).map(([key, field]) => {
      if (typeof field === "function") {
        const wrapped = (...args: unknown[]): unknown => {
          const result = field(...args);
          return result &&
            typeof (result as PromiseLike<unknown>).then === "function"
            ? finish(result as Promise<unknown>)
            : result;
        };
        (wrapped as unknown as Record<symbol, boolean>)[FINISHED] = true;
        return [key, wrapped];
      }
      if (
        field &&
        typeof field === "object" &&
        !Array.isArray(field) &&
        (Object.getPrototypeOf(field) === Object.prototype ||
          Object.getPrototypeOf(field) === null)
      ) {
        return [key, finishing(field as object, finish)];
      }
      return [key, field];
    })
  ) as T;

const tilesetHandle = (ts: TilesetAccess, finish: Finish): TilesetHandle => {
  const [w, h] = ts.grid;
  const handle: TilesetHandle = {
    count: ts.count,
    grid: [w, h],
    map: (index, palette, rows, o) => {
      checkOptions("map", o, TILE_MAP_OPTIONS);
      checkMap(palette, rows);
      const data = ts.writeTile(index);
      return R.map({ data, height: h, width: w }, palette, rows, o);
    },
    read: (index, o) => {
      checkOptions("read", o, TILE_READ_OPTIONS);
      return R.read({ data: ts.tile(index), height: h, width: w }, o);
    },
  };
  return finishing(handle, finish);
};

const celHandle = (
  run: Run,
  draft: SpriteDraft,
  layer: string,
  frame: number,
  finish: Finish
): CelHandle => {
  draft.readable(layer, frame);
  const canvas = (data: Uint8Array): R.Canvas => ({
    data,
    height: draft.height,
    width: draft.width,
  });
  const cv = () => canvas(draft.writable(layer, frame));
  const ro = () => canvas(draft.readable(layer, frame));
  const maskOf = (m: unknown): Bits => {
    if (m === "alpha") {
      return opaqueBits(ro());
    }
    if (m === "selection") {
      const sel = draft.selection;
      if (!sel) {
        throw new Error(
          `mask: "selection": nothing is selected in '${draft.name}'. Select an area in Aseprite, or pass another mask.`
        );
      }
      return selectionBits(draft.width, draft.height, sel, draft.selectionRows);
    }
    const ref = (m && typeof m === "object" ? m : {}) as CelRef & {
      mask?: unknown;
    };
    if (typeof ref.mask === "number" && run.masks[ref.mask]) {
      return run.masks[ref.mask];
    }
    if (typeof ref.layer === "string") {
      const src =
        ref.sprite === undefined ? draft : run.session.get(ref.sprite);
      if (!src) {
        throw new Error(
          `mask: sprite ${ref.sprite} is not open in this program; call sprite({ id: ${ref.sprite} }) first.`
        );
      }
      try {
        return opaqueBits({
          data: src.readable(ref.layer, ref.frame ?? frame),
          height: src.height,
          width: src.width,
        });
      } catch (error) {
        throw new Error(`mask: ${messageOf(error)}`, { cause: error });
      }
    }
    throw new Error(
      `mask takes "alpha", "selection", a Cel, { layer, frame? } or a Mask from c.mask(), got ${JSON.stringify(m)}.`
    );
  };
  /** The pixels a call may change: its mask, and the selection's shape when rect is "selection"; null = all. */
  const limit = (o: MaskOption | undefined, r: unknown): Bits | null => {
    const m: unknown = o?.mask;
    const own = m === undefined || m === null || m === false ? null : maskOf(m);
    const sel = draft.selection;
    if (r !== "selection" || !sel || !draft.selectionRows) {
      return own;
    }
    const shape = selectionBits(
      draft.width,
      draft.height,
      sel,
      draft.selectionRows
    );
    return own ? intersect(own, shape) : shape;
  };
  /** Runs a drawing op; with a mask, pixels outside it keep their value and do not count. */
  const draw = (
    method: string,
    fn: (c: R.Canvas, within?: Uint8Array) => number,
    o?: MaskOption,
    r?: unknown
  ): number => {
    const bits = limit(o, r);
    const c = cv();
    const n = bits ? clipTo(c, bits, (cc) => fn(cc, bits.bits)) : fn(c);
    if (c.clipped) {
      noteClip(
        run,
        `${method} on ${JSON.stringify(layer)}@${frame}`,
        c.clipped,
        draft
      );
    }
    return n;
  };
  const handle: CelHandle = {
    bounds: () => draft.bounds(layer, frame),
    clear: (r, o) => {
      // clear({ mask }) is clear(undefined, { mask }).
      const [area, opts] =
        r && typeof r === "object" && !Array.isArray(r)
          ? [undefined, r]
          : [r, o];
      checkOptions("clear", opts, MASK_OPTION);
      return draw(
        "clear",
        (c) => R.clear(c, area === undefined ? undefined : rectOf(draft, area)),
        opts,
        area
      );
    },
    copy: (from, o) => {
      checkOptions("copy", o, MASKED.copy);
      if (from?.image !== undefined) {
        const picture = run.loaded[from.image];
        const rect = o?.rect;
        if (!picture || rect === "selection") {
          throw new Error(
            "copy: pass an image handle from image(path) (or { image: img.image }); rect is [x, y, w, h] in the image."
          );
        }
        return draw("copy", (c) => R.copy(c, picture, { ...o, rect }), o);
      }
      const src =
        from?.sprite === undefined ? draft : run.session.get(from.sprite);
      if (!src || typeof from?.layer !== "string") {
        throw new Error(
          "copy: pass a cel handle, { layer, frame } (add sprite: id for another sprite), or an image handle."
        );
      }
      const data = src.readable(from.layer, from.frame ?? 0);
      return draw(
        "copy",
        (c) =>
          R.copy(
            c,
            { data, height: src.height, width: src.width },
            { ...o, rect: rectIn(src, o) }
          ),
        o
      );
    },
    dither: (r, colorA, colorB, o) => {
      checkOptions("dither", o, MASKED.dither);
      return draw(
        "dither",
        (c) => R.dither(c, rectOf(draft, r), colorA, colorB, o),
        o,
        r
      );
    },
    ellipse: (r, color, o) => {
      checkOptions("ellipse", o, MASKED.ellipse);
      return draw(
        "ellipse",
        (c) => R.ellipse(c, rectOf(draft, r), color, o),
        o
      );
    },
    fill: (x, y, color, o) => {
      checkOptions("fill", o, MASK_OPTION);
      return draw(
        "fill",
        (c, within) =>
          within && !within[y * c.width + x]
            ? 0
            : R.fill(c, x, y, color, within),
        o
      );
    },
    frame,
    layer,
    line: (x0, y0, x1, y1, color, o) => {
      checkOptions("line", o, MASKED.line);
      const n = draw("line", (c) => R.line(c, x0, y0, x1, y1, color, o), o);
      const uneven = o?.slope ? null : R.lineWarning(x0, y0, x1, y1);
      if (uneven) {
        run.notes.add(uneven);
      }
      return n;
    },
    map: (palette, rows, o) => {
      checkOptions("map", o, MASKED.map);
      checkMap(palette, rows);
      return draw("map", (c) => R.map(c, palette, rows, o), o);
    },
    mask: (o) => {
      checkOptions("mask", o, SELECT_OPTIONS);
      const bits = select(ro(), o ?? {});
      run.masks.push(bits);
      return { mask: run.masks.length - 1, ...summary(bits) };
    },
    outline: (color, o) => {
      const [col, opts] =
        color && typeof color === "object" ? [undefined, color] : [color, o];
      checkOptions("outline", opts, MASKED.outline);
      return draw(
        "outline",
        (c) => R.outline(c, col, { ...opts, rect: rectIn(draft, opts) }),
        opts,
        opts?.rect
      );
    },
    px: (points, o) => {
      checkOptions("px", o, MASK_OPTION);
      return draw("px", (c) => R.px(c, points), o);
    },
    read: (o) => {
      checkOptions("read", o, R.READ_OPTIONS);
      return R.read(ro(), { ...o, rect: rectIn(draft, o) });
    },
    readTiles: () => draft.readTiles(layer, frame),
    recolor: (mapping, o) => {
      checkOptions("recolor", o, MASKED.recolor);
      return draw(
        "recolor",
        (c) => R.recolor(c, mapping, { ...o, rect: rectIn(draft, o) }),
        o,
        o?.rect
      );
    },
    rect: (r, color, o) => {
      checkOptions("rect", o, MASKED.rect);
      // A filled rect over "selection" fills the selection's shape; its border stays the bounding rect.
      return draw(
        "rect",
        (c) => R.rect(c, rectOf(draft, r), color, o),
        o,
        o?.fill ? r : undefined
      );
    },
    set: (o) => {
      checkOptions("set", o, CEL_OPTIONS);
      return draft.celProps(layer, frame, o ?? {});
    },
    shift: (dx, dy, o) => {
      checkOptions("shift", o, MASKED.shift);
      // rect: "selection" moves the bounding rect: clipping a move to the shape would lose the pixels that leave it.
      return draw(
        "shift",
        (c) => R.shift(c, dx, dy, { ...o, rect: rectIn(draft, o) }),
        o
      );
    },
    sprite: draft.id,
    tiles: (keys, rows, o) => {
      checkOptions("tiles", o, TILES_OPTIONS);
      const { changed, clipped } = draft.placeTiles(
        layer,
        frame,
        keys,
        rows,
        o
      );
      if (clipped) {
        run.notes.add(
          `tiles on ${JSON.stringify(layer)}@${frame} dropped ${clipped} cell${clipped === 1 ? "" : "s"} outside the canvas.`
        );
      }
      return changed;
    },
  };
  return finishing(handle, finish);
};

const imageHandle = (
  run: Run,
  picture: R.Canvas,
  finish: Finish
): ImageHandle => {
  run.loaded.push(picture);
  const handle: ImageHandle = {
    colors: (max) => R.colors(picture, max),
    downscale: (factor) =>
      imageHandle(run, R.downscale(picture, factor), finish),
    height: picture.height,
    image: run.loaded.length - 1,
    read: (o) => {
      checkOptions("read", o, R.READ_OPTIONS);
      return R.read(picture, o);
    },
    width: picture.width,
  };
  return finishing(handle, finish);
};

const newRun = (session: SpriteSession, options?: RunOptions): Run => ({
  clips: new Map(),
  handles: new Map(),
  images: [],
  libraries: new Set(),
  loaded: [],
  masks: [],
  notes: new Set(),
  session,
  ...(options?.onImage && { onImage: options.onImage }),
  ...(options?.baseUrl && { baseUrl: options.baseUrl }),
});

const plain = (error: unknown): unknown =>
  error instanceof KitError
    ? Object.assign(new Error(error.message), { name: "Error" })
    : error;

/** Makes the globals, commit and details for one program run inside the kit's process. */
interface CallerData {
  baseUrl?: string;
  inline?: boolean;
  runId?: string;
  libraries?: string[];
}

export const createProgramExtras = async (
  ctx: FunctionContext
): Promise<ProgramExtras> => {
  const caller = (ctx.caller ?? {}) as CallerData;
  const runId = caller.runId ?? "";
  const service = ctx.service<ProgramService>();
  const { finish } = ctx;
  const config = await service.config();
  const currentStatus = { status: config.status };
  const link: Link = {
    request: async <T = unknown>(
      cmd: string,
      args?: object,
      blobs?: Uint8Array[]
    ) => {
      try {
        const reply = await service.linkRequest(runId, cmd, args, blobs);
        currentStatus.status = reply.status;
        return reply.reply as LinkReply<T>;
      } catch (error) {
        throw plain(error);
      }
    },
    status: () => currentStatus.status,
  };
  const workspace = Object.fromEntries(
    PROGRAM_WORKSPACE_METHODS.map((method) => [
      method,
      async (...args: unknown[]) => {
        try {
          const call = (
            service as unknown as Record<
              string,
              (...a: unknown[]) => Promise<unknown>
            >
          )[method];
          if (!call) {
            throw new Error(`The program service has no ${method} method.`);
          }
          return await call(runId, ...args);
        } catch (error) {
          throw plain(error);
        }
      },
    ])
  ) as unknown as ProgramWorkspace;
  Object.assign(workspace, { libDir: config.libDir });
  const memory: StoreMemory = {
    owner: config.owner,
    getSeen: async (sprite) => {
      try {
        const entries = await service.seenGet(runId, sprite);
        return entries ? new Map(entries) : undefined;
      } catch (error) {
        throw plain(error);
      }
    },
    setSeen: async (sprite, seen) => {
      try {
        await service.seenSet(runId, sprite, [...seen]);
      } catch (error) {
        throw plain(error);
      }
    },
    deleteSeen: async (sprite) => {
      try {
        await service.seenDelete(runId, sprite);
      } catch (error) {
        throw plain(error);
      }
    },
    getCheckpoint: async (path) => {
      try {
        const stored = await service.checkpointGet(runId, path);
        return stored ? unpackDraft(stored) : undefined;
      } catch (error) {
        throw plain(error);
      }
    },
    setCheckpoint: async (path, draft) => {
      try {
        await service.checkpointSet(runId, path, packDraft(draft));
      } catch (error) {
        throw plain(error);
      }
    },
  };
  const store = createSpriteStore({
    draftBytes: config.draftBytes,
    link,
    memory,
  });
  const programRun = newRun(
    store.openSession((info) => {
      void service.noteCommit(runId, info).catch(() => {
        /* The run is ending; nothing to report. */
      });
    }),
    {
      ...(caller.baseUrl !== undefined && { baseUrl: caller.baseUrl }),
      onImage: (path) => {
        void service.noteImage(runId, path).catch(() => {
          /* The run is ending; nothing to report. */
        });
        if (caller.inline === true) {
          ctx.image({ path }, { send: true });
        }
      },
    }
  );
  programRun.libraries = new Set(caller.libraries);
  let extraGlobals: Record<string, unknown> = {};
  if (config.globalsModule) {
    const loaded = (await import(config.globalsModule)) as {
      default?: Record<string, unknown>;
    };
    extraGlobals = loaded.default ?? {};
  }

  /** The download URL of a file the daemon serves, or undefined. */
  const urlOf = async (run: Run, abs: string): Promise<string | undefined> => {
    const route = run.baseUrl ? await workspace.fileRoute(abs) : null;
    return route ? run.baseUrl + route : undefined;
  };
  const withUrl = async <T extends { path: string }>(
    run: Run,
    result: T
  ): Promise<T & { url?: string }> => {
    const url = await urlOf(run, result.path);
    return url ? { ...result, url } : result;
  };

  const withExportUrls = async <T extends ExportFiles>(
    run: Run,
    out: T
  ): Promise<T> => {
    const urls: NonNullable<ExportFiles["urls"]> = {};
    await Promise.all(
      (["sheet", "json", "gif"] as const).map(async (k) => {
        const abs = out[k];
        const url = abs ? await urlOf(run, abs) : undefined;
        if (url) {
          urls[k] = url;
        }
      })
    );
    return Object.keys(urls).length > 0 ? { ...out, urls } : out;
  };

  const checkpointOf = async (
    run: Run,
    draft: SpriteDraft,
    cpName: unknown
  ): Promise<SpriteReader> => {
    const path = await workspace.checkpointPath(spriteRef(draft), cpName);
    const saved = await workspace.listCheckpoints(spriteRef(draft));
    if (!saved.some((c) => c.path === path)) {
      throw new Error(
        `No checkpoint '${String(cpName)}' for '${draft.name}'. Checkpoints: ${saved.map((c) => c.name).join(", ") || "none"}; make one with await s.checkpoint(name).`
      );
    }
    return run.session.readFile(path);
  };

  /** view({ compare }): a checkpoint's frame (cropped to `r`), or what compareWith draws. */
  const comparePicture = async (
    run: Run,
    draft: SpriteDraft,
    ref: CompareRef | null,
    f: number,
    r: R.Rect | null
  ): Promise<R.Canvas> => {
    if (typeof ref?.checkpoint !== "string") {
      return compareWith(run, draft, ref, f, r);
    }
    const cp = await checkpointOf(run, draft, ref.checkpoint);
    const against = checkpointPicture(cp, draft, "view", f);
    return r ? R.crop(against, r) : against;
  };

  const view = async (
    run: Run,
    draft: SpriteDraft,
    o: ViewOptions = {}
  ): Promise<ViewResult> => {
    checkOptions("view", o, VIEW_OPTIONS);
    const n = draft.frames();
    const { frames, sheet } = viewFrames(draft, o.frame);
    const columns =
      o.columns === undefined
        ? undefined
        : wholeNumber("view: columns", o.columns);
    if (!sheet && (columns !== undefined || o.labels)) {
      throw new Error(
        'view: columns and labels draw a contact sheet; pass frame: "all", a tag name or [from, to].'
      );
    }
    const scale =
      o.scale === undefined ? undefined : wholeNumber("view: scale", o.scale);
    const r = o.rect === undefined ? null : rectOf(draft, o.rect);
    const tile = tileOption(o.tile);
    const critique = critiqueOption(o.critique);
    if (tile && o.rulers) {
      throw new Error(
        "view: rulers label sprite coordinates, which a tiled view repeats; drop rulers or tile."
      );
    }
    const picture = (f: number) => {
      const cv = r ? R.crop(draft.flatten(f), r) : draft.flatten(f);
      return tile ? tileCanvas(cv, tile[0], tile[1]) : cv;
    };
    const origin = r ? ([r[0], r[1]] as const) : ([0, 0] as const);
    const save = async (png: Buffer) => {
      const path = await workspace.saveView(draft.name, png);
      run.images.push(path);
      run.onImage?.(path);
      return path;
    };
    if (o.compare !== undefined) {
      const extra = (["critique", "onion", "rulers", "tile"] as const).filter(
        (k) => o[k] !== undefined && o[k] !== false
      );
      if (sheet || extra.length > 0) {
        throw new Error(
          `view: compare draws one frame and takes rect, scale, background and grid; drop ${sheet ? `frame: ${JSON.stringify(o.frame)}` : extra.join(", ")}.`
        );
      }
      const out = compareSheet(
        picture(frames[0]),
        await comparePicture(run, draft, o.compare, frames[0], r),
        {
          background: parseBackdrop(o.background),
          grid: gridOption(o.grid),
          origin,
          scale,
        }
      );
      const path = await save(out.png);
      return withUrl(run, {
        changed: out.changed,
        height: out.height,
        path,
        width: out.width,
      });
    }
    const ghosts =
      o.onion === undefined || sheet
        ? undefined
        : onionGhosts(frames[0], n, o.onion, picture);
    const out = renderSpriteView(frames.map(picture), {
      background: o.background,
      columns,
      critique,
      ghosts,
      grid: gridOption(o.grid),
      labels: o.labels
        ? frames.map((f) => `${f} ${Math.round(draft.durations[f])}`)
        : undefined,
      origin,
      rulers: o.rulers === true,
      scale,
    });
    const path = await save(out.png);
    return withUrl(run, { height: out.height, path, width: out.width });
  };

  /**
   * Writes <name>.png + <name>.json (the sheet) and/or <name>.gif, or <name>-<part>.* per split part, only after
   * every part encoded.
   */
  const exportSprite = async (
    run: Run,
    draft: SpriteDraft,
    nameOrPath: unknown,
    o: ExportOptions = {}
  ): Promise<ExportResult> => {
    checkOptions("export", o, EXPORT_OPTIONS);
    if (typeof nameOrPath !== "string" || !nameOrPath) {
      throw new Error(
        'export: pass a name such as "slime" or an absolute path.'
      );
    }
    const { sheet = true, gif = false, json = "default" } = o;
    if (json !== "default" && json !== "aseprite") {
      throw new Error(
        `export: json must be "default" or "aseprite", got ${JSON.stringify(json)}.`
      );
    }
    const selected =
      o.layers === undefined ? undefined : exportLayers(draft, o.layers);
    const parts = exportParts(draft, o.split, o.tag, selected);
    const slices =
      json === "aseprite" ? draft.slices('export({ json: "aseprite" })') : [];
    const base = nameOrPath.slice(
      0,
      nameOrPath.length - nodePath.extname(nameOrPath).length
    );
    const stems = parts.map((p) =>
      p.name === undefined
        ? base
        : `${base}-${p.name.replaceAll(/[^\w.-]+/gu, "_")}`
    );
    const clash = stems.find((stem, i) => stems.indexOf(stem) !== i);
    if (clash !== undefined) {
      throw new Error(
        `export: two ${String(o.split)} share the file name ${nodePath.basename(clash)}; rename one.`
      );
    }
    const paths = await Promise.all(
      stems.map(async (stem) => {
        const pathFor = (ext: string) => workspace.resolvePath(`${stem}${ext}`);
        const [jsonPath, pngPath, gifPath] = await Promise.all([
          sheet ? pathFor(".json") : null,
          sheet ? pathFor(".png") : null,
          gif ? pathFor(".gif") : null,
        ]);
        return { gifPath, jsonPath, pngPath };
      })
    );
    await draft.commit("program");
    const flattened = new Map<string, R.Canvas[]>();
    const framesOf = (only: readonly string[] | undefined): R.Canvas[] => {
      const key = JSON.stringify(only ?? null);
      let frames = flattened.get(key);
      if (!frames) {
        frames = Array.from({ length: draft.frames() }, (_, f) =>
          draft.flatten(f, only)
        );
        flattened.set(key, frames);
      }
      return frames;
    };
    const files: [string, Buffer | string][] = [];
    const results = parts.map((part, i) => {
      const { jsonPath, pngPath, gifPath } = paths[i];
      const { only, slice } = part;
      const aseprite =
        json === "aseprite"
          ? {
              layers: draft.layerInfo().map((l) => ({
                ...l,
                // A named layer shows even when hidden, and so do the groups above it.
                visible: only
                  ? only.some((root) => under(root, l.path))
                  : l.visible,
              })),
              slices: slice
                ? [
                    {
                      ...slice,
                      bounds: [
                        0,
                        0,
                        slice.bounds[2],
                        slice.bounds[3],
                      ] as R.Rect,
                    },
                  ]
                : slices,
              title: draft.name,
              version: draft.asepriteVersion,
              ...(only?.length === 1 && {
                layer: only[0].slice(only[0].lastIndexOf("/") + 1),
              }),
            }
          : undefined;
      const built = buildSpriteExport({
        aseprite,
        columns: o.columns,
        crop: slice?.bounds,
        durations: draft.durations,
        extrude: o.extrude,
        frames: framesOf(only),
        gif,
        ignoreEmpty: o.ignoreEmpty,
        mergeDuplicates: o.mergeDuplicates,
        padding: o.padding,
        scale: o.scale,
        sheet,
        sheetImageName: pngPath ? nodePath.basename(pngPath) : undefined,
        tag: part.tag,
        tags: draft.tags,
        trim: o.trim,
      });
      const out: ExportFiles = {
        frames: built.frames,
        height: built.height,
        width: built.width,
      };
      if (pngPath && jsonPath && built.sheetPng && built.sheetJson) {
        out.sheet = pngPath;
        out.json = jsonPath;
        files.push([pngPath, built.sheetPng], [jsonPath, built.sheetJson]);
      }
      if (gifPath && built.gif) {
        out.gif = gifPath;
        files.push([gifPath, built.gif]);
      }
      return out;
    });
    // ignoreEmpty can leave a part with no frames: split skips it, and fails only when every part is empty.
    const written = results.flatMap((r, i) =>
      r.frames > 0 ? [{ name: parts[i].name ?? "", ...r }] : []
    );
    if (written.length === 0) {
      throw new Error(
        "export: every frame is empty, so ignoreEmpty left nothing to write."
      );
    }
    await Promise.all(files.map(([abs, body]) => writeFile(abs, body)));
    if (o.split === undefined) {
      return withExportUrls(run, results[0]);
    }
    const linked = await Promise.all(
      written.map((part) => withExportUrls(run, part))
    );
    return {
      frames: linked.reduce((sum, r) => sum + r.frames, 0),
      height: Math.max(...linked.map((r) => r.height)),
      parts: linked,
      width: Math.max(...linked.map((r) => r.width)),
    };
  };

  const checkpointDiff = async (
    run: Run,
    draft: SpriteDraft,
    o: CheckpointDiffOptions
  ): Promise<DiffResult> => {
    const f = frameArg(draft, "diff: frame", o.frame ?? 0);
    const cp = await checkpointOf(run, draft, o.checkpoint);
    const a = pictureOf(draft, "diff", o.layer)(f);
    const b = checkpointPicture(cp, draft, "diff", f, o.layer);
    return diffOf(a, b, [0, 0, a.width, a.height]);
  };

  /** Writes the checkpoint's pixels into the draft, so the restore commits as one undo step. */
  const restore = async (
    run: Run,
    draft: SpriteDraft,
    cpName: string
  ): Promise<{ cels: number; pixels: number }> => {
    const cp = await checkpointOf(run, draft, cpName);
    const layers = draft.layers({ groups: false });
    const theirs = cp.layers({ groups: false });
    const problem =
      (cp.width !== draft.width || cp.height !== draft.height) &&
      `it is ${cp.width}x${cp.height} and the sprite is ${draft.width}x${draft.height}`;
    const why =
      problem ||
      (cp.colorMode !== draft.colorMode &&
        `it is ${cp.colorMode} and the sprite is ${draft.colorMode}`) ||
      (cp.frames() !== draft.frames() &&
        `it has ${cp.frames()} frame(s) and the sprite has ${draft.frames()}`) ||
      (theirs.join("\n") !== layers.join("\n") &&
        `its layers are ${JSON.stringify(theirs)} and the sprite's are ${JSON.stringify(layers)}`);
    if (why) {
      throw new Error(
        `restore: checkpoint '${cpName}' does not match: ${why}. Change the sprite back first, or open the checkpoint as its own sprite with sprite({ open: path }) from s.checkpoints().`
      );
    }
    const tilemaps = new Set(
      draft
        .layerInfo()
        .filter((l) => l.kind === "tilemap")
        .map((l) => l.path)
    );
    let cels = 0;
    let pixels = 0;
    for (const layer of layers) {
      for (let f = 0; f < draft.frames(); f += 1) {
        const want = cp.readable(layer, f);
        const { pixels: n } = diffOf(
          {
            data: draft.readable(layer, f),
            height: draft.height,
            width: draft.width,
          },
          { data: want, height: draft.height, width: draft.width },
          [0, 0, draft.width, draft.height]
        );
        if (n > 0 && tilemaps.has(layer)) {
          throw new Error(
            `restore: tilemap layer '${layer}' differs from checkpoint '${cpName}' on frame ${f}; restore does not cover tilemap layers. Place the tiles again with c.tiles().`
          );
        }
        if (n > 0) {
          draft.writable(layer, f).set(want);
          cels += 1;
          pixels += n;
        }
      }
    }
    return { cels, pixels };
  };

  const spriteHandle = (
    run: Run,
    draft: SpriteDraft,
    track: Finish
  ): SpriteHandle => {
    const { id, name, width, height, colorMode } = draft;
    // Handles copy width, height and colorMode once, so a change to them needs a new handle.
    const renew = (): SpriteHandle => {
      const fresh = spriteHandle(run, draft, track);
      run.handles.set(draft.id, fresh);
      return fresh;
    };
    const handle: SpriteHandle = {
      cel: (layer, frame = 0) => celHandle(run, draft, layer, frame, track),
      cels: (layer) => {
        draft.readable(layer, 0);
        return Array.from({ length: draft.frames() }, (_, f) =>
          celHandle(run, draft, layer, f, track)
        );
      },
      changes: () => draft.changes(),
      checkpoint: async (cpName) => {
        const path = await workspace.checkpointPath(spriteRef(draft), cpName);
        await draft.checkpoint(path);
        const saved = await workspace.listCheckpoints(spriteRef(draft));
        return (
          saved.find((c) => c.path === path) ?? {
            name: cpName,
            path,
            time: new Date().toISOString(),
          }
        );
      },
      checkpoints: () => workspace.listCheckpoints(spriteRef(draft)),
      close: async (o) => {
        checkOptions("close", o, CLOSE_OPTIONS);
        await draft.close(o ?? {});
        run.handles.delete(id);
      },
      colorMode,
      colors: (o) => {
        checkOptions("colors", o, COLORS_OPTIONS);
        const picture = pictureOf(draft, "colors", o?.layer);
        const frames =
          o?.frame === undefined
            ? Array.from({ length: draft.frames() }, (_, f) => f)
            : [frameArg(draft, "colors: frame", o.frame)];
        return R.countColors(frames.map(picture));
      },
      commit: (label = "checkpoint") => draft.commit(String(label)),
      diff: (o) => {
        if (o && typeof o === "object" && "checkpoint" in o) {
          checkOptions("diff", o, CHECKPOINT_DIFF_OPTIONS);
          return checkpointDiff(run, draft, o);
        }
        checkOptions("diff", o, DIFF_OPTIONS);
        return spriteDiff(draft, o as DiffOptions);
      },
      duplicate: async (o) => {
        checkOptions("duplicate", o, DUPLICATE_OPTIONS);
        const copy = await run.session.duplicate(draft.id, o ?? {});
        const copyHandle = spriteHandle(run, copy, track);
        run.handles.set(copy.id, copyHandle);
        return copyHandle;
      },
      durations: () => [...draft.durations],
      export: (nameOrPath, o) => exportSprite(run, draft, nameOrPath, o),
      frame: (index, o) => {
        checkOptions("frame", o, FRAME_OPTIONS);
        draft.frame(index, o ?? {});
      },
      frames: () => draft.frames(),
      height,
      history: () => draft.history(),
      id,
      layer: (layerName, o) => {
        checkOptions("layer", o, LAYER_OPTIONS);
        draft.layer(layerName, o ?? {});
      },
      layers: (o) => {
        checkOptions("layers", o, LAYERS_OPTIONS);
        if (!o?.info) {
          return draft.layers();
        }
        return draft
          .layerInfo()
          .map(({ cels: _cels, group: _group, ...l }) => l);
      },
      lint: (o) => {
        checkOptions("lint", o, LINT_OPTIONS);
        const info = draft.layerInfo();
        const hidden = info.filter((l) => !l.visible).map((l) => l.path);
        return lint(
          {
            cel: (layer, frame) => draft.readable(layer, frame),
            durations: draft.durations,
            erase: (layer, frame, points) => {
              const data = draft.writable(layer, frame);
              const { width: w, height: h } = draft;
              R.px(
                { data, height: h, width: w },
                points.map(([x, y]): R.Point => [x, y, "#00000000"])
              );
            },
            flatten: (frame) => draft.flatten(frame),
            height: draft.height,
            layers: draft.layers({ groups: false }),
            shown: info
              .filter(
                (l) =>
                  !l.group &&
                  !hidden.some(
                    (p) => l.path === p || l.path.startsWith(`${p}/`)
                  )
              )
              .map((l) => l.path),
            tags: draft.tags,
            width: draft.width,
          },
          o
        );
      },
      motion: (o) => {
        checkOptions("motion", o, MOTION_OPTIONS);
        return spriteMotion(draft, { ...o, rect: rectIn(draft, o) });
      },
      name,
      palette: () => draft.palette(),
      quantize: (colors, o) => {
        checkOptions("quantize", o, QUANTIZE_OPTIONS);
        return draft.quantize(
          Array.isArray(colors) ? colors : Object.values(colors ?? {}),
          o
        );
      },
      read: (o) => {
        checkOptions("read", o, SPRITE_READ_OPTIONS);
        return R.read(
          draft.flatten(frameArg(draft, "read: frame", o?.frame ?? 0)),
          { palette: o?.palette, rect: rectIn(draft, o) }
        );
      },
      redo: (n) => draft.redo(n),
      resize: (w, h, o) => {
        checkOptions("resize", o, RESIZE_OPTIONS);
        for (const [layer, frame, pixels] of draft.resize(w, h, o ?? {})) {
          noteClip(
            run,
            `resize on ${JSON.stringify(layer)}@${frame}`,
            pixels,
            draft
          );
        }
        return renew();
      },
      restore: (cpName) => restore(run, draft, cpName),
      save: async (path) => {
        const abs =
          path === undefined ? undefined : await workspace.resolvePath(path);
        return withUrl(run, { path: String(await draft.save(abs)) });
      },
      selection: (o) => {
        checkOptions("selection", o, SELECTION_OPTIONS);
        return o?.mask ? draft.selectionMask() : draft.selection;
      },
      setColorMode: async (mode, o) => {
        checkOptions("setColorMode", o, COLOR_MODE_OPTIONS);
        await draft.setColorMode(mode, o ?? {});
        return renew();
      },
      setFrames: (count, o = {}) => {
        checkOptions("setFrames", o, SET_FRAMES_OPTIONS);
        draft.setFrames(count, o.duration);
      },
      setPalette: (colors, o) => {
        checkOptions("setPalette", o, SET_PALETTE_OPTIONS);
        if (Array.isArray(colors)) {
          return draft.setPalette({ colors, remap: o?.remap });
        }
        if (colors && typeof colors === "object" && "from" in colors) {
          checkOptions("setPalette", colors, PALETTE_FROM_ART);
          return draft.setPalette(colors);
        }
        throw new Error(
          'setPalette: pass an array of colours (edit s.palette(), or Object.values(await palette("name"))) or { from: "art", max }.'
        );
      },
      slice: (sliceName, o) => {
        checkOptions("slice", o, SLICE_OPTIONS);
        draft.slice(sliceName, o ?? {});
      },
      slices: () => draft.slices(),
      tag: (tagName, from, to, o) => {
        // s.tag(name, o) changes a tag that exists without naming its frames again.
        if (from !== undefined && typeof from !== "number") {
          checkOptions("tag", from, TAG_OPTIONS);
          draft.tag(tagName, undefined, undefined, from);
          return;
        }
        checkOptions("tag", o, TAG_OPTIONS);
        draft.tag(tagName, from, to, o ?? {});
      },
      tags: () =>
        draft.tags.map(
          ({ name: tagName, from, to, direction, color, repeats }) => ({
            color: color ?? null,
            direction,
            from,
            name: tagName,
            repeats: repeats ?? 0,
            to,
          })
        ),
      tileset: (layerName) => tilesetHandle(draft.tileset(layerName), track),
      undo: (n, o) => {
        const [steps, opts] =
          n !== null && typeof n === "object" ? [undefined, n] : [n, o];
        checkOptions("undo", opts, UNDO_OPTIONS);
        return draft.undo(steps, opts ?? {});
      },
      view: (o) => view(run, draft, o),
      width,
    };
    return finishing(handle, track);
  };

  const libs = (): string => {
    if (workspace.libDir === null) {
      throw new Error("lib: saved libraries are turned off in this daemon.");
    }
    return workspace.libDir;
  };

  const color = {
    distance: (a: unknown, b: unknown) => colorDistance(a, b),
    hex: (L: unknown, C: unknown, h: unknown, alpha?: unknown) =>
      fromOklch(L, C, h, alpha),
    mix: (a: unknown, b: unknown, t: unknown) => mixColors(a, b, t),
    nearest: (c: unknown, colors: unknown) => nearestOf(c, colors),
    oklch: (c: unknown) => [...toOklch(c)],
    shift: (c: unknown, o?: ShiftColorOptions) => {
      checkOptions("color.shift", o, SHIFT_COLOR_OPTIONS);
      return shiftColor(c, o);
    },
  };

  const globals = (run: Run) => ({
    backups: (): Promise<SavedCopy[]> => workspace.listBackups(),
    color,
    help: (topic?: unknown) => help(topic),
    async image(path: unknown): Promise<ImageHandle> {
      const abs = await workspace.resolvePath(path, ".png");
      try {
        return imageHandle(run, decodePng(await readFile(abs)), finish);
      } catch (error) {
        throw new Error(`image('${abs}'): ${messageOf(error)}`, {
          cause: error,
        });
      }
    },
    lib(name?: unknown, code?: unknown): Promise<unknown> {
      if (name === undefined) {
        return listLibs(libs());
      }
      return code === undefined
        ? readLib(libs(), name)
        : saveLib(libs(), name, code);
    },
    async palette(
      name: string,
      colors?: Record<string, string> | null
    ): Promise<Record<string, string> | undefined> {
      const builtin = findBuiltin(name);
      if (colors === undefined) {
        if (builtin) {
          return keyedPalette(builtin);
        }
        return await workspace.loadPalette(name).catch((error: unknown) => {
          throw new Error(
            `${messageOf(error)}. Built-in: ${BUILTIN_PALETTES.map((p) => p.name).join(", ")}.`,
            { cause: error }
          );
        });
      }
      if (colors === null) {
        if (builtin && !Object.hasOwn(await workspace.listPalettes(), name)) {
          throw new Error(
            `palette: '${name}' is the built-in palette '${builtin.name}'; built-ins cannot be deleted.`
          );
        }
        await workspace.deletePalette(name);
        return undefined;
      }
      if (builtin) {
        throw new Error(
          `palette: '${name}' is the built-in palette '${builtin.name}'; save under another name.`
        );
      }
      await workspace.savePalette(name, colors);
      return undefined;
    },
    async palettes(): Promise<
      { name: string; colors: string[]; builtin: boolean }[]
    > {
      const saved = Object.entries(await workspace.listPalettes()).map(
        ([name, p]) => ({ builtin: false, colors: Object.values(p), name })
      );
      const builtins = BUILTIN_PALETTES.map((p) => ({
        builtin: true,
        colors: [...p.colors],
        name: p.name,
      }));
      return [...saved, ...builtins];
    },
    ramp: (base: string, keys: string, o?: RampOptions) => {
      checkOptions("ramp", o, RAMP_OPTIONS);
      return ramp(base, keys, o);
    },
    async sprite(o: SpriteOptions = {}): Promise<SpriteHandle> {
      checkOptions("sprite", o, SPRITE_OPTIONS);
      const opened =
        o.open === undefined ? undefined : await workspace.resolveOpen(o.open);
      const draft = await run.session.open({
        activate: o.activate,
        colorMode: o.colorMode,
        copy: opened?.copy,
        id: o.id,
        name: o.name,
        new: o.new,
        openPath: opened?.path,
      });
      const existing = run.handles.get(draft.id);
      // undo, redo or a mode change can leave a handle's copied size or mode behind the draft.
      const current =
        existing?.width === draft.width &&
        existing.height === draft.height &&
        existing.colorMode === draft.colorMode;
      if (existing && current) {
        return existing;
      }
      const handle = spriteHandle(run, draft, finish);
      run.handles.set(draft.id, handle);
      return handle;
    },
    sprites: (): Promise<SpriteSummary[]> => store.list(),
    use(name?: unknown): void {
      if (typeof name !== "string" || !run.libraries.has(name)) {
        throw new Error(
          `use(${JSON.stringify(name)}): write use("name") as its own top-level statement with a string literal; a library saved by this program is usable from the next one.`
        );
      }
    },
  });

  const clipped = (): string[] =>
    [...programRun.clips].map(
      ([call, { pixels, size }]) =>
        `${call} dropped ${pixels} pixel${pixels === 1 ? "" : "s"} outside the ${size} canvas`
    );
  const customWarnings = (): string[] => {
    const notes = [...programRun.notes];
    const more = notes.length - MAX_LINE_NOTES;
    return [
      ...clipped(),
      ...notes.slice(0, MAX_LINE_NOTES),
      ...(more > 0 ? [`and ${more} more lines with uneven end runs`] : []),
    ];
  };
  const discarded = (): { discarded?: DiscardedSprite[] } => {
    const list = programRun.session.discarded();
    return list.length ? { discarded: list } : {};
  };
  return {
    globals: finishing({ ...globals(programRun), ...extraGlobals }, finish),
    commit: async () => {
      try {
        await programRun.session.commitAll();
      } catch (error) {
        throw new KitError("CommitFailed", messageOf(error));
      }
    },
    details: () => {
      const notes = customWarnings();
      return {
        commit: [...programRun.session.commits],
        images: [...programRun.images],
        ...discarded(),
        ...(notes.length > 0 && { warnings: notes }),
      };
    },
  };
};

const VERSION = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8")
).version as string;

const INSTRUCTIONS = `Draw in the user's running Aseprite: send a JavaScript program to execute. Load the ${SKILL_NAME} MCP skill (${SKILL_URI}) for the full workflow and API references; help(topic) inside a program returns the same reference text as a fallback. Report a bug, a confusing step, a missing feature or something that worked well with the feedback tool.`;

const PROGRAM_DECLARATIONS = `/*\n${PROGRAM_DESCRIPTION.replaceAll("*/", "* /")}\n*/`;

/** Defines an Aseprite server whose Program Service this module's caller supplies. */
export const createAsepriteServer = (
  service: NonNullable<ServerDefinition["service"]>
): Server =>
  defineServer({
    events: EVENTS,
    feedback: (report) =>
      submitFeedback(
        {
          kind: report.kind as FeedbackKind,
          text: report.text,
          ...(report.input === undefined ? {} : { input: report.input }),
        },
        { version: VERSION }
      ),
    functions: {},
    help: TOPICS,
    instructions: INSTRUCTIONS,
    limits: {
      maxImageBytes: 64 * 1024 * 1024,
      maxOutputBytes: DEFAULT_LIMITS.maxOutputBytes,
      maxTimeoutMs: DEFAULT_LIMITS.timeoutMs,
      memoryMb: 2048,
      timeoutMs: DEFAULT_LIMITS.timeoutMs,
    },
    name: "aseprite",
    program: createProgramExtras,
    programDeclarations: PROGRAM_DECLARATIONS,
    search: false,
    service,
    skill: SKILL_FOLDER,
    version: VERSION,
  });

const creationContext = new AsyncLocalStorage<ServiceContext>();

const programServer = createAsepriteServer((ctx) => {
  const build = creationContext.getStore();
  if (!build) {
    throw new Error(
      "The Aseprite program service needs a link and a workspace."
    );
  }
  return createProgramService({ ...build, emit: ctx.emit });
});

export default programServer;

export interface ProgramKitOptions extends RuntimeOptions {
  onDetails?: (details: {
    commit?: readonly CommitInfo[];
    images?: readonly string[];
  }) => void | Promise<void>;
}

type Outcome = Awaited<ReturnType<Kit["runner"]["execute"]>>;

const manualFailure = (
  kind: string,
  message: string,
  options:
    | { timeoutMs?: number | undefined; maxOutputBytes?: number | undefined }
    | undefined,
  started: number
): Outcome => {
  const timeoutMs = Math.min(
    programServer.limits.maxTimeoutMs,
    Math.max(
      50,
      Math.floor(options?.timeoutMs ?? programServer.limits.timeoutMs)
    )
  );
  const maxOutputBytes =
    options?.maxOutputBytes ?? programServer.limits.maxOutputBytes;
  return {
    envelope: {
      details: { commit: [], images: [] },
      error: { kind, message },
      limits: { maxOutputBytes, timeoutMs },
      logs: [],
      ms: Date.now() - started,
      ok: false,
      toolCalls: [],
      toolCallsDropped: 0,
      truncated: false,
      warnings: [],
    },
    pictures: [],
  };
};

const normalizeError = (
  envelope: Envelope,
  prepared: Prepared,
  options: { signal?: AbortSignal | undefined } | undefined
): void => {
  const { error } = envelope;
  if (!error) {
    return;
  }
  const mapped = mapError(prepared, {
    kind: error.kind,
    message: error.message,
    ...(error.location && { location: error.location }),
  });
  let next: Record<string, unknown> = {
    kind: mapped.kind,
    message: mapped.message,
    ...(error.location && { location: { ...error.location } }),
    ...(error.suggestions?.length && { suggestions: [...error.suggestions] }),
    ...(mapped.line !== undefined && { line: mapped.line }),
    ...(mapped.library !== undefined && { library: mapped.library }),
  };
  if (error.location && mapped.line !== undefined) {
    next.location = { ...error.location, line: mapped.line };
  }
  const used = envelope.limits.timeoutMs;
  if (
    next.kind === "TimeoutExceeded" &&
    (String(next.message).includes("out of time") ||
      /The program passed its limit of \d+ ms/u.test(String(next.message)))
  ) {
    next = {
      kind: "TimeoutExceeded",
      message: `Execution timed out after ${used}ms; the runtime ended it and restarted.`,
    };
  }
  if (next.kind === "Aborted" && options?.signal?.aborted) {
    const { reason } = options.signal;
    next = {
      kind: "Aborted",
      message:
        reason === undefined
          ? "Execution aborted."
          : `Execution aborted: ${messageOf(reason)}`,
    };
  }
  (envelope as unknown as { error?: unknown }).error = next;
};

const markAborted = (envelope: Envelope, reason: unknown): void => {
  const next = envelope as unknown as {
    error?: unknown;
    ok: boolean;
    value?: unknown;
  };
  next.ok = false;
  delete next.value;
  next.error = {
    kind: "Aborted",
    message:
      reason === undefined
        ? "Execution aborted."
        : `Execution aborted: ${messageOf(reason)}`,
  };
};

const mergeDetails = (
  envelope: Envelope,
  live: { commit: CommitInfo[]; images: string[] }
): void => {
  const mutable = envelope as unknown as {
    details?: Record<string, unknown>;
    warnings: string[];
  };
  if (!mutable.details) {
    mutable.details = {};
  }
  const { details } = mutable;
  if (!Array.isArray(details.commit)) {
    details.commit = [...live.commit];
  }
  if (!Array.isArray(details.images)) {
    details.images = [...live.images];
  }
  const notes = details.warnings;
  delete details.warnings;
  if (envelope.ok && Array.isArray(notes) && notes.length > 0) {
    mutable.warnings = [...mutable.warnings, ...notes.map(String)];
  }
};

const isRecordLike = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Creates the kit for this daemon's Link and Workspace, with library loading and stable errors around it. */
export const createProgramKit = async (
  options: ProgramKitOptions
): Promise<Kit> => {
  const kit = await creationContext.run(
    {
      link: options.link,
      workspace: options.workspace,
      ...(options.limits !== undefined && { limits: options.limits }),
      ...(options.globalsModule !== undefined && {
        globalsModule: options.globalsModule,
      }),
    },
    () => createKit(new URL(import.meta.url))
  );
  const rawExecute = kit.runner.execute.bind(kit.runner);
  const service = (await kit.runner.service()) as unknown as Service;
  const finish = async (details: unknown): Promise<void> => {
    const value = details as {
      commit?: readonly CommitInfo[];
      images?: readonly string[];
    };
    service.finish(value);
    await options.onDetails?.(value);
  };
  let nextRun = 0;
  kit.runner.execute = async (code, executeOptions) => {
    nextRun += 1;
    const runId = `run-${process.pid}-${nextRun}`;
    service.begin(runId);
    try {
      const started = Date.now();
      const externalSignal = executeOptions?.signal;
      const baseCaller = isRecordLike(executeOptions?.caller)
        ? executeOptions.caller
        : {};
      let prepared: Prepared;
      try {
        prepared = await prepare(options.workspace.libDir, code);
      } catch (error) {
        const outcome = manualFailure(
          "LibraryError",
          messageOf(error),
          executeOptions,
          started
        );
        await finish(outcome.envelope.details);
        return outcome;
      }
      const caller = {
        ...baseCaller,
        libraries: prepared.libraries,
        runId,
      };
      let abortedByCaller = false;
      let abortTimer: NodeJS.Timeout | undefined;
      const internal = externalSignal ? new AbortController() : undefined;
      const onAbort = (): void => {
        abortedByCaller = true;
        service.abort(runId, externalSignal?.reason);
        abortTimer = setTimeout(
          () => internal?.abort(externalSignal?.reason),
          100
        );
      };
      if (externalSignal) {
        externalSignal.addEventListener("abort", onAbort, { once: true });
        if (externalSignal.aborted) {
          onAbort();
        }
      }
      let outcome: Outcome;
      try {
        outcome = await rawExecute(prepared.code, {
          ...executeOptions,
          caller,
          ...(internal !== undefined && { signal: internal.signal }),
        });
      } finally {
        clearTimeout(abortTimer);
        externalSignal?.removeEventListener("abort", onAbort);
      }
      const { envelope } = outcome;
      if (envelope.error) {
        normalizeError(
          envelope,
          prepared,
          abortedByCaller ? { signal: externalSignal } : executeOptions
        );
      }
      if (abortedByCaller) {
        markAborted(envelope, externalSignal?.reason);
      }
      mergeDetails(envelope, service.live(runId));
      await finish(envelope.details ?? {});
      return outcome;
    } finally {
      service.end(runId);
    }
  };
  return kit;
};

const legacyResult = (envelope: Envelope, started: number): ExecuteResult => {
  const details = envelope.details ?? {};
  const commits = Array.isArray(details.commit)
    ? (details.commit as CommitInfo[])
    : [];
  const images = Array.isArray(details.images)
    ? (details.images as string[])
    : [];
  const logs = envelope.logs.length > 0 ? { logs: envelope.logs } : {};
  const base = { commit: commits, images, ms: Date.now() - started };
  if (envelope.ok) {
    const warnings =
      envelope.warnings.length > 0 ? { warnings: envelope.warnings } : {};
    return { ...base, ...logs, ...warnings, ok: true, value: envelope.value };
  }
  const error = (envelope.error ?? {
    kind: "ExecutionFailure",
    message: "The program failed.",
  }) as unknown as MappedError;
  const clean = {
    kind: error.kind,
    message: error.message,
    ...(error.line !== undefined && { line: error.line }),
    ...(error.library !== undefined && { library: error.library }),
  };
  const discarded = Array.isArray(details.discarded)
    ? { discarded: details.discarded as DiscardedSprite[] }
    : {};
  return { ...base, ...logs, ...discarded, error: clean, ok: false };
};

/** Runs programs through the kit against a Link and Workspace, for tests and tools in this process. */
export const createRuntime = (
  options: RuntimeOptions
): {
  execute: (code: string, options?: ExecuteOptions) => Promise<ExecuteResult>;
  dispose: () => Promise<void>;
} => {
  const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
  let pending: Promise<Kit> | undefined;
  const execute = async (
    code: string,
    runOptions?: ExecuteOptions
  ): Promise<ExecuteResult> => {
    const started = Date.now();
    if (!pending) {
      pending = createProgramKit(options);
    }
    const runtime = await pending;
    const outcome = await runtime.runner.execute(code, {
      ...(runOptions?.signal !== undefined && {
        signal: runOptions.signal,
      }),
      caller: {
        ...(runOptions?.baseUrl !== undefined && {
          baseUrl: runOptions.baseUrl,
        }),
        inline: false,
      },
      maxOutputBytes: limits.maxOutputBytes,
      timeoutMs: Math.min(
        60_000,
        runLimit(limits.timeoutMs, runOptions?.timeoutMs)
      ),
    });
    return legacyResult(outcome.envelope, started);
  };
  return {
    execute,
    dispose: async () => {
      const kit = pending ? await pending : undefined;
      await kit?.dispose();
    },
  };
};
