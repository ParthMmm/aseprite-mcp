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
  assert.throws(() => lint(s, { layer: "nope" }), /no drawable layer "nope"/u);
  assert.throws(() => lint(s, { frame: 2 }), /frame 2 does not exist/u);
  assert.throws(() => lint(s, { checks: ["typo"] }), /unknown check "typo"/u);
});
