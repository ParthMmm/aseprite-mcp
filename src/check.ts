// Argument checks shared by the program API, the draft and the raster helpers.

export const MAX_CANVAS = 4096;

export const messageOf = (e: unknown): string =>
  String(
    (typeof e === "object" && e !== null && "message" in e
      ? e.message
      : undefined) ?? e
  );

/** Throws "<label> must be a whole number >= <min>, got <value>." unless value is such a number. */
export const wholeNumber = (label: string, value: unknown, min = 1): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new Error(
      `${label} must be a whole number >= ${min}, got ${JSON.stringify(value)}.`
    );
  }
  return value;
};

const canvasSide = (v: unknown): boolean =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_CANVAS;

export const checkCanvasSize = (
  label: string,
  w: unknown,
  h: unknown
): void => {
  if (!canvasSide(w) || !canvasSide(h)) {
    throw new Error(
      `${label}: whole numbers 1-${MAX_CANVAS}, got ${JSON.stringify(w)}, ${JSON.stringify(h)}.`
    );
  }
};

/** Every key of an options type, so a key list cannot drift from it: `{ a: true } satisfies OptionKeys<O>`. */
export type OptionKeys<O> = Record<keyof O, true>;

/** Edit distance between two short strings (insert, delete, substitute). */
const distance = (a: string, b: string): number => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (const [i, ca] of [...a].entries()) {
    const row = [i + 1];
    for (const [j, cb] of [...b].entries()) {
      row.push(
        Math.min(prev[j + 1] + 1, row[j] + 1, prev[j] + (ca === cb ? 0 : 1))
      );
    }
    prev = row;
  }
  return prev[b.length];
};

/** The valid key nearest to `key`, when it is a likely typo. */
const nearest = (key: string, valid: string[]): string | undefined => {
  let best: string | undefined;
  let bestD = Math.min(2, key.length - 1);
  for (const v of valid) {
    const d = distance(key.toLowerCase(), v.toLowerCase());
    if (d <= bestD) {
      best = v;
      bestD = d - 1;
    }
  }
  return best;
};

const quote = (k: string): string => `'${k}'`;

/**
 * Throws when an options object has a key that `method` does not read, so a typo never passes silently.
 * Anything other than a plain object (undefined, a number, an array) passes; the method decides what it means.
 */
export const checkOptions = (
  method: string,
  o: unknown,
  keys: Readonly<Record<string, true>>
): void => {
  if (typeof o !== "object" || o === null || Array.isArray(o)) {
    return;
  }
  const bad = Object.keys(o).filter((k) => !Object.hasOwn(keys, k));
  if (!bad.length) {
    return;
  }
  const valid = Object.keys(keys);
  const hints = bad.flatMap((k) => {
    const near = nearest(k, valid);
    if (near === undefined) {
      return [];
    }
    return [
      bad.length === 1
        ? ` Did you mean ${quote(near)}?`
        : ` Did you mean ${quote(near)} for ${quote(k)}?`,
    ];
  });
  throw new Error(
    `${method}: unknown option${bad.length === 1 ? "" : "s"} ${bad.map(quote).join(", ")}. Valid options: ${valid.join(", ")}.${hints.join("")}`
  );
};
