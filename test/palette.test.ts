// The sprite palette, colour mode changes and quantize: OKLab maths, the session's immediate palette steps, and
// the program API on top.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { nearestColor, remapIndices, rgbToOklab } from "../src/color.ts";
import { createWorkspace } from "../src/files.ts";
import { createRuntime } from "../src/program.ts";
import type { ExecuteResult, ExecuteSuccess } from "../src/program.ts";
import * as R from "../src/raster.ts";
import { createSpriteStore } from "../src/session.ts";
import { toRgba } from "../src/wire.ts";
import { createFakeLink, pixel } from "./fake-link.ts";
import type { FakeLink } from "./fake-link.ts";

const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const WHITE = [255, 255, 255, 255];

const celRgba = (link: FakeLink, id: number, layer = "Layer 1", frame = 0) => {
  const s = link.sprite(id).state;
  const raw = s.cels.get(`${layer}@${frame}`);
  return raw ? toRgba(raw, s.colorMode, s.palette, s.transparentIndex) : null;
};

const setup = (extension = "0.4.0") => {
  const link = createFakeLink({ extension });
  const store = createSpriteStore({ draftBytes: 64 * 1024 * 1024, link });
  return { link, store };
};

/** A 3x1 indexed sprite painted red, green, blue from a 4-entry palette. */
const indexedRgb = async (
  link: FakeLink,
  store: ReturnType<typeof setup>["store"]
) => {
  const d = await store
    .openSession()
    .open({ colorMode: "indexed", new: [3, 1] });
  const s = link.sprite(d.id).state;
  s.palette = ["#00000000", "#ff0000ff", "#00ff00ff", "#0000ffff"];
  s.cels.set("Layer 1@0", Uint8Array.of(1, 2, 3));
  return d.id;
};

test("rgbToOklab gives L 0 for black, 1 for white, and no chroma for grays", () => {
  const [L0] = rgbToOklab(0, 0, 0);
  const [L1, a1, b1] = rgbToOklab(255, 255, 255);
  assert.ok(Math.abs(L0) < 1e-6);
  assert.ok(Math.abs(L1 - 1) < 1e-4);
  assert.ok(Math.abs(a1) < 1e-4 && Math.abs(b1) < 1e-4);
});

test("nearestColor picks by OKLab, skips transparent entries, and returns -1 when none is visible", () => {
  const pick = nearestColor(["#00000000", "#000000", "#808080", "#ffffff"]);
  assert.equal(pick(120, 120, 120, 255), 2);
  assert.equal(pick(10, 10, 10, 255), 1);
  // A dark saturated blue is perceptually darker than mid gray, though nearer to it in RGB.
  assert.equal(pick(0, 0, 140, 255), 1);
  assert.equal(nearestColor(["#00000000"])(1, 2, 3, 255), -1);
});

test("remapIndices keeps unchanged entries, follows moved colours, and falls back to the nearest", () => {
  const old = ["#00000000", "#ff0000", "#00ff00", "#0000ff", "#fefefe"];
  const next = ["#00000000", "#0000ff", "#ff0000", "#00ff00", "#ffffff"];
  assert.deepEqual(remapIndices(old, next, 0), [0, 2, 3, 1, 4]);
  assert.deepEqual(
    remapIndices(["#000000", "#00000000"], ["#ff0000", "#000000"], 0),
    [0, 0]
  );
});

test("quantize snaps to the nearest palette colour and reports off-palette colours", () => {
  const cv = R.blank(4, 1);
  R.px(cv, [
    [0, 0, "#f01010"],
    [1, 0, "#f01010"],
    [2, 0, "#ff0000"],
    [3, 0, "#1010e0"],
  ]);
  const snap = R.snapTo(["#ff0000", "#0000ff"]);
  const off: R.OffPalette = new Map();
  assert.equal(R.quantize(cv, snap, off, false), 3);
  assert.deepEqual(
    pixel(cv.data, 4, 0, 0),
    [240, 16, 16, 255],
    "dry run leaves pixels"
  );
  assert.equal(R.quantize(cv, snap, new Map()), 3);
  assert.deepEqual(pixel(cv.data, 4, 0, 0), RED);
  assert.deepEqual(pixel(cv.data, 4, 3, 0), BLUE);
  assert.deepEqual(
    [...off].map(([k, v]) => [R.hexOfKey(k), R.hexOfKey(v.to), v.pixels]),
    [
      ["#f01010", "#ff0000", 2],
      ["#1010e0", "#0000ff", 1],
    ]
  );
  assert.throws(() => R.snapTo(["#00000000"]), /at least one visible colour/u);
});

