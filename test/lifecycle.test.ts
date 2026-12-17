// Sprite lifecycle: duplicate(), close(), sprite({ new, name, activate }) and the selection mask (extension 0.5.0).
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
import type { FakeLink } from "./fake-link.ts";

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

/** A daemon (one runtime) on `link`; a second call on the same link is a restarted daemon. */
const daemon = async (link: FakeLink) => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-life-"));
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const runtime = createRuntime({ link, workspace });
  return (code: string) => runtime.execute(code);
};

const setup = async (extension?: string) => {
  const link = createFakeLink(extension ? { extension } : {});
  return { link, run: await daemon(link) };
};

/** A sprite the artist made in Aseprite: no daemon owns it. */
const artistSprite = async (link: FakeLink, edited: boolean) => {
  const { result } = await link.request<{ spriteId: number }>("new_sprite", {
    height: 8,
    width: 8,
  });
  const id = result.spriteId;
  if (edited) {
    link.artist(id, "Layer 1", 0, (b) => b.set([255, 0, 0, 255], 0));
  }
  return id;
};

const openIds = async (link: FakeLink) => {
  const { result } = await link.request<{ sprites: { id: number }[] }>(
    "sprites"
  );
  return result.sprites.map((s) => s.id);
};

test("duplicate copies layers, frames, durations, tags, slices and blend, with the source's pending edits", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [8, 8] })
      s.layer("fx", { blend: "multiply", opacity: 128 })
      s.setFrames(3, { duration: [100, 150, 200] })
      s.tag("walk", 1, 2, { direction: "pingpong" })
      s.slice("hit", { bounds: [1, 1, 4, 4] })
      s.cel("Layer 1", 1).px([[2, 3, "#ff0000"]])
      const copy = await s.duplicate()
      copy.cel("fx", 2).px([[0, 0, "#00ff00"]])
      return {
        source: s.id, id: copy.id, name: copy.name, layers: copy.layers(), durations: copy.durations(),
        tags: copy.tags().map((t) => [t.name, t.from, t.to, t.direction]), slices: copy.slices().map((x) => x.name),
        px: copy.cel("Layer 1", 1).read({ rect: [2, 3, 1, 1] }),
      }
    `)
  );
  const v = r.value as Record<string, unknown>;
  assert.notEqual(v.id, v.source);
  assert.equal(v.name, "Sprite-1 Copy");
  assert.deepEqual(v.layers, ["Layer 1", "fx"]);
  assert.deepEqual(v.durations, [100, 150, 200]);
  assert.deepEqual(v.tags, [["walk", 1, 2, "pingpong"]]);
  assert.deepEqual(v.slices, ["hit"]);
  assert.deepEqual(v.px, { palette: { a: "#ff0000" }, rows: ["a"] });
  const copy = link.sprite(v.id as number).state;
  assert.deepEqual(
    copy.layers.map((l) => [l.path, l.blend, l.opacity]),
    [
      ["Layer 1", "normal", 255],
      ["fx", "multiply", 128],
    ]
  );
  // The copy's own edit commits to the copy only.
  assert.ok(copy.cels.has("fx@2"));
  assert.ok(!link.sprite(v.source as number).state.cels.has("fx@2"));
  // The source's edits committed before the copy, once; the copy's edit is its own commit.
  assert.deepEqual(
    r.commit.map((c) => [c.sprite, c.label]),
    [
      [v.source, "program"],
      [v.id, "program"],
    ]
  );
});

test("duplicate({ name, activate: false }) names the copy and keeps the active sprite", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [4, 4] })
      const copy = await s.duplicate({ name: "hero-v2", activate: false })
      const list = await sprites()
      return { name: copy.name, active: list.find((x) => x.active).id, source: s.id }
    `)
  );
  const v = r.value as { name: string; active: number; source: number };
  assert.equal(v.name, "hero-v2");
  assert.equal(v.active, v.source);
  const ids = await openIds(link);
  assert.equal(ids.length, 2);
});

test("sprite({ new, name }) sets the tab title; activate: false keeps the artist's active sprite", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`
      const a = await sprite({ new: [4, 4], name: "hero" })
      const b = await sprite({ new: [4, 4], name: "tmp.aseprite", activate: false })
      const list = await sprites()
      return { a: a.name, b: b.name, active: list.find((x) => x.active).id, aId: a.id }
    `)
  );
  const v = r.value as { a: string; b: string; active: number; aId: number };
  assert.equal(v.a, "hero");
  assert.equal(v.b, "tmp.aseprite");
  assert.equal(v.active, v.aId);
});

test("sprite() rejects a name with a folder, activate without new and a non-boolean activate", async () => {
  const { run } = await setup();
  fail(
    await run(`await sprite({ new: [4, 4], name: "a/b" })`),
    /name must be a file name without a folder/u
  );
  fail(await run(`await sprite({ activate: false })`), /activate.*needs new/u);
  fail(
    await run(`await sprite({ new: [4, 4], activate: "no" })`),
    /activate.*must be true or false/u
  );
  fail(
    await run(
      `const s = await sprite({ new: [4, 4] }); await s.duplicate({ nme: "x" })`
    ),
    /duplicate: unknown option 'nme'/u
  );
});

