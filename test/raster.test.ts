import assert from "node:assert/strict";
import { test } from "node:test";

import * as R from "../src/raster.ts";

const P = { b: "#0000ff", g: "#00ff00", k: "#000000", r: "#ff0000" };

/** rows -> canvas (width = longest row) */
const canvas = (rows: string[], palette: R.Palette = P) => {
  const cv = R.blank(Math.max(...rows.map((r) => r.length)), rows.length);
  R.map(cv, palette, rows);
  return cv;
};
/** canvas -> full-width rows with the test palette's keys */
const show = (cv: R.Canvas, palette: R.Palette = P) =>
  R.read(cv, { palette }).rows.map((r) => r.padEnd(cv.width, "."));

test("map writes keys, skips '.' and ' ', erases with #00000000, honours the offset", () => {
  const cv = canvas(["rrrrr", "rrrrr", "rrrrr"]);
  const n = R.map(cv, { e: "#00000000", g: "#00ff00" }, ["g. e", "gg"], {
    x: 1,
    y: 1,
  });
  assert.equal(n, 4);
  assert.deepEqual(show(cv), ["rrrrr", "rgrr.", "rggrr"]);
});

test("map flips h, v and hv", () => {
  const rows = ["rg", "b."];
  const at = (flip: R.Flip) => {
    const cv = R.blank(2, 2);
    R.map(cv, P, rows, { flip });
    return show(cv);
  };
  assert.deepEqual(at("h"), ["gr", ".b"]);
  assert.deepEqual(at("v"), ["b.", "rg"]);
  assert.deepEqual(at("hv"), [".b", "gr"]);
});

test("map with an unknown character throws and changes nothing", () => {
  const cv = R.blank(3, 1);
  assert.throws(
    () => R.map(cv, P, ["rzq"]),
    /Characters not in palette: "z", "q"/u
  );
  assert.deepEqual(show(cv), ["..."]);
});

test("map clips to the canvas and counts only changed pixels", () => {
  const cv = canvas(["r."]);
  assert.equal(R.map(cv, P, ["rrr"], { x: 0 }), 1);
  assert.equal(R.map(cv, P, ["rr"], { x: -1, y: 0 }), 0);
});

test("px and line", () => {
  const cv = R.blank(5, 4);
  assert.equal(
    R.px(cv, [
      [0, 0, "#f00"],
      [9, 9, "#f00"],
    ]),
    1
  );
  assert.equal(R.line(cv, 0, 3, 4, 1, "#00f"), 5);
  assert.deepEqual(show(cv), ["r....", "...bb", ".bb..", "b...."]);
});

test("lineRuns counts pixels per row of a shallow line and per column of a steep one", () => {
  assert.deepEqual(R.lineRuns(0, 0, 6, 3), [1, 2, 2, 2]);
  assert.deepEqual(R.lineRuns(0, 0, 7, 3), [2, 2, 2, 2]);
  assert.deepEqual(R.lineRuns(0, 0, 8, 3), [2, 2, 3, 2]);
  assert.deepEqual(R.lineRuns(0, 0, 9, 3), [2, 3, 3, 2]);
  assert.deepEqual(R.lineRuns(0, 0, 3, 7), [2, 2, 2, 2]);
});

test("lineWarning names short end runs and an end point that fixes them", () => {
  assert.equal(
    R.lineWarning(0, 0, 6, 3),
    "line (0,0)-(6,3) has runs 1,2,2,2; (0,0)-(7,3) gives 2,2,2,2"
  );
  assert.equal(R.lineWarning(0, 0, 7, 3), null);
  assert.equal(R.lineWarning(0, 0, 8, 3), null);
  assert.equal(R.lineWarning(0, 0, 4, 0), null);
  assert.equal(R.lineWarning(5, 5, 0, 0), null);
  // Mirrored and steep lines get the same advice.
  assert.equal(
    R.lineWarning(6, 0, 0, 3),
    "line (6,0)-(0,3) has runs 1,2,2,2; (6,0)-(-1,3) gives 2,2,2,2"
  );
  assert.equal(
    R.lineWarning(0, 0, 3, 6),
    "line (0,0)-(3,6) has runs 1,2,2,2; (0,0)-(3,7) gives 2,2,2,2"
  );
  // 3:1 and shallower: Bresenham halves both end runs whatever the end point.
  assert.equal(
    R.lineWarning(0, 0, 9, 3),
    "line (0,0)-(9,3) has runs 2,3,3,2; no end point gives equal runs of 3, so pass { slope: [3, 1] }"
  );
});

