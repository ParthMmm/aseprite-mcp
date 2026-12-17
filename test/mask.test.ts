// Masked drawing: the mask option on Cel drawing methods, and c.mask().
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { createWorkspace } from "../src/files.ts";
import { createRuntime } from "../src/program.ts";
import type {
  ExecuteFailure,
  ExecuteResult,
  ExecuteSuccess,
} from "../src/program.ts";
import { createFakeLink } from "./fake-link.ts";

const pass = (r: ExecuteResult): ExecuteSuccess => {
  assert.equal(r.ok, true, JSON.stringify(r.ok ? null : r.error));
  return r as ExecuteSuccess;
};

const fail = (r: ExecuteResult, pattern: RegExp): ExecuteFailure => {
  assert.equal(r.ok, false, "the program should fail");
  const f = r as ExecuteFailure;
  assert.match(f.error.message, pattern);
  return f;
};

const setup = async (extension?: string) => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-mask-"));
  const link = createFakeLink(extension ? { extension } : {});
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

// A 6x4 sprite whose "body" is a 2x2 block at (1, 1) plus one pixel at (4, 2).
const BODY = `
  const s = await sprite({ new: [6, 4] })
  const P = { r: "#ff0000", g: "#00ff00", b: "#0000ff", k: "#000000" }
  const c = s.cel("Layer 1")
  c.map(P, ["......", ".rr...", ".rr.r.", "......"])
`;

test('rect with mask: "alpha" paints only over existing pixels and counts only those', async () => {
  const { run } = await setup();
  const r = pass(
    await run(`${BODY}
      const n = c.rect([0, 0, 6, 4], P.b, { fill: true, mask: "alpha" })
      return { n, rows: c.read({ palette: P }).rows }
    `)
  );
  assert.deepEqual(r.value, {
    n: 5,
    rows: ["", ".bb", ".bb.b", ""],
  });
  assert.equal(r.warnings, undefined);
});

test("a { layer } mask keeps a shade layer inside the body; a Cel handle works the same", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`${BODY}
      s.layer("shade")
      const sh = s.cel("shade")
      const n = sh.rect([0, 2, 6, 2], P.k, { fill: true, mask: { layer: "Layer 1" } })
      const rows = sh.read({ palette: P }).rows
      sh.clear()
      const m = sh.line(0, 1, 5, 1, P.g, { mask: c })
      return { n, rows, m, line: sh.read({ palette: P }).rows }
    `)
  );
  assert.deepEqual(r.value, {
    line: ["", ".gg", "", ""],
    m: 2,
    n: 3,
    rows: ["", "", ".kk.k", ""],
  });
});

test("line takes mask and slope in one options object", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`${BODY}
      s.layer("shade")
      const sh = s.cel("shade")
      const n = sh.line(0, 1, 5, 2, P.g, { mask: c, slope: [3, 1] })
      return { n, rows: sh.read({ palette: P }).rows }
    `)
  );
  assert.deepEqual(r.value, { n: 3, rows: ["", ".gg", "....g", ""] });
});

test("a { layer } mask reads the drawing cel's frame unless frame is given", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`${BODY}
      s.setFrames(2)
      s.layer("shade")
      const one = s.cel("Layer 1", 1)
      one.clear()
      one.px([[0, 0, P.r]])
      const sh = s.cel("shade", 1)
      const same = sh.rect([0, 0, 6, 4], P.k, { fill: true, mask: { layer: "Layer 1" } })
      sh.clear()
      const first = sh.rect([0, 0, 6, 4], P.k, { fill: true, mask: { layer: "Layer 1", frame: 0 } })
      return { same, first }
    `)
  );
  assert.deepEqual(r.value, { first: 5, same: 1 });
});

