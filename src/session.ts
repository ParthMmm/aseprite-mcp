// The deep Sprite Session module: owns the host-side mirror of open sprites, compare-and-swap commits,
// 3-way conflict merging, raw sprite-mode base bytes, extension version gating, and artist-change tracking
// directly over the Link seam. rebase() judges whether an edit would undo what others did meanwhile.
import { randomUUID } from "node:crypto";

import type { SheetCel, SheetLayer } from "./aseprite-json.ts";
import { BLEND_MODES, isBlendMode } from "./blend.ts";
import type { BlendMode } from "./blend.ts";
import { checkCanvasSize, wholeNumber } from "./check.ts";
import type { OptionKeys } from "./check.ts";
import { formatHex, normHex, parseHex, remapIndices } from "./color.ts";
import { compareVersions } from "./link.ts";
import type { Link } from "./link.ts";
import * as R from "./raster.ts";
import { composite } from "./render.ts";
import {
  listSlices,
  moveSlices,
  rebaseSlices,
  sameSlice,
  slicesOp,
  stageSlice,
} from "./slices.ts";
import type { DraftSlice, Slice, SliceOptions, SlicesOp } from "./slices.ts";
import * as T from "./tilemap.ts";
import { fromRgba, luma, toRgba } from "./wire.ts";
import type { ColorMode } from "./wire.ts";

/** `${layerPath}@${frame}`, frame 0-based. */
export type CelKey = `${string}@${number}`;

export type TagDirection =
  | "forward"
  | "reverse"
  | "pingpong"
  | "pingpong_reverse";

/** Snapshot tags may carry any direction Aseprite knows; staged tags use TagDirection. */
export interface Tag {
  name: string;
  from: number;
  to: number;
  direction: string;
  /** "#rrggbbaa"; from extension 0.4.0 snapshots only. */
  color?: string;
  /** How many times the tag plays; 0 or missing plays forever. */
  repeats?: number;
}

export interface TagOptions {
  direction?: TagDirection;
  color?: string;
  repeats?: number;
  rename?: string;
  remove?: boolean;
}
export const TAG_OPTIONS = {
  color: true,
  direction: true,
  remove: true,
  rename: true,
  repeats: true,
} satisfies OptionKeys<TagOptions>;

/** A cel's own properties: opacity times the layer's, z-index, and user data (color and text). */
export interface CelProps {
  opacity: number;
  z: number;
  color: string | null;
  data: string;
}
export type CelOptions = Partial<CelProps>;
export const CEL_OPTIONS = {
  color: true,
  data: true,
  opacity: true,
  z: true,
} satisfies OptionKeys<CelOptions>;

/** What kind of layer: groups hold layers, tilemaps hold tiles, reference layers stay out of views and exports. */
export type LayerKind = "image" | "group" | "tilemap" | "reference";

/** One layer as s.layers({ info: true }) reports it, with its cels' properties for Aseprite's sheet JSON. */
export interface LayerInfo extends SheetLayer {
  kind: LayerKind;
  locked: boolean;
  background: boolean;
  color: string | null;
  data: string;
}

export interface LayerOptions {
  below?: string;
  parent?: string | null;
  group?: boolean;
  visible?: boolean;
  opacity?: number;
  blend?: BlendMode;
  rename?: string;
  remove?: boolean;
  recursive?: boolean;
  locked?: boolean;
  color?: string | null;
  data?: string;
  /** Makes a tilemap layer with its own tileset of grid[0] x grid[1] pixel tiles. */
  tilemap?: { grid: [number, number] };
}
export const LAYER_OPTIONS = {
  below: true,
  blend: true,
  color: true,
  data: true,
  group: true,
  locked: true,
  opacity: true,
  parent: true,
  recursive: true,
  remove: true,
  rename: true,
  tilemap: true,
  visible: true,
} satisfies OptionKeys<LayerOptions>;

export interface FrameOptions {
  insert?: number;
  remove?: boolean;
  moveTo?: number;
  duration?: number;
}
export const FRAME_OPTIONS = {
  duration: true,
  insert: true,
  moveTo: true,
  remove: true,
} satisfies OptionKeys<FrameOptions>;

/** A canvas size change: art moves by (x, y); pixels that land outside are dropped. */
export interface Resize {
  width: number;
  height: number;
  x: number;
  y: number;
}

type LayerProps = Partial<{
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  locked: boolean;
  color: string;
  data: string;
}>;

/** One structural change for extension/handlers.lua, applied in list order. */
export type Op =
  | { op: "palette.append"; colors: string[] }
  | ({ op: "canvas.resize" } & Resize)
  | { op: "layer.remove"; path: string }
  | ({ op: "layer.set"; path: string; rename?: string } & LayerProps)
  | {
      op: "layer.add";
      path: string;
      below?: string;
      group?: boolean;
      tilemap?: { grid: [number, number] };
    }
  | { op: "layer.move"; path: string; parent: string; below?: string }
  | { op: "frames.set"; count: number; durations: number[] }
  | { op: "frames.insert"; at: number; count: number; durations: number[] }
  | { op: "frames.remove"; at: number; count: number }
  | ({ op: "tag.set"; rename?: string } & Tag)
  | { op: "tag.remove"; name: string }
  | SlicesOp;

export interface CommitInfo {
  sprite: number;
  name: string;
  label: string;
  cels: number;
  pixels: number;
  merged: number;
  lost: number;
}

/** One cel the artist changed since this daemon last looked. */
export type ArtistChange = R.PixelRows & {
  layer: string;
  frame: number;
  rect: R.Rect;
};

export interface SpriteSummary {
  id: number;
  name: string;
  width: number;
  height: number;
  frames: number;
  active: boolean;
}

export interface OpenSpriteOptions {
  new?: [w: number, h: number];
  colorMode?: ColorMode;
  openPath?: string;
  id?: number;
  /** With `new`, the new sprite's tab title; otherwise an open sprite to pick. */
  name?: string;
  /** With `new`: false keeps the artist's active sprite. */
  activate?: boolean;
  /** With `openPath`: open an unsaved copy with no file (backups and checkpoints). */
  copy?: boolean;
}

/** One Aseprite undo step: label and agent come from the extension's ledger (Aseprite keeps no labels for Lua). */
export interface HistoryStep {
  /** The commit label (or "setPalette", "setColorMode") for the agent's steps; null for the rest. */
  label: string | null;
  /** Made through MCP; false for the artist's steps and for steps from before the extension watched the sprite. */
  agent: boolean;
  /** HH:MM:SS for the artist's steps. */
  time?: string;
}

export interface UndoHistory {
  /** Newest first, at most 20. */
  undo: HistoryStep[];
  /** The steps redo would apply, next first, at most 20. */
  redo: HistoryStep[];
  undoSteps: number;
  redoSteps: number;
}

export interface UndoOptions {
  /** Undo steps the agent did not make, such as the artist's stroke. */
  force?: boolean;
}
export const UNDO_OPTIONS = { force: true } satisfies OptionKeys<UndoOptions>;

export interface UndoResult {
  /** Steps undone or redone; fewer than asked when the history runs out. */
  steps: number;
  /** What each step was, newest first for undo (extension 0.6.0). */
  items?: HistoryStep[];
  /** Cels whose pixels changed. */
  cels: { layer: string; frame: number; rect: R.Rect; pixels: number }[];
  /** The canvas size after, when it changed. */
  size?: [width: number, height: number];
}

/** A sprite read from a file (a checkpoint): its layers, frames and pixels, without a draft. */
export type SpriteReader = Pick<
  SpriteDraft,
  | "name"
  | "width"
  | "height"
  | "colorMode"
  | "frames"
  | "flatten"
  | "readable"
  | "layers"
>;

export interface DuplicateOptions {
  name?: string;
  activate?: boolean;
}
export const DUPLICATE_OPTIONS = {
  activate: true,
  name: true,
} satisfies OptionKeys<DuplicateOptions>;

export interface CloseOptions {
  discard?: boolean;
}
export const CLOSE_OPTIONS = {
  discard: true,
} satisfies OptionKeys<CloseOptions>;

/** The selection's shape: rows over `rect`, "#" selected and "." not. */
export interface SelectionMask {
  rect: R.Rect;
  rows: string[];
}

export type Dither = "none" | "ordered" | "error";

/** A new palette: colours (remap keeps indexed pixels' look), or one built from an RGB sprite's art. */
export type PaletteChange =
  | { colors: readonly string[]; remap?: boolean }
  | { from: "art"; max?: number };

export interface QuantizeOptions {
  layer?: string;
  dry?: boolean;
}
export const QUANTIZE_OPTIONS = {
  dry: true,
  layer: true,
} satisfies OptionKeys<QuantizeOptions>;

export interface QuantizeResult {
  /** Pixels that changed (or would change, with dry). */
  pixels: number;
  cels: number;
  /** Distinct colours that were not in the palette. */
  offColors: number;
  /** Up to 32 of them, most pixels first, with the colour each became. */
  off: { color: string; to: string; pixels: number }[];
}

export interface DiscardedSprite {
  cels: number;
  /** Staged layer, frame, tag and canvas changes; left out when there are none. */
  changes?: number;
  sprite: number;
}

export interface SpriteDraft {
  readonly id: number;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly colorMode: ColorMode;
  readonly selection: R.Rect | null;
  /** The selection with its exact shape; null when nothing is selected. */
  selectionMask: () => SelectionMask | null;
  /** Rows over `selection` when it is not a plain rectangle; null otherwise or before extension 0.5.0. */
  readonly selectionRows: readonly string[] | null;
  readonly durations: readonly number[];
  readonly tags: readonly Tag[];
  /** The connected Aseprite's version, for export metadata. */
  readonly asepriteVersion: string | null;
  /** Layer paths, bottom to top; groups: false leaves out group layers. */
  layers: (o?: { groups?: boolean }) => string[];
  /** Every layer bottom to top with its kind, flags and user data, and its cels' properties. */
  layerInfo: () => LayerInfo[];
  frames: () => number;
  readable: (layer: string, frame: number) => Uint8Array;
  writable: (layer: string, frame: number) => Uint8Array;
  bounds: (layer: string, frame: number) => R.Rect | null;
  /** The frame composited; `only` limits it to those layer paths, shown even when hidden, as Aseprite's --layer. */
  flatten: (frame: number, only?: readonly string[]) => R.Canvas;
  layer: (name: string, o?: LayerOptions) => void;
  /** A tilemap layer's tileset. */
  tileset: (layer: string) => TilesetAccess;
  /** Places tiles on a tilemap cel, one key per cell. */
  placeTiles: (
    layer: string,
    frame: number,
    keys: unknown,
    rows: unknown,
    o?: T.TilesOptions
  ) => { changed: number; clipped: number };
  readTiles: (layer: string, frame: number) => T.TileRows;
  setFrames: (count: number, duration?: unknown) => void;
  frame: (index: number, o?: FrameOptions) => void;
  /** from and to may be left out for a tag that exists. */
  tag: (name: string, from?: number, to?: number, o?: TagOptions) => void;
  /** The cel's properties after applying `o`; o needs pixels on the cel. */
  celProps: (layer: string, frame: number, o?: CelOptions) => CelProps;
  slice: (name: unknown, o?: SliceOptions) => void;
  /** `caller` names the API in the extension-version error. */
  slices: (caller?: string) => Slice[];
  resize: (
    width: number,
    height: number,
    o?: { x?: number; y?: number }
  ) => [layer: string, frame: number, pixels: number][];
  palette: () => string[];
  setPalette: (change: PaletteChange) => Promise<string[]>;
  setColorMode: (mode: ColorMode, o?: { dither?: Dither }) => Promise<void>;
  quantize: (colors: readonly string[], o?: QuantizeOptions) => QuantizeResult;
  commit: (label?: string) => Promise<CommitInfo>;
  undo: (n?: number, o?: UndoOptions) => Promise<UndoResult>;
  redo: (n?: number) => Promise<UndoResult>;
  history: () => Promise<UndoHistory>;
  /** Commits, then saves a copy of the sprite to `absPath` for readFile. */
  checkpoint: (absPath: string) => Promise<void>;
  save: (absPath?: string) => Promise<unknown>;
  changes: () => Promise<ArtistChange[]>;
  /** Closes the sprite in Aseprite without committing or saving; the draft is unusable after. */
  close: (o?: CloseOptions) => Promise<void>;
}

/** A tileset as the program sees it: tile pixels are RGBA, tile 0 is the empty tile. */
export interface TilesetAccess {
  grid: [w: number, h: number];
  count: () => number;
  /** A copy of tile i's pixels. */
  tile: (index: number) => Uint8Array;
  /** Tile i's pixels to change in place; index count() adds a tile. */
  writeTile: (index: number) => Uint8Array;
}

export interface SpriteSession {
  readonly commits: readonly CommitInfo[];
  open: (o?: OpenSpriteOptions) => Promise<SpriteDraft>;
  /** A full copy in Aseprite of a sprite open in this session; its pending edits commit first. */
  duplicate: (id: number, o?: DuplicateOptions) => Promise<SpriteDraft>;
  get: (id: number) => SpriteDraft | undefined;
  commitAll: (label?: string) => Promise<void>;
  discarded: () => DiscardedSprite[];
  /** A sprite file read through Aseprite without leaving it open; checkpoints this daemon wrote come from memory. */
  readFile: (absPath: string) => Promise<SpriteReader>;
}

export interface SpriteStore {
  list: () => Promise<SpriteSummary[]>;
  /** `onCommit` hears each commit as it lands. */
  openSession: (onCommit?: (info: CommitInfo) => void) => SpriteSession;
}

/**
 * One cel as full-canvas RGBA plus its exact sprite-mode bytes at snapshot.
 * `cur` is null until first write (copy-on-write); linked cels share one CelBuf.
 */
interface CelBuf {
  base: Uint8Array | null;
  raw: Uint8Array | null;
  cur: Uint8Array | null;
  link: number | null;
  /** The whole cel when part of it lies past the canvas edge (extension 0.7.0). */
  over?: Picture;
  /** A tilemap cel's cells; base, raw and cur then stay null and reads expand the tiles. */
  tiles?: T.TileCel;
}

/** Pixels and where they lie on the canvas. */
interface Picture {
  rect: R.Rect;
  rgba: Uint8Array | null;
  raw: Uint8Array | null;
}

interface Layer {
  path: string;
  visible: boolean;
  opacity: number;
  blend: BlendMode;
  group: boolean;
  tilemap: boolean;
  reference: boolean;
  background: boolean;
  locked: boolean;
  color: string | null;
  data: string;
  /** A tilemap layer's tileset; layers that share one share the object. Missing before extension 0.6.0. */
  tileset?: T.Tileset;
}

interface Structure {
  layers: Layer[];
  durations: number[];
  tags: Tag[];
  slices: DraftSlice[];
}

interface SpriteInfo {
  id: number;
  name: string;
  path: string | null;
  width: number;
  height: number;
  colorMode: ColorMode;
  transparentIndex: number;
  palette: string[];
  selection: R.Rect | null;
  /** Rows over `selection` when it is not a plain rectangle (extension 0.5.0). */
  selectionMask: string[] | null;
  /** The extension's change number for this state (extension 0.7.0). */
  change?: number;
}

/**
 * `ops` holds the structural changes staged since the last commit, in program order; each names layers and
 * frames as they were when it was staged, so Aseprite replays them exactly. Cel writes use the final names.
 */
interface DraftState {
  sprite: SpriteInfo;
  structure: Structure;
  cels: Map<CelKey, CelBuf>;
  ops: Op[];
  /** The slices as Aseprite last held them; buildPlan diffs structure.slices against them. */
  baseSlices: DraftSlice[];
  /**
   * The sprite as the program knows it, before `ops`: what it read plus its own commits, without what others did
   * since. Missing on a held state itself.
   */
  held?: DraftState;
  /** Cel properties as Aseprite holds them (base) and as the program set them (cur); none = defaults. */
  props: Map<CelKey, { base: CelProps; cur: CelProps }>;
}

interface SnapshotReply {
  sprite: Omit<SpriteInfo, "palette" | "selection" | "selectionMask">;
  palette: string[];
  selection?: R.Rect | null;
  /** Missing before extension 0.5.0, and for a plain rectangle. */
  selectionMask?: string[] | null;
  frames: { duration: number }[];
  /** Flags, color and data are sent only when set, and only from extension 0.6.0. */
  layers: (Pick<Layer, "path" | "visible" | "opacity" | "group"> &
    Partial<
      Record<"tilemap" | "reference" | "background" | "locked", boolean>
    > & {
      blend: string;
      color?: string;
      data?: string;
      /** A tilemap layer's index in `tilesets` (extension 0.6.0, when asked for tiles). */
      tileset?: number;
    })[];
  /** Tile images (tile 1 on) index the blob list, in sprite mode. */
  tilesets?: {
    grid: [number, number];
    origin: [number, number];
    tiles: number[];
  }[];
  /** Tilemap cels: cells are a blob of little-endian uint32 values, the top-left cell at pixel (x, y). */
  tilemaps?: ({
    layer: string;
    frame: number;
    x: number;
    y: number;
    cols: number;
    rows: number;
    blob: number;
  } & Partial<Pick<CelProps, "opacity" | "z" | "data">> & {
      color?: string;
    })[];
  tags: Tag[];
  /** Missing before extension 0.4.0. */
  slices?: Slice[];
  /** opacity, z, color and data are sent only when not the default, from extension 0.6.0. */
  cels: ({
    layer: string;
    frame: number;
    blob: number;
    link?: number | null;
    over?: { rect: R.Rect; blob: number };
  } & Partial<Pick<CelProps, "opacity" | "z" | "data">> & {
      color?: string;
    })[];
}

