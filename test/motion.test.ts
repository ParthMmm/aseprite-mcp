// Checking work as text through the program API: s.tags(), s.durations(), s.motion(), s.read() and s.diff().
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { createWorkspace } from "../src/files.ts";
import { createRuntime } from "../src/program.ts";
import type { ExecuteResult } from "../src/program.ts";
import { createFakeLink } from "./fake-link.ts";

const setup = async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-motion-"));
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const runtime = createRuntime({ link: createFakeLink(), workspace });
  return (code: string) => runtime.execute(code);
};

const value = (r: ExecuteResult): unknown => {
  assert.equal(r.ok, true, JSON.stringify(r.ok ? null : r.error));
  return r.ok ? r.value : null;
};

const hasNote = (notes: readonly string[], pattern: RegExp): void => {
  assert.ok(
    notes.some((n) => pattern.test(n)),
    `no note matches ${pattern}: ${JSON.stringify(notes)}`
  );
};

test("tags() and durations() show tag(), setFrames() and frame() staged in the same program", async () => {
  const run = await setup();
  const v = value(
    await run(`const s = await sprite({ new: [4, 4] })
const before = { tags: s.tags(), durations: s.durations() }
s.setFrames(3, { duration: [100, 150, 200] })
s.tag("walk", 0, 2, { direction: "pingpong" })
s.frame(1, { duration: 80 })
const mid = { tags: s.tags(), durations: s.durations() }
s.frame(2, { insert: 1, duration: 50 })
return { before, mid, after: { tags: s.tags(), durations: s.durations() } }`)
  );
  const walk = {
    color: null,
    direction: "pingpong",
    from: 0,
    name: "walk",
    repeats: 0,
  };
  assert.deepEqual(v, {
    after: { durations: [100, 80, 50, 200], tags: [{ ...walk, to: 3 }] },
    before: { durations: [100], tags: [] },
    mid: { durations: [100, 80, 200], tags: [{ ...walk, to: 2 }] },
  });
});

test("motion: identical frames get sameAs and a note; equal durations and the loop wrap are noted", async () => {
  const run = await setup();
  const v = value(
    await run(`const s = await sprite({ new: [8, 8] })
s.setFrames(4, { duration: 100 })
const cs = s.cels("Layer 1")
cs[0].rect([0, 0, 2, 2], "#ff0000", { fill: true })
cs[1].rect([3, 3, 3, 3], "#ff0000", { fill: true })
cs[2].rect([0, 0, 2, 2], "#ff0000", { fill: true })
cs[3].rect([5, 0, 3, 2], "#ff0000", { fill: true })
return s.motion()`)
  ) as { frames: unknown[]; notes: string[] };
  assert.deepEqual(v.frames, [
    {
      area: 4,
      bbox: [0, 0, 2, 2],
      center: [0.5, 0.5],
      changed: null,
      f: 0,
      ms: 100,
      sameAs: null,
    },
    {
      area: 9,
      bbox: [3, 3, 3, 3],
      center: [4, 4],
      changed: 13,
      f: 1,
      ms: 100,
      sameAs: null,
    },
    {
      area: 4,
      bbox: [0, 0, 2, 2],
      center: [0.5, 0.5],
      changed: 13,
      f: 2,
      ms: 100,
      sameAs: 0,
    },
    {
      area: 6,
      bbox: [5, 0, 3, 2],
      center: [6, 0.5],
      changed: 10,
      f: 3,
      ms: 100,
      sameAs: null,
    },
  ]);
  hasNote(v.notes, /^Frame 2 is identical to frame 0/u);
  hasNote(v.notes, /^All 4 frames last 100 ms/u);
  hasNote(v.notes, /^Frames 0 -> 1: opaque area 4 -> 9 px/u);
  hasNote(v.notes, /^Loop: frame 3 -> 0 changes 10 px \(median step 13 px\)/u);
});