test('"selection" clips to the lasso shape; rect: "selection" fills the shape, not its bounding rect', async () => {
  const { link, run } = await setup();
  pass(await run(`await sprite({ new: [6, 4] })`));
  const { state } = link.sprite(1);
  state.selection = [1, 0, 3, 3];
  state.selectionMask = ["#..", "##.", "###"];
  const r = pass(
    await run(`
      const s = await sprite({ id: 1 })
      const P = { r: "#ff0000", b: "#0000ff" }
      const c = s.cel("Layer 1")
      const n = c.rect([0, 0, 6, 4], P.r, { fill: true, mask: "selection" })
      const masked = c.read({ palette: P }).rows
      c.clear()
      const filled = c.rect("selection", P.b, { fill: true })
      const shape = c.read({ palette: P }).rows
      const cleared = c.clear("selection")
      c.rect([1, 0, 3, 3], P.r, { fill: true })
      const moved = c.shift(0, 1, { rect: "selection" })
      return { n, masked, filled, shape, cleared, moved, after: c.read({ palette: P }).rows }
    `)
  );
  assert.deepEqual(r.value, {
    after: ["", ".rrr", ".rrr", ".rrr"],
    cleared: 6,
    filled: 6,
    masked: [".r", ".rr", ".rrr", ""],
    moved: 6,
    n: 6,
    shape: [".b", ".bb", ".bbb", ""],
  });
});

test('rect: "selection" on extension 0.4.0 still uses the bounding rect', async () => {
  const { link, run } = await setup("0.4.0");
  pass(await run(`await sprite({ new: [6, 4] })`));
  link.sprite(1).state.selection = [1, 1, 2, 2];
  const r = pass(
    await run(`
      const c = (await sprite({ id: 1 })).cel("Layer 1")
      return c.rect("selection", "#ff0000", { fill: true, mask: "selection" })
    `)
  );
  assert.equal(r.value, 4);
});

test("c.mask({ color, tolerance }) selects near colours; at is a magic wand; invert flips", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [6, 2] })
      const c = s.cel("Layer 1")
      c.map({ a: "#ff0000", b: "#f80404", g: "#00ff00" }, ["aab.aa", "gggggg"])
      const exact = c.mask({ color: "#ff0000" })
      const near = c.mask({ color: "#ff0000", tolerance: 0.05 })
      const wand = c.mask({ at: [0, 0] })
      const wandNear = c.mask({ at: [0, 0], tolerance: 0.05 })
      const global = c.mask({ at: [0, 0], contiguous: false })
      const clear = c.mask({ at: [3, 0] })
      const inverted = c.mask({ color: ["#ff0000", "#f80404"], invert: true })
      const opaque = c.mask({ alpha: true })
      const n = c.rect([0, 0, 6, 2], "#0000ff", { fill: true, mask: wandNear })
      const pick = (m) => [m.count, m.bounds]
      return {
        exact: pick(exact), near: pick(near), wand: pick(wand), wandNear: pick(wandNear),
        global: pick(global), clear: pick(clear), inverted: pick(inverted), opaque: pick(opaque),
        n, row: c.read({ palette: { b: "#0000ff", a: "#ff0000" } }).rows[0],
      }
    `)
  );
  assert.deepEqual(r.value, {
    clear: [1, [3, 0, 1, 1]],
    exact: [4, [0, 0, 6, 1]],
    global: [4, [0, 0, 6, 1]],
    inverted: [7, [0, 0, 6, 2]],
    n: 3,
    near: [5, [0, 0, 6, 1]],
    opaque: [11, [0, 0, 6, 2]],
    row: "bbb.aa",
    wand: [2, [0, 0, 2, 1]],
    wandNear: [3, [0, 0, 3, 1]],
  });
});

test('fill with "alpha" sees the cel before the fill; a seed outside the mask fills nothing', async () => {
  const { run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [6, 2] })
      const c = s.cel("Layer 1")
      c.rect([0, 0, 3, 2], "#ff0000", { fill: true })
      const empty = c.fill(4, 0, "#0000ff", { mask: "alpha" })
      const red = c.fill(0, 0, "#0000ff", { mask: "alpha" })
      const left = c.mask({ at: [0, 0] })
      const outside = c.fill(4, 0, "#00ff00", { mask: left })
      return { empty, red, outside, left: left.count }
    `)
  );
  assert.deepEqual(r.value, { empty: 0, left: 6, outside: 0, red: 6 });
});