test("draft quantize counts linked cels once, honours dry and layer, and sorts the report", async () => {
  const { link, store } = setup();
  const d = await store.openSession().open({ new: [3, 1] });
  d.writable("Layer 1", 0).set([...RED, 250, 5, 5, 255, 10, 10, 200, 255]);
  d.layer("top");
  d.writable("top", 0).set([250, 5, 5, 255], 0);
  const dry = d.quantize(["#ff0000", "#0000ff"], { dry: true });
  assert.deepEqual(dry, {
    cels: 2,
    off: [
      { color: "#fa0505", pixels: 2, to: "#ff0000" },
      { color: "#0a0ac8", pixels: 1, to: "#0000ff" },
    ],
    offColors: 2,
    pixels: 3,
  });
  assert.deepEqual(pixel(d.readable("Layer 1", 0), 3, 1, 0), [250, 5, 5, 255]);
  const one = d.quantize(["#ff0000", "#0000ff"], { layer: "top" });
  assert.equal(one.pixels, 1);
  assert.deepEqual(pixel(d.readable("top", 0), 3, 0, 0), RED);
  d.quantize(["#ff0000", "#0000ff"]);
  await d.commit("q");
  assert.deepEqual(pixel(celRgba(link, d.id), 3, 2, 0), BLUE);
  assert.throws(() => d.quantize([]), /list of colours/u);
  assert.throws(
    () => d.quantize(["#f00"], { layer: "nope" }),
    /Unknown layer 'nope'/u
  );
});

test("setPalette with remap reorders an indexed palette and every pixel keeps its colour", async () => {
  const { link, store } = setup();
  const id = await indexedRgb(link, store);
  const d = await store.openSession().open({ id });
  const before = celRgba(link, id);
  const next = await d.setPalette({
    colors: ["#00000000", "#0000ff", "#ff0000", "#00ff00"],
    remap: true,
  });
  assert.deepEqual(next, ["#00000000", "#0000ffff", "#ff0000ff", "#00ff00ff"]);
  assert.deepEqual(d.palette(), next);
  assert.deepEqual(celRgba(link, id), before);
  assert.deepEqual(
    [...(link.sprite(id).state.cels.get("Layer 1@0") ?? [])],
    [2, 3, 1]
  );
  assert.deepEqual(
    pixel(d.readable("Layer 1", 0), 3, 0, 0),
    RED,
    "draft re-read"
  );
});

test("setPalette without remap changes the look where an entry changed, and the draft follows", async () => {
  const { link, store } = setup();
  const id = await indexedRgb(link, store);
  const d = await store.openSession().open({ id });
  const p = d.palette();
  p[2] = "#ffffff";
  await d.setPalette({ colors: p });
  assert.deepEqual(pixel(celRgba(link, id), 3, 0, 0), RED);
  assert.deepEqual(pixel(celRgba(link, id), 3, 1, 0), WHITE);
  assert.deepEqual(pixel(d.readable("Layer 1", 0), 3, 1, 0), WHITE);
  const flat = d.flatten(0);
  assert.deepEqual(
    pixel(flat.data, 3, 1, 0),
    WHITE,
    "flatten (view) sees the new colour"
  );
});

test("palette and mode changes commit pending edits first and are separate undo steps", async () => {
  const { link, store } = setup();
  const session = store.openSession();
  const d = await session.open({ new: [2, 1] });
  d.writable("Layer 1", 0).set(RED, 0);
  await d.setPalette({ colors: ["#00000000", "#ff0000"] });
  await d.setColorMode("indexed");
  assert.equal(d.colorMode, "indexed");
  assert.deepEqual(
    link.sprite(d.id).undo.map((u) => u.label),
    ["MCP: program", "MCP: palette", "Color Mode"]
  );
  d.writable("Layer 1", 0).set(GREEN, 4);
  await session.commitAll();
  const s = link.sprite(d.id).state;
  assert.equal(s.colorMode, "indexed");
  assert.ok(
    s.palette.includes("#00ff00ff"),
    "a new colour is appended to the palette"
  );
  assert.deepEqual(pixel(celRgba(link, d.id), 2, 0, 0), RED);
  assert.deepEqual(pixel(celRgba(link, d.id), 2, 1, 0), GREEN);
  await d.setColorMode("rgb");
  assert.equal(d.colorMode, "rgb");
  assert.deepEqual(pixel(celRgba(link, d.id), 2, 1, 0), GREEN);
});