test("motion by tag: constant spacing, a loop pop and a one-frame flicker; pingpong has no wrap", async () => {
  const run = await setup();
  const v = value(
    await run(`const s = await sprite({ new: [16, 4] })
s.setFrames(8, { duration: 100 })
const cs = s.cels("Layer 1")
for (let f = 0; f < 5; f++) cs[f].rect([f, 0, 4, 2], "#ff0000", { fill: true })
for (let f = 5; f < 8; f++) cs[f].rect([0, 0, 4, 2], "#ff0000", { fill: true })
cs[6].px([[15, 3, "#00ff00"]])
s.tag("slide", 0, 4)
s.tag("blink", 5, 7, { direction: "pingpong" })
let missing = null
try { s.motion({ tag: "run" }) } catch (e) { missing = e.message }
const blink = s.motion({ tag: "blink" })
return {
  slide: s.motion({ tag: "slide" }).notes,
  blink: { notes: blink.notes, changed: blink.frames.map((r) => r.changed), sameAs: blink.frames.map((r) => r.sameAs) },
  rect: s.motion({ tag: "blink", rect: [0, 0, 8, 4] }).frames.map((r) => r.changed),
  untagged: s.motion().notes.filter((n) => n.startsWith("Loop")),
  missing,
}`)
  ) as {
    slide: string[];
    blink: { notes: string[]; changed: unknown[]; sameAs: unknown[] };
    rect: unknown[];
    untagged: string[];
    missing: string;
  };
  hasNote(v.slide, /^Frames 0-4: the centre moves 1\.0 px every frame/u);
  hasNote(
    v.slide,
    /^Loop pop: frame 4 -> 0 changes 16 px, over 3x the median step \(4 px\)/u
  );
  assert.deepEqual(v.blink.changed, [null, 1, 1]);
  assert.deepEqual(v.blink.sameAs, [null, null, 5]);
  hasNote(
    v.blink.notes,
    /^Frame 6: 1 px at \(15, 3\) change for this frame only/u
  );
  hasNote(v.blink.notes, /^Frame 7 is identical to frame 5/u);
  assert.ok(!v.blink.notes.some((n) => n.startsWith("Loop")), "no wrap note");
  assert.deepEqual(v.rect, [null, 0, 0], "rect leaves out the flicker pixel");
  assert.deepEqual(v.untagged, [], "a tagged sprite without tag has no wrap");
  assert.equal(v.missing, 'motion: no tag "run". Tags: "slide", "blink".');
});

test("read returns the top layer's colour where layers overlap and skips hidden layers", async () => {
  const run = await setup();
  const v = value(
    await run(`const s = await sprite({ new: [4, 2] })
s.cel("Layer 1").rect([0, 0, 3, 1], "#ff0000", { fill: true })
s.layer("top")
s.cel("top").rect([1, 0, 3, 1], "#0000ff", { fill: true })
s.layer("hidden")
s.cel("hidden").rect([0, 0, 4, 2], "#00ff00", { fill: true })
s.layer("hidden", { visible: false })
let bad = null
try { s.read({ frame: 1 }) } catch (e) { bad = e.message }
return {
  all: s.read({ palette: { r: "#ff0000", b: "#0000ff" } }),
  part: s.read({ rect: [2, 0, 2, 1] }),
  top: s.motion({ layer: "top" }).frames[0].bbox,
  bad,
}`)
  );
  assert.deepEqual(v, {
    all: { palette: { b: "#0000ff", r: "#ff0000" }, rows: ["rbbb", ""] },
    bad: "read: frame 1 does not exist; the sprite has 1 frame(s) (0-0).",
    part: { palette: { a: "#0000ff" }, rows: ["aa"] },
    top: [1, 0, 3, 1],
  });
});

test("diff counts changed pixels and returns one rect per changed region, largest first", async () => {
  const run = await setup();
  const v = value(
    await run(`const s = await sprite({ new: [8, 8] })
s.setFrames(2)
const c = s.cel("Layer 1", 1)
c.rect([0, 0, 2, 2], "#ff0000", { fill: true })
c.rect([3, 0, 1, 3], "#ff0000", { fill: true })
c.px([[5, 5, "#00ff00"], [6, 6, "#00ff00"]])
let bad = null
try { s.diff({ frame: 0, to: 2 }) } catch (e) { bad = e.message }
return {
  composite: s.diff({ frame: 0, to: 1 }),
  layer: s.diff({ frame: 1, to: 0, layer: "Layer 1" }),
  same: s.diff({ frame: 1, to: 1 }),
  bad,
}`)
  );
  const changed = {
    pixels: 9,
    rects: [
      [0, 0, 2, 2],
      [3, 0, 1, 3],
      [5, 5, 2, 2],
    ],
  };
  assert.deepEqual(v, {
    bad: "diff: to frame 2 does not exist; the sprite has 2 frame(s) (0-1).",
    composite: changed,
    layer: changed,
    same: { pixels: 0, rects: [] },
  });
});