interface CommitReply {
  applied?: boolean;
  cels?: number;
  reason?: string;
  message?: string;
  /** The change number after the commit (extension 0.7.0). */
  change?: number;
  /** write indexes the plan's writes. */
  conflicts?: { write?: number; blob?: number | null }[];
}

interface CelWrite {
  key: CelKey;
  buf: CelBuf;
  layer: string;
  frame: number;
  base: Uint8Array | null;
  baseRaw: Uint8Array | null;
  next: Uint8Array | null;
}

/** A cel property change as it travels on the wire, applied after the writes; color "#00000000" clears. */
interface WireProps extends Partial<Omit<CelProps, "color">> {
  layer: string;
  frame: number;
  color?: string;
}

interface Plan {
  ops: Op[];
  props: WireProps[];
  /** How many of d.ops this plan sent. */
  staged: number;
  writes: CelWrite[];
  pixels: number;
  palette: string[];
  tiles: TileWrites;
}

/** Tile changes by final layer path, applied after the ops and before the cel writes. */
interface TileWrites {
  tilesets: { layer: string; ts: T.Tileset; tiles: number[] }[];
  maps: {
    layer: string;
    frame: number;
    cel: T.TileCel;
    next: T.TileMap | null;
  }[];
}

const MAX_RETRIES = 3;
const RESIZE_EXTENSION = "0.2.0";
const BLEND_EXTENSION = "0.4.0";
const DIRECT_TARGET_EXTENSION = "0.3.0";
const STRUCTURE_EXTENSION = "0.4.0";
const PALETTE_EXTENSION = "0.4.0";
const MAX_PALETTE = 256;
const OFF_LIST = 32;
const COLOR_MODES = new Set<string>(["rgb", "indexed", "gray"]);
const DITHERS = new Set<string>(["none", "ordered", "error"]);
const SLICES_EXTENSION = "0.4.0";
const PINGPONG_REVERSE_EXTENSION = "0.4.0";
const LIFECYCLE_EXTENSION = "0.5.0";
const METADATA_EXTENSION = "0.6.0";
const TILEMAP_EXTENSION = "0.6.0";
const CLEAR = "#00000000";
/** Inside the key of a cel that a layer above with the same name hides: only rebase() looks at it. */
const SHADOW = "/\0";
const DEFAULT_PROPS: CelProps = { color: null, data: "", opacity: 255, z: 0 };
const HISTORY_EXTENSION = "0.6.0";
/** Checkpoints kept in memory per daemon; older ones are read back from their files. */
const CHECKPOINT_CACHE = 8;
const AUTO_LABEL = "program";
const TAG_DIRECTIONS = new Set<string>([
  "forward",
  "reverse",
  "pingpong",
  "pingpong_reverse",
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const checkFlag = (what: string, v: unknown): void => {
  if (v !== undefined && typeof v !== "boolean") {
    throw new TypeError(
      `${what} must be true or false, got ${JSON.stringify(v)}.`
    );
  }
};

const record = (cmd: string, v: unknown): Record<string, unknown> => {
  if (!isRecord(v)) {
    throw new Error(`Aseprite sent a malformed ${cmd} reply.`);
  }
  return v;
};

const isSnapshot = (v: unknown): v is SnapshotReply =>
  isRecord(v) &&
  isRecord(v.sprite) &&
  Array.isArray(v.palette) &&
  Array.isArray(v.frames) &&
  Array.isArray(v.layers) &&
  Array.isArray(v.tags) &&
  Array.isArray(v.cels);

const isCommitReply = (v: unknown): v is CommitReply =>
  isRecord(v) && (v.conflicts === undefined || Array.isArray(v.conflicts));

const mb = (n: number): number => Math.ceil(n / (1024 * 1024));
const celKey = (layer: string, frame: number): CelKey => `${layer}@${frame}`;
const parseKey = (key: CelKey): { frame: number; layer: string } => {
  const at = key.lastIndexOf("@");
  return { frame: Number(key.slice(at + 1)), layer: key.slice(0, at) };
};
const parentOf = (path: string): string =>
  path.slice(0, Math.max(0, path.lastIndexOf("/")));
const nameOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
const within = (path: string, root: string): boolean =>
  path === root || path.startsWith(`${root}/`);
const joinPath = (parent: string, name: string): string =>
  parent ? `${parent}/${name}` : name;
const isDuration = (x: unknown): x is number => typeof x === "number" && x > 0;
const canvasBytes = (d: DraftState): number =>
  d.sprite.width * d.sprite.height * 4;

const visibleKey = (a: Uint8Array, i: number): number =>
  a[i + 3] === 0
    ? 0
    : ((a[i] << 24) | (a[i + 1] << 16) | (a[i + 2] << 8) | a[i + 3]) >>> 0;

const diffCount = (a: Uint8Array | null, b: Uint8Array | null): number => {
  const len = (a ?? b)?.length ?? 0;
  let n = 0;
  for (let i = 0; i < len; i += 4) {
    if ((a ? visibleKey(a, i) : 0) !== (b ? visibleKey(b, i) : 0)) {
      n += 1;
    }
  }
  return n;
};
const isEmpty = (a: Uint8Array): boolean => diffCount(a, null) === 0;
const opaque = (a: Uint8Array | null): number => (a ? diffCount(a, null) : 0);

/** Bounding rect of pixels whose visible value differs; null = no difference. */
const diffRect = (
  a: Uint8Array | null,
  b: Uint8Array | null,
  w: number,
  h: number
): R.Rect | null => {
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4;
      if ((a ? visibleKey(a, i) : 0) === (b ? visibleKey(b, i) : 0)) {
        continue;
      }
      x0 = Math.min(x0, x);
      x1 = Math.max(x1, x);
      y0 = Math.min(y0, y);
      y1 = Math.max(y1, y);
    }
  }
  return x1 < 0 ? null : [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
};

const byLayerThenFrame = (a: ArtistChange, b: ArtistChange): number => {
  if (a.layer < b.layer) {
    return -1;
  }
  if (a.layer > b.layer) {
    return 1;
  }
  return a.frame - b.frame;
};

/** A full-canvas buffer of `bpp` bytes per pixel copied into a w2 x h2 canvas at (dx, dy); the rest is `fill`. */
export const moveCanvas = (
  src: Uint8Array,
  [w, h]: [number, number],
  [w2, h2]: [number, number],
  [dx, dy]: [number, number],
  fill = 0
): Uint8Array => {
  const bpp = src.length / (w * h);
  const out = new Uint8Array(w2 * h2 * bpp).fill(fill);
  const x0 = Math.max(0, dx);
  const x1 = Math.min(w2, w + dx);
  if (x1 <= x0) {
    return out;
  }
  for (let y = Math.max(0, dy); y < Math.min(h2, h + dy); y += 1) {
    const from = ((y - dy) * w + x0 - dx) * bpp;
    out.set(src.subarray(from, from + (x1 - x0) * bpp), (y * w2 + x0) * bpp);
  }
  return out;
};

const baseMap = (d: DraftState): Map<CelKey, Uint8Array> => {
  const out = new Map<CelKey, Uint8Array>();
  for (const [key, buf] of d.cels) {
    if (buf.base && !key.includes(SHADOW)) {
      out.set(key, buf.base);
    }
  }
  return out;
};

const sameProps = (a: CelProps, b: CelProps): boolean =>
  a.opacity === b.opacity &&
  a.z === b.z &&
  a.color === b.color &&
  a.data === b.data;

const propsOf = (d: DraftState, key: CelKey): CelProps =>
  d.props.get(key)?.cur ?? DEFAULT_PROPS;

/** Moves cel properties with their cels: `to` maps each key to its new key, or null to drop it. */
const moveProps = (d: DraftState, to: (key: CelKey) => CelKey | null): void => {
  const next = new Map<CelKey, { base: CelProps; cur: CelProps }>();
  for (const [key, p] of d.props) {
    const k = to(key);
    if (k !== null) {
      next.set(k, p);
    }
  }
  d.props = next;
};

const snapshotLayer = (l: SnapshotReply["layers"][number]): Layer => ({
  background: l.background === true,
  blend: isBlendMode(l.blend) ? l.blend : "normal",
  color: l.color ?? null,
  data: l.data ?? "",
  group: l.group,
  locked: l.locked === true,
  opacity: l.opacity,
  path: l.path,
  reference: l.reference === true,
  tilemap: l.tilemap === true,
  visible: l.visible,
});

const snapshotProps = (c: SnapshotReply["cels"][number]): CelProps => ({
  color: c.color ?? null,
  data: c.data ?? "",
  opacity: c.opacity ?? 255,
  z: c.z ?? 0,
});

/** The snapshot's tilesets, in the order layers index them. */
const snapshotTilesets = (
  reply: SnapshotReply,
  rawBlobs: readonly Uint8Array[],
  rgbaOf: (raw: Uint8Array | undefined) => Uint8Array | undefined
): T.Tileset[] =>
  (reply.tilesets ?? []).map((t) => {
    const ts = T.newTileset(t.grid, t.origin);
    for (const blob of t.tiles) {
      const raw = rawBlobs[blob];
      const rgba = rgbaOf(raw);
      if (!raw || rgba?.length !== t.grid[0] * t.grid[1] * 4) {
        throw new Error(
          `Snapshot tile ${blob}: expected ${t.grid[0]}x${t.grid[1]} pixels.`
        );
      }
      ts.tiles.push(new Uint8Array(rgba));
      ts.base.push({ raw, rgba });
    }
    return ts;
  });

/** Layers may share a name; the top one keeps the key, and the cel it hides moves to a key inside that layer. */
const addCel = (
  cels: Map<CelKey, CelBuf>,
  layer: string,
  frame: number,
  buf: CelBuf
): void => {
  const key = celKey(layer, frame);
  const hidden = cels.get(key);
  if (hidden) {
    addCel(cels, `${layer}${SHADOW}`, frame, hidden);
  }
  cels.set(key, buf);
};

/** Adds the snapshot's tilemap cels, and their properties, to the draft's cels. */
const snapshotTilemaps = (
  reply: SnapshotReply,
  rawBlobs: readonly Uint8Array[],
  cels: Map<CelKey, CelBuf>,
  props: DraftState["props"]
): void => {
  for (const t of reply.tilemaps ?? []) {
    const key = celKey(t.layer, t.frame);
    const p = snapshotProps(t);
    if (!sameProps(p, DEFAULT_PROPS)) {
      props.set(key, { base: p, cur: { ...p } });
    }
    const bytes = rawBlobs[t.blob];
    if (bytes?.length !== t.cols * t.rows * 4) {
      throw new Error(
        `Snapshot tilemap ${key}: expected ${t.cols}x${t.rows} cells.`
      );
    }
    addCel(cels, t.layer, t.frame, {
      base: null,
      cur: null,
      link: null,
      raw: null,
      tiles: {
        base: {
          cells: T.cellsOf(bytes),
          cols: t.cols,
          rows: t.rows,
          x: t.x,
          y: t.y,
        },
        cur: null,
        version: 0,
      },
    });
  }
};

/** What the program knows of a sprite, or will know once `p` is in. Its pixels are shared: nothing writes them. */
const heldState = (d: DraftState, p?: Plan): DraftState => {
  const bufs = new Map<CelBuf, CelBuf>();
  for (const buf of d.cels.values()) {
    const map = buf.tiles && (buf.tiles.cur ?? buf.tiles.base);
    const base = map ? { ...map, cells: new Uint32Array(map.cells) } : null;
    bufs.set(buf, {
      ...buf,
      cur: null,
      ...(buf.tiles && { tiles: { base, cur: null, version: 0 } }),
    });
  }
  for (const w of p?.writes ?? []) {
    bufs.set(w.buf, { base: w.next, cur: null, link: w.buf.link, raw: null });
  }
  const layers = d.structure.layers.map((l) => {
    const tiles = l.tileset?.tiles.map((t) => new Uint8Array(t)) ?? [];
    const base = tiles.map((rgba) => ({ raw: null, rgba }));
    return {
      ...l,
      ...(l.tileset && { tileset: { ...l.tileset, base, tiles } }),
    };
  });
  const slices = structuredClone(d.structure.slices);
  rebaseSlices(slices);
  return {
    baseSlices: structuredClone(slices),
    cels: new Map([...d.cels].map(([k, buf]) => [k, bufs.get(buf) ?? buf])),
    ops: [],
    props: new Map(
      [...d.props].map(([k, { cur }]) => [k, { base: cur, cur: { ...cur } }])
    ),
    sprite: { ...d.sprite, palette: p?.palette ?? d.sprite.palette },
    structure: {
      durations: [...d.structure.durations],
      layers,
      slices,
      tags: d.structure.tags.map((t) => ({ ...t })),
    },
  };
};

const buildDraft = (
  reply: SnapshotReply,
  rawBlobs: readonly Uint8Array[]
): DraftState => {
  const { sprite: s } = reply;
  const rgbaSize = s.width * s.height * 4;
  const rgbaOf = (raw: Uint8Array | undefined): Uint8Array | undefined =>
    raw && toRgba(raw, s.colorMode, reply.palette, s.transparentIndex);
  const tilesets = snapshotTilesets(reply, rawBlobs, rgbaOf);
  const structure: Structure = {
    durations: reply.frames.map((f) => f.duration),
    layers: reply.layers.map((l) => {
      const layer = snapshotLayer(l);
      const ts = l.tileset === undefined ? undefined : tilesets[l.tileset];
      return ts ? { ...layer, tileset: ts } : layer;
    }),
    slices: (reply.slices ?? []).map((x) => ({
      ...structuredClone(x),
      from: x.name,
    })),
    tags: reply.tags.map((t) => ({ ...t })),
  };
  const cels = new Map<CelKey, CelBuf>();
  const linked = new Map<CelKey, CelBuf>();
  const props = new Map<CelKey, { base: CelProps; cur: CelProps }>();
  for (const c of reply.cels) {
    const p = snapshotProps(c);
    if (!sameProps(p, DEFAULT_PROPS)) {
      props.set(celKey(c.layer, c.frame), { base: p, cur: { ...p } });
    }
    const raw = rawBlobs[c.blob];
    const base = rgbaOf(raw);
    if (!base || !raw || base.length !== rgbaSize) {
      throw new Error(
        `Snapshot cel ${c.layer}@${c.frame}: expected ${rgbaSize} RGBA bytes.`
      );
    }
    const group =
      c.link === null || c.link === undefined ? null : celKey(c.layer, c.link);
    let buf = group && linked.get(group);
    if (!buf) {
      buf = { base, cur: null, link: c.link ?? null, raw };
      const past = c.over && rawBlobs[c.over.blob];
      if (c.over && past) {
        const rgba = toRgba(
          past,
          s.colorMode,
          reply.palette,
          s.transparentIndex
        );
        buf.over = { raw: past, rect: c.over.rect, rgba };
      }
      if (group) {
        linked.set(group, buf);
      }
    }
    addCel(cels, c.layer, c.frame, buf);
  }
  snapshotTilemaps(reply, rawBlobs, cels, props);
  const d: DraftState = {
    baseSlices: structuredClone(structure.slices),
    cels,
    ops: [],
    props,
    sprite: {
      ...s,
      palette: [...reply.palette],
      path: s.path ?? null,
      selection: reply.selection ?? null,
      selectionMask:
        reply.selection && Array.isArray(reply.selectionMask)
          ? reply.selectionMask.map(String)
          : null,
    },
    structure,
  };
  d.held = heldState(d);
  return d;
};

const unknownLayer = (d: DraftState, path: string): Error =>
  new Error(
    `Unknown layer '${path}'. Layers: ${d.structure.layers.map((x) => x.path).join(", ") || "(none)"}.`
  );

/** A layer by full path, or by bare name when exactly one layer has that name. For reads and drawing only. */
const findLayer = (d: DraftState, name: string): Layer | undefined => {
  const { layers } = d.structure;
  const exact = layers.find((x) => x.path === name);
  if (exact || name.includes("/")) {
    return exact;
  }
  const named = layers.filter((x) => nameOf(x.path) === name);
  if (named.length > 1) {
    throw new Error(
      `'${name}' matches ${named.length} layers: ${named.map((x) => x.path).join(", ")}. Pass the full path.`
    );
  }
  return named[0];
};

const layerOf = (d: DraftState, name: string): Layer => {
  const l = findLayer(d, name);
  if (!l) {
    throw unknownLayer(d, name);
  }
  return l;
};

/** A layer by exact path, as s.layer() names them: a name without "/" is a top-level layer. */
const layerAt = (d: DraftState, path: string): Layer => {
  const l = d.structure.layers.find((x) => x.path === path);
  if (!l) {
    throw unknownLayer(d, path);
  }
  return l;
};

const groupOf = (d: DraftState, path: string): string => {
  const g = layerAt(d, path);
  if (!g.group) {
    throw new Error(
      `'${g.path}' is not a group; make one with s.layer("${nameOf(g.path)}2", { group: true }).`
    );
  }
  return g.path;
};

const checkFrame = (d: DraftState, frame: number): void => {
  const n = d.structure.durations.length;
  if (!Number.isInteger(frame) || frame < 0 || frame >= n) {
    throw new Error(
      `Frame ${frame} does not exist; the sprite has ${n} frame${n === 1 ? "" : "s"} (0-${n - 1}).`
    );
  }
};

const pixelLayerOf = (d: DraftState, name: string): Layer => {
  const l = layerOf(d, name);
  if (l.group) {
    throw new Error(
      `'${l.path}' is a group layer and has no cels; draw on one of the layers inside it.`
    );
  }
  return l;
};

/** Throws when the layer, or a group above it, is locked. */
const checkUnlocked = (d: DraftState, l: Layer): void => {
  for (let p = l.path; p; p = parentOf(p)) {
    if (d.structure.layers.find((x) => x.path === p)?.locked) {
      const what = p === l.path ? `Layer '${p}' is` : `Group '${p}' is`;
      throw new Error(
        `${what} locked in Aseprite. Unlock it first with s.layer(${JSON.stringify(p)}, { locked: false }).`
      );
    }
  }
};

/** Throws unless the program may draw on the layer: not a tilemap, and neither it nor a group above it locked. */
const checkDrawable = (d: DraftState, l: Layer): void => {
  if (l.tilemap) {
    throw new Error(
      `'${l.path}' is a tilemap layer: place tiles with c.tiles(keys, rows) and change a tile's pixels with s.tileset(${JSON.stringify(l.path)}).map(i, palette, rows). help("tiles")`
    );
  }
  checkUnlocked(d, l);
};

const writableOf = (
  d: DraftState,
  layer: string,
  frame: number
): Uint8Array => {
  const l = pixelLayerOf(d, layer);
  checkDrawable(d, l);
  const { path } = l;
  checkFrame(d, frame);
  const key = celKey(path, frame);
  let buf = d.cels.get(key);
  if (!buf) {
    buf = { base: null, cur: null, link: null, raw: null };
    d.cels.set(key, buf);
  }
  buf.cur ??= buf.base
    ? new Uint8Array(buf.base)
    : new Uint8Array(canvasBytes(d));
  return buf.cur;
};

/** A tilemap layer's tileset; throws for other layers and before extension 0.6.0's snapshot. */
const tilesetOf = (
  d: DraftState,
  layer: string
): { l: Layer; ts: T.Tileset } => {
  const l = pixelLayerOf(d, layer);
  if (!l.tilemap) {
    throw new Error(
      `'${l.path}' is not a tilemap layer; make one with s.layer("tiles", { tilemap: { grid: [16, 16] } }).`
    );
  }
  if (!l.tileset) {
    throw new Error(
      `'${l.path}': reading tilemaps needs the Aseprite extension ${TILEMAP_EXTENSION}.`
    );
  }
  return { l, ts: l.tileset };
};

/** A tilemap cel, made empty in the draft when Aseprite has none there. */
const tileCelOf = (
  d: DraftState,
  layer: string,
  frame: number
): { l: Layer; ts: T.Tileset; cel: T.TileCel } => {
  const { l, ts } = tilesetOf(d, layer);
  checkFrame(d, frame);
  const key = celKey(l.path, frame);
  let buf = d.cels.get(key);
  if (!buf?.tiles) {
    buf = {
      base: null,
      cur: null,
      link: null,
      raw: null,
      tiles: { base: null, cur: null, version: 0 },
    };
    d.cels.set(key, buf);
  }
  return { cel: buf.tiles as T.TileCel, l, ts };
};

const readableOf = (
  d: DraftState,
  layer: string,
  frame: number
): Uint8Array => {
  const l = pixelLayerOf(d, layer);
  checkFrame(d, frame);
  const buf = d.cels.get(celKey(l.path, frame));
  if (buf?.tiles && l.tileset) {
    const { width, height } = d.sprite;
    return T.expand(l.tileset, buf.tiles, width, height);
  }
  return buf?.cur ?? buf?.base ?? new Uint8Array(canvasBytes(d));
};

/** Re-keys every cel to frame `to(frame)`; cels mapped to null are dropped. */
const moveCels = (
  d: DraftState,
  to: (frame: number) => number | null
): void => {
  const rekey = (key: CelKey): CelKey | null => {
    const { layer, frame } = parseKey(key);
    const f = to(frame);
    return f === null ? null : celKey(layer, f);
  };
  const next = new Map<CelKey, CelBuf>();
  for (const [key, buf] of d.cels) {
    const k = rekey(key);
    if (k !== null) {
      next.set(k, buf);
    }
  }
  d.cels = next;
  moveProps(d, rekey);
};

// Aseprite's own rules: a frame inserted at `at` joins a tag that ends on at - 1; a tag that loses its last
// frame is deleted. Frames are inserted and removed one at a time, as handlers.lua does.
const insertTagFrames = (tags: Tag[], at: number, count: number): void => {
  for (let f = at; f < at + count; f += 1) {
    for (const t of tags) {
      t.from += t.from >= f ? 1 : 0;
      t.to += t.to >= f - 1 ? 1 : 0;
    }
  }
};

const removeTagFrames = (tags: Tag[], at: number, count: number): Tag[] => {
  let out = tags;
  for (let i = 0; i < count; i += 1) {
    out = out.filter((t) => !(t.from === at && t.to === at));
    for (const t of out) {
      t.from -= t.from > at ? 1 : 0;
      t.to -= t.to >= at ? 1 : 0;
    }
  }
  return out;
};

/** A tilemap cel Aseprite does not hold yet, with a copy of `map`'s cells. */
const newTileBuf = (map: T.TileMap): CelBuf => ({
  base: null,
  cur: null,
  link: null,
  raw: null,
  tiles: {
    base: null,
    cur: { ...map, cells: new Uint32Array(map.cells) },
    version: 0,
  },
});

/** RGBA bytes a draft would hold with `frames` frames on every pixel layer. */
const framePixels = (
  d: DraftState,
  frames: number
): { bytes: number; layerCount: number } => {
  const layerCount = d.structure.layers.filter((l) => !l.group).length;
  return {
    bytes: frames * layerCount * d.sprite.width * d.sprite.height * 4,
    layerCount,
  };
};

const checkDurations = (xs: unknown[]): number[] => {
  if (!xs.every((x): x is number => isDuration(x))) {
    throw new Error(
      "Frame durations must be positive numbers of milliseconds."
    );
  }
  return xs;
};

const insertFrames = (d: DraftState, at: number, durations: number[]): void => {
  const count = durations.length;
  moveCels(d, (f) => (f >= at ? f + count : f));
  insertTagFrames(d.structure.tags, at, count);
  d.structure.durations.splice(at, 0, ...durations);
  d.ops.push({ at, count, durations: [...durations], op: "frames.insert" });
};

const removeFrames = (d: DraftState, at: number, count: number): void => {
  moveCels(d, (f) => {
    if (f < at) {
      return f;
    }
    return f < at + count ? null : f - count;
  });
  d.structure.tags = removeTagFrames(d.structure.tags, at, count);
  d.structure.durations.splice(at, count);
  d.ops.push({ at, count, op: "frames.remove" });
};

/** One duration per frame: frames are added or removed at the end to fit. */
const stageDurations = (d: DraftState, durations: number[]): void => {
  const count = durations.length;
  const n = d.structure.durations.length;
  if (count < n) {
    moveCels(d, (f) => (f < count ? f : null));
    d.structure.tags = removeTagFrames(d.structure.tags, count, n - count);
  } else {
    insertTagFrames(d.structure.tags, n, count - n);
  }
  d.structure.durations = durations;
  d.ops.push({ count, durations: [...durations], op: "frames.set" });
};

const applySetFrames = (
  d: DraftState,
  count: number,
  durations: unknown,
  draftBytes: number
): void => {
  wholeNumber("Frame count", count);
  const { bytes, layerCount } = framePixels(d, count);
  if (bytes > draftBytes) {
    throw new Error(
      `setFrames(${count}): ${layerCount} layer(s) x ${count} frames is ${mb(bytes)} MB of pixels; the limit is ${mb(draftBytes)} MB.`
    );
  }
  const old = d.structure.durations;
  const n = old.length;
  if (Array.isArray(durations) && durations.length !== count) {
    throw new Error(
      `durations has ${durations.length} entries for ${count} frames.`
    );
  }
  const durationOf = (f: number): unknown => {
    if (Array.isArray(durations)) {
      return durations[f];
    }
    if (typeof durations === "number") {
      return durations;
    }
    return old[Math.min(f, n - 1)];
  };
  const next = checkDurations(
    Array.from({ length: count }, (_, f) => durationOf(f))
  );
  if (next.length === n && next.every((x, i) => x === old[i])) {
    return;
  }
  for (let f = n; f < count; f += 1) {
    for (const l of d.structure.layers) {
      if (l.group) {
        continue;
      }
      const last = d.cels.get(celKey(l.path, n - 1));
      const src = last?.cur ?? last?.base;
      const tiles = last?.tiles && (last.tiles.cur ?? last.tiles.base);
      if (tiles) {
        d.cels.set(celKey(l.path, f), newTileBuf(tiles));
      } else if (src) {
        d.cels.set(celKey(l.path, f), {
          base: null,
          cur: new Uint8Array(src),
          link: null,
          raw: null,
        });
      }
    }
  }
  stageDurations(d, next);
};

const insertBefore = (
  d: DraftState,
  index: number,
  count: number,
  duration: number | undefined,
  draftBytes: number
): void => {
  const { durations } = d.structure;
  const n = durations.length;
  wholeNumber("frame(i, { insert }): insert", count);
  if (!Number.isInteger(index) || index < 0 || index > n) {
    throw new Error(
      `frame(${index}, { insert }): index must be 0-${n}; ${n} appends after the last frame.`
    );
  }
  const { bytes } = framePixels(d, n + count);
  if (bytes > draftBytes) {
    throw new Error(
      `frame(${index}, { insert: ${count} }): ${mb(bytes)} MB of pixels; the limit is ${mb(draftBytes)} MB.`
    );
  }
  const ms = duration ?? durations[Math.min(index, n - 1)];
  insertFrames(
    d,
    index,
    Array.from({ length: count }, () => ms)
  );
};

/**
 * A remove then an insert; the frame's cels are rewritten at the new index, so a cel linked to other frames
 * comes back unlinked.
 */
const moveFrame = (
  d: DraftState,
  index: number,
  to: number,
  duration: number | undefined
): void => {
  checkFrame(d, to);
  if (to === index) {
    return;
  }
  const ms = duration ?? d.structure.durations[index];
  const moved: [string, CelBuf, CelProps][] = [];
  for (const l of d.structure.layers) {
    const key = celKey(l.path, index);
    const buf = d.cels.get(key);
    const src = buf?.cur ?? buf?.base;
    // Aseprite deletes the frame's cels and the commit writes them again as new cels.
    const tiles = buf?.tiles && (buf.tiles.cur ?? buf.tiles.base);
    if (tiles) {
      moved.push([l.path, newTileBuf(tiles), propsOf(d, key)]);
    } else if (src) {
      moved.push([
        l.path,
        { base: null, cur: new Uint8Array(src), link: null, raw: null },
        propsOf(d, key),
      ]);
    }
  }
  removeFrames(d, index, 1);
  insertFrames(d, to, [ms]);
  for (const [path, buf, p] of moved) {
    const key = celKey(path, to);
    d.cels.set(key, buf);
    // The cel is new in Aseprite, so its properties are sent again.
    if (!sameProps(p, DEFAULT_PROPS)) {
      d.props.set(key, { base: DEFAULT_PROPS, cur: { ...p } });
    }
  }
};

const applyStageFrame = (
  d: DraftState,
  index: number,
  o: FrameOptions,
  draftBytes: number
): void => {
  const { durations } = d.structure;
  const n = durations.length;
  const actions = [
    o.insert !== undefined,
    Boolean(o.remove),
    o.moveTo !== undefined,
  ].filter(Boolean).length;
  if (actions > 1) {
    throw new Error("frame(): pass one of insert, remove or moveTo.");
  }
  if (o.duration !== undefined) {
    checkDurations([o.duration]);
  }
  if (o.insert !== undefined) {
    insertBefore(d, index, o.insert, o.duration, draftBytes);
    return;
  }
  checkFrame(d, index);
  if (o.remove) {
    if (n === 1) {
      throw new Error(
        "frame(0, { remove: true }): a sprite needs at least one frame."
      );
    }
    removeFrames(d, index, 1);
    return;
  }
  if (o.moveTo !== undefined) {
    moveFrame(d, index, o.moveTo, o.duration);
    return;
  }
  const ms = o.duration;
  if (ms !== undefined && ms !== durations[index]) {
    stageDurations(
      d,
      durations.map((x, f) => (f === index ? ms : x))
    );
  }
};

/** Renames `from` and everything inside it to `to`, in the layer list and the cel keys. */
const repath = (d: DraftState, from: string, to: string): void => {
  const move = (p: string): string => to + p.slice(from.length);
  for (const x of d.structure.layers) {
    if (within(x.path, from)) {
      x.path = move(x.path);
    }
  }
  const moved: [CelKey, CelKey, CelBuf][] = [];
  for (const [key, buf] of d.cels) {
    const { layer, frame } = parseKey(key);
    if (within(layer, from)) {
      moved.push([key, celKey(move(layer), frame), buf]);
    }
  }
  for (const [key] of moved) {
    d.cels.delete(key);
  }
  for (const [, next, buf] of moved) {
    d.cels.set(next, buf);
  }
  moveProps(d, (key) => {
    const { layer, frame } = parseKey(key);
    return within(layer, from) ? celKey(move(layer), frame) : key;
  });
};

/** Where a block of layers goes: under `below`, or on top inside `parent` ("" = the top level). */
const insertAt = (layers: Layer[], parent: string, below?: string): number => {
  if (below !== undefined) {
    return layers.findIndex((x) => within(x.path, below));
  }
  return parent ? layers.findIndex((x) => x.path === parent) : layers.length;
};

const removeLayer = (d: DraftState, name: string, recursive: boolean): void => {
  const l = layerAt(d, name);
  const inside = d.structure.layers.filter(
    (x) => x !== l && within(x.path, l.path)
  ).length;
  if (inside && !recursive) {
    throw new Error(
      `'${l.path}' is a group with ${inside} layer(s) inside; pass { remove: true, recursive: true } to remove it and everything in it, or move them out first.`
    );
  }
  d.structure.layers = d.structure.layers.filter(
    (x) => !within(x.path, l.path)
  );
  for (const key of d.cels.keys()) {
    if (within(parseKey(key).layer, l.path)) {
      d.cels.delete(key);
    }
  }
  moveProps(d, (key) => (within(parseKey(key).layer, l.path) ? null : key));
  d.ops.push({ op: "layer.remove", path: l.path });
};

/** The group a layer goes into: `parent` when given (null or "" = top level), else `below`'s group. */
const targetParent = (
  d: DraftState,
  o: LayerOptions,
  fallback: string
): { parent: string; below?: string } => {
  const below = o.below === undefined ? undefined : layerAt(d, o.below).path;
  let parent = fallback;
  if (o.parent !== undefined) {
    parent = o.parent === null || o.parent === "" ? "" : groupOf(d, o.parent);
  } else if (below !== undefined) {
    parent = parentOf(below);
  }
  if (below !== undefined && parentOf(below) !== parent) {
    throw new Error(
      `below: '${below}' is not inside ${parent ? `'${parent}'` : "the top level"}.`
    );
  }
  return below === undefined ? { parent } : { below, parent };
};

const addLayer = (d: DraftState, name: string, o: LayerOptions): Layer => {
  const named = nameOf(name);
  if (!named) {
    throw new Error(
      `Layer names cannot be empty, got ${JSON.stringify(name)}.`
    );
  }
  const fromPath = parentOf(name);
  if (fromPath) {
    groupOf(d, fromPath);
  }
  const { parent, below } = targetParent(d, o, fromPath);
  if (fromPath && parent !== fromPath) {
    throw new Error(
      `'${name}' is inside '${fromPath}', but parent/below point to ${parent ? `'${parent}'` : "the top level"}.`
    );
  }
  const l: Layer = {
    background: false,
    blend: "normal",
    color: null,
    data: "",
    group: Boolean(o.group),
    locked: false,
    opacity: 255,
    path: joinPath(parent, named),
    reference: false,
    tilemap: Boolean(o.tilemap),
    visible: true,
    ...(o.tilemap && { tileset: T.newTileset([...o.tilemap.grid]) }),
  };
  const { layers } = d.structure;
  layers.splice(insertAt(layers, parent, below), 0, l);
  d.ops.push({
    op: "layer.add",
    path: l.path,
    ...(below !== undefined && { below }),
    ...(l.group && { group: true }),
    ...(o.tilemap && { tilemap: { grid: [...o.tilemap.grid] } }),
  });
  return l;
};

interface LayerMove {
  parent: string;
  below?: string;
  to: string;
  layers: Layer[];
}

/**
 * Where { parent, below } puts an existing layer, or null when it stays where it is: `below` that names the
 * layer right above it, or `parent` alone for the group it is already in.
 */
const planMove = (
  d: DraftState,
  l: Layer,
  o: LayerOptions
): LayerMove | null => {
  const { parent, below } = targetParent(d, o, parentOf(l.path));
  if (within(parent, l.path)) {
    throw new Error(`Cannot move '${l.path}' into itself.`);
  }
  if (below === l.path) {
    throw new Error(`Cannot move '${l.path}' below itself.`);
  }
  const from = l.path;
  const to = joinPath(parent, nameOf(from));
  if (to !== from && d.structure.layers.some((x) => x.path === to)) {
    throw new Error(`A layer named '${to}' already exists.`);
  }
  if (to === from && below === undefined) {
    return null;
  }
  const { layers } = d.structure;
  const block = layers.filter((x) => within(x.path, from));
  const rest = layers.filter((x) => !within(x.path, from));
  rest.splice(insertAt(rest, parent, below), 0, ...block);
  if (to === from && rest.every((x, i) => x === layers[i])) {
    return null;
  }
  return { layers: rest, parent, to, ...(below !== undefined && { below }) };
};

const moveLayer = (d: DraftState, l: Layer, m: LayerMove): void => {
  const from = l.path;
  d.structure.layers = m.layers;
  repath(d, from, m.to);
  d.ops.push({
    op: "layer.move",
    parent: m.parent,
    path: from,
    ...(m.below !== undefined && { below: m.below }),
  });
};

const renameLayer = (d: DraftState, l: Layer, rename: string): void => {
  if (!rename || rename.includes("/")) {
    throw new Error(
      `rename must be a plain layer name, got ${JSON.stringify(rename)}.`
    );
  }
  const from = l.path;
  const to = joinPath(parentOf(from), rename);
  if (d.structure.layers.some((x) => x.path === to)) {
    throw new Error(`A layer named '${to}' already exists.`);
  }
  repath(d, from, to);
  d.ops.push({ op: "layer.set", path: from, rename });
};

const placed = (o: LayerOptions): boolean =>
  o.parent !== undefined || o.below !== undefined;

/**
 * The existing layer s.layer(name, o) means. `name` is a path, so "arm" is a top-level layer even when
 * "body/arm" exists. A bare name with parent or below also matches that layer inside the target group, so a
 * program that runs again finds the layer it made the first time.
 */
const addressed = (
  d: DraftState,
  name: string,
  o: LayerOptions
): Layer | undefined => {
  const at = (path: string): Layer | undefined =>
    d.structure.layers.find((x) => x.path === path);
  const l = at(name);
  if (name.includes("/") || !placed(o)) {
    return l;
  }
  // The layer inside the target group wins over a top-level layer with the same name.
  const { parent } = targetParent(d, o, "");
  return (parent ? at(joinPath(parent, name)) : undefined) ?? l;
};

/** Which options need extension 0.4.0 (group layers, real moves) for this call. */
const structureFeature = (
  d: DraftState,
  name: string,
  o: LayerOptions
): string | null => {
  if (o.remove) {
    return null;
  }
  const l = addressed(d, name, o);
  if (!l) {
    return o.group || o.parent !== undefined ? "group layers" : null;
  }
  return placed(o) && planMove(d, l, o) ? "moving layers" : null;
};

/** "#rrggbbaa", or null for no colour (transparent black, Aseprite's "none"). */
const userColor = (c: string | null): string | null => {
  if (c === null) {
    return null;
  }
  const hex = `#${normHex(c)}`;
  return hex === CLEAR ? null : hex;
};

const setLayerProps = (d: DraftState, l: Layer, o: LayerOptions): void => {
  const color = o.color === undefined ? undefined : userColor(o.color);
  const props: LayerProps = {
    ...(o.visible !== undefined &&
      o.visible !== l.visible && { visible: o.visible }),
    ...(o.opacity !== undefined &&
      o.opacity !== l.opacity && { opacity: o.opacity }),
    ...(o.blend !== undefined && o.blend !== l.blend && { blend: o.blend }),
    ...(o.locked !== undefined &&
      o.locked !== l.locked && { locked: o.locked }),
    ...(color !== undefined && color !== l.color && { color: color ?? CLEAR }),
    ...(o.data !== undefined && o.data !== l.data && { data: o.data }),
  };
  if (Object.keys(props).length) {
    Object.assign(l, props, color === undefined ? {} : { color });
    d.ops.push({ op: "layer.set", path: l.path, ...props });
  }
  if (o.rename !== undefined && o.rename !== nameOf(l.path)) {
    renameLayer(d, l, o.rename);
  }
};

const checkLayerValues = (o: LayerOptions): void => {
  if (
    o.opacity !== undefined &&
    !(Number.isInteger(o.opacity) && o.opacity >= 0 && o.opacity <= 255)
  ) {
    throw new Error(`opacity must be a whole number 0-255, got ${o.opacity}.`);
  }
  if (o.blend !== undefined && !isBlendMode(o.blend)) {
    throw new Error(
      `Unknown blend mode ${JSON.stringify(o.blend)}; use one of ${BLEND_MODES.join(", ")}.`
    );
  }
  checkFlag("layer: locked", o.locked);
  if (o.color !== undefined && o.color !== null) {
    normHex(o.color);
  }
  if (o.data !== undefined && typeof o.data !== "string") {
    throw new TypeError(
      `layer: data must be a string, got ${JSON.stringify(o.data)}.`
    );
  }
};

const tileSide = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 256;

const checkTilemapOption = (
  found: Layer | undefined,
  o: LayerOptions
): void => {
  if (o.tilemap === undefined) {
    return;
  }
  const grid: unknown = o.tilemap?.grid;
  if (!Array.isArray(grid) || grid.length !== 2 || !grid.every(tileSide)) {
    throw new Error(
      `layer: tilemap is { grid: [w, h] } with tile sizes 1-256, got ${JSON.stringify(o.tilemap)}.`
    );
  }
  if (o.group) {
    throw new Error("layer: a layer cannot be both a group and a tilemap.");
  }
  const have = found?.tileset?.grid;
  if (
    found &&
    (!found.tilemap || (have && (have[0] !== grid[0] || have[1] !== grid[1])))
  ) {
    throw new Error(
      `'${found.path}' already exists ${found.tilemap ? `with ${have?.join("x")} tiles` : "and is not a tilemap layer"}; pick another name.`
    );
  }
};

const applyStageLayer = (
  d: DraftState,
  name: string,
  o: LayerOptions = {}
): void => {
  checkLayerValues(o);
  if (o.remove) {
    removeLayer(d, name, Boolean(o.recursive));
    return;
  }
  const found = addressed(d, name, o);
  checkTilemapOption(found, o);
  if (found && o.group && !found.group) {
    throw new Error(
      `'${found.path}' already exists and is not a group; pick another name.`
    );
  }
  if (o.opacity !== undefined && (found?.group ?? o.group)) {
    throw new Error(
      `'${found?.path ?? name}' is a group; Aseprite groups have no opacity. Set it on the layers inside.`
    );
  }
  const l = found ?? addLayer(d, name, o);
  const move = found && placed(o) ? planMove(d, found, o) : null;
  if (move) {
    moveLayer(d, l, move);
  }
  setLayerProps(d, l, o);
};

const tagNames = (d: DraftState): string =>
  d.structure.tags.map((t) => t.name).join(", ") || "none";

const checkTagOptions = (o: TagOptions): void => {
  if (o.direction !== undefined && !TAG_DIRECTIONS.has(o.direction)) {
    throw new Error(
      "Tag direction must be forward, reverse, pingpong or pingpong_reverse."
    );
  }
  if (o.color !== undefined) {
    normHex(o.color);
  }
  if (
    o.repeats !== undefined &&
    !(Number.isInteger(o.repeats) && o.repeats >= 0 && o.repeats <= 65_535)
  ) {
    throw new Error(
      `tag: repeats must be a whole number 0-65535 (0 plays forever), got ${o.repeats}.`
    );
  }
  if (
    o.rename !== undefined &&
    (typeof o.rename !== "string" || o.rename === "")
  ) {
    throw new Error(
      `tag: rename must be a tag name, got ${JSON.stringify(o.rename)}.`
    );
  }
  checkFlag("tag: remove", o.remove);
};

/** The tag's frames, checked; a new tag must name them. */
const tagRange = (
  d: DraftState,
  name: string,
  from: number | undefined,
  to: number | undefined
): [number, number] => {
  if (from === undefined || to === undefined) {
    throw new Error(
      `tag: no tag '${name}' yet, so pass its frames: s.tag(${JSON.stringify(name)}, from, to). Tags: ${tagNames(d)}.`
    );
  }
  checkFrame(d, from);
  checkFrame(d, to);
  if (from > to) {
    throw new Error(`Tag '${name}': from (${from}) is after to (${to}).`);
  }
  return [from, to];
};

const nextTag = (
  old: Tag | undefined,
  name: string,
  from: number,
  to: number,
  o: TagOptions
): Tag => {
  const color = o.color === undefined ? old?.color : `#${normHex(o.color)}`;
  const repeats = o.repeats ?? old?.repeats ?? 0;
  return {
    direction: o.direction ?? old?.direction ?? "forward",
    from,
    name,
    to,
    ...(color !== undefined && { color }),
    ...(repeats > 0 && { repeats }),
  };
};

const sameTag = (a: Tag, b: Tag): boolean =>
  a.name === b.name &&
  a.from === b.from &&
  a.to === b.to &&
  a.direction === b.direction &&
  a.color === b.color &&
  (a.repeats ?? 0) === (b.repeats ?? 0);

/** Options left out keep the tag's current value; a new tag plays forward, forever. */
const applyStageTag = (
  d: DraftState,
  name: string,
  from: number | undefined,
  to: number | undefined,
  o: TagOptions = {}
): void => {
  checkTagOptions(o);
  const { tags } = d.structure;
  const i = tags.findIndex((t) => t.name === name);
  const old = tags[i];
  if (o.remove) {
    if (!old) {
      throw new Error(`tag: no tag '${name}' to remove. Tags: ${tagNames(d)}.`);
    }
    tags.splice(i, 1);
    d.ops.push({ name, op: "tag.remove" });
    return;
  }
  const [start, end] = tagRange(d, name, from ?? old?.from, to ?? old?.to);
  const rename = o.rename !== undefined && o.rename !== name ? o.rename : null;
  if (rename !== null && tags.some((t) => t.name === rename)) {
    throw new Error(`tag: a tag named '${rename}' already exists.`);
  }
  const tag = nextTag(old, rename ?? name, start, end, o);
  if (old && sameTag(old, tag)) {
    return;
  }
  if (i === -1) {
    tags.push(tag);
  } else {
    tags[i] = tag;
  }
  d.ops.push({
    op: "tag.set",
    ...tag,
    name,
    ...(o.repeats !== undefined && { repeats: o.repeats }),
    ...(rename !== null && { rename }),
  });
};

const applyResize = (
  d: DraftState,
  r: Resize
): [layer: string, frame: number, pixels: number][] => {
  const { width: w, height: h, colorMode, transparentIndex } = d.sprite;
  const nextSize: [number, number] = [r.width, r.height];
  const rawFill = colorMode === "indexed" ? transparentIndex : 0;
  const clipped: [string, number, number][] = [];
  const seen = new Set<CelBuf>();
  for (const [key, buf] of d.cels) {
    if (seen.has(buf)) {
      continue;
    }
    seen.add(buf);
    for (const m of [buf.tiles?.base, buf.tiles?.cur]) {
      if (m) {
        m.x += r.x;
        m.y += r.y;
      }
    }
    if (buf.tiles) {
      buf.tiles.version += 1;
    }
    const before = opaque(buf.cur ?? buf.base);
    // Pixels past the old canvas edge come into view; under a drawn cel the commit's conflict merge brings them.
    const past = buf.cur ? undefined : buf.over;
    delete buf.over;
    const [x, y, pw, ph] = past?.rect ?? [0, 0, w, h];
    const move = (bytes: Uint8Array | null, fill?: number) =>
      bytes && moveCanvas(bytes, [pw, ph], nextSize, [x + r.x, y + r.y], fill);
    buf.base = move(past?.rgba ?? buf.base);
    buf.raw = move(past?.raw ?? buf.raw, rawFill);
    buf.cur = move(buf.cur);
    const lost = before - opaque(buf.cur ?? buf.base);
    if (lost > 0) {
      const { layer, frame } = parseKey(key);
      clipped.push([layer, frame, lost]);
    }
  }
  const sel = d.sprite.selection;
  d.sprite.selection = sel && [sel[0] + r.x, sel[1] + r.y, sel[2], sel[3]];
  // The commit's canvas.resize moves Aseprite's slices too, so the base moves with them.
  moveSlices(d.baseSlices, r.x, r.y);
  moveSlices(d.structure.slices, r.x, r.y);
  d.sprite.width = r.width;
  d.sprite.height = r.height;
  d.ops.push({ op: "canvas.resize", ...r });
  return clipped;
};

const celWrites = (d: DraftState): { writes: CelWrite[]; pixels: number } => {
  const frames = d.structure.durations.length;
  const layerPaths = new Set(d.structure.layers.map((l) => l.path));
  const writes: CelWrite[] = [];
  const seen = new Set<CelBuf>();
  let pixels = 0;
  for (const [key, buf] of d.cels) {
    const { layer, frame } = parseKey(key);
    if (frame >= frames || !layerPaths.has(layer) || seen.has(buf)) {
      continue;
    }
    seen.add(buf);
    const { cur } = buf;
    const n = cur ? diffCount(buf.base, cur) : 0;
    if (!cur || n === 0) {
      continue;
    }
    pixels += n;
    writes.push({
      base: buf.base,
      baseRaw: buf.raw,
      buf,
      frame,
      key,
      layer,
      next: isEmpty(cur) ? null : new Uint8Array(cur),
    });
  }
  return { pixels, writes };
};

const missingColors = (
  d: DraftState,
  writes: CelWrite[],
  tiles: TileWrites
): Set<string> => {
  const missing = new Set<string>();
  const { palette, transparentIndex } = d.sprite;
  const images = [
    ...writes.map((w) => w.next),
    ...tiles.tilesets.flatMap((t) => t.tiles.map((i) => t.ts.tiles[i])),
  ];
  for (const rgba of images) {
    if (!rgba) {
      continue;
    }
    for (const c of fromRgba(rgba, "indexed", palette, transparentIndex)
      .missing) {
      missing.add(c);
    }
  }
  return missing;
};

/** Tilesets with added or changed tiles, and tilemap cels the program changed, by final layer path. */
const tileWrites = (d: DraftState): TileWrites => {
  const frames = d.structure.durations.length;
  const out: TileWrites = { maps: [], tilesets: [] };
  const seen = new Set<T.Tileset>();
  const byPath = new Map(d.structure.layers.map((l) => [l.path, l]));
  for (const l of d.structure.layers) {
    const ts = l.tileset;
    if (!ts || seen.has(ts)) {
      continue;
    }
    seen.add(ts);
    const tiles = T.changedTiles(ts);
    if (tiles.length) {
      out.tilesets.push({ layer: l.path, tiles, ts });
    }
  }
  for (const [key, buf] of d.cels) {
    const { layer, frame } = parseKey(key);
    const cel = buf.tiles;
    const ts = byPath.get(layer)?.tileset;
    if (
      !cel?.cur ||
      frame >= frames ||
      !ts ||
      T.sameMap(ts, cel.base, cel.cur)
    ) {
      continue;
    }
    out.maps.push({
      cel,
      frame,
      layer,
      next: T.hasTiles(cel) ? cel.cur : null,
    });
  }
  return out;
};

/** Pixels the cel will hold at commit, or null when it has none (Aseprite then has no cel to hold properties). */
const celPixels = (d: DraftState, key: CelKey): Uint8Array | null => {
  const buf = d.cels.get(key);
  if (buf?.tiles) {
    return T.hasTiles(buf.tiles)
      ? readableOf(d, parseKey(key).layer, parseKey(key).frame)
      : null;
  }
  const px = buf?.cur ?? buf?.base;
  return px && !isEmpty(px) ? px : null;
};

/** The cel property changes, by final layer name, for cels that will exist after the writes. */
const propChanges = (d: DraftState): WireProps[] => {
  const frames = d.structure.durations.length;
  const layerPaths = new Set(d.structure.layers.map((l) => l.path));
  const out: WireProps[] = [];
  for (const [key, { base, cur }] of d.props) {
    const { layer, frame } = parseKey(key);
    if (
      sameProps(base, cur) ||
      frame >= frames ||
      !layerPaths.has(layer) ||
      !celPixels(d, key)
    ) {
      continue;
    }
    out.push({
      frame,
      layer,
      ...(cur.opacity !== base.opacity && { opacity: cur.opacity }),
      ...(cur.z !== base.z && { z: cur.z }),
      ...(cur.color !== base.color && { color: cur.color ?? CLEAR }),
      ...(cur.data !== base.data && { data: cur.data }),
    });
  }
  return out;
};

const buildPlan = (d: DraftState): Plan => {
  // Slices are sprite-level and diffed, not staged as ops: Aseprite gets one slices.set after every other op,
  // so its coordinates are the ones after any canvas.resize in the list.
  const sliceOp = slicesOp(d.baseSlices, d.structure.slices);
  const ops: Op[] = [...d.ops, ...(sliceOp ? [sliceOp] : [])];
  const { writes, pixels } = celWrites(d);
  const tiles = tileWrites(d);
  let { palette } = d.sprite;
  const missing =
    d.sprite.colorMode === "indexed"
      ? missingColors(d, writes, tiles)
      : new Set<string>();
  if (missing.size) {
    if (palette.length + missing.size > 256) {
      throw new Error(
        `The indexed palette would need ${palette.length + missing.size} colours (max 256). Use fewer colours or convert the sprite to RGB.`
      );
    }
    ops.unshift({ colors: [...missing], op: "palette.append" });
    palette = [...palette, ...missing];
  }
  return {
    ops,
    palette,
    pixels,
    props: propChanges(d),
    staged: d.ops.length,
    tiles,
    writes,
  };
};

const hasWork = (p: Plan): boolean =>
  p.ops.length > 0 ||
  p.writes.length > 0 ||
  p.props.length > 0 ||
  p.tiles.maps.length > 0 ||
  p.tiles.tilesets.length > 0;

const pendingOf = (
  d: DraftState
): { cels: number; changes: number; dirty: boolean } => {
  const changes = d.ops.length;
  try {
    const p = buildPlan(d);
    return {
      cels: p.writes.length + p.tiles.maps.length,
      changes: changes + p.props.length + p.tiles.tilesets.length,
      dirty: hasWork(p),
    };
  } catch {
    return { cels: 0, changes, dirty: true };
  }
};

/** 3-way merge for one cel: ours where ours != base, theirs elsewhere; where both changed differently the artist wins. */
const merge3 = (
  base: Uint8Array | null,
  ours: Uint8Array | null,
  theirs: Uint8Array | null
): { merged: Uint8Array; lost: number } => {
  const len = (base ?? ours ?? theirs)?.length ?? 0;
  const merged = new Uint8Array(len);
  let lost = 0;
  for (let i = 0; i < len; i += 4) {
    const b = base ? visibleKey(base, i) : 0;
    const o = ours ? visibleKey(ours, i) : 0;
    const t = theirs ? visibleKey(theirs, i) : 0;
    const oursChanged = o !== b;
    const theirsChanged = t !== b;
    if (oursChanged && theirsChanged && o !== t) {
      lost += 1;
    }
    const src = oursChanged && !theirsChanged ? ours : theirs;
    if (src) {
      merged[i] = src[i];
      merged[i + 1] = src[i + 1];
      merged[i + 2] = src[i + 2];
      merged[i + 3] = src[i + 3];
    }
  }
  return { lost, merged };
};

/** After a commit Aseprite holds the program's tiles; `raw` is each written tile's sprite-mode bytes. */
const rebaseTiles = (
  tiles: TileWrites,
  raw: ReadonlyMap<Uint8Array, Uint8Array>
): void => {
  for (const { ts, tiles: changed } of tiles.tilesets) {
    for (const i of changed) {
      const rgba = new Uint8Array(ts.tiles[i]);
      ts.base[i] = { raw: raw.get(ts.tiles[i]) ?? null, rgba };
    }
  }
  for (const { cel, next } of tiles.maps) {
    cel.base = next && { ...next, cells: new Uint32Array(next.cells) };
  }
};

const rebaseDraft = (
  d: DraftState,
  applied: Plan,
  nextRaw: ReadonlyMap<CelBuf, Uint8Array | null>,
  nextTiles: ReadonlyMap<Uint8Array, Uint8Array>,
  held: DraftState,
  /** What Aseprite got: `d` itself, or the sprite as it was then with the draft's edits on it. */
  sent: DraftState
): void => {
  /** What the program staged while the commit was under way may have resized the draft. */
  const later = (bytes: Uint8Array | null, fill = 0): Uint8Array | null => {
    let out = bytes;
    let size: [number, number] = [held.sprite.width, held.sprite.height];
    for (const op of d.ops.slice(applied.staged)) {
      if (out && op.op === "canvas.resize") {
        const next: [number, number] = [op.width, op.height];
        out = moveCanvas(out, size, next, [op.x, op.y], fill);
        size = next;
      }
    }
    return out;
  };
  const fill = d.sprite.colorMode === "indexed" ? d.sprite.transparentIndex : 0;
  for (const { buf, key, next } of applied.writes) {
    const shown = sent.cels.get(key);
    const mine = later(next);
    buf.base = sent === d ? mine : later(shown?.cur ?? shown?.base ?? null);
    buf.raw = later(nextRaw.get(buf) ?? null, fill);
    delete buf.over;
    buf.cur =
      buf.cur && diffCount(buf.cur, mine) > 0
        ? merge3(mine, buf.cur, buf.base).merged
        : null;
  }
  d.held = held;
  rebaseTiles(applied.tiles, nextTiles);
  d.ops.splice(0, applied.staged);
  // Aseprite now holds every cel's properties; a cel left with no pixels has none.
  for (const [key, p] of d.props) {
    if (celPixels(d, key) && !sameProps(p.cur, DEFAULT_PROPS)) {
      p.base = { ...p.cur };
    } else {
      d.props.delete(key);
    }
  }
  rebaseSlices(d.structure.slices);
  d.baseSlices = structuredClone(d.structure.slices);
  d.sprite.palette = [...applied.palette];
};

/** Snaps the draft's cels (one layer or group, or all) to the nearest colour in `colors`; linked cels count once. */
const applyQuantize = (
  d: DraftState,
  colors: readonly string[],
  { layer, dry = false }: QuantizeOptions = {}
): QuantizeResult => {
  if (!Array.isArray(colors) || colors.length === 0) {
    throw new Error(
      "quantize: pass a list of colours, or a palette from palette(name)."
    );
  }
  // A gray sprite can only hold grays, so snap to (and report) each colour as Aseprite would store it.
  const target =
    d.sprite.colorMode === "gray"
      ? colors.map((c) => {
          const [r, g, b, a] = parseHex(c);
          const v = luma(r, g, b);
          return formatHex([v, v, v, a]);
        })
      : colors;
  const snap = R.snapTo(target);
  if (layer !== undefined) {
    layerOf(d, layer);
  }
  const paths = d.structure.layers
    .filter((l) => !l.group && (layer === undefined || within(l.path, layer)))
    .map((l) => l.path);
  const { width, height } = d.sprite;
  const off: R.OffPalette = new Map();
  const seen = new Set<CelBuf>();
  let pixels = 0;
  let cels = 0;
  for (const path of paths) {
    for (let f = 0; f < d.structure.durations.length; f += 1) {
      const buf = d.cels.get(celKey(path, f));
      const src = buf?.cur ?? buf?.base;
      if (!buf || !src || seen.has(buf)) {
        continue;
      }
      seen.add(buf);
      const n = R.quantize({ data: src, height, width }, snap, off, false);
      if (n === 0) {
        continue;
      }
      pixels += n;
      cels += 1;
      if (!dry) {
        const data = writableOf(d, path, f);
        R.quantize({ data, height, width }, snap, new Map());
      }
    }
  }
  return {
    cels,
    off: [...off]
      .toSorted((a, b) => b[1].pixels - a[1].pixels)
      .slice(0, OFF_LIST)
      .map(([key, v]) => ({
        color: R.hexOfKey(key),
        pixels: v.pixels,
        to: R.hexOfKey(v.to),
      })),
    offColors: off.size,
    pixels,
  };
};

/** Highest palette index any cel of an indexed draft uses, the transparent index aside; -1 when none. */
const highestIndex = (d: DraftState): number => {
  const ti = d.sprite.transparentIndex;
  let top = -1;
  for (const buf of new Set(d.cels.values())) {
    for (const idx of buf.raw ?? []) {
      if (idx > top && idx !== ti) {
        top = idx;
      }
    }
  }
  return top;
};

/** A tab title: a file name without a folder. */
const checkSpriteName = (what: string, name: unknown): void => {
  if (
    name !== undefined &&
    (typeof name !== "string" || name === "" || /[/\\]/u.test(name))
  ) {
    throw new Error(
      `${what}: name must be a file name without a folder, such as "hero", got ${JSON.stringify(name)}.`
    );
  }
};

const checkPaletteChange = (change: PaletteChange): void => {
  if ("from" in change) {
    if (change.from !== "art") {
      throw new Error('setPalette: from must be "art".');
    }
    const { max = MAX_PALETTE } = change;
    if (!Number.isInteger(max) || max < 1 || max > MAX_PALETTE) {
      throw new Error(
        `setPalette: max must be a whole number 1-${MAX_PALETTE}, got ${max}.`
      );
    }
    return;
  }
  const { colors } = change;
  if (
    !Array.isArray(colors) ||
    colors.length === 0 ||
    colors.length > MAX_PALETTE
  ) {
    throw new Error(
      `setPalette: pass 1-${MAX_PALETTE} colours, e.g. s.palette() with entries changed, or { from: "art", max: 16 }.`
    );
  }
};

/**
 * The pixel layers that show, bottom to top. Aseprite blends each layer in a group straight onto everything
 * below it, as if the group were not there: a group has no opacity or blend mode of its own. A hidden group
 * hides every layer inside it.
 */
const visibleLayers = (d: DraftState, only?: readonly string[]): Layer[] => {
  const byPath = new Map(d.structure.layers.map((l) => [l.path, l]));
  const shown = (path: string): boolean => {
    for (let p = path; p; p = parentOf(p)) {
      if (only?.includes(p)) {
        return true;
      }
      if (!byPath.get(p)?.visible) {
        return false;
      }
    }
    return only === undefined;
  };
  return d.structure.layers.filter((l) => !l.group && shown(l.path));
};

/**
 * Each layer's place in Aseprite's render order: a walk from the bottom where a group comes before its
 * children. Hidden layers and layers without a cel keep their place, so z-indexes count them.
 */
const renderOrder = (d: DraftState): Map<string, number> => {
  const out = new Map<string, number>();
  const walk = (parent: string): void => {
    for (const l of d.structure.layers) {
      if (parentOf(l.path) === parent) {
        out.set(l.path, out.size);
        if (l.group) {
          walk(l.path);
        }
      }
    }
  };
  walk("");
  return out;
};

/** Reference layers stay out, as in Aseprite's export; cel opacity and z-index apply. */
const flattenDraft = (
  d: DraftState,
  frame: number,
  only?: readonly string[]
): R.Canvas => {
  const order = renderOrder(d);
  return composite(
    visibleLayers(d, only)
      .filter((l) => !l.reference)
      .map((l) => {
        const p = propsOf(d, celKey(l.path, frame));
        return {
          blend: l.blend,
          celOpacity: p.opacity,
          data: readableOf(d, l.path, frame),
          opacity: l.opacity,
          order: order.get(l.path),
          z: p.z,
        };
      }),
    d.sprite.width,
    d.sprite.height
  );
};

const kindOf = (l: Layer): LayerKind => {
  if (l.group) {
    return "group";
  }
  if (l.tilemap) {
    return "tilemap";
  }
  return l.reference ? "reference" : "image";
};

/** The cels of a layer that have properties, in frame order, for Aseprite's sheet JSON. */
const celsOf = (d: DraftState, path: string): SheetCel[] => {
  const out: SheetCel[] = [];
  for (let frame = 0; frame < d.structure.durations.length; frame += 1) {
    const key = celKey(path, frame);
    const p = propsOf(d, key);
    if (!sameProps(p, DEFAULT_PROPS) && celPixels(d, key)) {
      out.push({ frame, ...p });
    }
  }
  return out;
};

const layerInfoOf = (d: DraftState): LayerInfo[] =>
  d.structure.layers.map((l) => ({
    background: l.background,
    blend: l.blend,
    cels: l.group ? [] : celsOf(d, l.path),
    color: l.color,
    data: l.data,
    group: l.group,
    kind: kindOf(l),
    locked: l.locked,
    opacity: l.opacity,
    path: l.path,
    visible: l.visible,
  }));

const checkCelOptions = (o: CelOptions): void => {
  if (
    o.opacity !== undefined &&
    !(Number.isInteger(o.opacity) && o.opacity >= 0 && o.opacity <= 255)
  ) {
    throw new Error(
      `cel: opacity must be a whole number 0-255, got ${o.opacity}.`
    );
  }
  // The .aseprite file stores the z-index as a 16-bit signed number.
  if (
    o.z !== undefined &&
    !(Number.isInteger(o.z) && o.z >= -32_768 && o.z <= 32_767)
  ) {
    throw new Error(
      `cel: z must be a whole number -32768 to 32767, got ${o.z}.`
    );
  }
  if (o.color !== undefined && o.color !== null) {
    normHex(o.color);
  }
  if (o.data !== undefined && typeof o.data !== "string") {
    throw new TypeError(
      `cel: data must be a string, got ${JSON.stringify(o.data)}.`
    );
  }
};

/**
 * Sets a cel's properties. Linked cels share opacity and user data in Aseprite, so those go to every frame
 * linked to this one; z-index is each frame's own.
 */
const applyCelProps = (
  d: DraftState,
  layer: string,
  frame: number,
  o: CelOptions
): CelProps => {
  checkCelOptions(o);
  const { path } = pixelLayerOf(d, layer);
  checkFrame(d, frame);
  const key = celKey(path, frame);
  if (Object.keys(o).length === 0) {
    return { ...propsOf(d, key) };
  }
  if (!celPixels(d, key)) {
    throw new Error(
      `cel '${path}'@${frame} has no pixels, so Aseprite has no cel to hold properties. Draw on it first.`
    );
  }
  const shared: Partial<CelProps> = {
    ...(o.opacity !== undefined && { opacity: o.opacity }),
    ...(o.color !== undefined && { color: userColor(o.color) }),
    ...(o.data !== undefined && { data: o.data }),
  };
  const buf = d.cels.get(key);
  for (const [k, b] of d.cels) {
    if (k !== key && (b !== buf || !buf)) {
      continue;
    }
    const entry = d.props.get(k) ?? {
      base: DEFAULT_PROPS,
      cur: { ...DEFAULT_PROPS },
    };
    entry.cur = {
      ...entry.cur,
      ...shared,
      ...(k === key && o.z !== undefined && { z: o.z }),
    };
    d.props.set(k, entry);
  }
  return { ...propsOf(d, key) };
};

const readerOf = (d: DraftState): SpriteReader => ({
  colorMode: d.sprite.colorMode,
  flatten: (frame, only) => flattenDraft(d, frame, only),
  frames: () => d.structure.durations.length,
  height: d.sprite.height,
  layers: ({ groups = true } = {}) =>
    d.structure.layers.filter((l) => groups || !l.group).map((l) => l.path),
  name: d.sprite.name,
  readable: (layer, frame) => readableOf(d, layer, frame),
  width: d.sprite.width,
});

/** The cels whose pixels differ between two snapshots of one sprite. */
const celChanges = (
  before: DraftState,
  after: DraftState
): Pick<UndoResult, "cels" | "size"> => {
  const { width: w, height: h } = after.sprite;
  if (w !== before.sprite.width || h !== before.sprite.height) {
    return { cels: [], size: [w, h] };
  }
  const a = baseMap(before);
  const b = baseMap(after);
  const cels: UndoResult["cels"] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const rect = diffRect(a.get(key) ?? null, b.get(key) ?? null, w, h);
    if (rect) {
      const { layer, frame } = parseKey(key);
      cels.push({
        frame,
        layer,
        pixels: diffCount(a.get(key) ?? null, b.get(key) ?? null),
        rect,
      });
    }
  }
  return {
    cels: cels.toSorted(
      (x, y) => x.layer.localeCompare(y.layer) || x.frame - y.frame
    ),
  };
};

