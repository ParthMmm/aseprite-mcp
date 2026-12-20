import assert from "node:assert/strict";
import {
  mkdtemp,
  readdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { decodePng, encodePng } from "../src/codecs.ts";
import { createWorkspace } from "../src/files.ts";
import { help } from "../src/help.ts";
import { createRuntime, DESCRIPTION } from "../src/program.ts";
import type {
  ExecuteFailure,
  ExecuteResult,
  ExecuteSuccess,
} from "../src/program.ts";
import { createFakeLink, pixel } from "./fake-link.ts";
import type { FakeLink } from "./fake-link.ts";

const pass = (r: ExecuteResult): ExecuteSuccess => {
  assert.equal(r.ok, true, JSON.stringify(r.ok ? null : r.error));
  return r as ExecuteSuccess;
};

const fail = (r: ExecuteResult): ExecuteFailure => {
  assert.equal(r.ok, false);
  return r as ExecuteFailure;
};

const setup = async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-program-"));
  const link = createFakeLink();
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: nodePath.join(dir, "lib"),
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const runtime = createRuntime({ link, workspace });
  return {
    dir,
    link,
    run: (code: string, options?: { signal?: AbortSignal }) =>
      runtime.execute(code, options),
  };
};

const cel = (link: FakeLink, id: number, layer = "Layer 1", frame = 0) =>
  link.sprite(id).state.cels.get(`${layer}@${frame}`);
const opaque = (bytes: Uint8Array | undefined) => {
  assert.ok(bytes, "cel exists");
  let n = 0;
  for (let i = 3; i < bytes.length; i += 4) {
    if (bytes[i]) {
      n += 1;
    }
  }
  return n;
};

test("48x48 map + outline + critique view writes a PNG and commits once", async () => {
  const { link, run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [48, 48] })
    const P = { k: "#1a1c2c", ...ramp("#b13e53", "rst") }
    const c = s.cel("Layer 1")
    c.ellipse([12, 12, 24, 24], P.s, { fill: true })
    const rows = []
    for (let y = 0; y < 6; y++) rows.push("t".repeat(6 - y))
    c.map(P, rows, { x: 16, y: 16 })
    const edge = c.outline()
    const v = await s.view({ critique: true })
    return { edge, v, layers: s.layers() }
  `);
  const rOk = pass(r);
  assert.equal(r.images.length, 1);
  assert.equal((rOk.value as { v: { path: string } }).v.path, r.images[0]);
  const png = await readFile(r.images[0]);
  assert.deepEqual(
    [...png.subarray(1, 4)],
    [0x50, 0x4e, 0x47],
    "PNG signature"
  );
  assert.ok((rOk.value as { edge: number }).edge > 0, "outline drew pixels");
  assert.equal(r.commit.length, 1);
  assert.deepEqual(
    {
      cels: r.commit[0].cels,
      label: r.commit[0].label,
      lost: r.commit[0].lost,
      merged: r.commit[0].merged,
    },
    { cels: 1, label: "program", lost: 0, merged: 0 }
  );
  const id = r.commit[0].sprite;
  assert.equal(link.sprite(id).undo.length, 1, "one undo step");
  assert.equal(opaque(cel(link, id)), r.commit[0].pixels);
  assert.deepEqual(pixel(cel(link, id), 48, 0, 0), [0, 0, 0, 0]);
});

test("12-frame animation commits one undo step; undo restores one frame", async () => {
  const { link, run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [16, 16] })
    s.cel("Layer 1").map({ a: "#ff0000" }, ["aa", "aa"], { x: 2, y: 2 })
    s.setFrames(12, { duration: 80 })
    let moved = 0
    for (const c of s.cels("Layer 1")) moved += c.shift(c.frame % 4, 0)
    s.tag("run", 0, 11)
    const strip = await s.view({ frame: "all", scale: 1 })
    return { frames: s.frames(), moved, strip }
  `);
  const rOk = pass(r);
  assert.equal(r.commit.length, 1);
  assert.equal(r.commit[0].cels, 12);
  const id = r.commit[0].sprite;
  const entry = link.sprite(id);
  assert.equal(entry.undo.length, 1);
  assert.equal(entry.state.frames.length, 12);
  assert.ok(entry.state.frames.every((f) => f.duration === 80));
  assert.deepEqual(entry.state.tags, [
    { direction: "forward", from: 0, name: "run", to: 11 },
  ]);
  assert.deepEqual(
    pixel(cel(link, id, "Layer 1", 3), 16, 5, 2),
    [255, 0, 0, 255],
    "frame 3 shifted 3 px right"
  );
  assert.deepEqual(pixel(cel(link, id, "Layer 1", 3), 16, 2, 2), [0, 0, 0, 0]);
  // A contact sheet: 12 frames in 4 columns with 4 px gaps.
  assert.equal(
    (rOk.value as { strip: { width: number } }).strip.width,
    4 * 16 + 5 * 4
  );

  const u = await run(
    `const s = await sprite(); await s.undo(); return s.frames()`
  );
  const uOk = pass(u);
  assert.equal(uOk.value, 1);
  assert.deepEqual(u.commit, []);
});

test("read -> recolor -> map round trip", async () => {
  const { link, run } = await setup();
  const a = await run(`
    const s = await sprite({ new: [8, 8] })
    s.cel("Layer 1").map({ r: "#ff0000", b: "#0000ff" }, ["rrb", ".br", "r.r"], { x: 1, y: 1 })
    return s.id
  `);
  const id = pass(a).value as number;
  const before = Uint8Array.from(cel(link, id) ?? []);
  const b = await run(`
    const c = (await sprite()).cel("Layer 1")
    const first = c.read({ rect: [0, 0, 8, 8], palette: { r: "#ff0000" } })
    const changed = c.recolor({ "#ff0000": "#00ff00" })
    const green = c.read({ palette: { g: "#00ff00" } })
    c.clear()
    c.map(first.palette, first.rows)
    return { first, changed, green: green.rows }
  `);
  const bOk = pass(b);
  assert.deepEqual((bOk.value as { first: { rows: string[] } }).first.rows, [
    "",
    ".rra",
    "..ar",
    ".r.r",
    "",
    "",
    "",
    "",
  ]);
  assert.equal((bOk.value as { changed: number }).changed, 5);
  assert.deepEqual((bOk.value as { green: string[] }).green.slice(1, 4), [
    ".gga",
    "..ag",
    ".g.g",
  ]);
  assert.deepEqual(
    b.commit,
    [],
    "mapping the read rows back restores the cel exactly, so nothing commits"
  );
  assert.deepEqual(cel(link, id), before);
});

