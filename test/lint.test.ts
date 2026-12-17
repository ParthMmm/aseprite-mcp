import assert from "node:assert/strict";
import { test } from "node:test";

import { lint, MAX_ISSUES } from "../src/lint.ts";
import type { LintSprite } from "../src/lint.ts";
import * as R from "../src/raster.ts";

const P = {
  g: "#00ff00",
  h: "#ff000080",
  k: "#000000",
  r: "#ff0000",
};

const cel = (rows: string[]): Uint8Array => {
  const cv = R.blank(Math.max(...rows.map((r) => r.length)), rows.length);
  R.map(cv, P, rows);
  return cv.data;
};

const sprite = (
  cels: Record<string, string[][]>,
  o: Partial<Pick<LintSprite, "durations" | "tags">> = {}
): LintSprite => {
  const [layerCels] = Object.values(cels);
  const [first] = layerCels;
  const frames = layerCels.length;
  return {
    cel: (layer, frame) => cel(cels[layer][frame]),
    durations: o.durations ?? Array.from({ length: frames }, () => 100),
    height: first.length,
    layers: Object.keys(cels),
    tags: o.tags ?? [],
    width: Math.max(...first.map((r) => r.length)),
  };
};

test("stray finds pixels with no neighbours, diagonal lines are not stray", () => {
  const s = sprite({
    body: [["rr...", "rr...", "....g", "k....", ".k..."]],
  });
  const { issues, total } = lint(s, { checks: ["stray"] });
  assert.equal(total, 1);
  assert.deepEqual(issues[0], {
    at: [4, 2],
    check: "stray",
    count: 1,
    frame: 0,
    layer: "body",
    message:
      "Lone #00ff00 pixel at (4, 2) touches no other pixel; remove it or connect it.",
    severity: "warning",
  });
});

test("semi-alpha groups pixels by colour with the first position", () => {
  const s = sprite({ body: [["rhh", "rrh"]] });
  const { issues } = lint(s, { checks: ["semi-alpha"] });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].check, "semi-alpha");
  assert.deepEqual(issues[0].at, [1, 0]);
  assert.equal(issues[0].count, 3);
  assert.match(
    issues[0].message,
    /3 pixels of #ff000080 are semi-transparent/u
  );
});

test("off-palette groups colours not in the palette, most pixels first", () => {
  const s = sprite({ body: [["rgg", "gkk", "kkr"]] });
  const { issues } = lint(s, { checks: ["off-palette"], palette: ["#f00"] });
  assert.deepEqual(
    issues.map((i) => [i.message.slice(0, 7), i.count, i.at]),
    [
      ["#000000", 4, [1, 1]],
      ["#00ff00", 3, [1, 0]],
    ]
  );
  assert.throws(() => lint(s, { checks: ["off-palette"] }), /needs a palette/u);
});

test("orphan finds colours used once; colors reports a cel over the limit", () => {
  const s = sprite({ body: [["rrg", "rrk"]] });
  const orphans = lint(s, { checks: ["orphan"] }).issues;
  assert.deepEqual(
    orphans.map((i) => i.at),
    [
      [2, 0],
      [2, 1],
    ]
  );
  const { issues } = lint(s, { checks: ["colors"], maxColors: 2 });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].severity, "info");
  assert.equal(issues[0].count, 3);
  assert.equal(lint(s, { checks: ["colors"] }).total, 0);
});

test("durations and untagged look at the frames of a multi-frame sprite", () => {
  const blank = [""];
  const s = sprite(
    { body: [blank, blank, blank, blank, blank] },
    { tags: [{ from: 1, name: "run", to: 2 }] }
  );
  const { issues } = lint(s, { checks: ["durations", "untagged"] });
  assert.deepEqual(
    issues.map((i) => [i.check, i.count, i.frame, i.layer]),
    [
      ["durations", 5, null, null],
      ["untagged", 3, null, null],
    ]
  );
  assert.match(issues[1].message, /Frames 0, 3-4 are in no tag/u);
  const varied = sprite({ body: [blank, blank] }, { durations: [100, 200] });
  assert.equal(lint(varied, { checks: ["durations"] }).total, 0);
  assert.equal(lint(sprite({ body: [blank] })).total, 0);
});

