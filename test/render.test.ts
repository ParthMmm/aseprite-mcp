import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { decodePng } from "../src/codecs.ts";
import {
  buildSpriteExport,
  compareSheet,
  composite,
  contactSheet,
  critiqueSheet,
  onionOpacity,
  renderSpriteView,
  renderView,
  withOnion,
} from "../src/render.ts";

const pixel = (
  img: { data: Uint8Array; width: number },
  x: number,
  y: number
) => [
  ...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 4),
];

test("composite blends visible layers bottom to top at their opacity", () => {
  const bottom = new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0, 10, 20, 30, 255]);
  const top = new Uint8Array([0, 0, 255, 255, 0, 255, 0, 255, 0, 0, 0, 0]);
  const hidden = new Uint8Array(12).fill(255);
  const out = composite(
    [
      { data: bottom },
      { data: top, opacity: 128 },
      { data: hidden, visible: false },
    ],
    3,
    1
  );
  assert.deepEqual([...out.data.subarray(0, 4)], [127, 0, 128, 255]);
  assert.deepEqual([...out.data.subarray(4, 8)], [0, 255, 0, 128]);
  assert.deepEqual([...out.data.subarray(8, 12)], [10, 20, 30, 255]);
});

const over = (blend: "multiply" | "screen" | "difference", back: number[]) => [
  ...composite(
    [
      { data: Uint8Array.from(back) },
      { blend, data: Uint8Array.of(128, 128, 255, 255) },
    ],
    1,
    1
  ).data,
];

test("composite applies Aseprite's blend modes, alpha handling included", () => {
  const solid = [200, 100, 50, 255];
  assert.deepEqual(over("multiply", solid), [100, 50, 50, 255]);
  assert.deepEqual(over("screen", solid), [228, 178, 255, 255]);
  assert.deepEqual(over("difference", solid), [72, 28, 205, 255]);
  // Half-transparent backdrop: the blend mixes with the normal result by backdrop alpha.
  assert.deepEqual(over("multiply", [200, 100, 50, 128]), [107, 69, 101, 255]);
  // Over nothing, every mode draws the source as normal.
  assert.deepEqual(over("difference", [0, 0, 0, 0]), [128, 128, 255, 255]);
});

test("renderView scales each pixel and shows a checkerboard or solid background", () => {
  const cv = {
    data: new Uint8Array([255, 0, 0, 255, 0, 0, 0, 0]),
    height: 1,
    width: 2,
  };
  const view = renderView(cv, { scale: 4 });
  assert.equal(view.width, 8);
  const img = decodePng(view.png);
  assert.deepEqual([img.width, img.height], [8, 4]);
  for (const [x, y] of [
    [0, 0],
    [3, 3],
  ]) {
    assert.deepEqual(pixel(img, x, y), [255, 0, 0, 255]);
  }
  assert.deepEqual(pixel(img, 4, 0), [204, 204, 204, 255]);
  assert.deepEqual(pixel(img, 6, 0), [255, 255, 255, 255]);

  const bg = decodePng(renderView(cv, { background: [8, 7, 7], scale: 2 }).png);
  assert.deepEqual(pixel(bg, 2, 0), [8, 7, 7, 255]);

  const plain = decodePng(renderView(cv, { checker: false, scale: 1 }).png);
  assert.deepEqual([...plain.data], [...cv.data]);
});

test("renderView picks a scale near 512 px and refuses huge images", () => {
  assert.equal(
    renderView({ data: new Uint8Array(32 * 16 * 4), height: 16, width: 32 })
      .scale,
    16
  );
  assert.equal(
    renderView({ data: new Uint8Array(100 * 10 * 4), height: 10, width: 100 })
      .scale,
    5
  );
  assert.throws(
    () =>
      renderView(
        { data: new Uint8Array(2048 * 2048 * 4), height: 2048, width: 2048 },
        { scale: 4 }
      ),
    /smaller scale/u
  );
});