test("a throwing program commits nothing and lists discarded cels", async () => {
  const { link, run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [8, 8] })
    s.cel("Layer 1").px([[1, 1, "#ffffff"]])
    throw new Error("boom")
  `);
  const rBad = fail(r);
  assert.match(rBad.error.message, /boom/u);
  assert.deepEqual(r.commit, []);
  assert.deepEqual(rBad.discarded, [{ cels: 1, sprite: 1 }]);
  assert.equal(cel(link, 1), undefined);
  assert.equal(link.sprite(1).undo.length, 0);
});

test("an artist edit between snapshot and commit merges and reports lost pixels", async () => {
  const { link, run } = await setup();
  await run(
    `(await sprite({ new: [8, 8] })).cel("Layer 1").rect([0, 0, 8, 8], "#808080", { fill: true })`
  );
  let injected = false;
  link.beforeRequest = (cmd) => {
    if (cmd !== "commit" || injected) {
      return;
    }
    injected = true;
    link.artist(1, "Layer 1", 0, (bytes, w) => {
      bytes.set([0, 0, 255, 255], 4);
      bytes.set([255, 255, 255, 255], (5 * w + 5) * 4);
    });
  };
  const r = await run(
    `(await sprite()).cel("Layer 1").px([[0, 0, "#00ff00"], [1, 0, "#00ff00"]])`
  );
  pass(r);
  assert.equal(r.commit.length, 1);
  assert.equal(r.commit[0].merged, 1);
  assert.equal(r.commit[0].lost, 1);
  const bytes = cel(link, 1);
  assert.deepEqual(pixel(bytes, 8, 0, 0), [0, 255, 0, 255], "ours kept");
  assert.deepEqual(
    pixel(bytes, 8, 1, 0),
    [0, 0, 255, 255],
    "artist wins the overlap"
  );
  assert.deepEqual(
    pixel(bytes, 8, 5, 5),
    [255, 255, 255, 255],
    "artist edit kept"
  );
});

test("s.commit() checkpoint survives a later throw", async () => {
  const { link, run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [8, 8] })
    s.cel("Layer 1").px([[0, 0, "#ff0000"]])
    await s.commit("first")
    s.cel("Layer 1").px([[1, 0, "#ff0000"]])
    throw new Error("later")
  `);
  const rBad = fail(r);
  assert.deepEqual(
    r.commit.map((c) => [c.label, c.pixels]),
    [["first", 1]]
  );
  assert.deepEqual(rBad.discarded, [{ cels: 1, sprite: 1 }]);
  assert.deepEqual(pixel(cel(link, 1), 8, 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(pixel(cel(link, 1), 8, 1, 0), [0, 0, 0, 0]);
  assert.equal(link.sprite(1).undo.length, 1);
});

test("program errors name what exists", async () => {
  const { run } = await setup();
  const layer = await run(`(await sprite({ new: [4, 4] })).cel("Body")`);
  const layerBad = fail(layer);
  assert.match(
    layerBad.error.message,
    /Unknown layer 'Body'\. Layers: Layer 1\./u
  );

  const key = await run(
    `(await sprite()).cel("Layer 1").map({ a: "#fff" }, ["aa", "aX"])`
  );
  assert.match(fail(key).error.message, /row 1 uses key "X".*keys: a/u);

  const frame = await run(`(await sprite()).cel("Layer 1", 3)`);
  assert.match(
    fail(frame).error.message,
    /Frame 3 does not exist; the sprite has 1 frame \(0-0\)/u
  );

  const open = await run(`await sprite({ open: "/etc/passwd" })`);
  assert.match(fail(open).error.message, /outside the allowed folders/u);
});

test("a symlink inside an allowed folder cannot reach outside it", async () => {
  const { dir, run } = await setup();
  await symlink("/etc/hosts", nodePath.join(dir, "hosts.aseprite"));
  const r = await run(
    `await sprite({ open: ${JSON.stringify(nodePath.join(dir, "hosts.aseprite"))} })`
  );
  const rBad = fail(r);
  assert.match(rBad.error.message, /outside the allowed folders/u);
});

test("changes() reports the artist's edits once", async () => {
  const { link, run } = await setup();
  await run(
    `(await sprite({ new: [8, 8] })).cel("Layer 1").px([[0, 0, "#ff0000"]])`
  );
  link.artist(1, "Layer 1", 0, (bytes, w) =>
    bytes.set([0, 0, 255, 255], (2 * w + 3) * 4)
  );
  const r = await run(
    `const s = await sprite(); return [await s.changes(), await s.changes()]`
  );
  const rOk = pass(r);
  assert.deepEqual(rOk.value, [
    [
      {
        frame: 0,
        layer: "Layer 1",
        palette: { a: "#0000ff" },
        rect: [3, 2, 1, 1],
        rows: ["a"],
      },
    ],
    [],
  ]);
});

test("programs build groups and insert frames through the sprite handle", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`const s = await sprite({ new: [2, 2] })
s.setFrames(2)
s.tag("loop", 0, 1)
s.layer("body", { group: true })
s.layer("arm", { parent: "body" })
s.cel("arm", 1).px([[0, 0, "#ff0000"]])
s.frame(1, { insert: 1 })
s.layer("body", { visible: false })
return { layers: s.layers(), frames: s.frames(), view: (await s.view({ frame: 2, scale: 1 })).width }`)
  );
  assert.deepEqual(r.value, {
    frames: 3,
    layers: ["Layer 1", "body/arm", "body"],
    view: 2,
  });
  const st = link.sprite(1).state;
  assert.deepEqual(st.tags, [
    { direction: "forward", from: 0, name: "loop", to: 2 },
  ]);
  assert.equal(opaque(cel(link, 1, "body/arm", 2)), 1);
  assert.equal(st.layers[2].visible, false);
});

test("DESCRIPTION stays under 5,600 characters and help topics resolve", () => {
  assert.ok(
    DESCRIPTION.length < 5600,
    `DESCRIPTION is ${DESCRIPTION.length} characters`
  );
  for (const t of [
    "maps",
    "animation",
    "layers",
    "critique",
    "view",
    "conflicts",
    "files",
  ]) {
    assert.ok(help(t).length > 200, t);
  }
  assert.throws(() => help("nope"), /Topics: maps/u);
});

