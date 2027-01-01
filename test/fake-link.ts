// In-memory Aseprite behind the Link seam: RGB, indexed, and gray sprites, full-canvas raw sprite-mode bytes,
// one undo step per applied commit, compare-and-swap per written cel, and configurable extension version.
import { mkdirSync, writeFileSync } from "node:fs";
import nodePath from "node:path";

import { moveCanvas } from "../src/changes.ts";
import { formatHex } from "../src/color.ts";
import { compareVersions } from "../src/link.ts";
import type { Link, LinkReply, LinkStatus } from "../src/link.ts";
import type { Rect } from "../src/raster.ts";
import type { Op, Tag } from "../src/session.ts";
import type { Slice } from "../src/slices.ts";
import { fromRgba, toRgba } from "../src/wire.ts";
import type { ColorMode } from "../src/wire.ts";

interface FakeLayer {
  path: string;
  visible: boolean;
  opacity: number;
  blend: string;
  group: boolean;
  /** Extension 0.6.0 sends these only when set; tests set them on the state directly. */
  tilemap?: boolean;
  reference?: boolean;
  background?: boolean;
  locked?: boolean;
  color?: string;
  data?: string;
  /** A tilemap layer's own tileset: raw sprite-mode tile images, tile 0 a blank placeholder. */
  tileset?: { grid: [number, number]; tiles: Uint8Array[] };
  /** Tilemap cels by frame: cells as little-endian uint32 bytes. */
  tilemaps?: Map<number, FakeTileMap>;
}

interface FakeTileMap {
  x: number;
  y: number;
  cols: number;
  rows: number;
  bytes: Uint8Array;
}

/** A tile map as it travels on the wire: blob indexes the blob list. */
interface WireTileMap {
  x: number;
  y: number;
  cols: number;
  rows: number;
  blob: number;
}

interface WireTiles {
  tilesets?: {
    layer: string;
    tiles: { index: number; base: number | null; next: number }[];
  }[];
  maps?: {
    layer: string;
    frame: number;
    base: WireTileMap | null;
    next: WireTileMap | null;
  }[];
}

/** A cel's properties as extension 0.6.0 sends them: only those that are not the default. */
interface FakeCelProps {
  opacity?: number;
  z?: number;
  color?: string;
  data?: string;
}

interface State {
  id: number;
  name: string;
  path: string | null;
  width: number;
  height: number;
  colorMode: ColorMode;
  transparentIndex: number;
  palette: string[];
  selection: Rect | null;
  /** Rows over `selection` when it is not a plain rectangle, as extension 0.5.0 sends them. */
  selectionMask?: string[];
  /** Aseprite's Sprite.isModified: unsaved changes. */
  modified?: boolean;
  layers: FakeLayer[];
  frames: { duration: number }[];
  tags: Tag[];
  slices: Slice[];
  /** Stored as raw sprite-mode bytes (4 bpp rgb, 2 bpp gray, 1 bpp indexed). */
  cels: Map<string, Uint8Array>;
  /** Optional link groups: cel key -> canonical frame number in that layer. */
  links: Map<string, number>;
  /** The whole image of a cel that reaches past the canvas edge, by cel key. */
  over?: Map<string, { rect: Rect; bytes: Uint8Array }>;
  /** Cel properties by cel key. */
  props?: Map<string, FakeCelProps>;
}

/** One undo step: the state before it, and who made it, as handlers.lua's ledger records it. */
interface Step {
  label: string;
  agent: boolean;
  state: State;
}

interface Entry {
  state: State;
  /** handlers.lua's change number, and the state it belongs to: tests may also change `state` directly. */
  change: number;
  seen: string;
  undo: Step[];
  redo: Step[];
}

const stepInfo = ({ agent, label }: Step) =>
  agent ? { agent, label } : { agent, time: "12:00:00" };

/** What undo steps record: everything but the file and the flags that Aseprite changes without an undo step. */
const contentOf = (s: State): string =>
  JSON.stringify(
    {
      ...s,
      layers: s.layers.map((l) => ({ ...l, locked: null, visible: null })),
      modified: null,
      name: null,
      path: null,
    },
    (_key, v: unknown) => (v instanceof Map ? [...v] : v)
  );

/** A cel write as it travels on the wire: base and next index the blob list, null means no cel. */
interface WireWrite {
  layer: string;
  frame: number;
  base: number | null;
  next: number | null;
}

interface Reply {
  result: unknown;
  blobs?: Uint8Array[];
}

export interface FakeLinkOptions {
  extension?: string;
}

export interface FakeLink extends Link {
  artist: (
    id: number,
    layer: string,
    frame: number,
    fn: (bytes: Uint8Array, width: number) => void
  ) => void;
  beforeRequest: ((cmd: string, args: object) => unknown) | null;
  /** Called after Aseprite handled a request, before the daemon goes on. */
  afterRequest: ((cmd: string) => unknown) | null;
  log: string[];
  sprite: (id: number) => Entry;
  setExtension: (version: string) => void;
}

const bppOf = (mode: ColorMode): number => {
  if (mode === "indexed") {
    return 1;
  }
  return mode === "gray" ? 2 : 4;
};

const blankRaw = (
  s: Pick<State, "width" | "height" | "colorMode" | "transparentIndex">
): Uint8Array => {
  const bytes = new Uint8Array(s.width * s.height * bppOf(s.colorMode));
  if (s.colorMode === "indexed" && s.transparentIndex !== 0) {
    bytes.fill(s.transparentIndex);
  }
  return bytes;
};