test("close() removes a sprite this daemon made, even with unsaved changes, and the handle throws after", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [4, 4] })
      const c = s.cel("Layer 1")
      c.px([[0, 0, "#ff0000"]])
      await s.commit("art")
      c.px([[1, 0, "#ff0000"]])
      const id = s.id
      await s.close()
      const errors = []
      for (const f of [() => s.layers(), () => s.cel("Layer 1"), () => c.px([[2, 0, "#ff0000"]])]) {
        try { f() } catch (e) { errors.push(e.message) }
      }
      try { await s.close() } catch (e) { errors.push(e.message) }
      return { id, errors, open: (await sprites()).map((x) => x.id) }
    `)
  );
  const v = r.value as { id: number; errors: string[]; open: number[] };
  assert.deepEqual(v.open, []);
  assert.equal(v.errors.length, 4);
  for (const e of v.errors) {
    assert.match(e, /Sprite 'Sprite-1' \(id 1\) is closed/u);
  }
  // Only the checkpoint committed; the edit after it went with the sprite.
  assert.deepEqual(
    r.commit.map((c) => c.label),
    ["art"]
  );
});

test("close() works in a later program on a sprite this daemon made", async () => {
  const { link, run } = await setup();
  pass(
    await run(
      `(await sprite({ new: [4, 4] })).cel("Layer 1").px([[0, 0, "#f00"]])`
    )
  );
  assert.equal(link.sprite(1).state.modified, true);
  pass(await run(`await (await sprite({ id: 1 })).close()`));
  assert.deepEqual(await openIds(link), []);
});

test("close() refuses an artist's sprite with unsaved changes unless discard: true", async () => {
  const { link, run } = await setup();
  const id = await artistSprite(link, true);
  fail(
    await run(`await (await sprite({ id: ${id} })).close()`),
    /'Sprite-1' has unsaved changes\. Save it first, or pass \{ discard: true \}/u
  );
  assert.deepEqual(await openIds(link), [id]);
  pass(
    await run(`await (await sprite({ id: ${id} })).close({ discard: true })`)
  );
  assert.deepEqual(await openIds(link), []);
});

test("close() closes a clean artist sprite, but treats this program's uncommitted edits as unsaved", async () => {
  const { link, run } = await setup();
  const clean = await artistSprite(link, false);
  const other = await artistSprite(link, false);
  pass(await run(`await (await sprite({ id: ${clean} })).close()`));
  fail(
    await run(`
      const s = await sprite({ id: ${other} })
      s.cel("Layer 1").px([[0, 0, "#f00"]])
      await s.close()
    `),
    /has uncommitted edits/u
  );
  const r = pass(
    await run(`
      const s = await sprite({ id: ${other} })
      s.cel("Layer 1").px([[0, 0, "#f00"]])
      await s.close({ discard: true })
    `)
  );
  assert.deepEqual(r.commit, []);
  assert.deepEqual(await openIds(link), []);
});

test("a restarted daemon does not own the sprites the old one made", async () => {
  const { link, run } = await setup();
  pass(
    await run(
      `(await sprite({ new: [4, 4] })).cel("Layer 1").px([[0, 0, "#f00"]])`
    )
  );
  const restarted = await daemon(link);
  fail(
    await restarted(`await (await sprite({ id: 1 })).close()`),
    /unsaved changes/u
  );
});

test("selection({ mask: true }) returns the exact shape; selection() keeps the bounding rect", async () => {
  const { link, run } = await setup();
  pass(await run(`await sprite({ new: [8, 8] })`));
  const { state } = link.sprite(1);
  state.selection = [2, 1, 3, 2];
  state.selectionMask = ["#.#", "###"];
  const r = pass(
    await run(`
      const s = await sprite({ id: 1 })
      return { rect: s.selection(), mask: s.selection({ mask: true }), area: s.read({ rect: "selection" }).rows.length }
    `)
  );
  assert.deepEqual(r.value, {
    area: 2,
    mask: { rect: [2, 1, 3, 2], rows: ["#.#", "###"] },
    rect: [2, 1, 3, 2],
  });
  state.selectionMask = undefined;
  const plain = pass(
    await run(`return (await sprite({ id: 1 })).selection({ mask: true })`)
  );
  assert.deepEqual(plain.value, {
    rect: [2, 1, 3, 2],
    rows: ["###", "###"],
  });
  state.selection = null;
  const none = pass(
    await run(`return (await sprite({ id: 1 })).selection({ mask: true })`)
  );
  assert.equal(none.value, null);
  fail(
    await run(`(await sprite({ id: 1 })).selection({ shape: true })`),
    /selection: unknown option 'shape'/u
  );
});

test("extension 0.4.0: the 0.5.0 features name the version they need; plain sprite({ new }) still works", async () => {
  const { link, run } = await setup("0.4.0");
  pass(await run(`await sprite({ new: [4, 4] })`));
  link.sprite(1).state.selection = [0, 0, 2, 2];
  const results = await Promise.all(
    [
      `await sprite({ new: [4, 4], name: "hero" })`,
      `await sprite({ new: [4, 4], activate: false })`,
      `await (await sprite({ id: 1 })).duplicate()`,
      `await (await sprite({ id: 1 })).close()`,
      `(await sprite({ id: 1 })).selection({ mask: true })`,
    ].map((code) => run(code))
  );
  for (const r of results) {
    fail(r, /update the Aseprite extension to 0\.5\.0/u);
  }
  const r = pass(await run(`return (await sprite({ id: 1 })).selection()`));
  assert.deepEqual(r.value, [0, 0, 2, 2]);
  assert.deepEqual(await openIds(link), [1]);
});