test("line with slope draws equal steps and stops at the last whole step", () => {
  const cv = R.blank(9, 4);
  assert.equal(R.line(cv, 0, 0, 8, 3, "#000", { slope: [3, 1] }), 9);
  assert.deepEqual(show(cv), [
    "kkk......",
    "...kkk...",
    "......kkk",
    ".........",
  ]);
  const up = R.blank(3, 7);
  assert.equal(R.line(up, 2, 6, 0, 0, "#000", { slope: [1, 2] }), 6);
  assert.deepEqual(show(up), ["...", "k..", "k..", ".k.", ".k.", "..k", "..k"]);
  assert.throws(
    () => R.line(cv, 0, 0, 8, 3, "#000", { slope: [2, 2] }),
    /slope must be \[run, rise\] with one of them 1/u
  );
  assert.throws(
    () => R.line(cv, 0, 0, 0, 3, "#000", { slope: [2, 1] }),
    /needs at least 2 px across/u
  );
});

test("rect outline, fill and clipping", () => {
  const cv = R.blank(5, 4);
  assert.equal(R.rect(cv, [0, 0, 4, 3], "#000"), 10);
  assert.equal(R.rect(cv, [3, 2, 9, 9], "#f00", { fill: true }), 4);
  assert.deepEqual(show(cv), ["kkkk.", "k..k.", "kkkrr", "...rr"]);
  assert.throws(() => R.rect(cv, [0, 0, 2] as never, "#000"), /rect must be/u);
});

test("ellipse outline and fill have the pixel-art shape", () => {
  const ring = R.blank(5, 5);
  assert.equal(R.ellipse(ring, [0, 0, 5, 5], "#000"), 12);
  assert.deepEqual(show(ring), [".kkk.", "k...k", "k...k", "k...k", ".kkk."]);
  const disc = R.blank(6, 6);
  assert.equal(R.ellipse(disc, [0, 0, 6, 6], "#000", { fill: true }), 24);
  assert.deepEqual(show(disc), [
    "..kk..",
    ".kkkk.",
    "kkkkkk",
    "kkkkkk",
    ".kkkk.",
    "..kk..",
  ]);
  const dot = R.blank(3, 3);
  R.ellipse(dot, [0, 0, 3, 3], "#000");
  assert.deepEqual(show(dot), [".k.", "k.k", ".k."]);
});

test("fill stays inside its exact-colour region and does not leak diagonally", () => {
  const cv = canvas(["...k.", "..k..", "kk...", "....."]);
  assert.equal(R.fill(cv, 0, 0, "#f00"), 5);
  assert.deepEqual(show(cv), ["rrrk.", "rrk..", "kk...", "....."]);
  assert.equal(R.fill(cv, 0, 0, "#f00"), 0);
  assert.equal(R.fill(cv, 9, 0, "#f00"), 0);
});

test("fill on a coloured region replaces only that colour", () => {
  const cv = canvas(["rrg", "grr", "rrr"]);
  assert.equal(R.fill(cv, 2, 2, "#00f"), 7);
  assert.deepEqual(show(cv), ["bbg", "gbb", "bbb"]);
});

test("outline outside and inside use the given colour", () => {
  const shape = () => canvas(["....", ".rr.", ".rr.", "...."]);
  const out = shape();
  assert.equal(R.outline(out, "#000", { mode: "outside" }), 8);
  assert.deepEqual(show(out), [".kk.", "krrk", "krrk", ".kk."]);
  const ins = canvas(["rrr", "rrr", "rrr"]);
  assert.equal(R.outline(ins, "#000", { mode: "inside" }), 8);
  assert.deepEqual(show(ins), ["kkk", "krk", "kkk"]);
});

const lum = (c: string) =>
  Number.parseInt(c.slice(1, 3), 16) +
  Number.parseInt(c.slice(3, 5), 16) +
  Number.parseInt(c.slice(5, 7), 16);

