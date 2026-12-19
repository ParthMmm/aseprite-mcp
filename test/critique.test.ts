import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { decodePng } from "../src/codecs.ts";
import { createWorkspace } from "../src/files.ts";
import { createRuntime } from "../src/program.ts";
import * as R from "../src/raster.ts";
import { critiqueSheet, renderSpriteView } from "../src/render.ts";
import { createFakeLink, pixel } from "./fake-link.ts";

const sha = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 16);
/** A PNG's size and decoded pixels, so the hash does not depend on the deflate output. */
const shaPng = (png: Buffer): string => {
  const img = decodePng(png);
  return sha(
    new Uint8Array([
      ...new Uint8Array(new Uint32Array([img.width, img.height]).buffer),
      ...img.data,
    ])
  );
};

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

// Pixel hashes matching main before critique panels and outline light existed: the defaults must not move.
test("default critique sheets are byte-for-byte unchanged", () => {
  assert.equal(shaPng(critiqueSheet(fixture()).png), "9bcf36b64c6aed16");
  assert.equal(
    shaPng(critiqueSheet(fixture(), { background: [20, 30, 40] }).png),
    "d48fa3344d30da22"
  );
  assert.equal(
    shaPng(renderSpriteView([fixture()], { critique: true }).png),
    "9bcf36b64c6aed16"
  );
  assert.equal(
    shaPng(renderSpriteView([fixture(), fixture()], { critique: true }).png),
    "f6ff8711169c9b9c"
  );
});

test("default selective outline is byte-for-byte unchanged", () => {
  const plain = fixture();
  R.outline(plain, null as never);
  assert.equal(sha(plain.data), "3166f17e65a578f0");
  const snapped = fixture();
  R.outline(snapped, null as never, {
    palette: ["#101020", "#803030", "#e08080", "#204060"],
  });
  assert.equal(sha(snapped.data), "dacd4d9eb1790837");
});

const sheetPixel = (png: Buffer, x: number, y: number): number[] => {
  const img = decodePng(png);
  const o = (y * img.width + x) * 4;
  return [...img.data.subarray(o, o + 4)];
};

const row = (pixels: readonly (readonly number[])[]): R.Canvas => ({
  data: new Uint8Array(pixels.flat()),
  height: 1,
  width: pixels.length,
});

test("values panel posterizes lightness to 3 levels, background too", () => {
  const cv = row([
    [0, 0, 0, 255],
    [128, 128, 128, 255],
    [255, 255, 255, 255],
    [0, 0, 0, 0],
  ]);
  const sheet = critiqueSheet(cv, {
    background: [250, 250, 250],
    panels: ["values"],
    scale: 2,
  });
  assert.deepEqual([sheet.width, sheet.height], [4 + 8 + 4, 4 + 2 + 4]);
  assert.deepEqual(sheetPixel(sheet.png, 4, 4), [40, 40, 40, 255], "dark");
  assert.deepEqual(sheetPixel(sheet.png, 6, 4), [128, 128, 128, 255], "mid");
  assert.deepEqual(sheetPixel(sheet.png, 8, 4), [216, 216, 216, 255], "light");
  assert.deepEqual(
    sheetPixel(sheet.png, 10, 4),
    [216, 216, 216, 255],
    "light background"
  );
});

test("2x panel draws the sprite at twice true size next to 1x", () => {
  const cv = row([
    [255, 0, 0, 255],
    [0, 0, 255, 255],
  ]);
  const sheet = critiqueSheet(cv, { panels: ["1x", "2x"], scale: 5 });
  assert.deepEqual([sheet.width, sheet.height], [4 + 2 + 4 + 4 + 4, 4 + 2 + 4]);
  assert.deepEqual(sheetPixel(sheet.png, 4, 4), [255, 0, 0, 255], "1x");
  assert.deepEqual(sheetPixel(sheet.png, 5, 4), [0, 0, 255, 255], "1x");
  for (const [x, y] of [
    [10, 4],
    [11, 5],
  ]) {
    assert.deepEqual(sheetPixel(sheet.png, x, y), [255, 0, 0, 255], "2x red");
  }
  for (const [x, y] of [
    [12, 4],
    [13, 5],
  ]) {
    assert.deepEqual(sheetPixel(sheet.png, x, y), [0, 0, 255, 255], "2x blue");
  }
});

