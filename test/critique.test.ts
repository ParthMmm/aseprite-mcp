import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { decodePng } from "../src/codecs.ts";
import * as R from "../src/raster.ts";
import { critiqueSheet, renderSpriteView } from "../src/render.ts";

const sha = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 16);

/** 6x5: a red block with a blue corner, a green dot, and a half-transparent yellow pixel. */
const fixture = (): R.Canvas => {
  const w = 6;
  const h = 5;
  const data = new Uint8Array(w * h * 4);
  const put = (x: number, y: number, rgba: readonly number[]) =>
    data.set(rgba, (y * w + x) * 4);
  for (let y = 1; y < 4; y += 1) {
    for (let x = 1; x < 4; x += 1) {
      put(x, y, [200, 40, 40, 255]);
    }
  }
  put(3, 3, [30, 60, 220, 255]);
  put(5, 0, [40, 200, 90, 255]);
  put(4, 4, [240, 220, 30, 128]);
  return { data, height: h, width: w };
};

// Hashes taken on main before critique panels and outline light existed: the defaults must not move.
test("default critique sheets are byte-for-byte unchanged", () => {
  assert.equal(sha(critiqueSheet(fixture()).png), "d545b1133e0abd48");
  assert.equal(
    sha(critiqueSheet(fixture(), { background: [20, 30, 40] }).png),
    "6410f50c6564113d"
  );
  assert.equal(
    sha(renderSpriteView([fixture()], { critique: true }).png),
    "d545b1133e0abd48"
  );
  assert.equal(
    sha(renderSpriteView([fixture(), fixture()], { critique: true }).png),
    "d86ed6366f0de9f2"
  );
});

test("default selective outline is byte-for-byte unchanged", () => {
  const plain = fixture();
  R.outline(plain, undefined);
  assert.equal(sha(plain.data), "3166f17e65a578f0");
  const snapped = fixture();
  R.outline(snapped, undefined, {
    palette: ["#101020", "#803030", "#e08080", "#204060"],
  });
  assert.equal(sha(snapped.data), "dacd4d9eb1790837");
});