test("selective outline darkens the bordering colour, darker on the shadow side", () => {
  const cv = canvas(["...", ".r.", "..."]);
  assert.equal(R.outline(cv, null as never, { rect: [0, 0, 3, 3] }), 4);
  const { palette, rows } = R.read(cv, { palette: { r: "#ff0000" } });
  const at = (x: number, y: number) => palette[rows[y][x]];
  assert.equal(rows[0][0], ".");
  assert.ok(lum(at(1, 0)) > lum(at(1, 2)), "top edge faces the light");
  assert.ok(lum(at(0, 1)) > lum(at(2, 1)), "left edge faces the light");
  assert.ok(lum(at(1, 2)) < lum("#ff0000"));
});

test("outline respects rect", () => {
  const cv = canvas(["....", ".rr.", ".rr.", "...."]);
  assert.equal(
    R.outline(cv, "#000", { mode: "outside", rect: [0, 0, 4, 1] }),
    2
  );
  assert.deepEqual(show(cv), [".kk.", ".rr.", ".rr.", "...."]);
});

test("shift moves a rect and leaves transparency behind", () => {
  const cv = canvas(["rg..", "b...", "...."]);
  assert.equal(R.shift(cv, 2, 1, { rect: [0, 0, 2, 2] }), 6);
  assert.deepEqual(show(cv), ["....", "..rg", "..b."]);
  const whole = canvas(["rg"]);
  assert.equal(R.shift(whole, 1, 0), 2);
  assert.deepEqual(show(whole), [".r"]);
});

/** Every pixel's colour key, sorted: the multiset of pixels. */
const pixelKeys = (d: Uint8Array) =>
  Array.from({ length: d.length / 4 }, (_, i) => R.keyAt(d, i * 4)).toSorted(
    (a, b) => a - b
  );

test("shift with wrap brings pixels that leave one edge back on the other", () => {
  // 16x16, every pixel a different colour.
  const cv = R.blank(16, 16);
  for (let i = 0; i < 256; i += 1) {
    cv.data.set([i, 255 - i, (i * 7) % 256, 255], i * 4);
  }
  const before = new Uint8Array(cv.data);
  assert.equal(R.shift(cv, 5, 0, { wrap: true }), 256);
  assert.equal(cv.clipped, undefined, "nothing dropped");
  assert.deepEqual(
    pixelKeys(cv.data),
    pixelKeys(before),
    "same pixels, same counts"
  );
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const from = (y * 16 + ((x + 11) % 16)) * 4;
      assert.equal(R.keyAt(cv.data, (y * 16 + x) * 4), R.keyAt(before, from));
    }
  }
  // Negative and oversized shifts wrap too; a full turn changes nothing.
  R.shift(cv, -21, 32, { wrap: true });
  assert.deepEqual(cv.data, before);

  const part = canvas(["rgbk", "kbgr"]);
  assert.equal(R.shift(part, 0, 1, { rect: [1, 0, 2, 2], wrap: true }), 4);
  assert.deepEqual(show(part), ["rbgk", "kgbr"], "only the rect moves");
  assert.throws(
    () => R.shift(part, 0.5, 0, { wrap: true }),
    /with wrap, dx and dy must be whole numbers/u
  );
});

test("copy from another canvas with flip, and within the same canvas", () => {
  const src = canvas(["rg", "b."]);
  const dst = R.blank(4, 2);
  assert.equal(R.copy(dst, src, { flip: "h", x: 2 }), 3);
  assert.deepEqual(show(dst), ["..gr", "...b"]);
  const self = canvas(["rg..", "bk.."]);
  assert.equal(R.copy(self, self, { flip: "v", rect: [0, 0, 2, 2], x: 2 }), 4);
  assert.deepEqual(show(self), ["rgbk", "bkrg"]);
});

test("copy overwrites with the source's transparent pixels", () => {
  const dst = canvas(["kk"]);
  assert.equal(R.copy(dst, canvas(["r."])), 2);
  assert.deepEqual(show(dst), ["r."]);
});

test("recolor and clear honour rect", () => {
  const cv = canvas(["rrg", "rrg"]);
  assert.equal(
    R.recolor(cv, { "#ff0000": "#0000ff" }, { rect: [1, 0, 2, 2] }),
    2
  );
  assert.deepEqual(show(cv), ["rbg", "rbg"]);
  assert.equal(R.clear(cv, [0, 1, 9, 9]), 3);
  assert.equal(R.clear(cv), 3);
  assert.deepEqual(show(cv), ["...", "..."]);
});