test("critiqueSheet lays out colour, gray, silhouette, deutan and 1x panels", () => {
  const cv = {
    data: new Uint8Array([
      255, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255,
    ]),
    height: 2,
    width: 2,
  };
  const sheet = critiqueSheet(cv, { scale: 3 });
  const img = decodePng(sheet.png);
  assert.deepEqual(
    [img.width, img.height],
    [4 + 6 + 4 + 6 + 4 + 6 + 4 + 2 + 4, 4 + 6 + 4]
  );
  const gap = [96, 96, 104, 255];
  assert.deepEqual(pixel(img, 0, 0), gap);
  assert.deepEqual(pixel(img, 4, 4), [255, 0, 0, 255], "colour panel");
  assert.deepEqual(
    pixel(img, 14, 4),
    [76, 76, 76, 255],
    "gray panel: luma of red"
  );
  assert.deepEqual(
    pixel(img, 24, 4),
    [0, 0, 0, 255],
    "silhouette: solid is black"
  );
  assert.deepEqual(
    pixel(img, 27, 4),
    [255, 255, 255, 255],
    "silhouette: empty is white"
  );
  assert.deepEqual(pixel(img, 34, 4), [255, 0, 0, 255], "1x panel");
  assert.deepEqual(pixel(img, 35, 5), [0, 0, 255, 255], "1x panel");

  const withDeutan = decodePng(
    critiqueSheet(cv, {
      background: [16, 16, 16],
      panels: ["deutan"],
      scale: 2,
    }).png
  );
  assert.deepEqual(pixel(withDeutan, 6, 4), [16, 16, 16, 255]);
  assert.notDeepEqual(pixel(withDeutan, 4, 4), [255, 0, 0, 255]);

  assert.throws(
    () => critiqueSheet(cv, { panels: ["sepia"] as never }),
    /Unknown critique panel/u
  );
});

test("renderSpriteView puts several frames in contact sheet cells with gaps", () => {
  const a = {
    data: new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255]),
    height: 2,
    width: 1,
  };
  const b = {
    data: new Uint8Array([0, 0, 255, 255, 255, 255, 0, 255]),
    height: 2,
    width: 1,
  };
  const strip = renderSpriteView([a, b], {
    background: "#080707",
    scale: 1,
  });
  // Two 1x2 frames make one row: 4 px gaps around and between the cells.
  assert.deepEqual([strip.width, strip.height], [14, 10]);
  const img = decodePng(strip.png);
  assert.deepEqual(pixel(img, 4, 4), [255, 0, 0, 255]);
  assert.deepEqual(pixel(img, 6, 4), [96, 96, 104, 255], "gap");
  assert.deepEqual(pixel(img, 9, 5), [255, 255, 0, 255]);
});

const solid = (width: number, height: number, rgba: number[]) => {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data.set(rgba, i);
  }
  return { data, height, width };
};

test("renderView grid lines sit on pixel boundaries from scale 4 and are absent below", () => {
  const cv = solid(16, 2, [255, 255, 255, 255]);
  for (const scale of [4, 8]) {
    const img = decodePng(renderView(cv, { grid: 8, scale }).png);
    const row = scale + 1;
    for (let x = 0; x < 16 * scale; x += 1) {
      const onBoundary = x > 0 && x % scale === 0;
      const [r] = pixel(img, x, row);
      assert.equal(r < 255, onBoundary, `scale ${scale}, x ${x}`);
    }
    const [minor] = pixel(img, scale, row);
    const [major] = pixel(img, 8 * scale, row);
    assert.ok(major < minor, "every 8th line is stronger");
    assert.ok(pixel(img, 1, scale)[0] < 255, "horizontal boundary line");
  }
  const small = decodePng(renderView(cv, { grid: 8, scale: 2 }).png);
  assert.ok(
    small.data.every((v) => v === 255),
    "no grid at scale 2"
  );

  const dark = decodePng(
    renderView(solid(2, 1, [8, 7, 7, 255]), { grid: 8, scale: 4 }).png
  );
  assert.ok(pixel(dark, 4, 1)[0] > 8, "lines lighten a dark ground");

  const cropped = decodePng(
    renderView(cv, { grid: 4, origin: [2, 0], scale: 4 }).png
  );
  assert.ok(
    pixel(cropped, 2 * 4, 1)[0] < pixel(cropped, 4, 1)[0],
    "major lines follow sprite coordinates, not view columns"
  );
});