const isHistoryStep = (v: unknown): boolean =>
  isRecord(v) && typeof v.agent === "boolean";

const historySteps = (v: unknown): HistoryStep[] => {
  if (!Array.isArray(v) || !v.every(isHistoryStep)) {
    throw new Error("Aseprite sent a malformed undo history.");
  }
  return v.map((x: Record<string, unknown>) => ({
    agent: x.agent === true,
    label: typeof x.label === "string" ? x.label : null,
    ...(typeof x.time === "string" && { time: x.time }),
  }));
};

/** Tile writes as they travel on the wire; `raw` collects each written tile's sprite-mode bytes. */
const wireTiles = (
  tiles: TileWrites,
  add: (bytes: Uint8Array) => number,
  encode: (rgba: Uint8Array) => Uint8Array,
  raw: Map<Uint8Array, Uint8Array>
) => {
  const wireMap = (m: T.TileMap | null) =>
    m && {
      blob: add(T.cellBytes(m.cells)),
      cols: m.cols,
      rows: m.rows,
      x: m.x,
      y: m.y,
    };
  return {
    maps: tiles.maps.map((m) => ({
      base: wireMap(m.cel.base),
      frame: m.frame,
      layer: m.layer,
      next: wireMap(m.next),
    })),
    tilesets: tiles.tilesets.map((t) => ({
      layer: t.layer,
      tiles: t.tiles.map((index) => {
        const bytes = encode(t.ts.tiles[index]);
        raw.set(t.ts.tiles[index], bytes);
        const base = t.ts.base[index];
        return {
          base: base ? add(base.raw ?? encode(base.rgba)) : null,
          index,
          next: add(bytes),
        };
      }),
    })),
  };
};