const hasVisible = (bytes: Uint8Array, s: State): boolean => {
  if (s.colorMode === "rgb") {
    for (let i = 3; i < bytes.length; i += 4) {
      if (bytes[i] !== 0) {
        return true;
      }
    }
    return false;
  }
  if (s.colorMode === "gray") {
    for (let i = 1; i < bytes.length; i += 2) {
      if (bytes[i] !== 0) {
        return true;
      }
    }
    return false;
  }
  for (const idx of bytes) {
    if (idx !== s.transparentIndex) {
      return true;
    }
  }
  return false;
};

const clone = (s: State): State => ({
  ...s,
  cels: new Map([...s.cels].map(([k, v]) => [k, Uint8Array.from(v)])),
  frames: s.frames.map((f) => ({ ...f })),
  layers: s.layers.map((l) => ({
    ...l,
    ...(l.tileset && {
      tileset: {
        ...l.tileset,
        tiles: l.tileset.tiles.map((t) => Uint8Array.from(t)),
      },
    }),
    ...(l.tilemaps && {
      tilemaps: new Map(
        [...l.tilemaps].map(([f, m]) => [
          f,
          { ...m, bytes: Uint8Array.from(m.bytes) },
        ])
      ),
    }),
  })),
  links: new Map(s.links),
  over: new Map(s.over?.entries().map(([k, v]) => [k, { ...v }])),
  palette: [...s.palette],
  props: new Map([...(s.props ?? [])].map(([k, v]) => [k, { ...v }])),
  slices: structuredClone(s.slices),
  tags: s.tags.map((t) => ({ ...t })),
});
const key = (layer: string, frame: number): string => `${layer}@${frame}`;
const within = (path: string, root: string): boolean =>
  path === root || path.startsWith(`${root}/`);
const equal = (a: Uint8Array, b: Uint8Array): boolean =>
  a.length === b.length && a.every((x, i) => x === b[i]);

class StructureError extends Error {
  override name = "StructureError";
}

/** Gives each cel, with its properties, link and pixels past the edge, a new key; null drops it. */
const rekey = (
  s: State,
  to: (layer: string, frame: number) => string | null
): void => {
  const move = <V>(m = new Map<string, V>()): Map<string, V> => {
    const out = new Map<string, V>();
    for (const [k, v] of m) {
      const at = k.lastIndexOf("@");
      const next = to(k.slice(0, at), Number(k.slice(at + 1)));
      if (next !== null) {
        out.set(next, v);
      }
    }
    return out;
  };
  s.cels = move(s.cels);
  s.props = move(s.props);
  s.links = move(s.links);
  s.over = move(s.over);
};

/** Gives a layer, and what a group holds, another path. */
const setPath = (s: State, from: string, to: string): void => {
  const moved = (path: string): string =>
    within(path, from) ? to + path.slice(from.length) : path;
  for (const x of s.layers) {
    x.path = moved(x.path);
  }
  rekey(s, (layer, frame) => key(moved(layer), frame));
};

const renameLayer = (s: State, { path }: FakeLayer, rename: string): void =>
  setPath(s, path, path.slice(0, path.lastIndexOf("/") + 1) + rename);

const parentOf = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

/** Puts a block of layers on top of `parent`, or under `below`, like handlers.lua's place(). */
const placeBlock = (
  s: State,
  block: FakeLayer[],
  parent: string,
  below?: string
): void => {
  const rest = s.layers.filter((x) => !block.includes(x));
  let at = rest.length;
  if (below !== undefined) {
    at = rest.findIndex((x) => within(x.path, below));
  } else if (parent) {
    at = rest.findIndex((x) => x.path === parent);
  }
  rest.splice(at, 0, ...block);
  s.layers = rest;
};

/** Re-keys cels (and link groups) by frame; null drops the cel. */
const shiftFrames = (s: State, to: (f: number) => number | null): void => {
  rekey(s, (layer, frame) => {
    const f = to(frame);
    return f === null ? null : key(layer, f);
  });
  for (const [k, first] of s.links) {
    s.links.set(k, to(first) ?? first);
  }
  for (const l of s.layers) {
    if (l.tilemaps) {
      const next = new Map<number, FakeTileMap>();
      for (const [f, m] of l.tilemaps) {
        const g = to(f);
        if (g !== null) {
          next.set(g, m);
        }
      }
      l.tilemaps = next;
    }
  }
};

// Aseprite's tag rules, one frame at a time (see the frames.insert case in aseprite-handlers.lua).
/**
 * Aseprite fills what a larger canvas or a new frame adds to a background layer; here in opaque black, or the last
 * swatch.
 */
const fillBackground = (raw: Uint8Array, s: State): void => {
  const rgba = toRgba(raw, s.colorMode, s.palette, s.transparentIndex);
  for (let i = 3; i < rgba.length; i += 4) {
    rgba[i] = 255;
  }
  raw.set(fromRgba(rgba, s.colorMode, s.palette, s.transparentIndex).bytes);
};

const insertFrame = (s: State, at: number, duration: number): void => {
  shiftFrames(s, (f) => (f >= at ? f + 1 : f));
  s.frames.splice(at, 0, { duration });
  for (const l of s.layers.filter((x) => x.background)) {
    const raw = blankRaw(s);
    fillBackground(raw, s);
    s.cels.set(`${l.path}@${at}`, raw);
  }
  for (const t of s.tags) {
    t.from += t.from >= at ? 1 : 0;
    t.to += t.to >= at - 1 ? 1 : 0;
  }
};

