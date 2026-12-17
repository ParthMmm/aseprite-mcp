// Aseprite's own JSON-array sprite sheet data, as `aseprite -b --sheet --data --format json-array --list-tags
// --list-slices --list-layers` writes it, so game-engine importers can read export({ json: "aseprite" }).
import type { Rect } from "./raster.ts";
import type { Slice } from "./slices.ts";

/** A cel with properties; Aseprite lists it only when it has user data or a z-index. */
export interface SheetCel {
  frame: number;
  opacity: number;
  z: number;
  color: string | null;
  data: string;
}

export interface SheetLayer {
  path: string;
  visible: boolean;
  opacity: number;
  blend: string;
  group: boolean;
  color?: string | null;
  data?: string;
  cels?: readonly SheetCel[];
}

export interface SheetTag {
  name: string;
  from: number;
  to: number;
  direction: string;
  color?: string;
  /** 0 or missing plays forever; Aseprite writes "repeat" as a string, and only when set. */
  repeats?: number;
}

/** One frame entry; with mergeDuplicates several share a `frame` rect. */
export interface SheetFrame {
  /** The frame's number in the exported range, for its file name. */
  n: number;
  duration: number;
  /** Where its image sits in the sheet. */
  frame: Rect;
  /** The part of the frame that image holds (all of it unless trimmed), in frame pixels. */
  source: Rect;
}

export interface AsepriteSheetInput {
  /** The sprite's file name, such as "slime.aseprite"; frame file names derive from it. */
  title: string;
  /** Set when one tag was exported: file names then carry "#tag". */
  tag?: string;
  /** Set when one layer was exported: file names then carry "(layer)". */
  layer?: string;
  image: string;
  version: string | null;
  scale: number;
  /** One frame's size, already scaled. */
  width: number;
  height: number;
  size: { w: number; h: number };
  /** Frames in the exported range, ignored ones included: file names number frames only when it is above 1. */
  count: number;
  frames: readonly SheetFrame[];
  /** Every tag in the sprite, with sprite frame numbers: Aseprite lists them all even for a one-tag sheet. */
  tags: readonly SheetTag[];
  /** Bottom to top; a group follows its children. */
  layers: readonly SheetLayer[];
  slices: readonly Slice[];
}

const APP = "http://www.aseprite.org/";
// Aseprite writes this for tags it gave no colour (new tags from scripts).
const DEFAULT_TAG_COLOR = "#000000ff";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const box = ([x, y, w, h]: Rect, k: number): Box => ({
  h: h * k,
  w: w * k,
  x: x * k,
  y: y * k,
});

/** Aseprite marks a frame trimmed only when its kept rect is smaller than the frame. */
export const isTrimmed = (rect: Rect, width: number, height: number) =>
  rect[2] !== width || rect[3] !== height;

const frameName = (
  { title, tag, layer, count }: AsepriteSheetInput,
  n: number
): string => {
  const dot = title.lastIndexOf(".");
  const stem = dot > 0 ? title.slice(0, dot) : title;
  // Aseprite's "{title} {frame}.{extension}" leaves the dot for an unsaved sprite: "Sprite 0.".
  const ext = dot > 0 ? title.slice(dot) : ".";
  const layerPart = layer === undefined ? "" : ` (${layer})`;
  const tagPart = tag === undefined ? "" : ` #${tag}`;
  const framePart = count > 1 ? ` ${n}` : "";
  return `${stem}${layerPart}${tagPart}${framePart}${ext}`;
};

/** Every frame's cel with user data or a z-index; opacity shows only on those, as Aseprite writes it. */
const sheetCels = (cels: readonly SheetCel[]): object[] =>
  cels
    .filter((c) => c.color !== null || c.data !== "" || c.z !== 0)
    .map((c) => ({
      frame: c.frame,
      ...(c.opacity !== 255 && { opacity: c.opacity }),
      ...(c.z !== 0 && { zIndex: c.z }),
      ...(c.color !== null && { color: c.color }),
      ...(c.data !== "" && { data: c.data }),
    }));

/** Visible layers bottom to top as Aseprite lists them: a group before its children, hidden branches left out. */
const sheetLayers = (layers: readonly SheetLayer[]): object[] => {
  const out: object[] = [];
  const walk = (parent: string): void => {
    for (const l of layers) {
      const at = l.path.lastIndexOf("/");
      if ((at === -1 ? "" : l.path.slice(0, at)) !== parent || !l.visible) {
        continue;
      }
      const name = l.path.slice(at + 1);
      const cels = sheetCels(l.cels ?? []);
      out.push({
        name,
        ...(parent && { group: parent.slice(parent.lastIndexOf("/") + 1) }),
        ...(!l.group && { blendMode: l.blend, opacity: l.opacity }),
        ...(l.color && { color: l.color }),
        ...(l.data && { data: l.data }),
        ...(cels.length > 0 && { cels }),
      });
      if (l.group) {
        walk(l.path);
      }
    }
  };
  walk("");
  return out;
};

const sheetSlice = (s: Slice, k: number): object => ({
  name: s.name,
  ...(s.color !== undefined && { color: s.color }),
  ...(s.data !== undefined && { data: s.data }),
  keys: [
    {
      bounds: box(s.bounds, k),
      frame: 0,
      ...(s.center && { center: box(s.center, k) }),
      ...(s.pivot && { pivot: { x: s.pivot[0] * k, y: s.pivot[1] * k } }),
    },
  ],
});

/** Aseprite's json-array data. meta.scale is "1" as in Aseprite's CLI: the frames are already scaled. */
export const asepriteSheetJson = (o: AsepriteSheetInput): object => {
  const k = o.scale;
  const whole = { h: o.height, w: o.width };
  return {
    frames: o.frames.map((f) => ({
      duration: f.duration,
      filename: frameName(o, f.n),
      frame: box(f.frame, 1),
      rotated: false,
      sourceSize: whole,
      spriteSourceSize: box(f.source, 1),
      trimmed: isTrimmed(f.source, o.width, o.height),
    })),
    meta: {
      app: APP,
      format: "RGBA8888",
      frameTags: o.tags.map((t) => ({
        color: t.color ?? DEFAULT_TAG_COLOR,
        direction: t.direction,
        from: t.from,
        name: t.name,
        ...(t.repeats && { repeat: String(t.repeats) }),
        to: t.to,
      })),
      image: o.image,
      layers: sheetLayers(o.layers),
      scale: "1",
      size: o.size,
      slices: o.slices.map((s) => sheetSlice(s, k)),
      version: o.version ?? "unknown",
    },
  };
};