test("default checks skip orphan; warnings come first; the list is capped", () => {
  // 36 lone dots per cel, 4 cels; plus the durations and untagged notes.
  const dots = Array.from({ length: 12 }, (_, y) =>
    y % 2 ? "" : "r.".repeat(6)
  );
  const s = sprite({ a: [dots, dots], b: [dots, dots] });
  const result = lint(s);
  assert.equal(result.counts.stray, 144);
  assert.equal(result.total, 146);
  assert.equal(result.issues.length, MAX_ISSUES);
  assert.ok(result.issues.every((i) => i.severity === "warning"));
  assert.equal(result.counts.orphan, undefined);
});

test("layer and frame narrow the cels; unknown names fail", () => {
  const s = sprite({ a: [["r"], ["g"]], b: [["k"], ["k"]] });
  const { issues } = lint(s, { checks: ["stray"], frame: 1, layer: "a" });
  assert.deepEqual(
    issues.map((i) => [i.layer, i.frame]),
    [["a", 1]]
  );
  assert.throws(
    () => lint(s, { layer: "nope" }),
    /no drawable layer "nope"\. Drawable layers: a, b\./u
  );
  assert.throws(() => lint(s, { frame: 2 }), /frame 2 does not exist/u);
  assert.throws(() => lint(s, { checks: ["typo"] }), /unknown check "typo"/u);
});

test("layer takes a bare name inside a group when only one layer has it", () => {
  const s = sprite({
    "body/arm": [["r"]],
    "fx/glow": [["g"]],
    "fx/sub/glow": [["k"]],
  });
  const { issues } = lint(s, { checks: ["stray"], layer: "arm" });
  assert.deepEqual(
    issues.map((i) => i.layer),
    ["body/arm"]
  );
  assert.throws(
    () => lint(s, { layer: "glow" }),
    /'glow' matches 2 layers: fx\/glow, fx\/sub\/glow\. Pass the full path\./u
  );
  assert.throws(() => lint(s, { layer: "body" }), /no drawable layer "body"/u);
});

test("past the cap, counts stay exact and the issues are the colours with most pixels", () => {
  // 60 colours on one row: colour i has i + 1 pixels, so 1 orphan; every colour is off the palette.
  const width = (60 * 61) / 2;
  const cv = R.blank(width, 1);
  let x = 0;
  for (let i = 0; i < 60; i += 1) {
    const hex = `#0001${i.toString(16).padStart(2, "0")}`;
    R.line(cv, x, 0, x + i, 0, hex);
    x += i + 1;
  }
  const s: LintSprite = {
    cel: () => cv.data,
    durations: [100],
    height: 1,
    layers: ["a"],
    tags: [],
    width,
  };
  const r = lint(s, {
    checks: ["off-palette", "orphan", "colors"],
    palette: ["#000000"],
  });
  assert.deepEqual(r.counts, { colors: 1, "off-palette": 60, orphan: 1 });
  assert.equal(r.total, 62);
  assert.equal(r.issues.length, MAX_ISSUES);
  assert.deepEqual(
    r.issues.map((i) => i.count),
    Array.from({ length: MAX_ISSUES }, (_, i) => 60 - i)
  );
  assert.ok(r.issues.every((i) => i.check === "off-palette"));
  // Equal counts keep first-seen order.
  const ties = R.blank(4, 1);
  R.map(ties, P, ["rgkh"]);
  const tied = lint(
    { ...s, cel: () => ties.data, width: 4 },
    { checks: ["orphan"] }
  );
  assert.deepEqual(
    tied.issues.map((i) => i.at),
    [
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
    ]
  );
});

/** A one-layer, one-frame sprite whose pixel (x, y) is colour(x, y). */
const painted = (
  width: number,
  height: number,
  colour: (x: number, y: number) => string
): LintSprite => {
  const cv = R.blank(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      R.px(cv, [[x, y, colour(x, y)]]);
    }
  }
  return {
    cel: () => cv.data,
    durations: [100],
    height,
    layers: ["tile"],
    tags: [],
    width,
  };
};
const GRAYS = [
  "#101010",
  "#303030",
  "#505050",
  "#707070",
  "#909090",
  "#b0b0b0",
  "#d0d0d0",
  "#f0f0f0",
];
const ROCK = ["#3a2f45", "#5a4a63", "#7b6a7f", "#a08f9a"];