test("copy accepts cel and image handles directly", async () => {
  const { dir, link, run } = await setup();
  const refPath = nodePath.join(dir, "ref.png");
  await writeFile(refPath, encodePng(1, 1, Uint8Array.of(0, 255, 0, 255)));
  const r = await run(`
    const s = await sprite({ new: [4, 4] })
    const c0 = s.cel("Layer 1")
    c0.px([[0, 0, "#ff0000"]])
    s.setFrames(2)
    const c1 = s.cel("Layer 1", 1)
    c1.clear()
    const fromCel = c1.copy(c0, { rect: [0, 0, 1, 1], x: 2, y: 2 })
    const ref = await image(${JSON.stringify(refPath)})
    const fromImg = c1.copy(ref, { x: 3, y: 3 })
    return { fromCel, fromImg }
  `);
  assert.deepEqual(pass(r).value, { fromCel: 1, fromImg: 1 });
  const id = r.commit[0].sprite;
  assert.deepEqual(
    pixel(cel(link, id, "Layer 1", 1), 4, 2, 2),
    [255, 0, 0, 255]
  );
  assert.deepEqual(
    pixel(cel(link, id, "Layer 1", 1), 4, 3, 3),
    [0, 255, 0, 255]
  );
});

test("programs support ES classes and map errors in saved libraries", async () => {
  const { run } = await setup();
  pass(
    await run(`
      await lib("brush", \`
        class Brush {
          constructor(color) { this.color = color }
          dot(c, x, y) { return c.px([[x, y, this.color]]) }
        }
        function broken() { return null.nope }
      \`)
    `)
  );
  const ok = await run(`
    use("brush")
    const s = await sprite({ new: [4, 4] })
    return new Brush("#0000ff").dot(s.cel("Layer 1"), 1, 1)
  `);
  assert.equal(pass(ok).value, 1);

  const bad = await run(`use("brush")\nbroken()`);
  const badFail = fail(bad);
  assert.equal(badFail.error.library, "brush");
  assert.equal(badFail.error.line, 6);
  assert.match(
    badFail.error.message,
    /at broken \(<library 'brush'>:6:\d+\)\n {4}at <program>:2:1$/u
  );
});

test("a syntax error in the second library numbers its excerpt in that library", async () => {
  const { run } = await setup();
  pass(await run('await lib("base", "const size = 4\\nconst ink = 1\\n")'));
  pass(
    await run(
      'await lib("paint", "const a = 1\\nconst b = 2\\nconst size = 8\\n")'
    )
  );
  pass(await run('await lib("tint", "const ink = 2\\n")'));

  const bad = fail(await run('use("base")\nuse("paint")\nreturn size'));
  assert.equal(bad.error.kind, "ParseError");
  assert.equal(bad.error.library, "paint");
  assert.equal(bad.error.line, 3);
  assert.match(
    bad.error.message,
    /at <library 'paint'>:3:7\n\n {2}2 \| const b = 2\n> 3 \| const size = 8\n {4}\| {7}\^$/u
  );

  // The line before the error is in the first library, so the excerpt drops it.
  const first = fail(await run('use("base")\nuse("tint")\nreturn ink'));
  assert.equal(first.error.library, "tint");
  assert.equal(first.error.line, 1);
  assert.match(
    first.error.message,
    /at <library 'tint'>:1:7\n\n> 1 \| const ink = 2\n {4}\| {7}\^$/u
  );

  // A blank line before the error keeps its number.
  pass(await run('await lib("gap", "const q = 1\\n\\nconst size = 8\\n")'));
  const gap = fail(await run('use("base")\nuse("gap")\nreturn q'));
  assert.equal(gap.error.library, "gap");
  assert.match(
    gap.error.message,
    /at <library 'gap'>:3:7\n\n {2}2 \| ?\n> 3 \| const size = 8\n {4}\| {7}\^$/u
  );
});

test("aborting a program stops execution and discards uncommitted edits", async () => {
  const { link, run } = await setup();
  const controller = new AbortController();
  let blocked = false;
  link.beforeRequest = (cmd) => {
    if (cmd === "sprites" && !blocked) {
      blocked = true;
      setTimeout(() => controller.abort("client gone"), 5);
    }
  };
  const r = await run(
    `
      const s = await sprite({ new: [4, 4] })
      s.cel("Layer 1").px([[0, 0, "#ff0000"]])
      await sprites()
      for (;;) {
        await sprites()
      }
    `,
    { signal: controller.signal }
  );
  const rBad = fail(r);
  assert.equal(rBad.error.kind, "Aborted");
  assert.match(rBad.error.message, /client gone/u);
  assert.deepEqual(r.commit, []);
  assert.deepEqual(rBad.discarded, [{ cels: 1, sprite: 1 }]);
  assert.equal(cel(link, 1), undefined);
});