/** Reads a ruler label: the 3x5 glyphs drawn at 2x starting at (x, y). */
const DIGITS: Record<string, string> = {
  "010110010010111": "1",
  "101101111001001": "4",
  "111001010010010": "7",
  "111001011001111": "3",
  "111001111100111": "2",
  "111100111001111": "5",
  "111100111101111": "6",
  "111101101101111": "0",
  "111101111001111": "9",
  "111101111101111": "8",
};
const readLabel = (
  img: { data: Uint8Array; width: number },
  x: number,
  y: number,
  length: number
): string => {
  let text = "";
  for (let n = 0; n < length; n += 1) {
    let bits = "";
    for (let i = 0; i < 15; i += 1) {
      const [r] = pixel(
        img,
        x + n * 8 + (i % 3) * 2,
        y + Math.trunc(i / 3) * 2
      );
      bits += r > 200 ? "1" : "0";
    }
    text += DIGITS[bits] ?? "?";
  }
  return text;
};

test("renderView rulers label sprite coordinates of a cropped rect", () => {
  const cv = solid(10, 6, [0, 0, 0, 255]);
  const view = renderView(cv, { origin: [12, 30], rulers: true, scale: 8 });
  const left = 2 * 8 - 2 + 2 * 2 + 5;
  const top = 19;
  assert.deepEqual([view.width, view.height], [10 * 8 + left, 6 * 8 + top]);
  const img = decodePng(view.png);
  assert.equal(readLabel(img, left + 2, 2, 2), "12", "first column label");
  assert.equal(readLabel(img, left + 3 * 8 + 2, 2, 2), "15");
  assert.equal(readLabel(img, left + 8 * 8 + 2, 2, 2), "20");
  assert.equal(readLabel(img, 2, top + 1, 2), "30", "first row label");
  assert.equal(readLabel(img, 2, top + 2 * 8 + 1, 2), "32");
  assert.deepEqual(pixel(img, left, top - 1), [224, 224, 232, 255], "tick");
  assert.deepEqual(pixel(img, left, top), [0, 0, 0, 255], "sprite starts");
});

test("withOnion draws tinted ghosts under the frame at fading opacity", () => {
  const current = { data: new Uint8Array(12), height: 1, width: 3 };
  current.data.set([0, 255, 0, 255], 0);
  const red = solid(3, 1, [255, 0, 0, 255]);
  const blue = solid(3, 1, [0, 0, 255, 255]);
  const out = withOnion(current, { after: [blue], before: [red, red] });
  assert.deepEqual(pixel(out, 0, 0), [0, 255, 0, 255], "frame covers ghosts");
  const [r, g, b, a] = pixel(out, 1, 0);
  assert.equal(onionOpacity(1), 128);
  assert.equal(onionOpacity(2), 64);
  // Ghosts at 64 (two back) then 128 (one back and one ahead) stack to 1 - (1 - 64/255)(1 - 128/255)^2.
  assert.equal(
    a,
    Math.round(255 * (1 - (1 - 64 / 255) * (1 - 128 / 255) ** 2))
  );
  assert.ok(b > r && b > g, "nearest after-ghost (blue) is on top");

  const lone = withOnion(
    { data: new Uint8Array(4), height: 1, width: 1 },
    {
      after: [],
      before: [
        { data: new Uint8Array([200, 200, 200, 255]), height: 1, width: 1 },
      ],
    }
  );
  assert.deepEqual(pixel(lone, 0, 0), [227, 124, 124, 128], "red tint at 128");
});

test("renderSpriteView ignores aids in critique and rulers in a filmstrip", () => {
  const cv = solid(2, 2, [255, 255, 255, 255]);
  const plain = renderSpriteView([cv], { critique: true, scale: 4 });
  const aided = renderSpriteView([cv], {
    critique: true,
    grid: 8,
    rulers: true,
    scale: 4,
  });
  assert.deepEqual(aided.png, plain.png);
  const strip = renderSpriteView([cv, cv], { grid: 8, rulers: true, scale: 4 });
  assert.deepEqual([strip.width, strip.height], [2 * 8 + 3 * 4, 8 + 2 * 4]);
  const img = decodePng(strip.png);
  assert.deepEqual(pixel(img, 5, 5), [255, 255, 255, 255], "no rulers");
  assert.ok(pixel(img, 8, 5)[0] < 255, "grid inside the first cell");
  assert.ok(pixel(img, 20, 5)[0] < 255, "grid inside the second cell");
});