/** A commit as it travels on the wire, with the sprite-mode bytes of the cels and tiles it writes. */
const wireCommit = (d: DraftState, p: Plan, label: string) => {
  const { colorMode: mode, transparentIndex: ti } = d.sprite;
  const blobs: Uint8Array[] = [];
  const add = (bytes: Uint8Array): number => {
    blobs.push(bytes);
    return blobs.length - 1;
  };
  const encode = (rgba: Uint8Array): Uint8Array =>
    fromRgba(rgba, mode, p.palette, ti).bytes;
  const nextRaw = new Map<CelBuf, Uint8Array | null>();
  const writes = p.writes.map((w) => {
    const encodedNext = w.next ? encode(w.next) : null;
    nextRaw.set(w.buf, encodedNext);
    return {
      base: w.base ? add(w.baseRaw ?? encode(w.base)) : null,
      frame: w.frame,
      layer: w.layer,
      next: encodedNext ? add(encodedNext) : null,
    };
  });
  const tileRaw = new Map<Uint8Array, Uint8Array>();
  const tiles = wireTiles(p.tiles, add, encode, tileRaw);
  const args = {
    change: numberOf(d),
    label,
    ops: p.ops,
    sprite: d.sprite.id,
    writes,
    ...(p.props.length && { props: p.props }),
    ...((tiles.maps.length || tiles.tilesets.length) && { tiles }),
  };
  return { args, blobs, nextRaw, tileRaw };
};