test("crop pads with transparency outside the canvas", () => {
  const out = R.crop(canvas(["rg", "bk"]), [1, 1, 2, 2]);
  assert.equal(out.width, 2);
  assert.deepEqual(show(out), ["k.", ".."]);
});

test("read keeps the given palette's keys and gives new colours fresh keys", () => {
  const cv = canvas(["rg.", "..x"], {
    g: "#00ff00",
    r: "#ff0000",
    x: "#12345680",
  });
  const res = R.read(cv, { palette: { G: "#00ff00" } });
  assert.deepEqual(res.rows, ["aG", "..b"]);
  assert.deepEqual(res.palette, { G: "#00ff00", a: "#ff0000", b: "#12345680" });
  assert.deepEqual(R.read(cv, { rect: [1, 0, 1, 1] }).rows, ["a"]);
});

test("read -> map round trip is the identity, semi-transparent pixels included", () => {
  const cv = R.blank(7, 5);
  for (let i = 0; i < cv.data.length; i += 4) {
    const p = i / 4;
    if (p % 3 === 0) {
      continue;
    }
    cv.data.set(
      [(p * 37) % 256, (p * 91) % 256, (p * 13) % 256, p % 5 === 0 ? 128 : 255],
      i
    );
  }
  const { palette, rows } = R.read(cv);
  const back = R.blank(7, 5);
  R.map(back, palette, rows);
  assert.deepEqual(back.data, cv.data);
});

test("transform rotates a non-square image clockwise, after flipping", () => {
  const src = canvas(["rgb", "k"]);
  const at = (o: R.TransformOptions) => {
    const out = R.transform(src, o);
    return show(out);
  };
  assert.deepEqual(at({ rotate: 90 }), ["kr", ".g", ".b"]);
  assert.deepEqual(at({ rotate: 180 }), ["..k", "bgr"]);
  assert.deepEqual(at({ rotate: 270 }), ["b.", "g.", "rk"]);
  assert.deepEqual(at({ flip: "h", rotate: 90 }), [".b", ".g", "kr"]);
  assert.deepEqual(at({}), ["rgb", "k.."]);
});

test("transform scales by a whole factor with nearest neighbour, after rotating", () => {
  assert.deepEqual(show(R.transform(canvas(["rg"]), { scale: 3 })), [
    "rrrggg",
    "rrrggg",
    "rrrggg",
  ]);
  const turned = R.transform(canvas(["rg"]), { rotate: 90, scale: 2 });
  assert.deepEqual(show(turned), ["rr", "rr", "gg", "gg"]);
});

test("transform and copy reject bad rotate, scale, flip, method and pivot", () => {
  const src = canvas(["r"]);
  const bad: [R.CopyOptions, RegExp][] = [
    [
      { rotate: "45" as unknown as number },
      /^Error: rotate must be an angle in degrees \(clockwise\), got "45"\.$/u,
    ],
    [
      { rotate: Infinity },
      /^Error: rotate must be an angle in degrees \(clockwise\), got Infinity\.$/u,
    ],
    [
      { scale: -2 },
      /^Error: scale must be a number > 0 or \[sx, sy\] of numbers > 0, got -2\.$/u,
    ],
    [{ scale: [2, 0] }, /^Error: scale must be .*, got \[2,0\]\.$/u],
    [
      { scale: [2] as unknown as number },
      /^Error: scale must be .*, got \[2\]\.$/u,
    ],
    [{ flip: "x" as R.Flip }, /^Error: flip must be/u],
    [
      { method: "bilinear" as R.CopyOptions["method"], rotate: 30 },
      /^Error: method must be "rotsprite" or "nearest", got "bilinear"\.$/u,
    ],
    [
      { method: "smooth" as R.CopyOptions["method"] },
      /^Error: method must be/u,
    ],
    [
      { scale: 5000 },
      /^Error: rotate and scale would make the part 5000x5000 pixels, over the 4096 limit per side\.$/u,
    ],
    [{ scale: 4096.5 }, /would make the part 4097x4097 pixels/u],
  ];
  for (const [o, message] of bad) {
    assert.throws(() => R.transform(src, o), message, JSON.stringify(o));
    assert.throws(() => R.copy(R.blank(1, 1), src, o), message);
  }
  for (const pivot of [[1], "0,0", [0, Number.NaN]]) {
    assert.throws(
      () =>
        R.copy(R.blank(1, 1), src, {
          pivot,
          rotate: 30,
        } as unknown as R.CopyOptions),
      /^Error: pivot must be \[x, y\], a pixel in the source \(the same coordinates as rect\), got /u
    );
  }
});