test("buildSpriteExport builds scaled grid sheet JSON/PNG, GIF, and slices by tag", () => {
  const frames = [0, 1, 2, 3].map((i) => ({
    data: new Uint8Array([i * 60, 10, 20, 255, 0, 0, 0, 0]),
    height: 1,
    width: 2,
  }));
  const built = buildSpriteExport({
    columns: 2,
    durations: [80, 100, 120, 140],
    frames,
    gif: true,
    scale: 2,
    sheet: true,
    sheetImageName: "hero.png",
    tag: "run",
    tags: [
      { direction: "forward", from: 0, name: "idle", to: 0 },
      { direction: "pingpong", from: 1, name: "run", to: 3 },
    ],
  });
  assert.deepEqual(
    { frames: built.frames, height: built.height, width: built.width },
    { frames: 3, height: 2, width: 4 }
  );
  assert.ok(built.sheetPng && built.sheetJson && built.gif);
  const sheetImg = decodePng(built.sheetPng);
  assert.deepEqual([sheetImg.width, sheetImg.height], [8, 4]);
  const meta = JSON.parse(built.sheetJson);
  assert.equal(meta.image, "hero.png");
  assert.equal(meta.scale, 2);
  assert.deepEqual(meta.size, { h: 4, w: 8 });
  assert.deepEqual(meta.tags, [
    { direction: "pingpong", from: 0, name: "run", to: 2 },
  ]);
  assert.deepEqual(
    meta.frames.map((f: { duration: number; x: number; y: number }) => [
      f.x,
      f.y,
      f.duration,
    ]),
    [
      [0, 0, 100],
      [4, 0, 120],
      [0, 2, 140],
    ]
  );
  assert.equal(built.gif.toString("ascii", 0, 6), "GIF89a");

  assert.throws(
    () =>
      buildSpriteExport({
        durations: [100],
        frames: [frames[0]],
        gif: false,
        sheet: false,
        tags: [],
      }),
    /sheet and gif are both false/u
  );
  assert.throws(
    () =>
      buildSpriteExport({
        durations: [100],
        frames: [frames[0]],
        tag: "missing",
        tags: [],
      }),
    /no tag 'missing'/u
  );
});

test("json: aseprite matches the Aseprite CLI's json-array data field for field", () => {
  // test/fixtures/aseprite-sheet.json is `aseprite -b fx.aseprite [--scale 2 | --tag run] --sheet sheet.png
  // --data x.json --format json-array --list-tags --list-slices --list-layers` from Aseprite 1.3.18.
  const cli = JSON.parse(
    readFileSync(
      new URL("fixtures/aseprite-sheet.json", import.meta.url),
      "utf-8"
    )
  );
  const frames = [0, 1, 2].map(() => ({
    data: new Uint8Array(16 * 12 * 4),
    height: 12,
    width: 16,
  }));
  const tags = [
    {
      color: "#ff0000ff",
      direction: "pingpong",
      from: 0,
      name: "run",
      to: 1,
    },
    { color: "#000000ff", direction: "forward", from: 2, name: "idle", to: 2 },
  ];
  const layer = { blend: "normal", group: false, opacity: 255, visible: true };
  const aseprite = {
    layers: [
      { ...layer, path: "Layer 1" },
      { ...layer, blend: "multiply", opacity: 128, path: "grp/child" },
      { ...layer, group: true, path: "grp" },
      { ...layer, path: "hidden", visible: false },
    ],
    slices: [
      {
        bounds: [1, 2, 10, 8] as [number, number, number, number],
        center: [2, 2, 6, 4] as [number, number, number, number],
        color: "#0080ffff",
        data: "hello",
        name: "btn|a, b",
        pivot: [5, 7] as [number, number],
      },
      {
        bounds: [0, 0, 4, 4] as [number, number, number, number],
        name: "plain",
      },
    ],
    title: "fx.aseprite",
    version: "1.3.18.6-x64",
  };
  const build = (o: { scale?: number; tag?: string }) =>
    JSON.parse(
      buildSpriteExport({
        aseprite,
        durations: [100, 150, 100],
        frames,
        sheetImageName: "sheet.png",
        tags,
        ...o,
      }).sheetJson ?? ""
    );
  assert.deepEqual(build({}), cli.scale1);
  assert.deepEqual(build({ scale: 2 }), cli.scale2);
  assert.deepEqual(build({ tag: "run" }), cli.tagRun);
});