const removeFrame = (s: State, at: number): void => {
  shiftFrames(s, (f) => {
    if (f === at) {
      return null;
    }
    return f > at ? f - 1 : f;
  });
  s.frames.splice(at, 1);
  s.tags = s.tags.filter((t) => !(t.from === at && t.to === at));
  for (const t of s.tags) {
    t.from -= t.from > at ? 1 : 0;
    t.to -= t.to >= at ? 1 : 0;
  }
};

const resizeState = (
  s: State,
  op: Extract<Op, { op: "canvas.resize" }>
): void => {
  const fill = s.colorMode === "indexed" ? s.transparentIndex : 0;
  // Aseprite's crop moves tilemap cels by whole pixels and keeps their cells.
  for (const l of s.layers) {
    for (const m of l.tilemaps?.values() ?? []) {
      m.x += op.x;
      m.y += op.y;
    }
  }
  for (const [k, v] of s.cels.entries().toArray()) {
    const past = s.over?.get(k);
    const [x, y, w, h] = past?.rect ?? [0, 0, s.width, s.height];
    const moved = moveCanvas(
      past?.bytes ?? v,
      [w, h],
      [op.width, op.height],
      [op.x + x, op.y + y],
      fill
    );
    s.over?.delete(k);
    if (s.layers.find((l) => k.startsWith(`${l.path}@`))?.background) {
      fillBackground(moved, s);
    }
    if (hasVisible(moved, s)) {
      s.cels.set(k, moved);
    } else {
      s.cels.delete(k);
      s.props?.delete(k);
    }
  }
  for (const x of s.slices) {
    x.bounds = [
      x.bounds[0] + op.x,
      x.bounds[1] + op.y,
      x.bounds[2],
      x.bounds[3],
    ];
  }
  s.width = op.width;
  s.height = op.height;
};

type Find = (path: string) => FakeLayer;

const addLayer = (
  s: State,
  op: Extract<Op, { op: "layer.add" }>,
  find: Find
): void => {
  if (s.layers.some((x) => x.path === op.path)) {
    throw new StructureError(`layer '${op.path}' already exists`);
  }
  const parent = parentOf(op.path);
  if (parent && !find(parent).group) {
    throw new StructureError(`layer '${parent}' is not a group`);
  }
  if (op.below !== undefined) {
    find(op.below);
  }
  const l: FakeLayer = {
    blend: "normal",
    group: Boolean(op.group),
    opacity: 255,
    path: op.path,
    visible: true,
  };
  if (op.tilemap) {
    const [w, h] = op.tilemap.grid;
    l.tilemap = true;
    l.tileset = {
      grid: [w, h],
      tiles: [new Uint8Array(w * h * bppOf(s.colorMode))],
    };
    l.tilemaps = new Map();
  }
  s.layers.push(l);
  placeBlock(s, [l], parent, op.below);
};

const moveLayer = (
  s: State,
  op: Extract<Op, { op: "layer.move" }>,
  find: Find
): void => {
  const l = find(op.path);
  if (within(op.parent, op.path)) {
    throw new StructureError(`cannot move '${op.path}' into itself`);
  }
  if (op.parent && !find(op.parent).group) {
    throw new StructureError(`layer '${op.parent}' is not a group`);
  }
  const block = s.layers.filter((x) => within(x.path, l.path));
  placeBlock(s, block, op.parent, op.below);
  const name = l.path.slice(l.path.lastIndexOf("/") + 1);
  setPath(s, l.path, op.parent ? `${op.parent}/${name}` : name);
};

const setSlices = (s: State, op: Extract<Op, { op: "slices.set" }>): void => {
  const named = (name: string): Slice => {
    const found = s.slices.find((x) => x.name === name);
    if (!found) {
      throw new StructureError(`slice '${name}' does not exist`);
    }
    return found;
  };
  const removed = new Set(op.remove.map(named));
  const targets = op.set.map((x) =>
    x.from === undefined ? null : named(x.from)
  );
  s.slices = s.slices.filter((x) => !removed.has(x));
  for (const [i, { from: _from, ...next }] of op.set.entries()) {
    const target = targets[i];
    if (target) {
      s.slices[s.slices.indexOf(target)] = next;
    } else {
      // Like Aseprite in memory: the newest slice comes first.
      s.slices.unshift(next);
    }
  }
};

const frameOp = (
  s: State,
  op: Extract<Op, { op: "frames.insert" | "frames.remove" }>
): void => {
  if (op.op === "frames.insert") {
    for (const [i, ms] of op.durations.entries()) {
      insertFrame(s, op.at + i, ms);
    }
    return;
  }
  if (op.count >= s.frames.length) {
    throw new StructureError("frames.remove would leave no frames");
  }
  for (let i = 0; i < op.count; i += 1) {
    removeFrame(s, op.at);
  }
};

const setLayer = (
  s: State,
  op: Extract<Op, { op: "layer.set" }>,
  l: FakeLayer
): void => {
  if (op.visible !== undefined) {
    l.visible = op.visible;
  }
  if (op.opacity !== undefined) {
    l.opacity = op.opacity;
  }
  if (op.blend !== undefined) {
    l.blend = op.blend;
  }
  if (op.locked !== undefined) {
    l.locked = op.locked || undefined;
  }
  if (op.color !== undefined) {
    l.color = op.color === "#00000000" ? undefined : op.color;
  }
  if (op.data !== undefined) {
    l.data = op.data || undefined;
  }
  if (op.rename !== undefined) {
    renameLayer(s, l, op.rename);
  }
};