const infoOf = (
  { sprite }: DraftState,
  label: string,
  o: Partial<CommitInfo> = {}
): CommitInfo => ({
  cels: 0,
  label,
  lost: 0,
  merged: 0,
  name: sprite.name,
  pixels: 0,
  sprite: sprite.id,
  ...o,
});

/** The change number of a program that does not know everything in the sprite: it matches none. */
const BEHIND = -1;

/** The change number of the state the program knows; undefined before extension 0.7.0. */
const numberOf = (d: DraftState): number | undefined => d.held?.sprite.change;

/**
 * Whether to read the sprite before the first try: the program is behind, or an older extension has no number and
 * the edits could undo someone's work.
 */
const needsLook = (d: DraftState): boolean =>
  numberOf(d) === BEHIND ||
  (numberOf(d) === undefined &&
    (d.sprite.colorMode === "indexed" ||
      d.ops.some((op) =>
        [
          "canvas.resize",
          "layer.remove",
          "frames.remove",
          "frames.set",
        ].includes(op.op)
      )));

const plural = (n: number, what: string): string =>
  `${n} ${what}${n === 1 ? "" : "s"}`;

/** The cel's layer as Aseprite names it. */
const pathOf = (key: CelKey): string => {
  const [path] = parseKey(key).layer.split(SHADOW);
  return path;
};