test("seam passes a tile that wraps and names the edges of one that does not", () => {
  // A diagonal pattern with a period that divides 8: the wrap is like any other neighbour pair.
  const wraps = painted(8, 8, (x, y) => ROCK[(x + y) % 4]);
  assert.equal(lint(wraps, { checks: ["seam"] }).total, 0);
  // Dark to light, left to right: the last column meets the first with a hard edge.
  const ramp = painted(8, 8, (x) => GRAYS[x]);
  const { issues } = lint(ramp, { checks: ["seam"] });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].check, "seam");
  assert.equal(issues[0].severity, "info");
  assert.deepEqual(issues[0].at, [7, 0]);
  assert.equal(issues[0].count, 8);
  assert.match(issues[0].message, /^The left and right edges do not match/u);
  assert.match(issues[0].message, /from the last column to the first/u);
  const turned = painted(8, 8, (_x, y) => GRAYS[y]);
  assert.match(
    lint(turned, { checks: ["seam"] }).issues[0].message,
    /^The top and bottom edges do not match/u
  );
  assert.equal(lint(ramp).counts.seam, undefined, "off by default");
});

test("seam passes a tile with a line along one edge", () => {
  // Flat stone with grout in its last column: it repeats cleanly, because the grout meets stone on both sides.
  const grout = painted(16, 16, (x) => (x === 15 ? "#202020" : "#a08f9a"));
  assert.equal(lint(grout, { checks: ["seam"] }).total, 0);
});

test("seam checks each rect in tiles on its own", () => {
  const sheet = painted(16, 8, (x, y) =>
    x < 8 ? ROCK[(x + y) % 4] : GRAYS[x - 8]
  );
  const { issues } = lint(sheet, {
    checks: ["seam"],
    tiles: [
      [0, 0, 8, 8],
      [8, 0, 8, 8],
    ],
  });
  assert.deepEqual(
    issues.map((i) => i.at),
    [[15, 0]]
  );
  assert.match(
    issues[0].message,
    /^Tile 1 \[8, 0, 8, 8\]: The left and right/u
  );
});

test("edges reports variant tiles whose border differs from the first tile's", () => {
  // Three 4x4 tiles side by side: tile 1 changes only its middle, tile 2 also one pixel of its top row.
  const sheet = painted(12, 4, (x, y) => {
    const tx = x % 4;
    const middle = tx > 0 && tx < 3 && y > 0 && y < 3;
    if (x >= 4 && middle) {
      return "#ff0000";
    }
    if (x === 9 && y === 0) {
      return "#00ff00";
    }
    return ROCK[(tx + 2 * y) % 4];
  });
  const tiles: R.Rect[] = [
    [0, 0, 4, 4],
    [4, 0, 4, 4],
    [8, 0, 4, 4],
  ];
  const { issues } = lint(sheet, { checks: ["edges"], tiles });
  assert.equal(issues.length, 1);
  assert.equal(issues[0].check, "edges");
  assert.deepEqual(issues[0].at, [9, 0]);
  assert.equal(issues[0].count, 1);
  assert.match(
    issues[0].message,
    /^Tile 2 \[8, 0, 4, 4\]: The top row differs from tile 0 in 1 pixel, first at \(9, 0\)/u
  );
  assert.throws(
    () => lint(sheet, { checks: ["edges"] }),
    /edges check needs tiles/u
  );
  assert.throws(
    () =>
      lint(sheet, {
        checks: ["edges"],
        tiles: [
          [0, 0, 4, 4],
          [4, 0, 4, 3],
        ],
      }),
    /tile 1 is 4x3, but tile 0 is 4x4/u
  );
  assert.throws(
    () => lint(sheet, { checks: ["seam"], tiles: [[10, 0, 4, 4]] }),
    /tile 0 must be \[x, y, w, h\] in whole numbers inside the 12x4 canvas/u
  );
});