test("a masked flood does not leak through pixels outside the mask", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [5, 1] })
      const c = s.cel("Layer 1")
      c.rect([0, 0, 5, 1], "#ff0000", { fill: true })
      c.px([[2, 0, "#00ff00"]])
      const sides = c.mask({ color: "#ff0000" })
      c.px([[2, 0, "#ff0000"]])
      const n = c.fill(0, 0, "#0000ff", { mask: sides })
      return { n, row: c.read({ palette: { r: "#ff0000", b: "#0000ff" } }).rows[0] }
    `)
  );
  assert.deepEqual(r.value, { n: 2, row: "bbrrr" });
});

test("masked shift, copy, px, map, dither, outline and recolor count only pixels inside the mask", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`${BODY}
      const keep = c.mask({ alpha: true })
      s.layer("fx")
      const fx = s.cel("fx")
      const copy = fx.copy(c, { x: 1, mask: keep })
      const copied = fx.read({ palette: P }).rows
      const shift = c.shift(1, 0, { mask: keep })
      const shifted = c.read({ palette: P }).rows
      fx.clear()
      const px = fx.px([[0, 0, P.k], [1, 1, P.k]], { mask: keep })
      const map = fx.map(P, ["kkkkkk", "kkkkkk"], { y: 1, mask: keep })
      fx.clear({ mask: keep })
      const dither = fx.dither([0, 0, 6, 4], P.k, P.g, { ratio: 0, mask: keep })
      const recolor = fx.recolor({ "#000000": "#0000ff" }, { mask: { layer: "fx" }, rect: [0, 0, 2, 4] })
      const ellipse = fx.ellipse([0, 0, 6, 4], P.g, { fill: true, mask: keep })
      const outline = c.outline(P.k, { mode: "outside", mask: "alpha" })
      return { copy, copied, shift, shifted, px, map, dither, recolor, ellipse, outline }
    `)
  );
  assert.deepEqual(r.value, {
    copied: ["", "..r", "..r", ""],
    copy: 2,
    dither: 5,
    ellipse: 5,
    map: 4,
    outline: 0,
    px: 1,
    recolor: 2,
    shift: 3,
    shifted: ["", "..r", "..r", ""],
  });
});

test("errors: no selection, unknown layer, bad value, a mask from before resize, bad c.mask options", async () => {
  const { run } = await setup();
  const cases: [string, RegExp][] = [
    [
      `c.rect([0, 0, 2, 2], "#f00", { mask: "selection" })`,
      /mask: "selection": nothing is selected/u,
    ],
    [`c.px([[0, 0, "#f00"]], { mask: { layer: "nope" } })`, /mask: .*nope/u],
    [
      `c.line(0, 0, 1, 1, "#f00", { mask: 3 })`,
      /mask takes "alpha", "selection", a Cel/u,
    ],
    [`c.fill(0, 0, "#f00", { mask: { mask: 7 } })`, /mask takes "alpha"/u],
    [
      `const m = c.mask({ alpha: true }); const t = s.resize(8, 8); t.cel("Layer 1").rect([0, 0, 1, 1], "#f00", { mask: m })`,
      /mask is 6x4, but the canvas is 8x8/u,
    ],
    [`c.mask()`, /mask: pass color/u],
    [`c.mask({ colour: "#f00" })`, /mask: unknown option 'colour'/u],
    [`c.mask({ color: "#f00", contiguous: false })`, /contiguous needs at/u],
    [`c.mask({ at: [9, 0] })`, /at \[9, 0\] is outside the 6x4 canvas/u],
    [`c.mask({ alpha: true, color: "#f00" })`, /alpha: true on its own/u],
    [
      `c.mask({ color: "#f00", tolerance: -1 })`,
      /tolerance must be a number >= 0/u,
    ],
    [
      `c.rect([0, 0, 1, 1], "#f00", { maks: "alpha" })`,
      /rect: unknown option 'maks'/u,
    ],
    [
      `c.clear([0, 0, 1, 1], { rect: [0, 0, 1, 1] })`,
      /clear: unknown option 'rect'/u,
    ],
  ];
  const results = await Promise.all(
    cases.map(([code]) => run(`${BODY}\n${code}`))
  );
  for (const [i, result] of results.entries()) {
    fail(result, cases[i][1]);
  }
});