// The frames of test/fixtures/sheet-sprite.lua: 0 and 1 identical, 2 empty, 3 blue in two corners.
const frame8 = (pts: [number, number, number[]][]) => {
  const data = new Uint8Array(8 * 8 * 4);
  for (const [x, y, c] of pts) {
    data.set(c, (y * 8 + x) * 4);
  }
  return { data, height: 8, width: 8 };
};
const box = (x: number, y: number, w: number, h: number) => ({ h, w, x, y });
const sheetFrames = () => {
  const [R, G, B] = [
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
  ];
  const walk = (): [number, number, number[]][] => [
    [2, 2, R],
    [3, 2, R],
    [4, 2, R],
    [2, 3, R],
    [6, 5, G],
  ];
  return [
    frame8(walk()),
    frame8(walk()),
    frame8([]),
    frame8([
      [0, 0, B],
      [7, 7, B],
    ]),
  ];
};
const SHEET_TAGS = [
  { direction: "forward", from: 0, name: "walk", to: 1 },
  { direction: "forward", from: 2, name: "jump", to: 3 },
];
const sheetJson = (o: Parameters<typeof buildSpriteExport>[0]) => {
  const built = buildSpriteExport(o);
  return {
    data: JSON.parse(built.sheetJson ?? ""),
    png: decodePng(built.sheetPng ?? Buffer.alloc(0)),
  };
};
const rects = (frames: Record<string, unknown>[]) =>
  frames.map((f) => [f.filename, f.frame, f.spriteSourceSize, f.trimmed]);

test("trim, padding, extrude, mergeDuplicates and ignoreEmpty match Aseprite's CLI sheets", () => {
  // Expected values are from `aseprite -b t.aseprite <flags> --sheet --data --format json-array` (1.3.18) on
  // test/fixtures/sheet-sprite.lua; test/aseprite-sheet.test.ts reruns the comparison where Aseprite exists.
  const base = {
    aseprite: { layers: [], slices: [], title: "t.aseprite", version: null },
    durations: [100, 200, 300, 400],
    frames: sheetFrames(),
    tags: SHEET_TAGS,
  };
  // --scale 2 --trim --extrude
  const scaled = sheetJson({ ...base, extrude: true, scale: 2, trim: true });
  assert.deepEqual(rects(scaled.data.frames), [
    ["t 0.aseprite", box(1, 1, 10, 8), box(4, 4, 10, 8), true],
    ["t 1.aseprite", box(13, 1, 10, 8), box(4, 4, 10, 8), true],
    ["t 2.aseprite", box(25, 1, 1, 1), box(0, 0, 1, 1), true],
    ["t 3.aseprite", box(28, 1, 16, 16), box(0, 0, 16, 16), false],
  ]);
  assert.deepEqual(scaled.data.frames[0].sourceSize, { h: 16, w: 16 });
  assert.deepEqual(scaled.data.meta.size, { h: 18, w: 45 });
  // Extrude copies the edge outward: the blue corner of frame 3 at (28, 1) fills (27, 0) to (28, 1).
  for (const [x, y] of [
    [27, 0],
    [28, 0],
    [27, 1],
    [28, 1],
  ]) {
    assert.deepEqual(pixel(scaled.png, x, y), [0, 0, 255, 255]);
  }
  assert.deepEqual(pixel(scaled.png, 26, 0), [0, 0, 0, 0], "1 px only");
  // --trim --sheet-columns 2: rows as tall as their tallest frame.
  const grid = sheetJson({ ...base, columns: 2, trim: true });
  assert.deepEqual(
    grid.data.frames.map((f: { frame: unknown }) => f.frame),
    [box(0, 0, 5, 4), box(5, 0, 5, 4), box(0, 4, 1, 1), box(1, 4, 8, 8)]
  );
  assert.deepEqual(grid.data.meta.size, { h: 12, w: 10 });
  // --merge-duplicates --ignore-empty --trim: frame 1 points at frame 0's rect; frame 2 is gone.
  const merged = sheetJson({
    ...base,
    ignoreEmpty: true,
    mergeDuplicates: true,
    trim: true,
  });
  assert.deepEqual(rects(merged.data.frames), [
    ["t 0.aseprite", box(0, 0, 5, 4), box(2, 2, 5, 4), true],
    ["t 1.aseprite", box(0, 0, 5, 4), box(2, 2, 5, 4), true],
    ["t 3.aseprite", box(5, 0, 8, 8), box(0, 0, 8, 8), false],
  ]);
  assert.deepEqual(merged.data.meta.size, { h: 8, w: 13 });
  // --shape-padding 1 --border-padding 1
  const padded = sheetJson({ ...base, padding: 1 });
  assert.deepEqual(
    padded.data.frames.map((f: { frame: { x: number } }) => f.frame.x),
    [1, 10, 19, 28]
  );
  assert.deepEqual(padded.data.meta.size, { h: 10, w: 37 });
});