const setTag = (s: State, op: Extract<Op, { op: "tag.set" }>): void => {
  const i = s.tags.findIndex((t) => t.name === op.name);
  const old = s.tags[i];
  const color = op.color ?? old?.color;
  const repeats = op.repeats ?? old?.repeats ?? 0;
  const tag = {
    direction: op.direction,
    from: op.from,
    name: op.rename ?? op.name,
    to: op.to,
    ...(color !== undefined && { color }),
    ...(repeats > 0 && { repeats }),
  };
  if (i === -1) {
    s.tags.push(tag);
  } else {
    s.tags[i] = tag;
  }
};

/** Cel properties after the writes, as extension 0.6.0 applies them; cels without pixels are skipped. */
/** Like handlers.lua, refuses a cel that is not there; returns why. */
const setProps = (
  s: State,
  props: (FakeCelProps & { layer: string; frame: number })[] = []
): string | null => {
  for (const { layer, frame, ...p } of props) {
    const k = key(layer, frame);
    const tiles = s.layers.find((l) => l.path === layer)?.tilemaps;
    if (!s.cels.has(k) && !tiles?.has(frame)) {
      return `cel '${layer}'@${frame} has no pixels`;
    }
    const merged = { ...s.props?.get(k), ...p };
    const kept: FakeCelProps = {
      ...(merged.opacity !== undefined &&
        merged.opacity !== 255 && { opacity: merged.opacity }),
      ...(merged.z !== undefined && merged.z !== 0 && { z: merged.z }),
      ...(merged.color !== undefined &&
        merged.color !== "#00000000" && { color: merged.color }),
      ...(merged.data && { data: merged.data }),
    };
    s.props ??= new Map();
    s.props.set(k, kept);
  }
  return null;
};

const applyOp = (s: State, op: Op) => {
  const find = (path: string): FakeLayer => {
    const l = s.layers.find((x) => x.path === path);
    if (!l) {
      throw new StructureError(`layer '${path}' does not exist`);
    }
    return l;
  };
  switch (op.op) {
    case "layer.add": {
      addLayer(s, op, find);
      return;
    }
    case "layer.move": {
      moveLayer(s, op, find);
      return;
    }
    case "layer.set": {
      setLayer(s, op, find(op.path));
      return;
    }
    case "layer.remove": {
      find(op.path);
      s.layers = s.layers.filter((x) => !within(x.path, op.path));
      rekey(s, (layer, frame) =>
        within(layer, op.path) ? null : key(layer, frame)
      );
      return;
    }
    case "frames.set": {
      while (s.frames.length < op.count) {
        insertFrame(s, s.frames.length, 0);
      }
      while (s.frames.length > op.count) {
        removeFrame(s, s.frames.length - 1);
      }
      s.frames = op.durations.map((duration) => ({ duration }));
      return;
    }
    case "frames.insert":
    case "frames.remove": {
      frameOp(s, op);
      return;
    }
    case "tag.set": {
      setTag(s, op);
      return;
    }
    case "tag.remove": {
      const i = s.tags.findIndex((t) => t.name === op.name);
      if (i === -1) {
        throw new StructureError(`tag '${op.name}' does not exist`);
      }
      s.tags.splice(i, 1);
      return;
    }
    case "slices.set": {
      setSlices(s, op);
      return;
    }
    case "palette.append": {
      s.palette.push(...op.colors);
      return;
    }
    case "canvas.resize": {
      resizeState(s, op);
      return;
    }
    default: {
      throw new Error(`unknown op ${(op as { op: string }).op}`);
    }
  }
};

const checkWrites = (s: State, writes: WireWrite[]): void => {
  for (const w of writes) {
    const l = s.layers.find((x) => x.path === w.layer);
    if (!l || l.group) {
      throw new StructureError(`layer '${w.layer}' does not exist`);
    }
    if (w.frame >= s.frames.length) {
      throw new StructureError(`frame ${w.frame} does not exist`);
    }
  }
};

/** Like Aseprite's pencil and eraser, a write to a linked cel writes every frame linked to it. */
const writeCels = (
  next: State,
  writes: WireWrite[],
  blobs: Uint8Array[]
): void => {
  const hex = (w: WireWrite): string | null =>
    w.next === null ? null : Buffer.from(blobs[w.next]).toString("hex");
  const linked = (w: WireWrite): string[] => {
    const group = next.links.get(key(w.layer, w.frame));
    return group === undefined
      ? []
      : [...next.links.keys()].filter(
          (k) =>
            k.slice(0, k.lastIndexOf("@")) === w.layer &&
            next.links.get(k) === group
        );
  };
  // handlers.lua's splitLinks: linked cels that get different pixels each become their own cel.
  const split = writes.filter((w) =>
    writes.some(
      (x) =>
        linked(w).includes(key(x.layer, x.frame)) &&
        x.layer === w.layer &&
        hex(x) !== hex(w)
    )
  );
  for (const w of split) {
    next.links.delete(key(w.layer, w.frame));
  }
  for (const w of writes) {
    for (const k of new Set([key(w.layer, w.frame), ...linked(w)])) {
      next.over?.delete(k);
      if (w.next === null) {
        next.cels.delete(k);
        next.props?.delete(k);
        next.links.delete(k);
      } else {
        next.cels.set(k, Uint8Array.from(blobs[w.next]));
      }
    }
  }
};