const where = (key: CelKey): string =>
  `'${pathOf(key)}' frame ${parseKey(key).frame}`;

/** A cel's pixels: a tilemap's tiles drawn out, and what lies past the canvas edge. */
const pictureOf = (d: DraftState, key: CelKey | undefined): Picture => {
  const { width, height } = d.sprite;
  const buf = key && d.cels.get(key);
  const rect: R.Rect = [0, 0, width, height];
  if (!buf?.tiles) {
    return (
      buf?.over ?? { raw: buf?.raw ?? null, rect, rgba: buf?.base ?? null }
    );
  }
  const path = pathOf(key as CelKey);
  const ts = d.structure.layers.find((l) => l.path === path)?.tileset;
  const rgba = ts ? T.expand(ts, buf.tiles, width, height) : null;
  return { raw: null, rect, rgba };
};

/** How many pixels of `now` differ from `was` and pass `hit`; i is the pixel's place in `now`. */
const countNew = (
  was: Picture,
  now: Picture,
  hit: (x: number, y: number, i: number) => boolean
): number => {
  const [x0, y0, w] = now.rect;
  const [wx, wy, ww, wh] = was.rect;
  let n = 0;
  for (let i = 0; i < (now.rgba?.length ?? 0); i += 4) {
    const x = x0 + ((i / 4) % w);
    const y = y0 + Math.floor(i / 4 / w);
    const inside = x >= wx && y >= wy && x < wx + ww && y < wy + wh;
    const old =
      inside && was.rgba
        ? visibleKey(was.rgba, ((y - wy) * ww + x - wx) * 4)
        : 0;
    if (old !== visibleKey(now.rgba as Uint8Array, i) && hit(x, y, i)) {
      n += 1;
    }
  }
  return n;
};

/** Pixels painted in `now` since `was` that lie outside `keep`. */
const countCut = (
  was: Picture,
  now: Picture,
  [kx, ky, kw, kh]: R.Rect = [0, 0, 0, 0]
): number =>
  countNew(
    was,
    now,
    (x, y, i) =>
      (x < kx || y < ky || x >= kx + kw || y >= ky + kh) &&
      visibleKey(now.rgba as Uint8Array, i) !== 0
  );

/** What `was` held for a cel of `now`: the cel with its key, or the same picture on a layer renamed since. */
const heldPicture = (
  was: DraftState,
  now: DraftState,
  key: CelKey
): Picture => {
  const has = (d: DraftState, k: CelKey): boolean =>
    d.structure.layers.some((l) => l.path === parseKey(k).layer);
  const pic = pictureOf(now, key);
  const { frame } = parseKey(key);
  const renamed =
    was.cels.has(key) || has(was, key)
      ? key
      : [...was.cels.keys()].find(
          (k) =>
            parseKey(k).frame === frame &&
            !has(now, k) &&
            countCut(pictureOf(was, k), pic) === 0
        );
  return pictureOf(was, renamed);
};

/** Stops when a cel about to be deleted holds work `was` did not have. */
const checkCel = (was: DraftState, now: DraftState, key: CelKey): void => {
  const n = countCut(heldPicture(was, now, key), pictureOf(now, key));
  if (n) {
    throw new Error(`${plural(n, "new pixel")} on ${where(key)}`);
  }
  if (!sameProps(propsOf(was, key), propsOf(now, key))) {
    throw new Error(`the opacity, z or user data of the cel ${where(key)}`);
  }
};

const sameTiles = (a?: T.Tileset, b?: T.Tileset): boolean =>
  (b?.base ?? []).every(
    ({ rgba }, i) => diffCount(a?.base[i]?.rgba ?? null, rgba) === 0
  );

const checkLayers = (was: DraftState, now: DraftState, path: string): void => {
  for (const l of now.structure.layers.filter((x) => within(x.path, path))) {
    const same = was.structure.layers.some(
      (o) =>
        o.path === l.path &&
        o.opacity === l.opacity &&
        o.blend === l.blend &&
        o.color === l.color &&
        o.data === l.data &&
        sameTiles(o.tileset, l.tileset)
    );
    if (!same) {
      throw new Error(`layer '${l.path}' is new or changed`);
    }
  }
  for (const key of now.cels.keys()) {
    if (within(parseKey(key).layer, path)) {
      checkCel(was, now, key);
    }
  }
};

const checkFrames = (
  was: DraftState,
  now: DraftState,
  at: number,
  count: number
): void => {
  const [a, b] = [was.structure.durations, now.structure.durations];
  for (let f = at; f < at + count; f += 1) {
    if (a[f] !== b[f]) {
      throw new Error(`frame ${f} is new, gone or has a new duration`);
    }
  }
  for (const key of new Set([...was.cels.keys(), ...now.cels.keys()])) {
    const { frame } = parseKey(key);
    if (frame < at || frame >= at + count) {
      continue;
    }
    checkCel(was, now, key);
    // With frames added or removed elsewhere, this may be another frame than the one the program means.
    if (
      a.length !== b.length &&
      countCut(pictureOf(now, key), pictureOf(was, key))
    ) {
      throw new Error(`frame ${frame} is not the one the program read`);
    }
  }
  const copy = now.structure.tags.map((t) => ({ ...t }));
  const kept = new Set(removeTagFrames(copy, at, count).map((t) => t.name));
  for (const t of now.structure.tags) {
    if (!kept.has(t.name)) {
      checkTag(was, now, t.name);
    }
  }
};

const checkTag = (was: DraftState, now: DraftState, name: string): void => {
  const [a, b] = [was, now].map((d) =>
    d.structure.tags.find((t) => t.name === name)
  );
  // A tag this program made has no colour in the draft until Aseprite gives it one.
  if ((a || b) && !(a && b && sameTag({ color: b.color, ...a }, b))) {
    throw new Error(`tag '${name}'`);
  }
};

const checkMove = (was: DraftState, now: DraftState, path: string): void => {
  layerAt(now, path);
  const paths = (d: DraftState): string[] =>
    d.structure.layers.map((l) => l.path);
  /** The layers under this one that both states have. */
  const under = (d: DraftState, other: DraftState): string =>
    paths(d)
      .slice(0, paths(d).indexOf(path))
      .filter((x) => paths(other).includes(x))
      .toSorted()
      .join("\n");
  if (under(was, now) !== under(now, was)) {
    throw new Error(`the place of layer '${path}' in the stack`);
  }
};

const checkLayerSet = (
  was: DraftState,
  now: DraftState,
  { path, ...set }: LayerProps & { path: string }
): void => {
  const a = layerAt(was, path);
  const b = layerAt(now, path);
  for (const k of ["opacity", "blend", "color", "data"] as const) {
    const want = k === "color" ? userColor(set.color ?? null) : set[k];
    if (set[k] !== undefined && a[k] !== b[k] && b[k] !== want) {
      throw new Error(`the ${k} of layer '${path}'`);
    }
  }
};

/** frames.set lists every frame: keep what changed since, and the frames added at the end. */
const fitFrames = (
  was: DraftState,
  now: DraftState,
  want: readonly number[]
): number[] => {
  const a = was.structure.durations;
  const b = now.structure.durations;
  let count = b.length;
  if (want.length < a.length) {
    count = Math.min(want.length, b.length);
    checkFrames(was, now, count, b.length - count);
  } else if (want.length > a.length) {
    count = want.length;
    if (b.length !== a.length) {
      throw new Error(`the sprite has ${plural(b.length, "frame")} now`);
    }
  }
  return Array.from({ length: count }, (_, f) => {
    if (want[f] === undefined || (want[f] === a[f] && b[f] !== undefined)) {
      return b[f];
    }
    if (b[f] !== a[f] && b[f] !== want[f]) {
      throw new Error(`the duration of frame ${f}`);
    }
    return want[f];
  });
};

const checkCrop = (was: DraftState, now: DraftState, r: Resize): void => {
  const { width, height } = now.sprite;
  if (width !== was.sprite.width || height !== was.sprite.height) {
    throw new Error(`the canvas is ${width}x${height} now`);
  }
  for (const [key, { tiles }] of now.cels) {
    // Aseprite keeps a tilemap's cells outside the canvas.
    const n = tiles
      ? 0
      : countCut(heldPicture(was, now, key), pictureOf(now, key), [
          -r.x,
          -r.y,
          r.width,
          r.height,
        ]);
    if (n) {
      throw new Error(
        `${plural(n, "new pixel")} on ${where(key)} outside the ${r.width}x${r.height} canvas`
      );
    }
  }
};

/** Stages an op again on both states, as the program's call did; stops when it would undo work only `now` has. */
const replay = (was: DraftState, now: DraftState, op: Op): void => {
  const both = (stage: (d: DraftState) => void): void => {
    stage(was);
    stage(now);
  };
  switch (op.op) {
    case "canvas.resize": {
      checkCrop(was, now, op);
      both((d) => applyResize(d, op));
      break;
    }
    case "layer.remove": {
      checkLayers(was, now, op.path);
      both((d) => removeLayer(d, op.path, true));
      break;
    }
    case "layer.set": {
      checkLayerSet(was, now, op);
      both((d) => setLayerProps(d, layerAt(d, op.path), op));
      break;
    }
    case "layer.add": {
      if (now.structure.layers.some((l) => l.path === op.path)) {
        throw new Error(`there is a layer '${op.path}' now`);
      }
      both((d) => addLayer(d, op.path, op));
      break;
    }
    case "layer.move": {
      checkMove(was, now, op.path);
      both((d) => {
        const l = layerAt(d, op.path);
        const move = planMove(d, l, op);
        if (move) {
          moveLayer(d, l, move);
        }
      });
      break;
    }
    case "frames.insert": {
      if (op.at > now.structure.durations.length) {
        throw new Error(`frame ${op.at} is gone`);
      }
      both((d) => insertFrames(d, op.at, op.durations));
      break;
    }
    case "frames.remove": {
      checkFrames(was, now, op.at, op.count);
      both((d) => removeFrames(d, op.at, op.count));
      break;
    }
    case "frames.set": {
      const durations = fitFrames(was, now, op.durations);
      stageDurations(was, [...op.durations]);
      stageDurations(now, durations);
      break;
    }
    case "tag.set": {
      checkTag(was, now, op.name);
      const o = op as TagOptions;
      both((d) => applyStageTag(d, op.name, op.from, op.to, o));
      break;
    }
    case "tag.remove": {
      checkTag(was, now, op.name);
      const o = { remove: true };
      both((d) => applyStageTag(d, op.name, undefined, undefined, o));
      break;
    }
    default: {
      break;
    }
  }
};

/** The pixels someone else's edit won, and the cels both changed. */
interface Merge {
  lost: number;
  merged: Set<CelKey>;
}

/** Throws when a change of the whole sprite would undo what `now` has and `was` has not. */
type Check = (was: DraftState, now: DraftState) => void;

/** Puts a cel's edits onto what Aseprite holds there now; returns the pixels someone else's edit won. */
const mergeCel = (
  into: CelBuf,
  ours: Pick<CelBuf, "base" | "cur">,
  theirs: Uint8Array | null,
  raw: Uint8Array | null
): number => {
  const { merged, lost } = merge3(ours.base, ours.cur, theirs);
  into.base = theirs;
  into.raw = raw;
  into.cur = merged;
  return lost;
};

/** Merges the cels that differ from what a commit was based on, as the extension sent them back. */
const mergeConflicts = (
  { sprite: s }: DraftState,
  p: Plan,
  reply: CommitReply,
  current: readonly Uint8Array[],
  merge: Merge
): void => {
  for (const c of reply.conflicts ?? []) {
    const w = p.writes[c.write ?? -1];
    if (!w) {
      throw new Error("Aseprite sent a malformed commit conflict.");
    }
    const raw = current[c.blob ?? -1] ?? null;
    const theirs =
      raw && toRgba(raw, s.colorMode, s.palette, s.transparentIndex);
    merge.lost += mergeCel(w.buf, w.buf, theirs, raw);
    merge.merged.add(w.key);
  }
};

const sizeOrMode = ({ sprite: s }: DraftState): string =>
  `${s.width}x${s.height} ${s.colorMode}`;

/** Merges the pixels the program drew into `now`, whose ops are replayed. */
const mergeWrites = (
  d: DraftState,
  was: DraftState,
  now: DraftState
): Merge => {
  const merged = new Set<CelKey>();
  let lost = 0;
  const drawn = new Map<CelBuf, CelKey>();
  const into = new Map<CelBuf, CelBuf>();
  const { width, height } = now.sprite;
  for (const [key, ours] of d.cels) {
    const { layer, frame } = parseKey(key);
    if (!ours.cur || diffCount(ours.base, ours.cur) === 0) {
      continue;
    }
    const first = !drawn.has(ours);
    drawn.set(ours, key);
    const theirs = now.cels.get(key);
    // A cel linked to one that is merged already, or that was unlinked and deleted since.
    if (!first && (!theirs || into.get(theirs) === ours)) {
      continue;
    }
    if (!now.structure.layers.some((l) => l.path === layer && !l.group)) {
      throw new Error(`layer '${layer}' was removed or renamed`);
    }
    if (frame >= now.structure.durations.length) {
      throw new Error(`frame ${frame} is gone`);
    }
    const base = theirs?.base ?? null;
    if (
      theirs &&
      countCut(pictureOf(was, key), pictureOf(now, key), [0, 0, width, height])
    ) {
      throw new Error(`pixels past the canvas edge on ${where(key)}`);
    }
    // Two cels that were linked since each need their own pixels.
    const buf: CelBuf =
      theirs && !into.has(theirs)
        ? theirs
        : { base: null, cur: null, link: null, raw: null };
    into.set(buf, ours);
    now.cels.set(key, buf);
    const changed = diffCount(ours.base, base) > 0;
    // The draft may show what others drew (a merged cel, setPalette): only what the program itself drew counts.
    const known = was.cels.get(key)?.base ?? null;
    const own = merge3(ours.base, ours.cur, known);
    const edit = { base: known, cur: own.merged };
    lost += own.lost + mergeCel(buf, edit, base, theirs?.raw ?? null);
    if (changed) {
      merged.add(key);
    }
  }
  return { lost, merged };
};

// moveTiles, moveCelProps and moveSliceEdits put the program's other edits onto `now`; what each overwrites must
// be as the program saw it.
const moveTiles = (d: DraftState, now: DraftState): void => {
  const layer = (path: string): Layer => layerAt(now, path);
  const tiles = tileWrites(d);
  for (const t of tiles.tilesets) {
    const ts = layer(t.layer).tileset;
    for (const i of t.tiles) {
      const a = t.ts.base[i]?.rgba;
      const b = ts?.base[i]?.rgba;
      if (!ts || Boolean(a) !== Boolean(b) || (a && b && diffCount(a, b))) {
        throw new Error(`tile ${i} of '${t.layer}'`);
      }
      ts.tiles[i] = t.ts.tiles[i];
      ts.version += 1;
    }
  }
  for (const m of tiles.maps) {
    const key = celKey(m.layer, m.frame);
    const ts = layer(m.layer).tileset;
    const base = now.cels.get(key)?.tiles?.base ?? null;
    if (!ts || !T.sameMap(ts, m.cel.base, base)) {
      throw new Error(`tiles on ${where(key)}`);
    }
    now.cels.set(key, {
      base: null,
      cur: null,
      link: null,
      raw: null,
      tiles: { base, cur: m.cel.cur, version: m.cel.version },
    });
  }
};

