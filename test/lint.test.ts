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
  const width = Math.max(...first.map((r) => r.length));
  const height = first.length;
  return {
    cel: (layer, frame) => cel(cels[layer][frame]),
    durations: o.durations ?? Array.from({ length: frames }, () => 100),
    // The top layer's opaque pixels cover the ones below; enough for tests without blending.
    flatten: (frame) => {
      const cv = R.blank(width, height);
      for (const layer of Object.keys(cels)) {
        R.map(cv, P, cels[layer][frame]);
      }
      return cv;
    },
    height,
    layers: Object.keys(cels),
    shown: Object.keys(cels),
    tags: o.tags ?? [],
    width,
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
    flatten: () => cv,
    height: 1,
    layers: ["a"],
    shown: ["a"],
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
    flatten: () => cv,
    height,
    layers: ["tile"],
    shown: ["tile"],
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

/** A one-layer, one-frame sprite of a canvas. */
const ofCanvas = (cv: R.Canvas): LintSprite => ({
  cel: () => cv.data,
  durations: [100],
  flatten: () => cv,
  height: cv.height,
  layers: ["a"],
  shown: ["a"],
  tags: [],
  width: cv.width,
});

const shapes = (rows: string[], checks: string[]) =>
  lint(sprite({ body: [rows] }), { checks });

test("jaggies flags a run that breaks the rhythm and names the runs", () => {
  // Row runs 2,2,4,2,2: the 4 sticks out.
  const r = shapes(
    [
      "kk..........",
      "..kk........",
      "....kkkk....",
      "........kk..",
      "..........kk",
    ],
    ["jaggies"]
  );
  assert.equal(r.total, 1);
  assert.deepEqual(r.issues[0].at, [4, 2]);
  assert.equal(r.issues[0].severity, "info");
  assert.match(r.issues[0].message, /row runs 2,2,4,2,2/u);
  // A dip in a curve: 6,3,1,2,1 shrinks, then grows again.
  const curve = shapes(
    [
      "kkkkkk.......",
      "......kkk....",
      ".........k...",
      "..........kk.",
      "............k",
    ],
    ["jaggies"]
  );
  assert.equal(curve.total, 1);
  assert.deepEqual(curve.issues[0].at, [9, 2]);
  // One odd run among equal runs: 2,2,1,2,2.
  assert.equal(
    shapes(
      ["kk.......", "..kk.....", "....k....", ".....kk..", ".......kk"],
      ["jaggies"]
    ).total,
    1
  );
});

test("jaggies passes regular slopes, steady curves and the repo's lines and ellipses", () => {
  // 2,3,2,3 is a 5:2 slope; 6,3,2,1 is a curve that shrinks steadily.
  assert.equal(
    shapes(
      ["kk........", "..kkk.....", ".....kk...", ".......kkk"],
      ["jaggies"]
    ).total,
    0
  );
  assert.equal(
    shapes(
      ["kkkkkk.....", "......kkk..", ".........kk", "...........k"],
      ["jaggies"]
    ).total,
    0
  );
  for (const [x1, y1] of [
    [7, 3],
    [8, 3],
    [3, 7],
    [9, 6],
    [6, 9],
    [10, 10],
    [12, 3],
  ]) {
    const cv = R.blank(16, 16);
    R.line(cv, 0, 0, x1, y1, "#000");
    assert.equal(
      lint(ofCanvas(cv), { checks: ["jaggies"] }).total,
      0,
      `${x1},${y1}`
    );
  }
  // From 26 px, ellipse() draws runs such as 6,3,1,2,1, which jaggies flags; this loop stops below that.
  for (let n = 4; n <= 24; n += 1) {
    for (const [m, fill] of [
      [n, false],
      [n, true],
      [Math.max(3, Math.round(n * 0.6)), false],
      [Math.max(3, Math.round(n * 0.6)), true],
    ] as const) {
      const cv = R.blank(32, 32);
      R.ellipse(cv, [2, 2, n, m], "#c33", { fill });
      if (fill) {
        R.outline(cv, "#000", { mode: "outside" });
      }
      const { total } = lint(ofCanvas(cv), {
        checks: ["jaggies", "doubles", "banding"],
      });
      assert.equal(total, 0, `ellipse ${n}x${m} fill ${fill}`);
    }
  }
});

test("doubles flags an L-corner on a 1-px line, not a rect corner", () => {
  const r = shapes(["k...", "kk..", "..k.", "...k"], ["doubles"]);
  assert.equal(r.total, 1);
  assert.deepEqual(r.issues[0].at, [0, 1]);
  assert.match(r.issues[0].message, /L-corner on a 1-px line/u);
  assert.equal(
    shapes(["kkkkk", "k...k", "k...k", "kkkkk"], ["doubles"]).total,
    0
  );
  // A filled block's corners are not strokes.
  assert.equal(shapes(["kkk", "kkk", "kkk"], ["doubles"]).total, 0);
});

test("doubles fix removes every other step of a doubled staircase and leaves a 1:1 line", () => {
  const cv = R.blank(4, 4);
  R.map(cv, P, ["kk..", ".kk.", "..kk", "...k"]);
  const erased: [string, number, [number, number][]][] = [];
  const s: LintSprite = {
    ...ofCanvas(cv),
    erase: (layer, frame, points) => {
      erased.push([layer, frame, points]);
      R.px(
        cv,
        points.map(([x, y]): R.Point => [x, y, "#00000000"])
      );
    },
  };
  const r = lint(s, { checks: ["doubles"], fix: ["doubles"] });
  assert.equal(r.fixed, 3);
  assert.deepEqual(erased, [
    [
      "a",
      0,
      [
        [1, 0],
        [2, 1],
        [3, 2],
      ],
    ],
  ]);
  assert.deepEqual(R.read(cv, { palette: P }).rows, ["k", ".k", "..k", "...k"]);
  assert.equal(lint(s, { checks: ["doubles"] }).total, 0);
  assert.throws(
    () => lint(s, { fix: ["doubles"] }),
    /needs that check in checks/u
  );
  assert.throws(
    () => lint(s, { checks: ["jaggies"], fix: ["jaggies"] }),
    /fix takes an array of "doubles"/u
  );
});

test("banding counts equal runs of two colours side by side, not an outline on a flat edge", () => {
  // Two 4-px runs of red and green start and end together, inside a black frame.
  const r = shapes(["kkkkkk", "krrrrk", "kggggk", "kkkkkk"], ["banding"]);
  assert.equal(r.total, 1);
  assert.equal(r.issues[0].count, 1);
  assert.deepEqual(r.issues[0].at, [1, 1]);
  assert.match(
    r.issues[0].message,
    /1 banding pair: .*4 px of #ff0000 over #00ff00 at \(1, 1\)/u
  );
  // On its own, at the canvas edge, and three bands deep.
  assert.equal(shapes(["rrrr", "gggg"], ["banding"]).issues[0]?.count, 1);
  assert.equal(
    shapes(["....", "rrrr", "gggg", "...."], ["banding"]).issues[0]?.count,
    1
  );
  assert.equal(
    shapes(["rrrr", "gggg", "kkkk"], ["banding"]).issues[0]?.count,
    2
  );
  // Offset by one pixel: no pair.
  assert.equal(
    shapes(["kkkkkk", "krrrrk", "kgggkk", "kkkkkk"], ["banding"]).total,
    0
  );
});

test("contrast names two colours of nearly the same lightness that share a border", () => {
  // #ff0000 and #8a8a8a have about the same OKLab lightness.
  const P2 = { a: "#8a8a8a", k: "#000000", r: "#ff0000" };
  const run = (rows: string[]) => {
    const cv = R.blank(rows[0].length, rows.length);
    R.map(cv, P2, rows);
    return lint(ofCanvas(cv), { checks: ["contrast"] });
  };
  const r = run(["rrrrrrrr", "rrrrrrrr", "aaaaaaaa"]);
  assert.equal(r.total, 1);
  assert.deepEqual([r.issues[0].at, r.issues[0].count], [[0, 1], 8]);
  assert.match(
    r.issues[0].message,
    /#8a8a8a and #ff0000 touch along 8 px from \(0, 1\)/u
  );
  // A border under 6 px, and a dark neighbour, pass.
  assert.equal(run(["rrrr", "aaaa"]).total, 0);
  assert.equal(run(["rrrrrrrr", "kkkkkkkk"]).total, 0);
});

test("merge names a layer that touches a lower layer with the same value", () => {
  const P2 = { a: "#8a8a8a", k: "#000000", r: "#ff0000" };
  const layered = (arm: string): LintSprite => {
    const body = R.blank(10, 8);
    R.rect(body, [0, 0, 8, 8], P2.r, { fill: true });
    const top = R.blank(10, 8);
    R.rect(top, [8, 0, 2, 8], arm, { fill: true });
    const flat = R.blank(10, 8);
    R.rect(flat, [0, 0, 8, 8], P2.r, { fill: true });
    R.rect(flat, [8, 0, 2, 8], arm, { fill: true });
    const cels: Record<string, R.Canvas> = { arm: top, body };
    return {
      cel: (layer) => cels[layer].data,
      durations: [100],
      flatten: () => flat,
      height: 8,
      layers: ["body", "arm"],
      shown: ["body", "arm"],
      tags: [],
      width: 10,
    };
  };
  const r = lint(layered(P2.a), { checks: ["merge"] });
  assert.equal(r.total, 1);
  assert.deepEqual(
    [r.issues[0].layer, r.issues[0].frame, r.issues[0].at, r.issues[0].count],
    ["arm", 0, [8, 0], 8]
  );
  assert.match(r.issues[0].message, /"arm" merges into "body" for 8 px/u);
  assert.equal(lint(layered(P2.k), { checks: ["merge"] }).total, 0);
  // A hidden arm does not merge.
  assert.equal(
    lint({ ...layered(P2.a), shown: ["body"] }, { checks: ["merge"] }).total,
    0
  );
  assert.equal(
    lint(layered(P2.a), { checks: ["merge"], layer: "body" }).total,
    1
  );
});

test("near-colors pairs colours too close to tell apart", () => {
  const cv = R.blank(4, 1);
  R.px(cv, [
    [0, 0, "#ff0000"],
    [1, 0, "#ff0000"],
    [2, 0, "#fe0101"],
    [3, 0, "#00ff00"],
  ]);
  const r = lint(ofCanvas(cv), { checks: ["near-colors"] });
  assert.equal(r.total, 1);
  assert.deepEqual(r.issues[0].at, [2, 0]);
  assert.match(
    r.issues[0].message,
    /^#fe0101 \(1 pixel, first at \(2, 0\)\) and #ff0000 \(2 pixels\)/u
  );
});

test("loop flags a last frame equal to the first and a jump at the wrap", () => {
  const blank = ["....", "....", "....", "...."];
  const bar = (row: number) => blank.map((r, y) => (y === row ? "kkkk" : r));
  const fill = (rows: number) => blank.map((r, y) => (y < rows ? "kkkk" : r));
  const repeat = lint(sprite({ a: [bar(0), bar(1), bar(0)] }), {
    checks: ["loop"],
  });
  assert.equal(repeat.total, 1);
  assert.match(repeat.issues[0].message, /frame 2 is identical to frame 0/u);
  // Each step adds a row (4 px); the wrap removes 3 rows (12 px) after 3 steps of 4.
  const pop = sprite({ a: [fill(1), fill(2), fill(3), fill(4), fill(4)] });
  assert.equal(lint(pop, { checks: ["loop"] }).total, 0);
  const grow = sprite({ a: [fill(0), fill(1), fill(2), fill(3), fill(4)] });
  const popped = lint(grow, { checks: ["loop"] });
  assert.equal(popped.total, 1);
  assert.match(
    popped.issues[0].message,
    /frame 4 -> 0 changes 16 px, over 3x the median step \(4 px\)/u
  );
  // A smooth cycle passes, and a pingpong tag never wraps.
  assert.equal(
    lint(sprite({ a: [bar(0), bar(1), bar(2), bar(1)] }), { checks: ["loop"] })
      .total,
    0
  );
  const pingpong = sprite(
    { a: [bar(0), bar(1), bar(0)] },
    { tags: [{ direction: "pingpong", from: 0, name: "bob", to: 2 }] }
  );
  assert.equal(lint(pingpong, { checks: ["loop"] }).total, 0);
});
