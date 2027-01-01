// Aseprite slices in a draft: staging s.slice() calls and the one commit op that applies them.
// Slices are sprite-level here: one key, frame 0. Names key them; with duplicate names the first one is used.
import type { OptionKeys } from "./check.ts";
import { normHex } from "./color.ts";
import type { Rect } from "./raster.ts";

export interface Slice {
  name: string;
  bounds: Rect;
  /** 9-patch centre, relative to bounds. */
  center?: Rect;
  /** Relative to bounds. */
  pivot?: [x: number, y: number];
  /** "#rrggbbaa". */
  color?: string;
  data?: string;
}

/** A draft slice; `from` is its name in Aseprite, null until committed. */
export type DraftSlice = Slice & { from: string | null };

export interface SliceOptions {
  bounds?: unknown;
  center?: unknown;
  pivot?: unknown;
  color?: unknown;
  data?: unknown;
  rename?: unknown;
  remove?: unknown;
}
export const SLICE_OPTIONS = {
  bounds: true,
  center: true,
  color: true,
  data: true,
  pivot: true,
  remove: true,
  rename: true,
} satisfies OptionKeys<SliceOptions>;

/** Sets each slice whose `from` is given, creates the others; removes run first. Targets resolve before any change. */
export interface SlicesOp {
  op: "slices.set";
  remove: string[];
  set: (Slice & { from?: string })[];
}

const isWhole = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v);

const rectArg = (label: string, v: unknown): Rect => {
  if (
    !Array.isArray(v) ||
    v.length !== 4 ||
    !v.every(isWhole) ||
    v[2] < 1 ||
    v[3] < 1
  ) {
    throw new Error(
      `${label} must be [x, y, w, h] in whole numbers with w and h >= 1, got ${JSON.stringify(v)}.`
    );
  }
  return [v[0], v[1], v[2], v[3]];
};

const pointArg = (label: string, v: unknown): [number, number] => {
  if (!Array.isArray(v) || v.length !== 2 || !v.every(isWhole)) {
    throw new Error(
      `${label} must be [x, y] in whole numbers, got ${JSON.stringify(v)}.`
    );
  }
  return [v[0], v[1]];
};

const nameArg = (label: string, v: unknown): string => {
  if (typeof v !== "string" || v === "") {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return v;
};

const checkCenter = (name: string, center: Rect, bounds: Rect): void => {
  const [x, y, w, h] = center;
  if (x < 0 || y < 0 || x + w > bounds[2] || y + h > bounds[3]) {
    throw new Error(
      `slice '${name}': center ${JSON.stringify(center)} must fit inside the ${bounds[2]}x${bounds[3]} bounds (it is relative to them).`
    );
  }
};

const plain = ({ from: _from, ...s }: DraftSlice): Slice => structuredClone(s);

export const listSlices = (slices: readonly DraftSlice[]): Slice[] =>
  slices.map(plain);

type Optional = "center" | "pivot" | "color" | "data";

/** undefined keeps the field, null clears it, anything else is parsed and set. */
const setOptional = <K extends Optional>(
  s: DraftSlice,
  key: K,
  value: unknown,
  parse: (v: unknown) => DraftSlice[K]
): void => {
  if (value === null) {
    Reflect.deleteProperty(s, key);
  } else if (value !== undefined) {
    s[key] = parse(value);
  }
};

const dataArg = (name: string, v: unknown): string | undefined => {
  if (typeof v !== "string") {
    throw new TypeError(`slice '${name}': data must be a string.`);
  }
  return v === "" ? undefined : v;
};

const renameArg = (slices: DraftSlice[], name: string, v: unknown): string => {
  const to = nameArg(`slice '${name}': rename`, v);
  if (to !== name && slices.some((s) => s.name === to)) {
    throw new Error(`slice: a slice named '${to}' already exists.`);
  }
  return to;
};

const removeSlice = (slices: DraftSlice[], name: string): void => {
  const i = slices.findIndex((s) => s.name === name);
  if (i === -1) {
    throw new Error(`slice: no slice '${name}' to remove.`);
  }
  slices.splice(i, 1);
};

/** Applies one s.slice(name, o) call to the draft's slice list; throws before changing anything. */
export const stageSlice = (
  slices: DraftSlice[],
  rawName: unknown,
  o: SliceOptions = {}
): void => {
  const name = nameArg("slice(name): name", rawName);
  if (o.remove) {
    removeSlice(slices, name);
    return;
  }
  const i = slices.findIndex((s) => s.name === name);
  if (i === -1 && o.bounds === undefined) {
    throw new Error(
      `slice '${name}' does not exist; pass bounds: [x, y, w, h] to create it.`
    );
  }
  const next: DraftSlice =
    i === -1
      ? { bounds: [0, 0, 1, 1], from: null, name }
      : structuredClone(slices[i]);
  if (o.bounds !== undefined) {
    next.bounds = rectArg(`slice '${name}': bounds`, o.bounds);
  }
  setOptional(next, "center", o.center, (v) =>
    rectArg(`slice '${name}': center`, v)
  );
  if (next.center) {
    checkCenter(name, next.center, next.bounds);
  }
  setOptional(next, "pivot", o.pivot, (v) =>
    pointArg(`slice '${name}': pivot`, v)
  );
  setOptional(next, "color", o.color, (v) => `#${normHex(v)}`);
  setOptional(next, "data", o.data, (v) => dataArg(name, v));
  if (next.data === undefined) {
    delete next.data;
  }
  if (o.rename !== undefined) {
    next.name = renameArg(slices, name, o.rename);
  }
  if (i === -1) {
    // Aseprite lists a new slice first until the file is saved and reopened.
    slices.unshift(next);
  } else {
    slices[i] = next;
  }
};

/** Canvas resize: slices keep their place on the art, so they move by (dx, dy) as Aseprite's crop does. */
export const moveSlices = (
  slices: DraftSlice[],
  dx: number,
  dy: number
): void => {
  for (const s of slices) {
    s.bounds = [s.bounds[0] + dx, s.bounds[1] + dy, s.bounds[2], s.bounds[3]];
  }
};

const FIELDS = ["name", "bounds", "center", "pivot", "color", "data"] as const;

export const sameSlice = (a: Slice, b: Slice): boolean =>
  FIELDS.every((k) => JSON.stringify(a[k]) === JSON.stringify(b[k]));

/** The op that turns `was` into `now`, or null when nothing changed. Of slices with one name only the first is set. */
export const slicesOp = (
  was: readonly DraftSlice[],
  now: readonly DraftSlice[]
): SlicesOp | null => {
  const before = (name: string | null) => was.filter((b) => b.name === name);
  const after = (name: string | null) => now.filter((s) => s.from === name);
  const remove = [...new Set(was.map((s) => s.name))].flatMap((name) =>
    before(name)
      .slice(after(name).length)
      .map(() => name)
  );
  const set: SlicesOp["set"] = [];
  // Aseprite puts each new slice first, so create the draft's last one first to end in the draft's order.
  for (const s of now.toReversed()) {
    if (s.from === null) {
      set.push(plain(s));
      continue;
    }
    const same = after(s.from);
    const base = before(s.from).at(-same.length);
    if (s === same[0] && !(base && sameSlice(base, s))) {
      set.push({ ...plain(s), from: s.from });
    }
  }
  return remove.length || set.length ? { op: "slices.set", remove, set } : null;
};