test("transform and copy treat falsy flip, rotate and scale as not set", () => {
  const src = canvas(["rg", "b."]);
  for (const off of [false, "", null, 0, undefined]) {
    const o = {
      flip: off,
      rotate: off,
      scale: off,
    } as unknown as R.TransformOptions;
    assert.deepEqual(show(R.transform(src, o)), ["rg", "b."], String(off));
    const dst = R.blank(2, 2);
    assert.equal(R.copy(dst, src, o), 3);
    assert.deepEqual(show(dst), ["rg", "b."]);
  }
  const dst = R.blank(2, 2);
  const mirror = false as boolean;
  R.copy(dst, src, { flip: mirror && "h" } as R.CopyOptions);
  assert.deepEqual(show(dst), ["rg", "b."]);
});

test("copy rotates and scales the rect, placing the result's top-left at (x, y)", () => {
  const src = canvas(["rgb", "k"]);
  const dst = R.blank(6, 8);
  const n = R.copy(dst, src, {
    rect: [0, 0, 3, 2],
    rotate: 90,
    scale: 2,
    x: 1,
    y: 1,
  });
  assert.equal(n, 16);
  assert.deepEqual(show(dst), [
    "......",
    ".kkrr.",
    ".kkrr.",
    "...gg.",
    "...gg.",
    "...bb.",
    "...bb.",
    "......",
  ]);
});

const dither4x4 = (ratio: number) => {
  const cv = R.blank(4, 4);
  R.dither(cv, [0, 0, 4, 4], P.r, P.b, { ratio });
  return show(cv);
};

test("dither bayer4 at ratio 0.5 and 0.25 has the exact threshold pattern", () => {
  const at = dither4x4;
  assert.deepEqual(at(0.5), ["brbr", "rbrb", "brbr", "rbrb"]);
  assert.deepEqual(at(0.25), ["brbr", "rrrr", "brbr", "rrrr"]);
  assert.deepEqual(at(0), ["rrrr", "rrrr", "rrrr", "rrrr"]);
  assert.deepEqual(at(1), ["bbbb", "bbbb", "bbbb", "bbbb"]);
});

test("dither thresholds follow sprite coordinates, not the rect", () => {
  const cv = R.blank(4, 4);
  const n = R.dither(cv, [1, 1, 2, 2], P.r, P.b, {
    pattern: "bayer2",
    ratio: 0.3,
  });
  assert.equal(n, 4);
  // Only rank 0 of bayer2 is below 0.3; that cell sits at even x and even y of the canvas.
  assert.deepEqual(show(cv), ["....", ".rr.", ".rb.", "...."]);
});

test("dither gradients ramp from colorA to colorB", () => {
  const h = R.blank(4, 1);
  R.dither(h, [0, 0, 4, 1], P.r, P.b, { gradient: "h", pattern: "bayer2" });
  assert.deepEqual(show(h), ["rrbb"]);
  const v = R.blank(1, 4);
  R.dither(v, [0, 0, 1, 4], P.r, P.b, { gradient: "v" });
  assert.deepEqual(show(v), ["r", "r", "b", "b"]);
});

test("dither gradients start pure colorA and end pure colorB, even when narrow", () => {
  const h = R.blank(3, 8);
  R.dither(h, [0, 0, 3, 8], P.r, P.b, { gradient: "h", pattern: "bayer8" });
  assert.ok(show(h).every((row) => row[0] === "r" && row[2] === "b"));
  const v = R.blank(8, 3);
  R.dither(v, [0, 0, 8, 3], P.r, P.b, { gradient: "v", pattern: "bayer8" });
  assert.deepEqual([show(v)[0], show(v)[2]], ["rrrrrrrr", "bbbbbbbb"]);
  // A one-pixel-wide gradient is the 50% mix.
  const one = R.blank(1, 2);
  R.dither(one, [0, 0, 1, 2], P.r, P.b, { gradient: "h", pattern: "checker" });
  assert.deepEqual(show(one), ["b", "r"]);
});