test("view grid, rulers and onion: ghosts clamp to the sprite's frames", async () => {
  const { run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [8, 4] })
    s.setFrames(3)
    s.cel("Layer 1", 0).px([[0, 0, "#ff0000"]])
    s.cel("Layer 1", 2).px([[2, 0, "#0000ff"]])
    const onion = await s.view({ background: "#000000", frame: 1, onion: [3, 3], scale: 1 })
    const ruled = await s.view({ grid: true, rect: [2, 1, 4, 2], rulers: true, scale: 4 })
    const strip = await s.view({ frame: "all", onion: 1, rulers: true, scale: 1 })
    let error = ""
    try { await s.view({ grid: 0 }) } catch (e) { error = e.message }
    return { error, onion, ruled, strip }
  `);
  const { error, onion, ruled, strip } = pass(r).value as Record<
    string,
    { path: string; width: number; height: number }
  > & { error: string };
  assert.match(error, /view: grid must be a whole number >= 1/u);
  assert.deepEqual([onion.width, onion.height], [8, 4]);
  const img = decodePng(await readFile(onion.path));
  assert.deepEqual(
    pixel(img.data, 8, 0, 0),
    [128, 12, 12, 255],
    "frame 0: red ghost at half opacity"
  );
  assert.deepEqual(
    pixel(img.data, 8, 2, 0),
    [12, 24, 128, 255],
    "frame 2: blue ghost at half opacity"
  );
  assert.ok(ruled.width > 16 && ruled.height > 8, "rulers add margins");
  // A contact sheet ignores onion and rulers: three 8x4 frames stack in one column with 4 px gaps.
  assert.deepEqual([strip.width, strip.height], [8 + 2 * 4, 3 * 4 + 4 * 4]);
});

test("view contact sheet: all frames, a tag or a range in a grid at 4x and up", async () => {
  const { run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [32, 32] })
    s.setFrames(8, { duration: 100 })
    s.tag("walk", 2, 5)
    s.frame(0, { duration: 250 })
    const all = await s.view({ frame: "all" })
    const walk = await s.view({ frame: "walk" })
    const range = await s.view({ frame: [0, 1] })
    const plain = await s.view({ frame: [0, 1], columns: 1 })
    const labelled = await s.view({ frame: [0, 1], columns: 1, labels: true })
    const errors = []
    for (const o of [{ frame: "run" }, { frame: [3, 9] }, { frame: [4, 2] }, { frame: 2, labels: true }, { frame: "all", columns: 0 }]) {
      try { await s.view(o) } catch (e) { errors.push(e.message) }
    }
    return { all, errors, labelled, plain, range, walk }
  `);
  const { all, errors, labelled, plain, range, walk } = pass(r).value as Record<
    string,
    { path: string; width: number; height: number }
  > & {
    errors: string[];
  };
  // 8 frames: 3 x 3 cells of 32 px at 8x, with 4 px gaps.
  assert.deepEqual([all.width, all.height], [3 * 260 + 4, 3 * 260 + 4]);
  assert.ok(all.width >= 3 * 32 * 4, "cells at 4x or more");
  const img = decodePng(await readFile(all.path));
  assert.deepEqual([img.width, img.height], [all.width, all.height]);
  assert.deepEqual([walk.width, walk.height], [2 * 260 + 4, 2 * 260 + 4]);
  assert.deepEqual([range.width, range.height], [2 * 260 + 4, 260 + 4]);
  assert.equal(labelled.height, plain.height + 2 * 14, "a label bar per row");
  const a = decodePng(await readFile(labelled.path));
  const ink = (y0: number) => {
    let n = 0;
    for (let y = y0; y < y0 + 14; y += 1) {
      for (let x = 4; x < 64; x += 1) {
        const p = pixel(a.data, a.width, x, y);
        n += p?.[0] === 224 ? 1 : 0;
      }
    }
    return n;
  };
  assert.ok(
    ink(4) > ink(4 + 14 + 256 + 4),
    "'0 250' has more ink than '1 100'"
  );
  assert.ok(ink(4 + 14 + 256 + 4) > 0, "frame 1 is labelled");
  assert.match(errors[0], /no tag 'run'\. Tags: walk \(2-5\)/u);
  assert.match(
    errors[1],
    /frame 9 does not exist; the sprite has 8 frame\(s\) \(0-7\)/u
  );
  assert.match(errors[2], /runs backwards/u);
  assert.match(errors[3], /columns and labels draw a contact sheet/u);
  assert.match(errors[4], /view: columns must be a whole number >= 1/u);
  assert.equal(errors.length, 5);
});

test("view compare: frames, sprites and reference images with a changed count", async () => {
  const { dir, run } = await setup();
  const ref = nodePath.join(dir, "ref.png");
  const odd = nodePath.join(dir, "odd.png");
  // 8x8 transparent with a red pixel at (1, 1), scaled up 2x.
  const big = new Uint8Array(16 * 16 * 4);
  for (const [x, y] of [
    [2, 2],
    [3, 2],
    [2, 3],
    [3, 3],
  ]) {
    big.set([255, 0, 0, 255], (y * 16 + x) * 4);
  }
  await writeFile(ref, encodePng(16, 16, big));
  await writeFile(odd, encodePng(10, 10, new Uint8Array(400)));
  const r = await run(`
    const s = await sprite({ new: [8, 8] })
    s.cel("Layer 1").px([[1, 1, "#ff0000"]])
    s.setFrames(2)
    const same = await s.view({ frame: 1, compare: { frame: 0 } })
    s.cel("Layer 1", 1).px([[4, 4, "#00ff00"], [5, 4, "#00ff00"], [1, 1, "#0000ff"]])
    const moved = await s.view({ frame: 1, compare: { frame: 0 }, scale: 2 })
    const part = await s.view({ frame: 1, compare: { frame: 0 }, rect: [0, 0, 2, 2] })
    const other = await sprite({ new: [8, 8] })
    const vsSprite = await s.view({ compare: other })
    const vsId = await s.view({ compare: { sprite: other.id, frame: 0 } })
    const img = await image(${JSON.stringify(ref)})
    const vsImage = await s.view({ compare: img })
    const errors = []
    const bad = [
      { compare: await image(${JSON.stringify(odd)}) },
      { compare: { frame: 5 } },
      { compare: { sprite: 999 } },
      { compare: { frame: 0 }, frame: "all" },
      { compare: { frame: 0 }, critique: true },
      { compare: other, scale: 8, frame: 0, rulers: true },
      { compare: {} },
    ]
    for (const o of bad) {
      try { await s.view(o) } catch (e) { errors.push(e.message) }
    }
    return { errors, moved, part, same, vsId, vsImage, vsSprite }
  `);
  const v = pass(r).value as Record<
    string,
    { path: string; width: number; height: number; changed: number }
  > & { errors: string[] };
  assert.equal(v.same.changed, 0);
  assert.equal(v.moved.changed, 3);
  assert.deepEqual(
    [v.moved.width, v.moved.height],
    [3 * 16 + 4 * 4, 16 + 2 * 4]
  );
  const img = decodePng(await readFile(v.moved.path));
  const diffLeft = 4 + 2 * (16 + 4);
  assert.deepEqual(
    pixel(img.data, img.width, diffLeft + 8, 4 + 8),
    [255, 0, 255, 255]
  );
  assert.equal(v.part.changed, 1, "rect crops both sides");
  assert.equal(v.vsSprite.changed, 1, "the other sprite is empty");
  assert.equal(v.vsId.changed, 1);
  assert.equal(
    v.vsImage.changed,
    0,
    "a 2x reference is shrunk to the sprite's size"
  );
  assert.match(
    v.errors[0],
    /compare image is 10x10, but the sprite is 8x8.*img\.downscale\(factor\)/u
  );
  assert.match(v.errors[1], /compare frame 5 does not exist/u);
  assert.match(
    v.errors[2],
    /compare sprite 999 is not open in this program; call sprite\(\{ id: 999 \}\)/u
  );
  assert.match(v.errors[3], /compare draws one frame.*drop frame: "all"/u);
  assert.match(v.errors[4], /drop critique/u);
  assert.match(v.errors[5], /drop rulers/u);
  assert.match(v.errors[6], /compare takes \{ sprite: id, frame\? \}/u);
  assert.equal(v.errors.length, 7);
});