/** Like handlers.lua's applyTiles: tiles first, each checked against what the daemon saw. */
const applyTiles = (s: State, tiles: WireTiles, blobs: Uint8Array[]): void => {
  const tilemapLayer = (path: string): FakeLayer => {
    const l = s.layers.find((x) => x.path === path);
    if (!l) {
      throw new StructureError(`layer '${path}' does not exist`);
    }
    if (!l.tilemap || !l.tileset) {
      throw new StructureError(`layer '${path}' is not a tilemap layer`);
    }
    return l;
  };
  for (const t of tiles.tilesets ?? []) {
    const ts = tilemapLayer(t.layer).tileset as NonNullable<
      FakeLayer["tileset"]
    >;
    for (const w of t.tiles) {
      const same =
        w.base === null
          ? w.index >= ts.tiles.length
          : w.index < ts.tiles.length &&
            equal(ts.tiles[w.index], blobs[w.base]);
      if (!same) {
        throw new StructureError(
          `tile ${w.index} of '${t.layer}' changed in Aseprite after the program read it`
        );
      }
    }
    for (const w of t.tiles) {
      ts.tiles[w.index] = Uint8Array.from(blobs[w.next]);
    }
  }
  for (const m of tiles.maps ?? []) {
    const l = tilemapLayer(m.layer);
    l.tilemaps ??= new Map();
    const now = l.tilemaps.get(m.frame);
    const b = m.base;
    const same =
      now && b
        ? now.x === b.x &&
          now.y === b.y &&
          now.cols === b.cols &&
          now.rows === b.rows &&
          equal(now.bytes, blobs[b.blob])
        : !now && !b;
    if (!same) {
      throw new StructureError(
        `tiles on '${m.layer}'@${m.frame} changed in Aseprite after the program read them`
      );
    }
    if (m.next) {
      const { x, y, cols, rows, blob } = m.next;
      l.tilemaps.set(m.frame, {
        bytes: Uint8Array.from(blobs[blob]),
        cols,
        rows,
        x,
        y,
      });
    } else {
      l.tilemaps.delete(m.frame);
    }
  }
};

/** What handlers.lua can use for an argument; anything else makes it fail. It ignores names it does not know. */
const ARGS: Record<string, string> = {
  activate: "boolean",
  change: "number",
  colors: "array",
  discard: "boolean",
  force: "boolean",
  guard: "boolean",
  max: "number",
  mode: "string",
  ops: "array",
  props: "array",
  remap: "array",
  steps: "number",
  tiles: "object",
  writes: "array",
};

const checkArgs = (cmd: string, args: object): void => {
  for (const [name, v] of Object.entries(args)) {
    // For commit, tiles are the edits; snapshot and read_file take it as a flag.
    const flag = name === "tiles" && cmd !== "commit";
    const want = flag ? "boolean" : ARGS[name];
    const got = Array.isArray(v) ? "array" : typeof v;
    if (want && v !== undefined && got !== want) {
      throw new TypeError(`${cmd}: ${name} is a ${got}, not a ${want}.`);
    }
  }
};