test("dither checker and Bayer maps are complete rank tables", () => {
  for (const [name, m] of Object.entries(R.DITHER_PATTERNS)) {
    const ranks = m.flat().toSorted((a, b) => a - b);
    const levels = name === "checker" ? [0, 0, 1, 1] : ranks.map((_, i) => i);
    assert.deepEqual(ranks, levels, name);
  }
  const cv = R.blank(4, 2);
  R.dither(cv, [0, 0, 4, 2], P.r, P.b, { pattern: "checker" });
  assert.deepEqual(show(cv), ["brbr", "rbrb"]);
});

test("dither rejects a bad ratio, pattern, or ratio with gradient", () => {
  const cv = R.blank(2, 2);
  const r: R.Rect = [0, 0, 2, 2];
  assert.throws(
    () => R.dither(cv, r, P.r, P.b, { ratio: 2 }),
    /ratio must be/u
  );
  assert.throws(
    () => R.dither(cv, r, P.r, P.b, { pattern: "noise" as R.DitherPattern }),
    /pattern must be/u
  );
  assert.throws(
    () => R.dither(cv, r, P.r, P.b, { gradient: "h", ratio: 0.5 }),
    /not both/u
  );
});

/** Every distinct RGBA value in a canvas, as "r,g,b,a"; all transparent pixels count as one. */
const rgbaSet = (cv: R.Canvas) => {
  const out = new Set<string>();
  for (let i = 0; i < cv.data.length; i += 4) {
    out.add(
      cv.data[i + 3] === 0 ? "clear" : String([...cv.data.subarray(i, i + 4)])
    );
  }
  return out;
};
const SWORD_PALETTE = {
  b: "#6b4a2b",
  g: "#c0c8d0",
  k: "#000000",
  w: "#ffffff",
  y: "#e0b030",
};
/** A 16x5 sword pointing right: black outline, white and grey blade, gold guard, brown grip. */
const SWORD = [
  "...k............",
  "..kyk.kkkkkkkk..",
  "kkbykkgwwwwwwgkk",
  "..kyk.kkkkkkkk..",
  "...k............",
];
const sword = () => canvas(SWORD, SWORD_PALETTE);

test("free rotation and scale add no new colours and keep each pixel's alpha", () => {
  const src = sword();
  R.px(src, [[0, 2, "#ff000080"]]);
  const colors = rgbaSet(src);
  for (const method of ["rotsprite", "nearest"] as const) {
    for (const rotate of [45, 22.5, 30, -10, 137]) {
      for (const scale of [1, 1.5, [1.2, 0.8] as const]) {
        const label = `${method} ${rotate} ${String(scale)}`;
        const out = R.transform(src, { method, rotate, scale });
        const got = rgbaSet(out);
        for (const c of got) {
          assert.ok(colors.has(c), `${label}: new colour ${c}`);
        }
        assert.ok(got.has("0,0,0,255") && got.size > 3, label);
      }
    }
  }
});

const rgbaAt = (cv: R.Canvas, x: number, y: number) => {
  const k = (y * cv.width + x) * 4;
  return [...cv.data.subarray(k, k + 4)];
};

test("right angles stay byte-identical to moving whole pixels, whatever the method", () => {
  const src = R.blank(5, 3);
  for (let i = 0; i < src.data.length; i += 1) {
    src.data[i] = (i * 37 + 11) % 256;
  }
  for (const method of [undefined, "rotsprite", "nearest"] as const) {
    const r90 = R.transform(src, { method, rotate: 90 });
    const r180 = R.transform(src, { method, rotate: 180 });
    const r270 = R.transform(src, { method, rotate: -90 });
    assert.deepEqual(
      [r90.width, r90.height, r270.width, r180.width],
      [3, 5, 3, 5]
    );
    for (let y = 0; y < 3; y += 1) {
      for (let x = 0; x < 5; x += 1) {
        assert.deepEqual(rgbaAt(r90, 2 - y, x), rgbaAt(src, x, y));
        assert.deepEqual(rgbaAt(r180, 4 - x, 2 - y), rgbaAt(src, x, y));
        assert.deepEqual(rgbaAt(r270, y, 4 - x), rgbaAt(src, x, y));
      }
    }
    assert.deepEqual(R.transform(src, { method, rotate: 450 }).data, r90.data);
    assert.deepEqual(R.transform(src, { method, rotate: 360 }).data, src.data);
  }
});