test("view tile repeats the frame or rect; shift wrap keeps every pixel", async () => {
  const { link, run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [16, 16] })
    const c = s.cel("Layer 1")
    c.rect([0, 0, 16, 16], "#203040", { fill: true })
    c.rect([0, 0, 4, 2], "#ff0000", { fill: true })
    c.px([[15, 15, "#00ff00"]])
    const tiled = await s.view({ tile: 3, scale: 2 })
    const wide = await s.view({ tile: [2, 1], scale: 1, rect: [0, 0, 8, 8] })
    const auto = await s.view({ tile: true })
    s.setFrames(2)
    const sheet = await s.view({ tile: 2, frame: "all", scale: 1 })
    const errors = []
    for (const o of [{ tile: 2, compare: { frame: 0 } }, { tile: 2, rulers: true }, { tile: 0 }, { tile: "big" }]) {
      try { await s.view(o) } catch (e) { errors.push(e.message) }
    }
    const seam = s.lint({ checks: ["seam"], frame: 0 }).counts
    const edges = s.lint({ checks: ["edges"], frame: 0, tiles: [[0, 0, 8, 8], [8, 0, 8, 8], [8, 8, 8, 8]] }).counts
    const moved = c.shift(5, 0, { wrap: true })
    return { auto, edges, errors, moved, seam, sheet, tiled, wide }
  `);
  const ok = pass(r);
  const v = ok.value as Record<
    string,
    { path: string; width: number; height: number }
  > & {
    edges: Record<string, number>;
    errors: string[];
    moved: number;
    seam: Record<string, number>;
  };
  assert.deepEqual(
    [v.tiled.width, v.tiled.height],
    [96, 96],
    "3 x 16 px at 2x"
  );
  const img = decodePng(await readFile(v.tiled.path));
  for (let y = 0; y < 96; y += 1) {
    for (let x = 0; x < 96; x += 1) {
      assert.deepEqual(
        pixel(img.data, 96, x, y),
        pixel(img.data, 96, x % 32, y % 32),
        `(${x}, ${y}) repeats the tile`
      );
    }
  }
  assert.deepEqual(pixel(img.data, 96, 2 * 32 + 1, 32), [255, 0, 0, 255]);
  assert.deepEqual(pixel(img.data, 96, 31, 63), [0, 255, 0, 255]);
  assert.deepEqual(
    [v.wide.width, v.wide.height],
    [16, 8],
    "rect tiled 2 across"
  );
  assert.deepEqual(
    [v.auto.width, v.auto.height],
    [480, 480],
    "3 x 3 near 512 px"
  );
  // Two tiled 32x32 frames side by side with 4 px gaps.
  assert.deepEqual([v.sheet.width, v.sheet.height], [4 + 2 * 36, 4 + 36]);
  assert.match(v.errors[0], /compare draws one frame.*drop tile/u);
  assert.match(v.errors[1], /drop rulers or tile/u);
  assert.match(v.errors[2], /view: tile must be a whole number >= 1/u);
  assert.match(v.errors[3], /tile takes true, a whole number or \[nx, ny\]/u);
  assert.equal(v.errors.length, 4);
  // Red on the top edge and green on the bottom edge meet the other colour across the wrap.
  // The red corner block has an inside edge as strong as its wrap edge, so only the lone green corner pixel
  // (left and right) stands out.
  assert.deepEqual(v.seam, { seam: 1 });
  // Tile 0 has red in its top row and left column. Tile [8, 0] lacks it there (2 borders); tile [8, 8] lacks it
  // too and has green in its bottom row and right column (4 borders).
  assert.deepEqual(v.edges, { edges: 6 });

  // shift wrap moved 16 px of red and green, and nothing was dropped.
  assert.equal(ok.warnings, undefined);
  assert.ok(v.moved > 0);
  const bytes = cel(link, ok.commit[0].sprite);
  assert.equal(opaque(bytes), 256);
  assert.deepEqual(
    pixel(bytes, 16, 4, 15),
    [0, 255, 0, 255],
    "x 15 wrapped to 4"
  );
  assert.deepEqual(pixel(bytes, 16, 5, 0), [255, 0, 0, 255]);
  assert.deepEqual(pixel(bytes, 16, 0, 0), [32, 48, 64, 255]);
});

test("export json: aseprite writes Aseprite's sheet data with scaled slices", async () => {
  const { dir, link, run } = await setup();
  const out = nodePath.join(dir, "hero");
  const r = pass(
    await run(`
const s = await sprite({ new: [8, 8] })
s.slice("hit box", { bounds: [1, 2, 4, 4], center: [1, 1, 2, 2], pivot: [2, 4] })
s.tag("all", 0, 0)
const list = s.slices()
const e = await s.export(${JSON.stringify(out)}, { json: "aseprite", scale: 2 })
return { list, json: e.json }`)
  );
  const value = r.value as { json: string; list: unknown };
  assert.deepEqual(value.list, [
    {
      bounds: [1, 2, 4, 4],
      center: [1, 1, 2, 2],
      name: "hit box",
      pivot: [2, 4],
    },
  ]);
  const data = JSON.parse(await readFile(value.json, "utf-8"));
  assert.equal(data.frames[0].filename, "Sprite-1.");
  assert.deepEqual(data.frames[0].frame, { h: 16, w: 16, x: 0, y: 0 });
  assert.equal(data.meta.version, "1.3.18-x64");
  assert.deepEqual(data.meta.frameTags, [
    { color: "#000000ff", direction: "forward", from: 0, name: "all", to: 0 },
  ]);
  assert.deepEqual(data.meta.slices, [
    {
      keys: [
        {
          bounds: { h: 8, w: 8, x: 2, y: 4 },
          center: { h: 4, w: 4, x: 2, y: 2 },
          frame: 0,
          pivot: { x: 4, y: 8 },
        },
      ],
      name: "hit box",
    },
  ]);
  const bad = fail(
    await run(`const s = await sprite(); await s.export("x", { json: "xml" })`)
  );
  assert.match(bad.error.message, /json must be "default" or "aseprite"/u);
  link.setExtension("0.3.0");
  const old = fail(
    await run(
      `const s = await sprite({ new: [4, 4] }); await s.export(${JSON.stringify(out)}, { json: "aseprite" })`
    )
  );
  assert.match(
    old.error.message,
    /^Error: export\(\{ json: "aseprite" \}\): the connected Aseprite extension is 0\.3\.0/u
  );
});

const readJson = async (path: string) =>
  JSON.parse(await readFile(path, "utf-8"));

test("export split writes one sheet per tag, layer or slice, and layers limits the layers", async () => {
  const { dir, run } = await setup();
  const out = nodePath.join(dir, "hero");
  const r = pass(
    await run(`
const s = await sprite({ new: [8, 8] })
s.setFrames(2)
s.layer("g", { group: true })
s.layer("arm", { parent: "g" })
s.layer("sleeve", { parent: "g", visible: false })
s.layer("ghost", { visible: false })
s.layer("blank")
s.cel("Layer 1").px([[0, 0, "#ff0000"]])
s.cel("g/arm", 1).px([[7, 7, "#00ff00"]])
s.cel("ghost").px([[3, 3, "#0000ff"]])
s.cel("g/sleeve").px([[5, 5, "#ffffff"]])
s.tag("idle", 0, 0)
s.tag("wave/1", 1, 1)
s.slice("head", { bounds: [0, 0, 2, 2] })
const tags = await s.export(${JSON.stringify(out)}, { split: "tags", json: "aseprite", trim: true })
const layers = await s.export(${JSON.stringify(out)}, { split: "layers", json: "aseprite", ignoreEmpty: true, gif: true })
const slices = await s.export(${JSON.stringify(out)}, { split: "slices", json: "aseprite", scale: 2 })
const only = await s.export(${JSON.stringify(nodePath.join(dir, "only"))}, { layers: ["ghost"], json: "aseprite" })
const group = await s.export(${JSON.stringify(nodePath.join(dir, "group"))}, { layers: ["g"] })
const errors = []
for (const o of [{ split: "frames" }, { split: "tags", tag: "idle" }, { layers: ["nope"] }, { layers: ["blank"], ignoreEmpty: true }]) {
  try { await s.export(${JSON.stringify(out)}, o) } catch (e) { errors.push(String(e)) }
}
return { tags, layers, slices, only, group, errors }`)
  );
  const v = r.value as Record<
    string,
    {
      parts: { name: string; sheet: string; json: string; frames: number }[];
    }
  > & {
    only: { json: string; sheet: string };
    group: { sheet: string };
    errors: string[];
  };
  const names = (k: string) =>
    v[k].parts.map((p) => [p.name, nodePath.basename(p.sheet), p.frames]);
  assert.deepEqual(names("tags"), [
    ["idle", "hero-idle.png", 1],
    ["wave/1", "hero-wave_1.png", 1],
  ]);
  const idle = await readJson(v.tags.parts[0].json);
  assert.deepEqual(
    idle.frames.map((f: Record<string, unknown>) => [
      f.filename,
      f.spriteSourceSize,
    ]),
    [["Sprite-1 #idle.", { h: 1, w: 1, x: 0, y: 0 }]]
  );
  assert.equal(idle.meta.image, "hero-idle.png");

  // Hidden layers, groups and the empty layer make no sheet; ignoreEmpty drops each layer's empty frame.
  assert.deepEqual(names("layers"), [
    ["Layer 1", "hero-Layer_1.png", 1],
    ["g/arm", "hero-g_arm.png", 1],
  ]);
  const arm = await readJson(v.layers.parts[1].json);
  assert.deepEqual(
    arm.frames.map((f: { filename: string }) => f.filename),
    ["Sprite-1 (arm) 1."]
  );
  assert.deepEqual(
    arm.meta.layers.map((l: { name: string }) => l.name),
    ["g", "arm"]
  );
  // The GIF keeps both frames, so ignoreEmpty does not change the animation's timing.
  const armGif = await readFile(
    v.layers.parts[1].sheet.replace(/png$/u, "gif")
  );
  assert.equal(
    armGif.toString("latin1").split("\u0021\u00F9\u0004").length - 1,
    2
  );
  const armPng = decodePng(await readFile(v.layers.parts[1].sheet));
  assert.deepEqual(pixel(armPng.data, 8, 7, 7), [0, 255, 0, 255]);
  assert.deepEqual(pixel(armPng.data, 8, 0, 0), [0, 0, 0, 0], "arm alone");

  // A slice sheet crops each frame to the slice; its slice starts at 0,0.
  assert.deepEqual(names("slices"), [["head", "hero-head.png", 2]]);
  const head = await readJson(v.slices.parts[0].json);
  assert.deepEqual(head.meta.size, { h: 4, w: 8 });
  assert.deepEqual(head.meta.slices[0].keys[0].bounds, {
    h: 4,
    w: 4,
    x: 0,
    y: 0,
  });
  const headPng = decodePng(await readFile(v.slices.parts[0].sheet));
  assert.deepEqual(pixel(headPng.data, 8, 1, 1), [255, 0, 0, 255]);

  // A named hidden layer is exported alone, as Aseprite's --layer does.
  const only = await readJson(v.only.json);
  assert.equal(only.frames[0].filename, "Sprite-1 (ghost) 0.");
  assert.deepEqual(
    only.meta.layers.map((l: { name: string }) => l.name),
    ["ghost"]
  );
  const onlyPng = decodePng(await readFile(v.only.sheet));
  assert.deepEqual(pixel(onlyPng.data, 16, 3, 3), [0, 0, 255, 255]);
  assert.deepEqual(pixel(onlyPng.data, 16, 0, 0), [0, 0, 0, 0]);

  // A named group brings its shown children only, as Aseprite's --layer does.
  const groupPng = decodePng(await readFile(v.group.sheet));
  assert.deepEqual(pixel(groupPng.data, 16, 8 + 7, 7), [0, 255, 0, 255]);
  assert.deepEqual(
    pixel(groupPng.data, 16, 5, 5),
    [0, 0, 0, 0],
    "sleeve hidden"
  );

  assert.match(v.errors[0], /split must be "tags", "layers" or "slices"/u);
  assert.match(v.errors[1], /pass tag or split, not both/u);
  assert.match(v.errors[2], /layers must be layer paths from s\.layers\(\)/u);
  assert.match(v.errors[3], /every frame is empty/u);
});

test("lint, dither and rotated copy run in a program", async () => {
  const { link, run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [8, 8] })
    const c = s.cel("Layer 1")
    c.rect([0, 0, 2, 2], "#ff0000", { fill: true })
    c.px([[5, 5, "#00ff00"], [1, 2, "#ff000080"]])
    const found = s.lint({ checks: ["stray", "semi-alpha"] })
    s.layer("fx")
    const fx = s.cel("fx")
    const dithered = fx.dither([0, 4, 4, 4], "#000000", "#ffffff", { gradient: "v", pattern: "bayer2" })
    const copied = fx.copy(c, { rect: [0, 0, 2, 3], rotate: 90, scale: 2, x: 2, y: 0 })
    return { counts: found.counts, at: found.issues.map((i) => [i.check, i.at]), dithered, copied }
  `);
  assert.deepEqual(pass(r).value, {
    at: [
      ["semi-alpha", [1, 2]],
      ["stray", [5, 5]],
    ],
    copied: 20,
    counts: { "semi-alpha": 1, stray: 1 },
    dithered: 16,
  });
  const id = r.commit[0].sprite;
  const fx = cel(link, id, "fx");
  // Rotated 90 clockwise the 2x3 rect is 3x2: [". r r", "h r r"], then scaled 2x at (2, 0).
  assert.equal(pixel(fx, 8, 2, 0)?.[3], 0);
  assert.deepEqual(pixel(fx, 8, 4, 0), [255, 0, 0, 255]);
  assert.deepEqual(pixel(fx, 8, 3, 3), [255, 0, 0, 128]);
});