test("a conflict merge after a palette change uses the new palette", async () => {
  const { link, store } = setup();
  const id = await indexedRgb(link, store);
  const d = await store.openSession().open({ id });
  await d.setPalette({
    colors: ["#00000000", "#0000ff", "#ff0000", "#00ff00", "#ffffff"],
    remap: true,
  });
  d.writable("Layer 1", 0).set(WHITE, 0);
  link.artist(id, "Layer 1", 0, (rgba) => rgba.set(WHITE, 8));
  const info = await d.commit("merge");
  assert.equal(info.merged, 1);
  const now = celRgba(link, id);
  assert.deepEqual(pixel(now, 3, 0, 0), WHITE);
  assert.deepEqual(pixel(now, 3, 1, 0), GREEN);
  assert.deepEqual(pixel(now, 3, 2, 0), WHITE);
});

test("palette and mode changes check their input and need extension 0.4.0", async () => {
  const { store } = setup("0.3.0");
  const d = await store.openSession().open({ new: [2, 1] });
  await assert.rejects(
    d.setPalette({ colors: ["#000"] }),
    /extension is 0\.3\.0; update the Aseprite extension to 0\.4\.0/u
  );
  await assert.rejects(
    d.setColorMode("indexed"),
    /update the Aseprite extension to 0\.4\.0/u
  );
  const fresh = await setup()
    .store.openSession()
    .open({ new: [2, 1] });
  await assert.rejects(fresh.setPalette({ colors: [] }), /1-256 colours/u);
  await assert.rejects(
    fresh.setPalette({ from: "art", max: 0 }),
    /max must be/u
  );
  await assert.rejects(fresh.setPalette({ colors: ["red"] }), /Not a colour/u);
  await assert.rejects(
    fresh.setColorMode("cmyk" as "rgb"),
    /mode must be "rgb", "indexed" or "gray"/u
  );
  await assert.rejects(
    fresh.setColorMode("indexed", { dither: "noise" as "none" }),
    /dither must be/u
  );
});

const program = async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-palette-"));
  const link = createFakeLink({ extension: "0.4.0" });
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const runtime = createRuntime({ link, workspace });
  return { link, run: (code: string) => runtime.execute(code) };
};

const value = (r: ExecuteResult): unknown => {
  assert.equal(r.ok, true, JSON.stringify(r.ok ? null : r.error));
  return (r as ExecuteSuccess).value;
};

test("program: quantize to a saved palette, convert to indexed, reorder, and read the mode back", async () => {
  const { link, run } = await program();
  const out = value(
    await run(`
      const s = await sprite({ new: [3, 1] })
      s.cel("Layer 1").px([[0, 0, "#f01010"], [1, 0, "#10f010"], [2, 0, "#1010f0"]])
      await palette("rgb", { r: "#ff0000", g: "#00ff00", b: "#0000ff" })
      const q = s.quantize(await palette("rgb"))
      await s.setPalette(["#00000000", "#ff0000", "#00ff00", "#0000ff"])
      const ix = await s.setColorMode("indexed")
      const p = ix.palette()
      await ix.setPalette([p[0], p[3], p[1], p[2]], { remap: true })
      return { q: q.pixels, off: q.off.length, mode: ix.colorMode, old: s.colorMode, palette: ix.palette() }
    `)
  );
  assert.deepEqual(out, {
    mode: "indexed",
    off: 3,
    old: "rgb",
    palette: ["#00000000", "#0000ffff", "#ff0000ff", "#00ff00ff"],
    q: 3,
  });
  const id = 1;
  assert.deepEqual(pixel(celRgba(link, id), 3, 0, 0), RED);
  assert.deepEqual(pixel(celRgba(link, id), 3, 2, 0), BLUE);
  const bad = await run(
    `const s = await sprite(); await s.setPalette({ 1: "#fff" })`
  );
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? "" : bad.error.message, /pass an array of colours/u);
});