test("fractional and per-axis scale give the rounded-up sizes; ties read the top or left pixel", () => {
  const src = canvas(["rgbk", "kbgr"]);
  const size = (o: R.TransformOptions) => {
    const out = R.transform(src, o);
    return [out.width, out.height];
  };
  assert.deepEqual(size({ scale: 1.5 }), [6, 3]);
  assert.deepEqual(size({ scale: [2, 0.5] }), [8, 1]);
  assert.deepEqual(size({ scale: [1.2, 1] }), [5, 2]);
  assert.equal(R.transform(canvas(["rrrrr"]), { scale: 1.2 }).width, 6);
  assert.deepEqual(size({ rotate: 90, scale: [1.5, 1] }), [3, 4]);
  // A 4x2 rect at 45 degrees spans (4 + 2) / sqrt(2) = 4.24 pixels each way.
  assert.deepEqual(size({ rotate: 45 }), [5, 5]);
  // 1 pixel at 1.5x is centred in a 2-pixel box: both rows read the source row.
  assert.deepEqual(
    show(R.transform(canvas(["rg"]), { method: "nearest", scale: 1.5 })),
    ["rrg", "rrg"]
  );
  // Halving reads the top row.
  assert.deepEqual(
    show(R.transform(src, { method: "nearest", scale: [2, 0.5] })),
    ["rrggbbkk"]
  );
  assert.deepEqual(show(R.transform(src, { method: "nearest", scale: 0.5 })), [
    "rb",
  ]);
});

test("positive angles turn clockwise: a bar's right end goes down", () => {
  const bar = canvas(["rrrrrrrrrr"]);
  for (const method of ["rotsprite", "nearest"] as const) {
    for (const rotate of [30, -330]) {
      const rows = show(R.transform(bar, { method, rotate }));
      const half = rows[0].length / 2;
      assert.ok(
        rows[0].includes("r") && rows[0].lastIndexOf("r") < half,
        `${method}: ${rows.join("|")}`
      );
      assert.ok(
        (rows.at(-1) ?? "").indexOf("r") >= half,
        `${method}: ${rows.join("|")}`
      );
    }
  }
});

test("method picks the sampler: rotsprite and nearest give different pixels", () => {
  const rs = R.transform(sword(), { rotate: 30 });
  const nn = R.transform(sword(), { method: "nearest", rotate: 30 });
  assert.deepEqual([rs.width, rs.height], [nn.width, nn.height]);
  assert.notDeepEqual(rs.data, nn.data);
  assert.deepEqual(
    R.transform(sword(), { method: "rotsprite", rotate: 30 }).data,
    rs.data
  );
});

const turnedSword = (rotate: number) =>
  R.read(R.transform(sword(), { rotate }), { palette: SWORD_PALETTE }).rows;

test("rotsprite turns the sword with an unbroken outline", () => {
  // 16x5 at 30 degrees: a 17x13 box; rows 0-1 and 11-12 are empty.
  assert.deepEqual(turnedSword(30).slice(2, 11), [
    "..k.kk",
    "..kbyy",
    "...kyk",
    "...kkkkgkk",
    "...k..kwwkk",
    ".......kkwwkk",
    ".........kkwwk",
    "...........kkgk",
    "..............k",
  ]);
  assert.deepEqual(turnedSword(45).slice(2, 13), [
    "..kk.k",
    "..kbyk",
    "...yyk",
    "..kkkkk",
    ".....kgkk",
    "......kwkk",
    "......kkwkk",
    ".......kkwkk",
    "........kkwk",
    ".........kkgk",
    "...........kk",
  ]);
});

test("copy with pivot puts the pivot pixel on (x, y) at any angle", () => {
  const src = canvas(["rrrrg", "rrrrr"]);
  for (const rotate of [0, 90, 180, 270, 45, 22.5, 200, -73]) {
    for (const method of ["rotsprite", "nearest"] as const) {
      const dst = R.blank(20, 20);
      R.copy(dst, src, { method, pivot: [4, 0], rotate, x: 10, y: 9 });
      assert.equal(show(dst)[9][10], "g", `${method} ${rotate}`);
      // x and y default to the pivot, so the part turns in place.
      const inPlace = R.blank(5, 5);
      R.copy(inPlace, src, { method, pivot: [4, 0], rotate });
      assert.equal(show(inPlace)[0][4], "g", `in place ${method} ${rotate}`);
    }
  }
  // The pivot is in source coordinates, as rect is: this rect starts at x = 1. Turned 90 clockwise about the
  // green pixel, the arm to its left goes up.
  const dst = R.blank(10, 8);
  const n = R.copy(dst, canvas(["krrg", "krrr"]), {
    pivot: [3, 0],
    rect: [1, 0, 3, 2],
    rotate: 90,
    x: 5,
    y: 5,
  });
  assert.equal(n, 6);
  assert.deepEqual(show(dst).slice(2, 7), [
    "..........",
    "....rr....",
    "....rr....",
    "....rg....",
    "..........",
  ]);
});