test("copy turns a part about a pivot by a free angle in a program", async () => {
  const { link, run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [16, 16] })
    const c = s.cel("Layer 1")
    c.rect([2, 7, 10, 2], "#c0c8d0", { fill: true })
    c.px([[2, 7, "#ff0000"]])
    s.layer("swing")
    const n = s.cel("swing").copy(c, { rect: [2, 7, 10, 2], pivot: [2, 7], rotate: 30, x: 4, y: 4 })
    const colors = new Set(s.cel("swing").read().rows.join("").split("")).size
    return { n, colors }
  `);
  const { n, colors } = pass(r).value as { n: number; colors: number };
  assert.ok(n > 15, String(n));
  // The read palette has the two source colours and "." for clear; nothing else.
  assert.equal(colors, 3);
  const swing = cel(link, r.commit[0].sprite, "swing");
  assert.deepEqual(pixel(swing, 16, 4, 4), [255, 0, 0, 255]);
  // Turned clockwise, the bar's far end is below and right of the pivot.
  assert.deepEqual(pixel(swing, 16, 11, 8), [192, 200, 208, 255]);
  assert.equal(pixel(swing, 16, 13, 4)?.[3], 0);

  const bad = fail(
    await run(
      'const s = await sprite({ new: [8, 8] }); s.cel("Layer 1").copy(s.cel("Layer 1"), { rotate: 30, method: "smooth" })'
    )
  );
  assert.match(
    bad.error.message,
    /method must be "rotsprite" or "nearest", got "smooth"\./u
  );
});

test("an unknown option key throws with the method, the key and the valid keys", async () => {
  const { run } = await setup();
  const message = async (code: string) =>
    fail(
      await run(
        `const s = await sprite({ new: [8, 8] }); const c = s.cel("Layer 1"); ${code}`
      )
    ).error.message.split("\n")[0];

  const view = await message("await s.view({ zoom: 3 })");
  assert.match(view, /view: unknown option 'zoom'\. Valid options: [^.]*\./u);
  for (const key of ["frame", "rect", "scale", "critique", "onion"]) {
    assert.match(view, new RegExp(`Valid options: [^.]*\\b${key}\\b`, "u"));
  }
  assert.doesNotMatch(view, /Did you mean/u);
  assert.match(
    await message("await s.view({ critque: true })"),
    /view: unknown option 'critque'\..* Did you mean 'critique'\?/u
  );

  const cases: [code: string, expected: string][] = [
    [
      'await s.export("x", { sheets: false })',
      "export: unknown option 'sheets'. Valid options: columns, extrude, gif, ignoreEmpty, json, layers, mergeDuplicates, padding, scale, sheet, split, tag, trim. Did you mean 'sheet'?",
    ],
    [
      's.layer("fx", { hidden: true })',
      "layer: unknown option 'hidden'. Valid options: below, blend, color, data, group, locked, opacity, parent, recursive, remove, rename, tilemap, visible.",
    ],
    [
      'c.map({ a: "#fff" }, ["a"], { dx: 1, flp: "h" })',
      "map: unknown options 'dx', 'flp'. Valid options: flip, x, y, mask. Did you mean 'x' for 'dx'? Did you mean 'flip' for 'flp'?",
    ],
    [
      "c.copy(c, { rotation: 90 })",
      "copy: unknown option 'rotation'. Valid options: flip, method, pivot, rect, rotate, scale, x, y, mask.",
    ],
    [
      'c.outline({ color: "#000" })',
      "outline: unknown option 'color'. Valid options: light, mode, palette, rect, strength, mask.",
    ],
    [
      'c.outline("#000", { mode: "outside", width: 2 })',
      "outline: unknown option 'width'. Valid options: light, mode, palette, rect, strength, mask.",
    ],
    [
      'c.rect([0, 0, 2, 2], "#000", { filled: true })',
      "rect: unknown option 'filled'. Valid options: fill, mask. Did you mean 'fill'?",
    ],
    [
      'ramp("#b13e53", "rst", { shift: 10 })',
      "ramp: unknown option 'shift'. Valid options: chroma, hueShift, range.",
    ],
    [
      'color.shift("#b13e53", { L: 0.1 })',
      "color.shift: unknown option 'L'. Valid options: c, h, l. Did you mean 'l'?",
    ],
    [
      "s.colors({ frames: 0 })",
      "colors: unknown option 'frames'. Valid options: frame, layer. Did you mean 'frame'?",
    ],
    [
      's.setPalette({ from: "art", colors: 8 })',
      "setPalette: unknown option 'colors'. Valid options: from, max.",
    ],
  ];
  const got = await Promise.all(cases.map(([code]) => message(code)));
  for (const [i, [code, expected]] of cases.entries()) {
    assert.equal(got[i], `Error: ${expected}`, code);
  }

  const count = async () =>
    pass(await run("return (await sprites()).length")).value;
  const before = await count();
  const newSprite = fail(await run("await sprite({ new: [8, 8], nme: 'x' })"));
  assert.equal(
    newSprite.error.message.split("\n")[0],
    "Error: sprite: unknown option 'nme'. Valid options: activate, colorMode, id, name, new, open. Did you mean 'name'?"
  );
  assert.equal(await count(), before, "no sprite was created");
});

test("options that are not objects, or have only known keys, still work", async () => {
  const { run } = await setup();
  const r = await run(`
    const s = await sprite({ new: [8, 8], name: "ok" })
    const c = s.cel("Layer 1")
    c.rect([1, 1, 3, 3], "#ff0000", { fill: true })
    c.outline("#000000", { mode: "outside", rect: undefined, strength: 0.5 })
    c.shift(1, 0)
    s.setFrames(2, { duration: 100 })
    s.tag("walk", 0, 1, { direction: "pingpong" })
    const lint = s.lint({ checks: ["colors"], maxColors: 4 })
    return { colors: lint.total, rows: c.read({ rect: [0, 0, 8, 1] }).rows.length }
  `);
  assert.deepEqual(pass(r).value, { colors: 0, rows: 1 });
});

test("line warns once about short end runs; slope draws equal steps", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [16, 16] })
      const c = s.cel("Layer 1")
      c.line(0, 0, 6, 3, "#000")
      c.line(0, 0, 6, 3, "#000")
      c.line(0, 8, 7, 11, "#000")
      return c.line(0, 12, 15, 15, "#000", { slope: [3, 1] })
    `)
  );
  assert.equal(r.value, 12);
  assert.deepEqual(r.warnings, [
    "line (0,0)-(6,3) has runs 1,2,2,2; (0,0)-(7,3) gives 2,2,2,2",
  ]);
  // Many uneven lines: five warnings, then a count of the rest.
  const many = pass(
    await run(`
      const c = (await sprite({ new: [16, 16] })).cel("Layer 1")
      for (let y = 0; y < 8; y += 1) c.line(0, y, 6, y + 3, "#000")
    `)
  );
  assert.equal(many.warnings?.length, 6);
  assert.equal(many.warnings?.[5], "and 3 more lines with uneven end runs");
  const bad = fail(
    await run(
      `(await sprite({ new: [4, 4] })).cel("Layer 1").line(0, 0, 3, 3, "#000", { slop: [1, 1] })`
    )
  );
  assert.match(bad.error.message, /line: unknown option 'slop'/u);
});

