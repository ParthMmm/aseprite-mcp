// What changed between two states of a sprite: newsIn() lists it with a test of whether an edit left it there, and
// the check functions judge a change of the whole sprite. rebase() in session.ts decides with them.
import { remapIndices } from "./color.ts";
import type * as R from "./raster.ts";
import type {
  CelBuf,
  CelKey,
  CelProps,
  Dither,
  DraftState,
  Layer,
  Tag,
} from "./session.ts";
import { sameSlice } from "./slices.ts";
import * as T from "./tilemap.ts";
import { fromRgba, toRgba } from "./wire.ts";
import type { ColorMode } from "./wire.ts";

/** Inside the key of a cel that a layer above with the same name hides: only rebase() looks at it. */
export const SHADOW = "/\0";

/** Inside the key of a cel that rebase() adds to follow what others drew through the program's edits. */
export const MARK = `${SHADOW}new`;

export const DEFAULT_PROPS: CelProps = {
  color: null,
  data: "",
  opacity: 255,
  z: 0,
};

export const celKey = (layer: string, frame: number): CelKey =>
  `${layer}@${frame}`;

export const parseKey = (key: CelKey): { frame: number; layer: string } => {
  const at = key.lastIndexOf("@");
  return { frame: Number(key.slice(at + 1)), layer: key.slice(0, at) };
};

export const visibleKey = (a: Uint8Array, i: number): number =>
  a[i + 3] === 0
    ? 0
    : ((a[i] << 24) | (a[i + 1] << 16) | (a[i + 2] << 8) | a[i + 3]) >>> 0;

export const diffCount = (
  a: Uint8Array | null,
  b: Uint8Array | null
): number => {
  const len = (a ?? b)?.length ?? 0;
  let n = 0;
  for (let i = 0; i < len; i += 4) {
    if ((a ? visibleKey(a, i) : 0) !== (b ? visibleKey(b, i) : 0)) {
      n += 1;
    }
  }
  return n;
};

export const isEmpty = (a: Uint8Array): boolean => diffCount(a, null) === 0;

export const opaque = (a: Uint8Array | null): number =>
  a ? diffCount(a, null) : 0;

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

export const propsOf = (d: DraftState, key: CelKey): CelProps =>
  d.props.get(key)?.cur ?? DEFAULT_PROPS;

export const sameTag = (a: Tag, b: Tag): boolean =>
  a.name === b.name &&
  a.from === b.from &&
  a.to === b.to &&
  a.direction === b.direction &&
  a.color === b.color &&
  (a.repeats ?? 0) === (b.repeats ?? 0);

/** Whether the cel will hold pixels at commit; otherwise Aseprite has no cel to hold properties. */
export const hasPixels = (d: DraftState, key: CelKey): boolean => {
  const buf = d.cels.get(key);
  const px = buf?.cur ?? buf?.base;
  return buf?.tiles ? T.hasTiles(buf.tiles) : Boolean(px && !isEmpty(px));
};

export const plural = (n: number, what: string): string =>
  `${n} ${what}${n === 1 ? "" : "s"}`;

export const sizeOrMode = ({ sprite: s }: DraftState): string =>
  `${s.width}x${s.height} ${s.colorMode}`;

/** Pixels and where they lie on the canvas. */
export interface Picture {
  rect: R.Rect;
  rgba: Uint8Array | null;
  raw: Uint8Array | null;
}

/** The cel's layer as Aseprite names it. */
const pathOf = (key: CelKey): string => {
  const [path] = parseKey(key).layer.split(SHADOW);
  return path;
};

export const where = (key: CelKey): string =>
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