const moveCelProps = (d: DraftState, now: DraftState): void => {
  for (const [key, { base, cur }] of d.props) {
    const theirs = propsOf(now, key);
    const next = { ...theirs };
    for (const k of Object.keys(DEFAULT_PROPS) as (keyof CelProps)[]) {
      if (cur[k] === base[k]) {
        continue;
      }
      if (theirs[k] !== base[k] && theirs[k] !== cur[k]) {
        throw new Error(`the ${k} of the cel ${where(key)}`);
      }
      Object.assign(next, { [k]: cur[k] });
    }
    now.props.set(key, { base: theirs, cur: next });
  }
};

const moveSliceEdits = (
  d: DraftState,
  was: DraftState,
  now: DraftState
): void => {
  const edit = slicesOp(d.baseSlices, d.structure.slices);
  const { slices } = now.structure;
  const at = (name: string): number => {
    const [a, b] = [was, now].map((x) =>
      x.baseSlices.find((o) => o.name === name)
    );
    if (!a || !b || !sameSlice(a, b)) {
      throw new Error(`slice '${name}'`);
    }
    return slices.findIndex((s) => s.name === name);
  };
  for (const name of edit?.remove ?? []) {
    slices.splice(at(name), 1);
  }
  for (const s of edit?.set ?? []) {
    if (s.from === undefined) {
      slices.unshift({ ...s, from: null });
    } else {
      slices[at(s.from)] = { ...s, from: s.from };
    }
  }
};

/**
 * Works the draft's edits out again on `now`, a new snapshot, and leaves them in it. This is the one place that
 * judges what others did meanwhile: the edits replay on what the draft was read from and on `now` in step, and each
 * may only remove or overwrite what both hold. Anything else throws an error that names it.
 */
const rebase = (d: DraftState, now: DraftState): Merge => {
  const was = heldState(d.held ?? d);
  const moved = sizeOrMode(was) !== sizeOrMode(now);
  for (const op of d.ops) {
    replay(was, now, op);
  }
  const { writes } = celWrites(d);
  const tiles = tileWrites(d);
  if (moved && writes.length + tiles.maps.length + tiles.tilesets.length) {
    throw new Error(`the sprite is ${sizeOrMode(now)} now`);
  }
  const result = mergeWrites(d, was, now);
  moveTiles(d, now);
  moveCelProps(d, now);
  moveSliceEdits(d, was, now);
  return result;
};

/** `known` with the pixels that are as in `now` taken from `then`; null when the canvas is another one. */
const carry = (
  known: Uint8Array | null | undefined,
  now: Uint8Array | null | undefined,
  then: Uint8Array | null
): Uint8Array | null => {
  if (!known || known.length !== then?.length) {
    return null;
  }
  const out = new Uint8Array(known);
  for (let i = 0; now?.length === out.length && i < out.length; i += 4) {
    if (visibleKey(known, i) === visibleKey(now, i)) {
      out.set(then.subarray(i, i + 4), i);
    }
  }
  return out;
};

/**
 * The held state of a program that knew `was` and has read `then`, when others drew something in between: it has the
 * layers, frames and palette of `then`, but only the pixels and tiles that it knew. `now` is the sprite right before
 * a change of its palette or mode, which gave the known pixels new colours.
 */
const behindState = (
  was: DraftState,
  now: DraftState | null,
  then: DraftState
): DraftState => {
  const held = heldState(then);
  if (numberOf(then) !== undefined) {
    held.sprite.change = BEHIND;
  }
  for (const [key, buf] of held.cels) {
    const old = was.cels.get(key);
    buf.base = carry(old?.base, now?.cels.get(key)?.base, buf.base);
    delete buf.over;
    if (buf.tiles) {
      buf.tiles.base = old?.tiles?.base ?? null;
    }
  }
  const tileset = (d: DraftState | null, path: string) =>
    d?.structure.layers.find((l) => l.path === path)?.tileset?.base;
  for (const l of held.structure.layers) {
    const [a, b] = [tileset(was, l.path), tileset(now, l.path)];
    for (const [i, t] of (l.tileset?.base ?? []).entries()) {
      t.rgba =
        carry(a?.[i]?.rgba, b?.[i]?.rgba, t.rgba) ??
        new Uint8Array(t.rgba.length);
    }
  }
  return held;
};

/** What the program knows once its edits are in: the edits on what it knew, without what others did. */
const heldAfter = (d: DraftState): DraftState => {
  const known = heldState(d.held ?? d);
  rebase(d, known);
  const held = heldState(known, buildPlan(known));
  held.sprite.change = numberOf(d) === undefined ? undefined : BEHIND;
  return held;
};

/** How many pixels painted since `was` a change shows in another colour. */
const countAltered = (was: Picture, now: Picture, shown: Uint8Array): number =>
  countNew(
    was,
    now,
    (_x, _y, i) =>
      visibleKey(shown, i) !== visibleKey(now.rgba as Uint8Array, i)
  );

/** Stops when a change of the whole sprite gives something painted since `was` another colour. */
const checkShown = (
  was: DraftState,
  now: DraftState,
  show: (rgba: Uint8Array, raw: Uint8Array, tile: boolean) => Uint8Array
): void => {
  const tilesets = new Map<string, T.Tileset>();
  for (const { path, tileset: ts } of now.structure.layers) {
    if (!ts) {
      continue;
    }
    const tiles = ts.base.map(({ rgba, raw }) =>
      raw ? show(rgba, raw, true) : rgba
    );
    tilesets.set(path, { ...ts, tiles });
    const old = was.structure.layers.find((l) => l.path === path)?.tileset;
    const picture = (rgba = null as Uint8Array | null): Picture => ({
      raw: null,
      rect: [0, 0, ...ts.grid],
      rgba,
    });
    for (const [i, { rgba }] of ts.base.entries()) {
      if (countAltered(picture(old?.base[i]?.rgba), picture(rgba), tiles[i])) {
        throw new Error(`the colours of tile ${i} of '${path}'`);
      }
    }
  }
  const { width, height } = now.sprite;
  for (const [key, buf] of now.cels) {
    const pic = pictureOf(now, key);
    const ts = tilesets.get(pathOf(key));
    let shown = pic.rgba;
    if (buf.tiles && ts) {
      shown = T.expand(ts, { ...buf.tiles, cache: undefined }, width, height);
    } else if (pic.rgba && pic.raw) {
      shown = show(pic.rgba, pic.raw, false);
    }
    const n = shown && countAltered(heldPicture(was, now, key), pic, shown);
    if (n) {
      throw new Error(
        `the colours of ${plural(n, "new pixel")} on ${where(key)}`
      );
    }
  }
};

/** Stops when a swatch that changed since `was` would get another colour; without `colors`, when any changed. */
const checkSwatches =
  (colors?: readonly string[]): Check =>
  (was, now) => {
    const [a, b] = [was.sprite.palette, now.sprite.palette];
    if (was.sprite.colorMode !== now.sprite.colorMode) {
      throw new Error(`the sprite is ${sizeOrMode(now)} now`);
    }
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
      if (a[i] !== b[i] && !(colors && colors[i] === b[i])) {
        throw new Error(
          `palette entry ${i} is ${b[i] ?? "gone"} now${a[i] ? `, it was ${a[i]}` : ""}`
        );
      }
    }
  };

const checkPalette =
  (colors: readonly string[], remap: boolean): Check =>
  (was, now) => {
    checkSwatches(colors)(was, now);
    const { colorMode, palette, transparentIndex: ti } = now.sprite;
    if (colorMode !== "indexed") {
      return;
    }
    // The extension moves the indices of cels, not of tiles.
    const map = remap ? remapIndices(palette, colors, ti) : [];
    checkShown(was, now, (_rgba, raw, tile) =>
      toRgba(tile ? raw : raw.map((i) => map[i] ?? i), "indexed", colors, ti)
    );
  };

const checkMode =
  (mode: ColorMode, dither: Dither): Check =>
  (was, now) => {
    const { colorMode, palette, transparentIndex: ti } = now.sprite;
    // RGB holds every colour, so a change to it alters nothing.
    if (colorMode === mode) {
      return;
    }
    if (colorMode !== was.sprite.colorMode) {
      throw new Error(`the sprite is ${sizeOrMode(now)} now`);
    }
    if (mode === "rgb") {
      return;
    }
    // Error diffusion can change a pixel that already has a palette colour.
    checkShown(was, now, (rgba) =>
      dither === "error"
        ? new Uint8Array(rgba.length)
        : toRgba(fromRgba(rgba, mode, palette, ti).bytes, mode, palette, ti)
    );
  };

/** An open draft; refused when a commit or change stopped, so that the next sprite() call reads the sprite anew. */
interface State {
  d: DraftState;
  refused?: boolean;
}

