import assert from "node:assert/strict";
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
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
  assert.equal(
    (rOk.value as { strip: { width: number } }).strip.width,
    12 * 16 + 11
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

test("DESCRIPTION stays under 5,500 characters and help topics resolve", () => {
  assert.ok(
    DESCRIPTION.length < 5500,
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
  assert.deepEqual([strip.width, strip.height], [8 * 3 + 2, 4]);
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

test("an unknown option key throws with the method, the key and the valid keys", async () => {
  const { run } = await setup();
  const message = async (code: string) =>
    fail(
      await run(
        `const s = await sprite({ new: [8, 8] }); const c = s.cel("Layer 1"); ${code}`
      )
    ).error.message.split("\n")[0];

  const view = await message("await s.view({ tiled: 3 })");
  assert.match(view, /view: unknown option 'tiled'\. Valid options: [^.]*\./u);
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
      "export: unknown option 'sheets'. Valid options: columns, gif, json, scale, sheet, tag. Did you mean 'sheet'?",
    ],
    [
      's.layer("fx", { hidden: true })',
      "layer: unknown option 'hidden'. Valid options: below, blend, group, opacity, parent, recursive, remove, rename, visible.",
    ],
    [
      'c.map({ a: "#fff" }, ["a"], { dx: 1, flipped: "h" })',
      "map: unknown options 'dx', 'flipped'. Valid options: flip, x, y. Did you mean 'x' for 'dx'? Did you mean 'flip' for 'flipped'?",
    ],
    [
      "c.copy(c, { rotation: 90 })",
      "copy: unknown option 'rotation'. Valid options: flip, rect, rotate, scale, x, y.",
    ],
    [
      'c.outline({ color: "#000" })',
      "outline: unknown option 'color'. Valid options: mode, rect, strength.",
    ],
    [
      'c.outline("#000", { mode: "outside", width: 2 })',
      "outline: unknown option 'width'. Valid options: mode, rect, strength.",
    ],
    [
      'c.rect([0, 0, 2, 2], "#000", { filled: true })',
      "rect: unknown option 'filled'. Valid options: fill. Did you mean 'fill'?",
    ],
    [
      'ramp("#b13e53", "rst", { shift: 10 })',
      "ramp: unknown option 'shift'. Valid options: hueShift.",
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
    "Error: sprite: unknown option 'nme'. Valid options: colorMode, id, name, new, open. Did you mean 'name'?"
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