/** How many pixels of `now` differ from `was` and pass `hit`; i is the pixel's place in `now`, `old` what `was` had. */
const countNew = (
  was: Picture,
  now: Picture,
  hit: (x: number, y: number, i: number, old: number) => boolean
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
    if (old !== visibleKey(now.rgba as Uint8Array, i) && hit(x, y, i, old)) {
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
  was: DraftState | null,
  now: DraftState,
  key: CelKey
): Picture => {
  if (!was) {
    return { raw: null, rect: [0, 0, 0, 0], rgba: null };
  }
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

/** Something in the sprite that the program has not seen, and whether the program's edits left it there. */
export interface News {
  what: string;
  kept: () => boolean;
  /** A layer that others moved in the stack: the program may not move it. */
  moved?: Layer;
  /** Only pixels on the canvas changed, in a cel whose pixels changes() lists. */
  stroke?: boolean;
}

/** Aseprite keeps whole milliseconds. */
const sameMs = (a: number, b: number): boolean => Math.abs(a - b) < 1;

/** The tags of `now` that `was` did not have. A tag this program made has no colour until Aseprite gives it one. */
const newTags = (was: DraftState | null, now: DraftState): Tag[] => {
  const known = [...(was?.structure.tags ?? [])];
  return now.structure.tags.filter((tag) => {
    const i = known.findIndex((t) =>
      sameTag({ color: tag.color, ...t }, { color: t.color, ...tag })
    );
    // Each explains one tag: the artist may add a second one just like it.
    known.splice(i, i === -1 ? 0 : 1);
    return i === -1;
  });
};

const inCels = (d: DraftState, buf: CelBuf): boolean =>
  d.cels.values().some((b) => b === buf);

/** The pixels others painted since `was`, as marks in `now.cels` that move, shrink and go with their cels. */
const newStrokes = (was: DraftState | null, now: DraftState): News[] => {
  const marks = new Map<CelBuf, CelBuf>();
  const out: News[] = [];
  const { width, height } = now.sprite;
  const cels = [...now.cels];
  for (const [key, buf] of cels) {
    const { layer, frame } = parseKey(key);
    const pic = pictureOf(now, key);
    const rgba = pic.rgba ?? new Uint8Array();
    const fresh = new Uint8Array(rgba.length);
    const n = countNew(heldPicture(was, now, key), pic, (_x, _y, i) => {
      fresh.set(rgba.subarray(i, i + 4), i);
      return rgba[i + 3] !== 0;
    });
    const ts = now.structure.layers.find((l) => l.path === layer)?.tileset;
    const old = was?.cels.get(key)?.tiles?.base ?? null;
    if (ts && buf.tiles && !T.sameMap(ts, old, buf.tiles.base)) {
      out.push({
        kept: () => !buf.tiles?.cur && (n === 0 || inCels(now, buf)),
        what: `tiles on ${where(key)}`,
      });
    }
    if (n === 0 || buf.tiles) {
      continue;
    }
    // Linked cels share a mark, which stays as long as one of them does.
    const [x, y, w, h] = pic.rect;
    const mark = marks.get(buf) ?? {
      base: moveCanvas(fresh, [w, h], [width, height], [x, y]),
      cur: null,
      link: null,
      over: { ...pic, rgba: fresh },
      raw: null,
    };
    now.cels.set(celKey(`${layer}${MARK}`, frame), mark);
    if (marks.has(buf)) {
      continue;
    }
    marks.set(buf, mark);
    const stroke = n === opaque(mark.base);
    out.push({
      // Writing a cel cuts what lies past the canvas edge.
      kept: () =>
        inCels(now, mark) &&
        n ===
          opaque(
            (diffCount(buf.base, buf.cur ?? buf.base) === 0 &&
              mark.over?.rgba) ||
              mark.base
          ),
      stroke,
      what: `${plural(n, "new pixel")} on ${where(key)}`,
    });
  }
  return out;
};

/** The pixels others erased since `was`. Moving their frame writes its cels anew, which could bring them back. */
const newHoles = (was: DraftState, now: DraftState): News[] => {
  const out: News[] = [];
  const size = sizeOrMode(now);
  const { width, height } = now.sprite;
  for (const [key, { tiles }] of size === sizeOrMode(was) ? was.cels : []) {
    const { layer, frame } = parseKey(key);
    const l = now.structure.layers.find((x) => x.path === layer);
    if (!l || frame >= now.structure.durations.length) {
      continue;
    }
    const old = pictureOf(was, key);
    const erased = new Uint8Array(old.rgba?.length ?? 0);
    const n = countNew(pictureOf(now, key), old, (_x, _y, i, there) => {
      if (there === 0) {
        erased.set((old.rgba as Uint8Array).subarray(i, i + 4), i);
      }
      return there === 0;
    });
    if (n === 0) {
      continue;
    }
    const [x, y, w, h] = old.rect;
    const gone = moveCanvas(erased, [w, h], [width, height], [x, y]);
    const mark: CelBuf = { base: null, cur: null, link: null, raw: null };
    now.cels.set(celKey(`${layer}${MARK} hole`, frame), mark);
    /** Whether a cel the program adds to the layer has one of them. */
    const back = ([k, b]: [CelKey, CelBuf]): boolean => {
      if (parseKey(k).layer !== l.path || b.base || b.tiles?.base) {
        return false;
      }
      const shown = b.tiles?.cur ? pictureOf(now, k).rgba : b.cur;
      return (
        shown !== null &&
        (sizeOrMode(now) !== size ||
          gone.some(
            (_, i) =>
              i % 4 === 0 &&
              gone[i + 3] !== 0 &&
              visibleKey(gone, i) === visibleKey(shown, i)
          ))
      );
    };
    out.push({
      kept: () => inCels(now, mark) || !now.cels.entries().some(back),
      stroke: !tiles && n === opaque(gone),
      what: `${plural(n, "pixel")} erased on ${where(key)}`,
    });
  }
  return out;
};

const newCelProps = (was: DraftState | null, now: DraftState): News[] => {
  const out: News[] = [];
  for (const [key, buf] of now.cels) {
    if (key.includes(SHADOW) || !hasPixels(now, key)) {
      continue;
    }
    const entry = now.props.get(key) ?? {
      base: DEFAULT_PROPS,
      cur: { ...DEFAULT_PROPS },
    };
    now.props.set(key, entry);
    for (const k of Object.keys(DEFAULT_PROPS) as (keyof CelProps)[]) {
      const v = entry.cur[k];
      if (was && propsOf(was, key)[k] === v) {
        continue;
      }
      // Linked cels share all but z; a cel that loses its pixels loses its properties.
      const gone = (): boolean =>
        (buf.cur !== null && isEmpty(buf.cur)) ||
        !(
          now.props.values().some((p) => p === entry) ||
          (k !== "z" && inCels(now, buf))
        );
      out.push({
        kept: () => entry.cur[k] === v && (v === DEFAULT_PROPS[k] || !gone()),
        what: `the ${k} of the cel ${where(key)}`,
      });
    }
  }
  return out;
};

/** The layers under one in the stack, of those that `other` has too. */
const under = (ls: Layer[], other: Layer[], path: string): string => {
  const both = ls
    .map((l) => l.path)
    .filter((x) => other.some((l) => l.path === x));
  return both.slice(0, both.indexOf(path)).toSorted().join("\n");
};

const newTiles = (old: Layer | undefined, l: Layer): News[] =>
  [...(l.tileset?.base.entries() ?? [])]
    .filter(([i, { rgba }]) => {
      const was = old?.tileset?.base[i];
      return !was || diffCount(was.rgba, rgba);
    })
    .map(([i, { rgba }]) => ({
      kept: () => diffCount(l.tileset?.tiles[i] ?? null, rgba) === 0,
      what: `tile ${i} of '${l.path}'`,
    }));

const newLayers = (was: DraftState | null, now: DraftState): News[] => {
  const out: News[] = [];
  const before = was?.structure.layers ?? [];
  const { layers } = now.structure;
  const there = (l: Layer): boolean => now.structure.layers.includes(l);
  for (const l of layers) {
    const { path } = l;
    const old = before.find((x) => x.path === path);
    if (!old) {
      out.push({
        kept: () => there(l) && (was !== null || l.path === path),
        what: `layer '${path}'`,
      });
      if (was) {
        continue;
      }
    }
    if (
      !was ||
      (old && under(before, layers, path) !== under(layers, before, path))
    ) {
      out.push({
        kept: () => true,
        moved: l,
        what: `the place of layer '${path}'`,
      });
    }
    for (const k of ["opacity", "blend", "color", "data"] as const) {
      const v = l[k];
      if (old?.[k] !== v) {
        out.push({
          kept: () => there(l) && l[k] === v,
          what: `the ${k} of layer '${path}'`,
        });
      }
    }
    out.push(
      ...newTiles(old, l).map((x) => ({
        ...x,
        kept: () => there(l) && x.kept(),
      }))
    );
  }
  for (const l of before) {
    if (!layers.some((x) => x.path === l.path)) {
      out.push({ kept: () => true, what: `layer '${l.path}' is gone` });
    }
  }
  return out;
};

const newFrames = (was: DraftState | null, now: DraftState): News[] => {
  const before = was?.structure.durations ?? [];
  const { durations } = now.structure;
  const other = new Set<number>();
  // With frames added or removed, a frame may be another one than the program means.
  for (const key of before.length === durations.length ? [] : now.cels.keys()) {
    if (was && countCut(pictureOf(now, key), pictureOf(was, key))) {
      other.add(parseKey(key).frame);
    }
  }
  const out: News[] = [];
  for (const [f, ms] of durations.entries()) {
    if (sameMs(before[f], ms) && !other.has(f)) {
      continue;
    }
    const mark: CelBuf = { base: null, cur: null, link: null, raw: null };
    now.cels.set(celKey(MARK, f), mark);
    out.push({
      kept: () => {
        const [key] = now.cels.entries().find(([, b]) => b === mark) ?? [];
        const at = key === undefined ? -1 : parseKey(key).frame;
        return sameMs(now.structure.durations[at], ms);
      },
      what: `frame ${f} or its duration`,
    });
  }
  if (before.length > durations.length) {
    const what = `the sprite has ${plural(durations.length, "frame")} now`;
    out.push({ kept: () => true, what });
  }
  return out;
};

const swatches = ({ sprite: s }: DraftState): string =>
  [s.transparentIndex, ...s.palette].join(",");

/**
 * What `now` holds that `was` did not; everything when `was` is null. Marks in `now` follow frames and pixels, so
 * an edit to `now` that removes or overwrites one of these shows in its `kept`.
 */
export const newsIn = (was: DraftState | null, now: DraftState): News[] => {
  const out: News[] = [];
  if (was && sizeOrMode(was) !== sizeOrMode(now)) {
    out.push({
      kept: () => now.ops.every((op) => op.op !== "canvas.resize"),
      what: `the sprite is ${sizeOrMode(now)} now`,
    });
  }
  if (was && swatches(was) !== swatches(now)) {
    out.push({ kept: () => true, what: "the palette" });
  }
  out.push(...newLayers(was, now), ...newCelProps(was, now));
  const { slices, tags } = now.structure;
  for (const t of newTags(was, now)) {
    const kept = (): boolean => now.structure.tags.includes(t);
    out.push({ kept, what: `tag '${t.name}'` });
  }
  for (const { name } of was?.structure.tags ?? []) {
    if (!tags.some((t) => t.name === name)) {
      out.push({
        kept: () => !now.structure.tags.some((t) => t.name === name),
        what: `tag '${name}' is gone`,
      });
    }
  }
  const before = was?.structure.slices ?? [];
  for (const x of slices.filter((y) => !before.some((z) => sameSlice(y, z)))) {
    out.push({ kept: () => slices.includes(x), what: `slice '${x.name}'` });
  }
  for (const { name } of before) {
    if (!slices.some((x) => x.name === name)) {
      out.push({ kept: () => true, what: `slice '${name}' is gone` });
    }
  }
  out.push(
    ...newStrokes(was, now),
    ...(was ? newHoles(was, now) : []),
    ...newFrames(was, now)
  );
  return out;
};

/** Throws when a change of the whole sprite would undo what `now` has and `was` has not. */
export type Check = (was: DraftState, now: DraftState) => void;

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
export const checkSwatches =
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

export const checkPalette =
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

export const checkMode =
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