test("help has a palette topic and the description lists the new methods", async () => {
  const { DESCRIPTION } = await import("../src/program.ts");
  const { help } = await import("../src/help.ts");
  assert.match(help("palette"), /remap: true/u);
  assert.match(help(), /palette/u);
  for (const m of ["setPalette(", "setColorMode(", "quantize("]) {
    assert.ok(DESCRIPTION.includes(m), m);
  }
});

test("program: sprite() after undo returns a handle with the restored colour mode", async () => {
  const { run } = await program();
  const out = value(
    await run(`
      const s = await sprite({ new: [2, 1] })
      await s.setPalette(["#00000000", "#ff0000"])
      const ix = await s.setColorMode("indexed")
      await ix.undo()
      const back = await sprite({ id: s.id })
      return [ix.colorMode, back.colorMode]
    `)
  );
  assert.deepEqual(out, ["indexed", "rgb"]);
});

test("setPalette without remap refuses a palette shorter than the highest index in use", async () => {
  const { link, store } = setup();
  const id = await indexedRgb(link, store);
  const d = await store.openSession().open({ id });
  const before = [...link.sprite(id).state.palette];
  await assert.rejects(
    d.setPalette({ colors: ["#00000000", "#ff0000"] }),
    /pixels use index 3, but the new palette has 2 colours.*remap: true/u
  );
  assert.deepEqual(link.sprite(id).state.palette, before, "palette unchanged");
  assert.deepEqual(
    [...(link.sprite(id).state.cels.get("Layer 1@0") ?? [])],
    [1, 2, 3]
  );
  await d.setPalette({
    colors: ["#00000000", "#ff0000", "#0000ff"],
    remap: true,
  });
  assert.deepEqual(pixel(celRgba(link, id), 3, 2, 0), BLUE, "remap keeps blue");
  await d.setPalette({ colors: ["#00000000", "#ff0000", "#00ff00"] });
});

test("quantize keeps each pixel's alpha unless the palette itself has alpha", () => {
  const cv = R.blank(3, 1);
  R.px(cv, [
    [0, 0, "#f0101005"],
    [1, 0, "#1010e080"],
  ]);
  assert.equal(R.quantize(cv, R.snapTo(["#ff0000", "#0000ff"]), new Map()), 2);
  assert.deepEqual(pixel(cv.data, 3, 0, 0), [255, 0, 0, 5]);
  assert.deepEqual(pixel(cv.data, 3, 1, 0), [0, 0, 255, 128]);
  assert.deepEqual(pixel(cv.data, 3, 2, 0), [0, 0, 0, 0], "transparent stays");
  const same = R.blank(1, 1);
  R.px(same, [[0, 0, "#ff000040"]]);
  assert.equal(
    R.quantize(same, R.snapTo(["#ff0000"]), new Map()),
    0,
    "right colour, own alpha: no change"
  );
  const withAlpha = R.blank(2, 1);
  R.px(withAlpha, [
    [0, 0, "#ff000030"],
    [1, 0, "#ff0000f0"],
  ]);
  R.quantize(withAlpha, R.snapTo(["#ff000040", "#ff0000"]), new Map());
  assert.deepEqual(pixel(withAlpha.data, 2, 0, 0), [255, 0, 0, 64]);
  assert.deepEqual(pixel(withAlpha.data, 2, 1, 0), RED);
});

test("quantize on a gray sprite snaps to the palette's grays and reports them", async () => {
  const { link, store } = setup();
  const d = await store.openSession().open({ colorMode: "gray", new: [2, 1] });
  d.writable("Layer 1", 0).set([60, 60, 60, 255, 250, 250, 250, 255]);
  const res = d.quantize(["#ff0000", "#ffffff"]);
  // Aseprite's luma of #ff0000 is 54 (0x36).
  assert.deepEqual(res.off, [
    { color: "#3c3c3c", pixels: 1, to: "#363636" },
    { color: "#fafafa", pixels: 1, to: "#ffffff" },
  ]);
  assert.equal(res.pixels, 2);
  await d.commit("q");
  assert.deepEqual(pixel(celRgba(link, d.id), 2, 0, 0), [54, 54, 54, 255]);
  assert.deepEqual(pixel(celRgba(link, d.id), 2, 1, 0), WHITE);
});