export const createSpriteStore = ({
  link,
  draftBytes,
  owner = randomUUID(),
}: {
  link: Link;
  draftBytes: number;
  /** Marks the sprites this daemon makes; pass the same value to every store of one daemon. */
  owner?: string;
}): SpriteStore => {
  /** sprite id -> cel key -> RGBA this daemon last saw in Aseprite (for changes()). */
  const lastSeen = new Map<number, Map<CelKey, Uint8Array>>();

  const needExtension = (what: string, version: string): void => {
    const { extension } = link.status();
    if (compareVersions(extension, version) < 0) {
      throw new Error(
        `${what}: the connected Aseprite extension is ${extension ?? "unknown"}; update the Aseprite extension to ${version}.`
      );
    }
  };

  const needStructure = (feature: string): void => {
    needExtension(feature, STRUCTURE_EXTENSION);
  };

  const directTarget = (): boolean =>
    compareVersions(link.status().extension, DIRECT_TARGET_EXTENSION) >= 0;

  const activate = async (id: number): Promise<void> => {
    const { result } = await link.request("sprites", {});
    if (record("sprites", result).active !== id) {
      await link.request("sprites", { select: id });
    }
  };

  /** Checkpoint path -> the sprite as it was saved there, newest last. */
  const checkpoints = new Map<string, DraftState>();
  const remember = (absPath: string, d: DraftState): void => {
    checkpoints.delete(absPath);
    checkpoints.set(absPath, d);
    for (const old of [...checkpoints.keys()].slice(0, -CHECKPOINT_CACHE)) {
      checkpoints.delete(old);
    }
  };

  const read = async (cmd: string, args: object): Promise<DraftState> => {
    // Extension 0.6.0 adds tilesets and tilemap cels when asked; older ones ignore the flag.
    const { result, blobs } = await link.request(cmd, { ...args, tiles: true });
    if (!isSnapshot(result)) {
      throw new Error("Aseprite sent a malformed snapshot reply.");
    }
    const s = result.sprite;
    // Tilemap cels expand to full-canvas RGBA when read.
    const canvases = result.cels.length + (result.tilemaps?.length ?? 0);
    const bytes = canvases * s.width * s.height * 4;
    if (bytes > draftBytes) {
      throw new Error(
        `Sprite '${s.name}' holds ${mb(bytes)} MB of cel pixels; the limit is ${mb(draftBytes)} MB. Work on a smaller sprite.`
      );
    }
    return buildDraft(result, blobs);
  };

  const snapshot = async (ref?: unknown): Promise<DraftState> => {
    const d = await read("snapshot", ref === undefined ? {} : { sprite: ref });
    if (!lastSeen.has(d.sprite.id)) {
      lastSeen.set(d.sprite.id, baseMap(d));
    }
    return d;
  };

  const openRef = async (o: OpenSpriteOptions): Promise<unknown> => {
    if (o.activate !== undefined && !o.new) {
      throw new Error("sprite({ activate }) needs new: [w, h].");
    }
    if (o.new) {
      const [w, h] = o.new;
      checkCanvasSize("sprite({ new: [w, h] })", w, h);
      checkSpriteName("sprite({ new, name })", o.name);
      checkFlag("sprite({ activate })", o.activate);
      if (o.name !== undefined || o.activate === false) {
        needExtension("sprite({ new, name, activate })", LIFECYCLE_EXTENSION);
      }
      const { result } = await link.request("new_sprite", {
        colorMode: o.colorMode ?? "rgb",
        height: h,
        owner,
        width: w,
        ...(o.name !== undefined && { name: o.name }),
        ...(o.activate === false && { activate: false }),
      });
      return record("new_sprite", result).spriteId;
    }
    if (o.openPath !== undefined) {
      if (o.copy) {
        needExtension(
          "sprite({ open }) of a backup or checkpoint",
          HISTORY_EXTENSION
        );
      }
      const { result } = await link.request("open", {
        path: o.openPath,
        ...(o.copy && { copy: true }),
      });
      return record("open", result).spriteId;
    }
    return o.id ?? o.name;
  };

  const list = async (): Promise<SpriteSummary[]> => {
    const { result } = await link.request("sprites", {});
    const { sprites } = record("sprites", result);
    if (!Array.isArray(sprites) || !sprites.every((x) => isRecord(x))) {
      throw new Error("Aseprite sent a malformed sprites reply.");
    }
    return sprites.map(({ id, name, width, height, frames, active }) => ({
      active: Boolean(active),
      frames: Number(frames),
      height: Number(height),
      id: Number(id),
      name: String(name),
      width: Number(width),
    }));
  };

  const readFile = async (absPath: string): Promise<SpriteReader> => {
    const known = checkpoints.get(absPath);
    if (known) {
      return readerOf(known);
    }
    needExtension("reading a checkpoint file", HISTORY_EXTENSION);
    const d = await read("read_file", { path: absPath });
    remember(absPath, d);
    return readerOf(d);
  };

  const openSession = (
    onCommit?: (info: CommitInfo) => void
  ): SpriteSession => {
    const states = new Map<number, State & { api: SpriteDraft }>();
    const commits: CommitInfo[] = [];
    const noteCommit = (info: CommitInfo): void => {
      commits.push(info);
      onCommit?.(info);
    };

    /** Ends a commit or change; after it, sprite() reads the sprite anew although the draft has edits. */
    const refuse = (st: State, what: string, why: string): Error => {
      st.refused = true;
      return new Error(
        `${what} stopped: ${why.replace(/\.$/u, "")}. Call sprite() again to see the sprite as it is now (that drops this program's uncommitted edits to it), then make the change again.`
      );
    };

    const gaveUp = (st: State, what: string): Error =>
      refuse(
        st,
        what,
        `it gave up after ${MAX_RETRIES} retries, because the sprite kept changing in Aseprite`
      );

    /** Reads the sprite again; `judge` throws when an edit does not fit what others did. */
    const catchUp = async <X>(
      st: State,
      what: string,
      judge: (now: DraftState) => X
    ): Promise<X> => {
      const now = await snapshot(st.d.sprite.id);
      try {
        return judge(now);
      } catch (error) {
        throw refuse(
          st,
          what,
          `the sprite changed in Aseprite after the program read it, and this edit would undo that change or no longer fits: ${(error as Error).message}`
        );
      }
    };

    const commitState = (
      st: State,
      label: string
    ): Promise<CommitInfo | null> => {
      const what = `Commit '${label}'`;
      let merge: Merge = { lost: 0, merged: new Set() };
      /** What goes to Aseprite: the draft, or the sprite as it is now with the draft's edits on it. */
      let sent = st.d;
      const look = async (): Promise<void> => {
        sent = await catchUp(st, what, (now) => {
          merge = rebase(st.d, now);
          return now;
        });
      };

      const attempt = async (
        n: number,
        behind: boolean
      ): Promise<CommitInfo | null> => {
        const { d } = st;
        if (!hasWork(buildPlan(d))) {
          return null;
        }
        if (behind) {
          await look();
        }
        const own = buildPlan(d);
        const p = sent === d ? own : buildPlan(sent);
        const held =
          sent === d && numberOf(d) ? heldState(d, own) : heldAfter(d);
        const wire = wireCommit(sent, p, label);
        const done = (o: Partial<CommitInfo>): CommitInfo => {
          rebaseDraft(d, own, wire.nextRaw, wire.tileRaw, held, sent);
          lastSeen.set(d.sprite.id, baseMap(d));
          const { lost, merged } = merge;
          return infoOf(d, label, { lost, merged: merged.size, ...o });
        };
        if (!hasWork(p)) {
          // Others' edits won every pixel: there is nothing to commit, but the program has to know.
          const info = done({});
          commits.push(info);
          return info;
        }
        const { result, blobs: current } = await link.request(
          "commit",
          wire.args,
          wire.blobs
        );
        if (!isCommitReply(result)) {
          throw new Error("Aseprite sent a malformed commit reply.");
        }
        if (result.applied) {
          if (sent === d) {
            held.sprite.change = result.change;
          }
          const info = done({ cels: result.cels ?? 0, pixels: p.pixels });
          noteCommit(info);
          return info;
        }
        if (result.reason !== "stale" && result.reason !== "conflict") {
          throw refuse(st, what, String(result.message));
        }
        if (n === MAX_RETRIES) {
          throw gaveUp(st, what);
        }
        if (result.reason === "stale" || sent === d) {
          return attempt(n + 1, true);
        }
        // The state is the one the daemon saw, but the commit's own ops changed the cel: a canvas that grows fills a
        // background layer and shows what lay past its edge.
        mergeConflicts(sent, p, result, current, merge);
        return attempt(n + 1, false);
      };
      return attempt(0, needsLook(st.d));
    };

    const history = async (
      st: State,
      action: "undo" | "redo",
      n = 1,
      o: UndoOptions = {}
    ): Promise<UndoResult> => {
      wholeNumber(`${action}(n): n`, n);
      checkFlag(`${action}({ force })`, o.force);
      if (pendingOf(st.d).dirty) {
        throw new Error(
          `${action}() would drop this program's uncommitted edits; call await s.commit() first.`
        );
      }
      const { id } = st.d.sprite;
      const ledger =
        compareVersions(link.status().extension, HISTORY_EXTENSION) >= 0;
      const before = await snapshot(id);
      if (action === "undo" && !ledger && o.force !== true) {
        // An older extension cannot tell whose step is on top; an artist edit since the daemon last looked may be.
        const seen = lastSeen.get(id) ?? new Map<CelKey, Uint8Array>();
        const now = baseMap(before);
        const { width: w, height: h } = before.sprite;
        for (const key of new Set([...seen.keys(), ...now.keys()])) {
          if (diffRect(seen.get(key) ?? null, now.get(key) ?? null, w, h)) {
            throw new Error(
              `undo: the artist changed ${parseKey(key).layer} since this daemon last looked, so the top step may be theirs. Pass { force: true } to undo anyway, or update the Aseprite extension to ${HISTORY_EXTENSION}, which can tell.`
            );
          }
        }
      }
      const direct = directTarget();
      if (!direct) {
        await activate(id);
      }
      const { result } = await link.request("history", {
        action,
        steps: n,
        ...(direct && { sprite: id }),
        ...(ledger && { guard: true }),
        ...(o.force === true && { force: true }),
      });
      const reply = record("history", result);
      const { d } = st;
      st.d = await snapshot(id);
      if (numberOf(d) !== before.sprite.change) {
        st.d.held = behindState(d.held ?? d, null, st.d);
      }
      lastSeen.set(id, baseMap(st.d));
      return {
        steps: typeof reply.steps === "number" ? reply.steps : n,
        ...(reply.items !== undefined && { items: historySteps(reply.items) }),
        ...celChanges(before, st.d),
      };
    };

    const undoHistory = async (st: State): Promise<UndoHistory> => {
      needExtension("history", HISTORY_EXTENSION);
      const { result } = await link.request("undo_steps", {
        sprite: st.d.sprite.id,
      });
      const r = record("undo_steps", result);
      return {
        redo: historySteps(r.redo),
        redoSteps: Number(r.redoSteps),
        undo: historySteps(r.undo),
        undoSteps: Number(r.undoSteps),
      };
    };

    const checkpoint = async (st: State, absPath: string): Promise<void> => {
      await commitState(st, AUTO_LABEL);
      const { id } = st.d.sprite;
      await link.request("backup", { path: absPath, sprite: id });
      remember(absPath, await snapshot(id));
    };

    /** Palette and colour mode changes apply in Aseprite now, as their own undo step, then the draft re-reads. */
    const immediate = async (
      st: State,
      what: string,
      cmd: string,
      /** Built after pending edits commit, from the draft as it is then. */
      args: (d: DraftState) => object,
      check: Check
    ): Promise<void> => {
      const { extension } = link.status();
      if (compareVersions(extension, PALETTE_EXTENSION) < 0) {
        throw new Error(
          `${what}: the connected Aseprite extension is ${extension ?? "unknown"}; update the Aseprite extension to ${PALETTE_EXTENSION}.`
        );
      }
      await commitState(st, AUTO_LABEL);
      const { id } = st.d.sprite;
      const { d } = st;
      const held = d.held ?? d;
      let now = d;
      const attempt = async (n: number, behind: boolean): Promise<unknown> => {
        if (behind) {
          now = await catchUp(st, what, (x) => {
            check(held, x);
            return x;
          });
        }
        const { result } = await link.request(cmd, {
          ...args(now),
          change: numberOf(now),
          label: what,
          sprite: id,
        });
        const reply = record(cmd, result);
        if (reply.reason !== "stale") {
          return reply.change;
        }
        if (n === MAX_RETRIES) {
          throw gaveUp(st, what);
        }
        return attempt(n + 1, true);
      };
      const number = numberOf(d);
      const change = await attempt(
        0,
        number === undefined || number === BEHIND
      );
      st.d = await snapshot(id);
      const alone = st.d.sprite.change === change;
      if (now !== d || !alone) {
        st.d.held = behindState(held, alone ? now : null, st.d);
      }
      lastSeen.set(id, baseMap(st.d));
    };

    const setPalette = async (
      st: State,
      change: PaletteChange
    ): Promise<string[]> => {
      checkPaletteChange(change);
      if ("from" in change) {
        const max = change.max ?? MAX_PALETTE;
        await immediate(
          st,
          "setPalette",
          "palette",
          () => ({
            from: "art",
            max,
          }),
          checkSwatches()
        );
        return [...st.d.sprite.palette];
      }
      const colors = change.colors.map((c) => `#${normHex(c)}`);
      // The commit before the change may add colours, so the remap reads the palette after it.
      await immediate(
        st,
        "setPalette",
        "palette",
        (d) => {
          const { colorMode, palette, transparentIndex } = d.sprite;
          if (colorMode !== "indexed") {
            return { colors };
          }
          if (change.remap) {
            return {
              colors,
              remap: remapIndices(palette, colors, transparentIndex),
            };
          }
          const top = highestIndex(d);
          if (top >= colors.length) {
            throw new Error(
              `setPalette: pixels use index ${top}, but the new palette has ${colors.length} colours, so they would turn transparent. Pass at least ${top + 1} colours, or { remap: true } to move every pixel to its nearest new colour.`
            );
          }
          return { colors };
        },
        checkPalette(colors, change.remap === true)
      );
      return [...st.d.sprite.palette];
    };

    const changesOf = async (st: State): Promise<ArtistChange[]> => {
      const { id } = st.d.sprite;
      const fresh = await snapshot(id);
      const before = lastSeen.get(id) ?? new Map<CelKey, Uint8Array>();
      const after = baseMap(fresh);
      const { width: w, height: h } = fresh.sprite;
      const out: ArtistChange[] = [];
      for (const key of new Set([...before.keys(), ...after.keys()])) {
        const now = after.get(key) ?? null;
        const rect = diffRect(before.get(key) ?? null, now, w, h);
        if (!rect) {
          continue;
        }
        const { layer, frame } = parseKey(key);
        out.push({
          frame,
          layer,
          rect,
          ...R.read(
            { data: now ?? new Uint8Array(w * h * 4), height: h, width: w },
            { rect }
          ),
        });
      }
      lastSeen.set(id, after);
      if (!pendingOf(st.d).dirty) {
        st.d = fresh;
      }
      return out.toSorted(byLayerThenFrame);
    };

    const close = async (st: State, o: CloseOptions = {}): Promise<void> => {
      needExtension("close", LIFECYCLE_EXTENSION);
      checkFlag("close({ discard })", o.discard);
      const { id, name } = st.d.sprite;
      // The extension treats uncommitted edits like unsaved changes; close never commits them.
      await link.request("close", {
        owner,
        pending: pendingOf(st.d).dirty,
        sprite: id,
        ...(o.discard === true && { discard: true }),
      });
      states.delete(id);
      lastSeen.delete(id);
      Object.defineProperty(st, "d", {
        get: () => {
          throw new Error(
            `Sprite '${name}' (id ${id}) is closed. Open another with sprite().`
          );
        },
      });
    };

    const makeDraft = (st: State): SpriteDraft => ({
      get asepriteVersion() {
        return link.status().aseprite ?? null;
      },
      bounds: (layer, frame) =>
        diffRect(
          null,
          readableOf(st.d, layer, frame),
          st.d.sprite.width,
          st.d.sprite.height
        ),
      celProps: (layer, frame, o = {}) => {
        if (Object.keys(o).length) {
          needExtension("c.set", METADATA_EXTENSION);
        }
        return applyCelProps(st.d, layer, frame, o);
      },
      changes: () => changesOf(st),
      checkpoint: (absPath) => checkpoint(st, absPath),
      close: (o) => close(st, o),
      get colorMode() {
        return st.d.sprite.colorMode;
      },
      commit: async (label = "checkpoint") =>
        (await commitState(st, label)) ?? infoOf(st.d, label),
      get durations() {
        return st.d.structure.durations;
      },
      flatten: (frame, only) => flattenDraft(st.d, frame, only),
      frame: (index, o = {}) => {
        if (
          o.insert !== undefined ||
          o.remove !== undefined ||
          o.moveTo !== undefined
        ) {
          needStructure("frame(i, { insert, remove, moveTo })");
        }
        applyStageFrame(st.d, index, o, draftBytes);
      },
      frames: () => st.d.structure.durations.length,
      get height() {
        return st.d.sprite.height;
      },
      history: () => undoHistory(st),
      get id() {
        return st.d.sprite.id;
      },
      layer: (name, o = {}) => {
        const { extension } = link.status();
        if (
          o.blend !== undefined &&
          compareVersions(extension, BLEND_EXTENSION) < 0
        ) {
          throw new Error(
            `layer: blend needs the Aseprite extension ${BLEND_EXTENSION}; the connected one is ${extension ?? "unknown"}.`
          );
        }
        if (
          o.locked !== undefined ||
          o.color !== undefined ||
          o.data !== undefined
        ) {
          needExtension("layer: locked, color and data", METADATA_EXTENSION);
        }
        if (o.tilemap !== undefined) {
          needExtension("layer: tilemap", TILEMAP_EXTENSION);
        }
        const feature = structureFeature(st.d, name, o);
        if (feature) {
          needStructure(feature);
        }
        applyStageLayer(st.d, name, o);
      },
      layerInfo: () => layerInfoOf(st.d),
      layers: ({ groups = true } = {}) =>
        st.d.structure.layers
          .filter((l) => groups || !l.group)
          .map((l) => l.path),
      get name() {
        return st.d.sprite.name;
      },
      palette: () => [...st.d.sprite.palette],
      placeTiles: (layer, frame, keys, rows, o) => {
        needExtension("c.tiles", TILEMAP_EXTENSION);
        const { l, ts, cel } = tileCelOf(st.d, layer, frame);
        checkUnlocked(st.d, l);
        const { width, height } = st.d.sprite;
        return T.placeTiles(ts, cel, width, height, keys, rows, o);
      },
      quantize: (colors, o) => applyQuantize(st.d, colors, o),
      readTiles: (layer, frame) => {
        const { ts, cel } = tileCelOf(st.d, layer, frame);
        const { width, height } = st.d.sprite;
        return T.readTiles(ts, cel, width, height);
      },
      readable: (layer, frame) => readableOf(st.d, layer, frame),
      redo: (n) => history(st, "redo", n),
      resize: (width, height, o = {}) => {
        needExtension("resize", RESIZE_EXTENSION);
        const { d } = st;
        const { width: w, height: h } = d.sprite;
        const x = o.x ?? Math.floor((width - w) / 2);
        const y = o.y ?? height - h;
        checkCanvasSize("resize(width, height)", width, height);
        if (!Number.isInteger(x) || !Number.isInteger(y)) {
          throw new TypeError(
            `resize: x and y must be whole numbers, got ${x}, ${y}.`
          );
        }
        const bytes = d.cels.size * width * height * 4;
        if (bytes > draftBytes) {
          throw new Error(
            `resize(${width}, ${height}): ${d.cels.size} cels at that size are ${mb(bytes)} MB of pixels; the limit is ${mb(draftBytes)} MB.`
          );
        }
        return applyResize(d, { height, width, x, y });
      },
      save: async (absPath) => {
        await commitState(st, AUTO_LABEL);
        const { id } = st.d.sprite;
        const args = {
          ...(absPath !== undefined && { path: absPath }),
          ...(directTarget() && { sprite: id }),
        };
        if (!directTarget()) {
          await activate(id);
        }
        const { result } = await link.request("save", args);
        return record("save", result).saved;
      },
      get selection() {
        return st.d.sprite.selection;
      },
      selectionMask: () => {
        needExtension("selection({ mask: true })", LIFECYCLE_EXTENSION);
        const { selection: rect, selectionMask: rows } = st.d.sprite;
        if (!rect) {
          return null;
        }
        return {
          rect: [...rect],
          rows: rows
            ? [...rows]
            : Array.from({ length: rect[3] }, () => "#".repeat(rect[2])),
        };
      },
      get selectionRows() {
        return st.d.sprite.selectionMask;
      },
      setColorMode: async (mode, { dither = "none" } = {}) => {
        if (!COLOR_MODES.has(mode)) {
          throw new Error(
            `setColorMode: mode must be "rgb", "indexed" or "gray", got ${JSON.stringify(mode)}.`
          );
        }
        if (!DITHERS.has(dither)) {
          throw new Error(
            `setColorMode: dither must be "none", "ordered" or "error", got ${JSON.stringify(dither)}.`
          );
        }
        await immediate(
          st,
          "setColorMode",
          "color_mode",
          () => ({
            dither,
            mode,
          }),
          checkMode(mode, dither)
        );
      },
      setFrames: (count, duration) => {
        applySetFrames(st.d, count, duration, draftBytes);
      },
      setPalette: (change) => setPalette(st, change),
      slice: (name, o) => {
        needExtension("slice", SLICES_EXTENSION);
        stageSlice(st.d.structure.slices, name, o);
      },
      slices: (caller = "slices") => {
        needExtension(caller, SLICES_EXTENSION);
        return listSlices(st.d.structure.slices);
      },
      tag: (name, from, to, o) => {
        if (
          o?.color !== undefined ||
          o?.repeats !== undefined ||
          o?.rename !== undefined ||
          o?.remove !== undefined
        ) {
          needExtension(
            "tag: color, repeats, rename and remove",
            METADATA_EXTENSION
          );
        }
        if (o?.direction === "pingpong_reverse") {
          needExtension(
            'tag direction "pingpong_reverse"',
            PINGPONG_REVERSE_EXTENSION
          );
        }
        applyStageTag(st.d, name, from, to, o);
      },
      get tags() {
        return st.d.structure.tags;
      },
      tileset: (layer) => {
        const { l, ts } = tilesetOf(st.d, layer);
        return {
          count: () => ts.tiles.length,
          grid: [...ts.grid],
          tile: (i) => {
            if (!Number.isInteger(i) || i < 0 || i >= ts.tiles.length) {
              throw new Error(
                `tileset: tile ${JSON.stringify(i)} does not exist; '${l.path}' has tiles 0-${ts.tiles.length - 1}.`
              );
            }
            return new Uint8Array(ts.tiles[i]);
          },
          writeTile: (i) => {
            needExtension("tileset map", TILEMAP_EXTENSION);
            checkUnlocked(st.d, l);
            return T.tileForWrite(ts, i);
          },
        };
      },
      undo: (n, o) => history(st, "undo", n, o),
      get width() {
        return st.d.sprite.width;
      },
      writable: (layer, frame) => writableOf(st.d, layer, frame),
    });

    const open = async (o: OpenSpriteOptions = {}): Promise<SpriteDraft> => {
      const d = await snapshot(await openRef(o));
      const known = states.get(d.sprite.id);
      if (known) {
        if (known.refused || !pendingOf(known.d).dirty) {
          known.d = d;
          known.refused = false;
        }
        return known.api;
      }
      const entry: State & { api: SpriteDraft } = {
        api: undefined as unknown as SpriteDraft,
        d,
      };
      entry.api = makeDraft(entry);
      states.set(d.sprite.id, entry);
      return entry.api;
    };

    const duplicate = async (
      source: number,
      o: DuplicateOptions = {}
    ): Promise<SpriteDraft> => {
      needExtension("duplicate", LIFECYCLE_EXTENSION);
      checkSpriteName("duplicate", o.name);
      checkFlag("duplicate({ activate })", o.activate);
      const st = states.get(source);
      if (!st) {
        throw new Error(
          `duplicate: sprite ${source} is not open in this program.`
        );
      }
      // The copy starts from what Aseprite holds, so this program's edits go in first.
      await commitState(st, AUTO_LABEL);
      const { result } = await link.request("duplicate", {
        owner,
        sprite: source,
        ...(o.name !== undefined && { name: o.name }),
        ...(o.activate === false && { activate: false }),
      });
      return open({ id: Number(record("duplicate", result).spriteId) });
    };

    const commitAll = async (label = AUTO_LABEL): Promise<void> => {
      const entries = [...states.values()];
      const step = async (index: number): Promise<void> => {
        const st = entries[index];
        if (!st) {
          return;
        }
        await commitState(st, label);
        await step(index + 1);
      };
      await step(0);
    };

    const discarded = (): DiscardedSprite[] =>
      [...states.values()]
        .map((st) => ({ sprite: st.d.sprite.id, ...pendingOf(st.d) }))
        .filter((x) => x.dirty)
        .map(({ sprite, cels, changes }) => ({
          cels,
          sprite,
          ...(changes > 0 && { changes }),
        }));

    return {
      commitAll,
      commits,
      discarded,
      duplicate,
      get: (id) => states.get(id)?.api,
      open,
      readFile,
    };
  };

  return { list, openSession };
};