test("mergeDuplicates merges shifted and empty duplicates, and merged or ignored frames take no column", () => {
  // Expected values are from Aseprite 1.3.18's CLI on a 5-frame sprite: 0 and 4 share a shape that frame 1 has
  // shifted, frame 0 also has two more pixels, frames 2 and 3 are empty.
  const R = [255, 0, 0, 255];
  const shape = (x: number, y: number): [number, number, number[]][] => [
    [x, y, R],
    [x + 1, y, R],
    [x, y + 1, R],
  ];
  const frames = [
    frame8([
      ...shape(1, 1),
      [0, 7, [0, 255, 0, 128]],
      [7, 7, [255, 255, 0, 255]],
    ]),
    frame8(shape(4, 4)),
    frame8([]),
    frame8([]),
    frame8(shape(1, 1)),
  ];
  const base = {
    aseprite: { layers: [], slices: [], title: "t2.aseprite", version: null },
    durations: [100, 100, 100, 100, 100],
    frames,
    tags: [],
  };
  // --trim --merge-duplicates: frames 1 and 4 share a rect with their own offsets; 2 and 3 share the 1x1.
  const trimmed = sheetJson({ ...base, mergeDuplicates: true, trim: true });
  assert.deepEqual(
    trimmed.data.frames.map((f: Record<string, unknown>) => [
      f.frame,
      f.spriteSourceSize,
    ]),
    [
      [box(0, 0, 8, 7), box(0, 1, 8, 7)],
      [box(8, 0, 2, 2), box(4, 4, 2, 2)],
      [box(10, 0, 1, 1), box(0, 0, 1, 1)],
      [box(10, 0, 1, 1), box(0, 0, 1, 1)],
      [box(8, 0, 2, 2), box(1, 1, 2, 2)],
    ]
  );
  assert.deepEqual(trimmed.data.meta.size, { h: 7, w: 11 });
  const at = (o: object) =>
    sheetJson({ ...base, columns: 2, ...o }).data.frames.map(
      (f: { frame: { x: number; y: number } }) => [f.frame.x, f.frame.y]
    );
  // --merge-duplicates --sheet-columns 2
  assert.deepEqual(at({ mergeDuplicates: true }), [
    [0, 0],
    [8, 0],
    [0, 8],
    [0, 8],
    [8, 8],
  ]);
  // --ignore-empty --sheet-columns 2
  assert.deepEqual(at({ ignoreEmpty: true }), [
    [0, 0],
    [8, 0],
    [0, 8],
  ]);
});

test("the default sheet JSON records trim offsets and source frames", () => {
  const { data } = sheetJson({
    durations: [100, 200, 300, 400],
    frames: sheetFrames(),
    ignoreEmpty: true,
    tag: "jump",
    tags: SHEET_TAGS,
    trim: true,
  });
  // Frame 2 (the empty one) is gone; frame tells which frame of the tag each entry is, for the tags list.
  assert.deepEqual(data.frames, [
    {
      duration: 400,
      frame: 1,
      h: 8,
      sourceSize: { h: 8, w: 8 },
      spriteSourceSize: { h: 8, w: 8, x: 0, y: 0 },
      trimmed: false,
      w: 8,
      x: 0,
      y: 0,
    },
  ]);
  assert.deepEqual(data.tags, [
    { direction: "forward", from: 0, name: "jump", to: 1 },
  ]);
  const one = { durations: [100], frames: [sheetFrames()[2]], tags: [] };
  // Nothing left: no files, and the caller decides whether that is an error.
  const none = buildSpriteExport({ ...one, gif: true, ignoreEmpty: true });
  assert.deepEqual(none, { frames: 0, height: 8, width: 8 });
  assert.throws(
    () => buildSpriteExport({ ...one, trim: "yes" as unknown as boolean }),
    /export: trim must be true or false, got "yes"/u
  );
  assert.throws(
    () => buildSpriteExport({ ...one, padding: -1 }),
    /export: padding must be a whole number >= 0, got -1/u
  );
});