test("squint panel is half scale and blurs edges without darkening them", () => {
  // 8x4: the left half solid red, the right half transparent.
  const data = new Uint8Array(8 * 4 * 4);
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      data.set([255, 0, 0, 255], (y * 8 + x) * 4);
    }
  }
  const sheet = critiqueSheet(
    { data, height: 4, width: 8 },
    { background: [0, 0, 255], panels: ["color", "squint"], scale: 6 }
  );
  const squintLeft = 4 + 8 * 6 + 4;
  assert.deepEqual(
    [sheet.width, sheet.height],
    [squintLeft + 8 * 3 + 4, 4 + 4 * 6 + 4]
  );
  assert.deepEqual(
    sheetPixel(sheet.png, squintLeft, 4),
    [255, 0, 0, 255],
    "the canvas edge stays red: no black comes in from outside"
  );
  assert.deepEqual(
    sheetPixel(sheet.png, squintLeft + 23, 4),
    [0, 0, 255, 255],
    "far from the shape: the background"
  );
  const [r, g, b] = sheetPixel(sheet.png, squintLeft + 12, 4);
  assert.ok(r > 40 && r < 215 && b > 40 && b < 215, `blurred edge ${r},${b}`);
  assert.equal(g, 0, "premultiplied: red and blue mix with no dark fringe");
  assert.ok(r + b >= 250, `no dark fringe: ${r} + ${b}`);
});

test("critique panels as a list: names checked, defaults the same as true", () => {
  const panels = ["color", "gray", "silhouette", "1x"] as const;
  assert.equal(
    shaPng(renderSpriteView([fixture()], { critique: panels }).png),
    shaPng(renderSpriteView([fixture()], { critique: true }).png)
  );
  assert.throws(
    () => critiqueSheet(fixture(), { panels: [] }),
    /critique panels must be a list/u
  );
  assert.throws(
    () => critiqueSheet(fixture(), { panels: ["sepia" as never] }),
    /Unknown critique panel "sepia"\. Choose from color, gray, values, silhouette, squint, deutan, 1x, 2x\./u
  );
});

/** Every pixel's RGBA flipped left to right. */
const mirrored = (cv: R.Canvas): number[] => {
  const out: number[] = [];
  for (let y = 0; y < cv.height; y += 1) {
    for (let x = cv.width - 1; x >= 0; x -= 1) {
      const o = (y * cv.width + x) * 4;
      out.push(...cv.data.subarray(o, o + 4));
    }
  }
  return out;
};

const block = (): R.Canvas => {
  const cv: R.Canvas = {
    data: new Uint8Array(5 * 5 * 4),
    height: 5,
    width: 5,
  };
  for (let y = 1; y < 4; y += 1) {
    for (let x = 1; x < 4; x += 1) {
      cv.data.set([200, 40, 40, 255], (y * 5 + x) * 4);
    }
  }
  return cv;
};

const lightness = (cv: R.Canvas, x: number, y: number): number => {
  const o = (y * cv.width + x) * 4;
  return cv.data[o] + cv.data[o + 1] + cv.data[o + 2];
};

test("outline light turns the selective shading to face the light", () => {
  const plain = block();
  R.outline(plain, null as never);
  const topLeft = block();
  R.outline(topLeft, null as never, { light: [-1, -1] });
  assert.deepEqual(
    [...topLeft.data],
    [...plain.data],
    "[-1, -1] is the default"
  );

  const topRight = block();
  R.outline(topRight, null as never, { light: [1, -1] });
  assert.deepEqual([...topRight.data], mirrored(plain), "a mirrored light");
  assert.ok(lightness(topRight, 4, 2) > lightness(topRight, 0, 2));

  const below = block();
  R.outline(below, null as never, { light: [0, 2] });
  assert.ok(lightness(below, 2, 4) > lightness(below, 2, 0), "bottom is lit");
  assert.equal(
    lightness(below, 0, 2),
    lightness(below, 2, 0),
    "side edges, square to the light, take the shadow"
  );

  for (const light of [[0, 0], [1], "left", [Number.NaN, 1]]) {
    assert.throws(
      () => R.outline(block(), null as never, { light: light as never }),
      /outline: light must be \[dx, dy\]/u
    );
  }
});