test("copy with pivot at a right angle is the plain copy, moved so the pivot's block lands on (x, y)", () => {
  const src = sword();
  for (const rotate of [0, 90, 180, 270]) {
    for (const flip of [undefined, "h", "v"] as const) {
      for (const scale of [1, 2]) {
        const label = `${rotate} ${flip} ${scale}`;
        // Mark the pivot (5, 1) to find where the plain copy puts its block.
        const mark = R.blank(src.width, src.height);
        R.px(mark, [[5, 1, "#ff00ff"]]);
        const turned = R.transform(mark, { flip, rotate, scale });
        const k = turned.data.findIndex((v, i) => i % 4 === 3 && v !== 0);
        const mx = Math.floor(k / 4) % turned.width;
        const my = Math.floor(k / 4 / turned.width);
        const plain = R.blank(48, 48);
        R.copy(plain, src, { flip, rotate, scale, x: 20 - mx, y: 20 - my });
        const pivoted = R.blank(48, 48);
        R.copy(pivoted, src, {
          flip,
          pivot: [5, 1],
          rotate,
          scale,
          x: 20,
          y: 20,
        });
        assert.deepEqual(pivoted.data, plain.data, label);
      }
    }
  }
});

test("copy at a free angle leaves the destination alone outside the turned rect", () => {
  const dst = canvas(Array.from({ length: 12 }, () => "bbbbbbbbbbbb"));
  // An 8x2 bar at 45 degrees fits an 8x8 box at (2, 2); the box's corners are outside the bar.
  assert.ok(
    R.copy(dst, canvas(["rrrrrrrr", "rrrrrrrr"]), { rotate: 45, x: 2, y: 2 }) >
      0
  );
  const rows = show(dst);
  assert.deepEqual(
    [rows[2][2], rows[2][9], rows[9][2], rows[9][9]],
    ["b", "b", "b", "b"]
  );
  assert.equal(rows[5][5], "r");
  // Transparent pixels inside the rect still overwrite, as with a right-angle copy. Output column 4 samples the
  // edge between source pixels 2 and 3 and reads the left one.
  const over = canvas(["bbbbbb", "bbbbbb", "bbbbbb"]);
  R.copy(over, canvas(["r..r"]), { method: "nearest", scale: 1.5, x: 0, y: 0 });
  assert.deepEqual(show(over), ["rr...r", "rr...r", "bbbbbb"]);
});

test("rotsprite refuses parts over 256x256 of art and names the way out", () => {
  const big = R.blank(300, 300);
  R.rect(big, [0, 0, 300, 300], "#ff0000", { fill: true });
  assert.throws(
    () => R.transform(big, { rotate: 30 }),
    /^Error: method "rotsprite" turns parts of up to 65536 pixels \(256x256\); this part's art covers 300x300\. Pass a smaller rect, or method: "nearest"\.$/u
  );
  assert.equal(R.transform(big, { method: "nearest", rotate: 30 }).width, 410);
});

test("rotsprite 64x64 at 30 degrees runs in a few milliseconds", (t) => {
  const src = R.blank(64, 64);
  R.ellipse(src, [4, 4, 56, 56], "#336699", { fill: true });
  R.ellipse(src, [4, 4, 56, 56], "#000000");
  R.line(src, 8, 50, 50, 12, "#ffffff");
  R.transform(src, { rotate: 1 });
  const runs = 10;
  const start = performance.now();
  for (let i = 0; i < runs; i += 1) {
    R.transform(src, { rotate: 30 + i });
  }
  const ms = (performance.now() - start) / runs;
  t.diagnostic(`rotsprite 64x64: ${ms.toFixed(1)} ms per rotate`);
  assert.ok(ms < 250, `${ms} ms`);
});