test("lint fix doubles stages the removal; merge reads the shown layers", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [12, 8] })
      const c = s.cel("Layer 1")
      c.map({ k: "#000000" }, ["k...", "kk..", "..k.", "...k"])
      const fixed = s.lint({ checks: ["doubles"], fix: ["doubles"] })
      s.layer("arm")
      s.cel("Layer 1").rect([4, 0, 4, 8], "#ff0000", { fill: true })
      s.cel("arm").rect([8, 0, 2, 8], "#8a8a8a", { fill: true })
      const merged = s.lint({ checks: ["merge"] }).issues.map((i) => [i.layer, i.at, i.count])
      s.layer("arm", { visible: false })
      return { fixed: fixed.fixed, merged, hidden: s.lint({ checks: ["merge"] }).total }
    `)
  );
  assert.deepEqual(r.value, {
    fixed: 1,
    hidden: 0,
    merged: [["arm", [8, 0], 8]],
  });
  const bytes = cel(link, 1);
  assert.ok(bytes);
  // (0, 1) was the L-corner; the rest of the diagonal stays.
  assert.equal(bytes[(1 * 12 + 0) * 4 + 3], 0);
  assert.equal(bytes[(1 * 12 + 1) * 4 + 3], 255);
});

test("outline on art near the canvas edge warns only for pixels it really drops", async () => {
  const { run } = await setup();
  const warnings = async (rect: string) =>
    pass(
      await run(`
        const s = await sprite({ new: [32, 32] })
        const c = s.cel("Layer 1")
        c.rect(${rect}, "#3b7dd8", { fill: true })
        c.outline()
      `)
    ).warnings ?? [];
  // Ends one row above the bottom edge: the outline fits.
  assert.deepEqual(await warnings("[10, 10, 4, 21]"), []);
  // Touches the bottom edge: the 4 outline pixels below it fall outside.
  assert.deepEqual(await warnings("[10, 10, 4, 22]"), [
    'outline on "Layer 1"@0 dropped 4 pixels outside the 32x32 canvas',
  ]);
});

test("every path a program passes must sit inside the allowed folders", async () => {
  const { dir, run } = await setup();
  const outside = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-out-"));
  const secret = nodePath.join(outside, "secret.png");
  await writeFile(secret, "SECRET-CONTENT");
  await symlink(secret, nodePath.join(dir, "link.png"));
  const calls = [
    `await image(${JSON.stringify(secret)})`,
    `await image(${JSON.stringify(nodePath.join(dir, "link.png"))})`,
    `await image(${JSON.stringify(`${dir}/../${nodePath.basename(outside)}/secret.png`)})`,
    `await sprite({ open: ${JSON.stringify(secret)} })`,
    `await (await sprite({ new: [2, 2] })).save(${JSON.stringify(nodePath.join(outside, "x.aseprite"))})`,
    `await (await sprite({ new: [2, 2] })).export(${JSON.stringify(nodePath.join(outside, "x"))})`,
  ];
  for (const code of calls) {
    // oxlint-disable-next-line no-await-in-loop
    const r = fail(await run(code));
    assert.match(r.error.message, /outside the allowed folders/u, code);
    assert.doesNotMatch(JSON.stringify(r), /SECRET-CONTENT/u, code);
  }
  // Names that become file names cannot climb out of their folders either.
  for (const code of [
    'lib("../escape", "export const x = 1")',
    'await lib("../../etc/hosts")',
    'await (await sprite({ new: [2, 2] })).checkpoint("../escape")',
  ]) {
    // oxlint-disable-next-line no-await-in-loop
    fail(await run(code));
  }
  assert.deepEqual(await readdir(dir), ["link.png"]);
});