const runtime = async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-critique-"));
  const link = createFakeLink();
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: nodePath.join(dir, "lib"),
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  return { link, rt: createRuntime({ link, workspace }) };
};

test("view critique panels pass through a program; bad panels throw", async () => {
  const { rt } = await runtime();
  const r = await rt.execute(`
    const s = await sprite({ new: [4, 2] })
    s.cel("Layer 1").rect([0, 0, 2, 2], "#000000", { fill: true })
    s.cel("Layer 1").rect([2, 0, 2, 2], "#ffffff", { fill: true })
    const v = await s.view({ critique: { panels: ["values", "2x"] }, scale: 3 })
    const errors = []
    const plain = await s.view({ critique: null })
    for (const critique of [{ panels: ["sepia"] }, { panels: [] }, { panls: ["gray"] }, "gray"]) {
      try { await s.view({ critique }) } catch (e) { errors.push(String(e.message ?? e)) }
    }
    return { v, plain, errors }
  `);
  assert.equal(r.ok, true, JSON.stringify(r.ok ? null : r.error));
  const { v, plain, errors } = (r as { value: unknown }).value as {
    v: { path: string; width: number; height: number };
    plain: { width: number; height: number };
    errors: string[];
  };
  assert.deepEqual([v.width, v.height], [4 + 12 + 4 + 8 + 4, 4 + 6 + 4]);
  const png = await readFile(v.path);
  assert.deepEqual(sheetPixel(png, 4, 4), [40, 40, 40, 255], "values: dark");
  assert.deepEqual(
    sheetPixel(png, 10, 4),
    [216, 216, 216, 255],
    "values: light"
  );
  assert.deepEqual(sheetPixel(png, 20, 4), [0, 0, 0, 255], "2x: black");
  assert.deepEqual(sheetPixel(png, 24, 5), [255, 255, 255, 255], "2x: white");
  assert.notEqual(plain.width, v.width, "critique: null draws a plain view");
  assert.equal(errors.length, 4);
  assert.match(
    errors[0],
    /view: unknown critique panel "sepia"\. Choose from color, gray, values, silhouette, squint, deutan, 1x, 2x\./u
  );
  assert.match(errors[1], /view: critique takes true or \{ panels/u);
  assert.match(errors[2], /view: critique: unknown option 'panls'/u);
  assert.match(errors[3], /view: critique takes true or \{ panels/u);
});

test("outline light combines with palette and mask in a program", async () => {
  const { link, rt } = await runtime();
  const r = await rt.execute(`
    const draw = async (light) => {
      const s = await sprite({ new: [8, 8] })
      s.layer("zone")
      s.cel("zone").rect([0, 0, 4, 8], "#ffffff", { fill: true })
      const c = s.cel("Layer 1")
      c.rect([2, 2, 4, 4], "#c03030", { fill: true })
      const o = { palette: ["#200808", "#902020"], mask: { layer: "zone" } }
      const n = c.outline(light ? { ...o, light } : o)
      return { id: s.id, n }
    }
    return [await draw(), await draw([1, 0])]
  `);
  assert.equal(r.ok, true, JSON.stringify(r.ok ? null : r.error));
  const [plain, fromRight] = (r as { value: unknown }).value as {
    id: number;
    n: number;
  }[];
  const at = (id: number, x: number, y: number) =>
    pixel(link.sprite(id).state.cels.get("Layer 1@0"), 8, x, y);
  for (const { id, n } of [plain, fromRight]) {
    assert.equal(n, 8, "left edge and the masked half of top and bottom");
    assert.equal(at(id, 6, 3)?.[3], 0, "the right edge is outside the mask");
    for (const [x, y] of [
      [1, 3],
      [2, 1],
    ]) {
      const c = at(id, x, y);
      assert.ok(c, "outline pixel");
      assert.ok(
        ["32,8,8", "144,32,32"].includes(c.slice(0, 3).join(",")),
        `on palette: ${c}`
      );
    }
  }
  assert.deepEqual(at(plain.id, 1, 3), [144, 32, 32, 255], "lit from top-left");
  assert.deepEqual(at(fromRight.id, 1, 3), [32, 8, 8, 255], "in shadow");
});