export const createFakeLink = ({
  extension: initialExtension = "0.5.0",
}: FakeLinkOptions = {}): FakeLink => {
  let extension = initialExtension;
  const sprites = new Map<number, Entry>();
  let nextId = 1;
  let active: number | null = null;
  const log: string[] = [];
  /** sprite id -> the daemon owner that made it, as handlers.lua keeps it. */
  const owners = new Map<number, string>();

  /** Adds a sprite like handlers.lua's created(): a name, an owner, and active unless activate is false. */
  const created = (
    state: State,
    o: { name?: string; activate?: boolean; owner?: string }
  ): Reply => {
    if (o.name !== undefined) {
      state.name = o.name;
    }
    sprites.set(state.id, {
      change: state.id * 1000,
      redo: [],
      seen: contentOf(state),
      state,
      undo: [],
    });
    if (o.activate !== false || active === null) {
      active = state.id;
    }
    if (o.owner !== undefined) {
      owners.set(state.id, o.owner);
    }
    const { height, width, name } = state;
    return {
      result: { height, name, sprite: true, spriteId: state.id, width },
    };
  };

  /** The sprite's change number, or none before extension 0.7.0. */
  const changeOf = (entry: Entry): { change?: number } => {
    if (compareVersions(extension, "0.7.0") < 0) {
      return {};
    }
    const now = contentOf(entry.state);
    if (now !== entry.seen) {
      entry.seen = now;
      entry.change += 1;
    }
    return { change: entry.change };
  };

  /** handlers.lua's refusal of a change that was worked out on another state. */
  const stale = (entry: Entry, change?: number): Reply | null => {
    const now = changeOf(entry);
    return change === undefined ||
      now.change === undefined ||
      change === now.change
      ? null
      : { result: { applied: false, reason: "stale", ...now } };
  };

  const byId = (id: number): Entry => {
    const found = sprites.get(id);
    if (!found) {
      throw new Error(`No open sprite '${id}'.`);
    }
    return found;
  };

  const need = (ref?: number | string | null): Entry => {
    if (ref === undefined || ref === null) {
      if (active === null) {
        throw new Error("No active sprite.");
      }
      return byId(active);
    }
    const found = [...sprites.values()].find(
      (e) => e.state.id === ref || e.state.name === ref
    );
    if (!found) {
      throw new Error(`No open sprite '${ref}'.`);
    }
    return found;
  };

  /** handlers.lua's snapshot reply for one sprite state. */
  const snapshotOf = (s: State, tiles = false): Reply => {
    const blobs: Uint8Array[] = [];
    const cels = [];
    const withTiles = tiles && compareVersions(extension, "0.6.0") >= 0;
    const tilesets: {
      grid: [number, number];
      origin: [number, number];
      tiles: number[];
    }[] = [];
    const tilemaps: Record<string, unknown>[] = [];
    const layers = s.layers.map(({ tileset, tilemaps: maps, ...l }) => {
      if (!withTiles || !tileset) {
        return { ...l };
      }
      tilesets.push({
        grid: [...tileset.grid],
        origin: [0, 0],
        tiles: tileset.tiles
          .slice(1)
          .map((t) => blobs.push(Uint8Array.from(t)) - 1),
      });
      for (const [frame, m] of maps ?? []) {
        tilemaps.push({
          blob: blobs.push(Uint8Array.from(m.bytes)) - 1,
          cols: m.cols,
          frame,
          layer: l.path,
          rows: m.rows,
          x: m.x,
          y: m.y,
          ...s.props?.get(key(l.path, frame)),
        });
      }
      return { ...l, tileset: tilesets.length - 1 };
    });
    for (const [k, bytes] of s.cels) {
      const at = k.lastIndexOf("@");
      const linkFrame = s.links.get(k);
      const past =
        compareVersions(extension, "0.7.0") >= 0 ? s.over?.get(k) : undefined;
      cels.push({
        blob: blobs.push(Uint8Array.from(bytes)) - 1,
        frame: Number(k.slice(at + 1)),
        layer: k.slice(0, at),
        ...(linkFrame !== undefined && { link: linkFrame }),
        ...s.props?.get(k),
        ...(past && {
          over: { blob: blobs.push(past.bytes) - 1, rect: past.rect },
        }),
      });
    }
    const { id, name, path, width, height, colorMode, transparentIndex } = s;
    const result = {
      cels,
      frames: s.frames.map((f) => ({ ...f })),
      layers,
      palette: [...s.palette],
      ...(withTiles && { tilemaps, tilesets }),
      slices: structuredClone(s.slices),
      sprite: {
        colorMode,
        height,
        id,
        name,
        transparentIndex,
        width,
        ...(path && { path }),
      },
      tags: s.tags.map((t) => ({ ...t })),
      ...(s.selection && { selection: s.selection }),
      ...(s.selection &&
        s.selectionMask &&
        compareVersions(extension, "0.5.0") >= 0 && {
          selectionMask: [...s.selectionMask],
        }),
    };
    return { blobs, result };
  };

  /** Backups and checkpoints the fake saved, by path. */
  const files = new Map<string, State>();

  const handlers = {
    backup({ sprite, path }: { sprite: number; path: string }): Reply {
      files.set(path, clone(need(sprite).state));
      mkdirSync(nodePath.dirname(path), { recursive: true });
      writeFileSync(path, "fake aseprite file");
      return { result: { copy: true, saved: path } };
    },
    close({
      sprite,
      owner,
      pending,
      discard,
    }: {
      sprite: number;
      owner?: string;
      pending?: boolean;
      discard?: boolean;
    }): Reply {
      const { state } = need(sprite);
      const owned = owner !== undefined && owners.get(state.id) === owner;
      if ((state.modified || pending) && !owned && !discard) {
        throw new Error(
          `close: '${state.name}' has ${state.modified ? "unsaved changes" : "uncommitted edits"}. Save it first, or pass { discard: true } to lose them.`
        );
      }
      sprites.delete(state.id);
      owners.delete(state.id);
      if (active === state.id) {
        active = sprites.keys().next().value ?? null;
      }
      return { result: { closed: state.id } };
    },
    color_mode({
      sprite,
      mode,
      change,
    }: {
      sprite?: number | string;
      mode: ColorMode;
      dither?: string;
      change?: number;
    }): Reply {
      const entry = need(sprite);
      const refused = stale(entry, change);
      if (refused) {
        return refused;
      }
      if (entry.state.colorMode === mode) {
        return { result: { colorMode: mode, ...changeOf(entry) } };
      }
      const s = clone(entry.state);
      const convert = (raw: Uint8Array): Uint8Array =>
        fromRgba(
          toRgba(raw, s.colorMode, s.palette, s.transparentIndex),
          mode,
          s.palette,
          s.transparentIndex
        ).bytes;
      for (const [k, raw] of s.cels) {
        s.cels.set(k, convert(raw));
      }
      for (const past of s.over?.values() ?? []) {
        past.bytes = convert(past.bytes);
      }
      for (const { tileset } of s.layers) {
        for (const [i, tile] of tileset?.tiles.entries() ?? []) {
          tileset?.tiles.splice(i, 1, convert(tile));
        }
      }
      s.colorMode = mode;
      s.modified = true;
      entry.undo.push({
        agent: true,
        label: "setColorMode",
        state: entry.state,
      });
      entry.redo = [];
      entry.state = s;
      return { result: { colorMode: mode, ...changeOf(entry) } };
    },
    commit(
      {
        sprite,
        label,
        ops,
        writes,
        props,
        tiles,
        change,
      }: {
        change?: number;
        sprite?: number | string;
        label: string;
        ops: Op[];
        writes: WireWrite[];
        props?: (FakeCelProps & { layer: string; frame: number })[];
        tiles?: WireTiles;
      },
      blobs: Uint8Array[]
    ): Reply {
      const entry = need(sprite);
      const refused = stale(entry, change);
      if (refused) {
        return refused;
      }
      const next = clone(entry.state);
      const conflicts: { write: number; blob?: number }[] = [];
      const current: Uint8Array[] = [];
      try {
        for (const op of ops) {
          applyOp(next, op);
        }
        if (tiles) {
          applyTiles(next, tiles, blobs);
        }
        checkWrites(next, writes);
      } catch (error) {
        if (error instanceof StructureError) {
          return {
            result: {
              applied: false,
              message: error.message,
              reason: "structure",
            },
          };
        }
        throw error;
      }
      const blank = blankRaw(next);
      for (const [write, w] of writes.entries()) {
        const cur = next.cels.get(key(w.layer, w.frame));
        if (!equal(cur ?? blank, w.base === null ? blank : blobs[w.base])) {
          conflicts.push({
            write,
            ...(cur && { blob: current.push(Uint8Array.from(cur)) - 1 }),
          });
        }
      }
      if (conflicts.length) {
        return {
          blobs: current,
          result: { applied: false, conflicts, reason: "conflict" },
        };
      }
      writeCels(next, writes, blobs);
      const missing = setProps(next, props);
      if (missing) {
        return {
          result: { applied: false, message: missing, reason: "structure" },
        };
      }
      next.modified = true;
      entry.undo.push({ agent: true, label, state: entry.state });
      entry.redo = [];
      entry.state = next;
      return {
        result: {
          applied: true,
          cels: writes.length + (tiles?.maps?.length ?? 0),
          label,
          ...changeOf(entry),
        },
      };
    },
    duplicate({
      sprite,
      ...o
    }: {
      sprite: number;
      name?: string;
      activate?: boolean;
      owner?: string;
    }): Reply {
      const { state } = need(sprite);
      const id = nextId;
      nextId += 1;
      const { title = state.name, ext = "" } =
        /^(?<title>.*?)(?<ext>\.[^.]*)?$/u.exec(state.name)?.groups ?? {};
      return created(
        {
          ...clone(state),
          id,
          modified: false,
          name: `${title} Copy${ext}`,
          path: null,
        },
        o
      );
    },
    history({
      action,
      sprite,
      steps = 1,
      guard,
      force,
    }: {
      action: "undo" | "redo";
      sprite?: number | string;
      steps?: number;
      guard?: boolean;
      force?: boolean;
    }): Reply {
      const entry = need(sprite);
      const ledger = compareVersions(extension, "0.6.0") >= 0;
      if (sprite !== undefined && !ledger) {
        active = entry.state.id;
      }
      const from = action === "undo" ? entry.undo : entry.redo;
      const n = ledger ? Math.min(steps, from.length) : steps;
      const items = from.slice(Math.max(0, from.length - n)).toReversed();
      if (action === "undo" && guard && !force) {
        const k = items.findIndex((step) => !step.agent);
        if (k !== -1) {
          throw new Error(
            `undo: step ${k + 1} back is an edit the artist made at 12:00:00, not this agent's. Pass { force: true } to undo it anyway.`
          );
        }
      }
      for (let i = 0; i < n; i += 1) {
        const [src, to] =
          action === "undo"
            ? [entry.undo, entry.redo]
            : [entry.redo, entry.undo];
        const step = src.pop();
        if (!step) {
          break;
        }
        to.push({ ...step, state: entry.state });
        entry.state = step.state;
      }
      return {
        result: ledger
          ? { done: action, items: items.map(stepInfo), steps: n }
          : { done: action, steps },
      };
    },
    new_sprite({
      width,
      height,
      colorMode = "rgb",
      ...o
    }: {
      width: number;
      height: number;
      colorMode?: ColorMode;
      name?: string;
      activate?: boolean;
      owner?: string;
    }): Reply {
      const id = nextId;
      nextId += 1;
      const state: State = {
        cels: new Map(),
        colorMode,
        frames: [{ duration: 100 }],
        height,
        id,
        layers: [
          {
            blend: "normal",
            group: false,
            opacity: 255,
            path: "Layer 1",
            visible: true,
          },
        ],
        links: new Map(),
        name: `Sprite-${id}`,
        palette: colorMode === "indexed" ? ["#00000000"] : [],
        path: null,
        selection: null,
        slices: [],
        tags: [],
        transparentIndex: 0,
        width,
      };
      return created(state, o);
    },
    open({ path, copy }: { path: string; copy?: boolean }): Reply {
      const saved = files.get(path);
      if (!saved) {
        throw new Error(`File not found: ${path}`);
      }
      const id = nextId;
      nextId += 1;
      return created(
        {
          ...clone(saved),
          id,
          modified: false,
          name: nodePath.basename(path),
          path: copy ? null : path,
        },
        {}
      );
    },
    palette({
      sprite,
      colors,
      remap,
      from,
      max = 256,
      change,
    }: {
      change?: number;
      sprite?: number | string;
      colors?: string[];
      remap?: number[];
      from?: "art";
      max?: number;
    }): Reply {
      const entry = need(sprite);
      const refused = stale(entry, change);
      if (refused) {
        return refused;
      }
      const s = clone(entry.state);
      if (from === "art") {
        const seen = new Set<string>(["#00000000"]);
        for (const raw of s.cels.values()) {
          for (let i = 0; i < raw.length; i += 4) {
            if (raw[i + 3]) {
              seen.add(formatHex([raw[i], raw[i + 1], raw[i + 2], raw[i + 3]]));
            }
          }
        }
        s.palette = [...seen].slice(0, max);
      } else {
        s.palette = [...(colors ?? [])];
        if (remap && s.colorMode === "indexed") {
          const past = s.over?.values().map((x) => x.bytes) ?? [];
          for (const raw of [...s.cels.values(), ...past]) {
            raw.set(raw.map((i) => remap[i] ?? i));
          }
        }
      }
      s.modified = true;
      entry.undo.push({ agent: true, label: "setPalette", state: entry.state });
      entry.redo = [];
      entry.state = s;
      return { result: { palette: s.palette, ...changeOf(entry) } };
    },
    read_file({ path, tiles }: { path: string; tiles?: boolean }): Reply {
      const saved = files.get(path);
      if (!saved) {
        throw new Error(`File not found: ${path}`);
      }
      return snapshotOf(saved, tiles === true);
    },
    save({ path, sprite }: { path?: string; sprite?: number | string }): Reply {
      const { state } = need(sprite);
      const saved = path ?? state.path;
      if (!saved) {
        throw new Error("Sprite has no file name yet - please pass a path.");
      }
      state.path = saved;
      state.modified = false;
      return { result: { copy: false, saved } };
    },
    snapshot({
      sprite,
      tiles,
    }: {
      sprite?: number | string;
      tiles?: boolean;
    }): Reply {
      const entry = need(sprite);
      const reply = snapshotOf(entry.state, tiles === true);
      Object.assign(
        (reply.result as { sprite: object }).sprite,
        changeOf(entry)
      );
      return reply;
    },
    sprites({ select }: { select?: number | string } = {}): Reply {
      if (select !== undefined) {
        active = need(select).state.id;
      }
      const list = [...sprites.values()].map(({ state: s }) => ({
        active: s.id === active,
        frames: s.frames.length,
        height: s.height,
        id: s.id,
        name: s.name,
        width: s.width,
      }));
      return { result: { active, sprites: list } };
    },
    undo_steps({ sprite }: { sprite?: number | string }): Reply {
      if (compareVersions(extension, "0.6.0") < 0) {
        throw new Error("Unknown command 'undo_steps'");
      }
      const { undo, redo } = need(sprite);
      return {
        result: {
          redo: redo.toReversed().map(stepInfo),
          redoSteps: redo.length,
          undo: undo.toReversed().map(stepInfo),
          undoSteps: undo.length,
        },
      };
    },
  };

  const link: FakeLink = {
    afterRequest: null,
    /** An artist edit outside any program: mutates RGBA view and stores back in the sprite's color mode. */
    artist(id, layer, frame, fn) {
      const entry = byId(id);
      const next = clone(entry.state);
      const k = key(layer, frame);
      const existing = next.cels.get(k);
      const rgba = existing
        ? toRgba(existing, next.colorMode, next.palette, next.transparentIndex)
        : new Uint8Array(next.width * next.height * 4);
      fn(rgba, next.width);
      const encoded = fromRgba(
        rgba,
        next.colorMode,
        next.palette,
        next.transparentIndex
      );
      if (next.colorMode === "indexed" && encoded.missing.length) {
        next.palette.push(...encoded.missing);
        next.cels.set(
          k,
          fromRgba(rgba, "indexed", next.palette, next.transparentIndex).bytes
        );
      } else {
        next.cels.set(k, encoded.bytes);
      }
      next.modified = true;
      entry.undo.push({ agent: false, label: "artist", state: entry.state });
      entry.redo = [];
      entry.state = next;
    },
    beforeRequest: null,
    log,
    async request<T = unknown>(
      cmd: string,
      args: object = {},
      blobs: Uint8Array[] = []
    ): Promise<LinkReply<T>> {
      log.push(cmd);
      if (link.beforeRequest) {
        await link.beforeRequest(cmd, args);
      }
      if (!Object.hasOwn(handlers, cmd)) {
        throw new Error(`Unknown command '${cmd}'.`);
      }
      checkArgs(cmd, args);
      const h = handlers[cmd as keyof typeof handlers] as (
        a: never,
        b: Uint8Array[]
      ) => Reply;
      const a = structuredClone(args) as { read?: boolean; sprite?: number };
      let { result, blobs: out = [] } = h(a as never, blobs);
      const { reason } = result as { reason?: string };
      if (a.read && !reason && compareVersions(extension, "0.7.0") >= 0) {
        // handlers.lua adds the state right after the change to the reply.
        const after = handlers.snapshot({ sprite: a.sprite, tiles: true });
        result = { ...(result as object), snapshot: after.result };
        out = after.blobs ?? [];
      }
      await link.afterRequest?.(cmd);
      return { blobs: out, result: result as T };
    },
    setExtension(version: string) {
      extension = version;
    },
    sprite: byId,
    status: (): LinkStatus => ({
      aseprite: "1.3.18-x64",
      connected: true,
      error: null,
      extension,
      port: 9123,
    }),
  };
  return link;
};

/** RGBA of pixel (x, y) in a full-canvas RGB buffer, or null when the cel does not exist. */
export const pixel = (
  bytes: Uint8Array | null | undefined,
  width: number,
  x: number,
  y: number
): [number, number, number, number] | null => {
  if (!bytes) {
    return null;
  }
  const i = (y * width + x) * 4;
  return [
    bytes[i] ?? 0,
    bytes[i + 1] ?? 0,
    bytes[i + 2] ?? 0,
    bytes[i + 3] ?? 0,
  ];
};