test("contactSheet wraps frames near square at a readable scale and keeps the long edge in bounds", () => {
  const frames = Array.from({ length: 8 }, () => solid(32, 32, [0, 0, 0, 255]));
  const sheet = contactSheet(frames);
  // 3 columns x 3 rows of 256 px cells (8x) with 4 px gaps.
  assert.equal(sheet.scale, 8);
  assert.deepEqual([sheet.width, sheet.height], [784, 784]);
  const tiny = contactSheet(
    Array.from({ length: 64 }, () => solid(8, 8, [0, 0, 0, 255]))
  );
  assert.ok(Math.max(tiny.width, tiny.height) <= 1500, `${tiny.width}`);
  assert.ok(tiny.scale >= 16, `scale ${tiny.scale}`);
  const big = contactSheet([solid(4000, 8, [0, 0, 0, 255])]);
  assert.equal(big.scale, 1, "never below 1x");
  const row = contactSheet(frames, { columns: 8, scale: 2 });
  assert.deepEqual([row.width, row.height], [8 * 68 + 4, 72]);
  assert.throws(
    () => contactSheet(frames, { scale: 200 }),
    /use a smaller scale/u
  );
});

test("contactSheet labels draw text in a bar above each cell", () => {
  const frames = [solid(2, 2, [255, 0, 0, 255]), solid(2, 2, [0, 0, 255, 255])];
  const plain = decodePng(contactSheet(frames, { scale: 20 }).png);
  const one = contactSheet(frames, { labels: ["0 100", "1 100"], scale: 20 });
  const two = contactSheet(frames, { labels: ["0 250", "1 100"], scale: 20 });
  const a = decodePng(one.png);
  const b = decodePng(two.png);
  assert.equal(a.height, plain.height + 14, "a 14 px label bar");
  assert.deepEqual(
    pixel(a, 4, 4 + 14),
    [255, 0, 0, 255],
    "the frame sits under it"
  );
  const bar = (img: typeof a, left: number) => {
    const out: number[][] = [];
    for (let y = 4; y < 18; y += 1) {
      for (let x = left; x < left + 40; x += 1) {
        out.push(pixel(img, x, y));
      }
    }
    return out;
  };
  assert.ok(
    bar(a, 4).some((p) => p[0] === 224 && p[2] === 232),
    "ink in the label bar"
  );
  assert.notDeepEqual(bar(a, 4), bar(b, 4), "a new duration redraws its label");
  assert.deepEqual(bar(a, 48), bar(b, 48), "the other label stays");
});

test("compareSheet counts changed pixels and marks them in the diff panel", () => {
  const a = solid(4, 4, [10, 20, 30, 255]);
  const same = compareSheet(a, solid(4, 4, [10, 20, 30, 255]), { scale: 1 });
  assert.equal(same.changed, 0);
  assert.deepEqual([same.width, same.height], [3 * 4 + 4 * 4, 4 + 2 * 4]);
  const b = solid(4, 4, [10, 20, 30, 255]);
  b.data.set([255, 255, 255, 255], (1 * 4 + 2) * 4);
  b.data.set([10, 20, 30, 254], 0);
  const diff = compareSheet(a, b, { scale: 1 });
  assert.equal(diff.changed, 2);
  const img = decodePng(diff.png);
  const panel = 4 + 2 * (4 + 4);
  assert.deepEqual(pixel(img, panel + 2, 4 + 1), [255, 0, 255, 255]);
  assert.deepEqual(pixel(img, panel, 4), [255, 0, 255, 255]);
  assert.notDeepEqual(pixel(img, panel + 1, 4), [255, 0, 255, 255]);
  const clear = new Uint8Array(4 * 4 * 4);
  const hidden = new Uint8Array(4 * 4 * 4).fill(7);
  for (let i = 3; i < hidden.length; i += 4) {
    hidden[i] = 0;
  }
  assert.equal(
    compareSheet(
      { data: clear, height: 4, width: 4 },
      { data: hidden, height: 4, width: 4 }
    ).changed,
    0,
    "transparent pixels match whatever their RGB"
  );
  assert.throws(
    () => compareSheet(a, solid(4, 5, [0, 0, 0, 255])),
    /this is 4x4, the other is 4x5/u
  );
});
