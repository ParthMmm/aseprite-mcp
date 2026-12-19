// Undo safety and checkpoints: s.history(), undo/redo results and the guard, s.checkpoint() with diff, compare
// and restore, backups() and opening a backup as a copy (extension 0.6.0).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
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
import { createFakeLink, pixel } from "./fake-link.ts";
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

/** A daemon on `link` with its folders in `dir`; a second call with the same dir is a restarted daemon. */
const daemon = (
  link: FakeLink,
  dir: string,
  allowedDirs = [nodePath.join(dir, "sprites")]
) => {
  const workspace = createWorkspace({
    allowedDirs,
    autosaveDir: nodePath.join(dir, "autosave"),
    checkpointDir: nodePath.join(dir, "checkpoints"),
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const runtime = createRuntime({ link, workspace });
  return (code: string) => runtime.execute(code);
};

const setup = async (extension = "0.6.0") => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-undo-"));
  await mkdir(nodePath.join(dir, "sprites"));
  const link = createFakeLink({ extension });
  return { dir, link, run: daemon(link, dir) };
};

const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];

const pixelAt = (link: FakeLink, id: number, x: number, y: number) => {
  const raw = link.sprite(id).state.cels.get("Layer 1@0");
  return pixel(raw, link.sprite(id).state.width, x, y);
};

test("s.history() names the agent's steps; undo refuses the artist's stroke unless forced", async () => {
  const { link, run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [4, 4] })
      s.cel("Layer 1").px([[0, 0, "#ff0000"]])
      await s.commit("red dot")
    `)
  );
  link.artist(1, "Layer 1", 0, (b) => b.set(BLUE, 4 * 3));
  const h = pass(await run("return (await sprite({ id: 1 })).history()"));
  assert.deepEqual(h.value, {
    redo: [],
    redoSteps: 0,
    undo: [
      { agent: false, label: null, time: "12:00:00" },
      { agent: true, label: "red dot" },
    ],
    undoSteps: 2,
  });

  fail(
    await run("await (await sprite({ id: 1 })).undo()"),
    /step 1 back is an edit the artist made at 12:00:00, not this agent's\. Pass \{ force: true \}/u
  );
  assert.deepEqual(pixelAt(link, 1, 3, 0), BLUE, "the artist's stroke stays");

  const forced = pass(
    await run("return (await sprite({ id: 1 })).undo({ force: true })")
  );
  assert.deepEqual(forced.value, {
    cels: [{ frame: 0, layer: "Layer 1", pixels: 1, rect: [3, 0, 1, 1] }],
    items: [{ agent: false, label: null, time: "12:00:00" }],
    steps: 1,
  });
});

test("undo(n) and redo(n) return the steps and the pixels they changed", async () => {
  const { link, run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [4, 4] })
      s.cel("Layer 1").px([[1, 2, "#ff0000"]])
      await s.commit("one")
      s.cel("Layer 1").rect([0, 0, 2, 1], "#0000ff")
      await s.commit("two")
    `)
  );
  const r = pass(
    await run(`
      const s = await sprite({ id: 1 })
      const undone = await s.undo(5)
      const redone = await s.redo()
      return { undone, redone }
    `)
  );
  assert.deepEqual(r.value, {
    redone: {
      cels: [{ frame: 0, layer: "Layer 1", pixels: 1, rect: [1, 2, 1, 1] }],
      items: [{ agent: true, label: "one" }],
      steps: 1,
    },
    undone: {
      cels: [{ frame: 0, layer: "Layer 1", pixels: 3, rect: [0, 0, 2, 3] }],
      items: [
        { agent: true, label: "two" },
        { agent: true, label: "one" },
      ],
      steps: 2,
    },
  });
  assert.deepEqual(pixelAt(link, 1, 1, 2), RED);
  fail(
    await run("await (await sprite({ id: 1 })).undo(1, { forse: true })"),
    /forse/u
  );
});

test("an older extension guards undo by pixels and has no history()", async () => {
  const { link, run } = await setup("0.5.0");
  pass(
    await run(`
      const s = await sprite({ new: [4, 4] })
      s.cel("Layer 1").px([[0, 0, "#ff0000"]])
    `)
  );
  link.artist(1, "Layer 1", 0, (b) => b.set(BLUE, 4));
  fail(
    await run("await (await sprite({ id: 1 })).undo()"),
    /the artist changed Layer 1 since this daemon last looked.*update the Aseprite extension to 0\.6\.0/u
  );
  fail(
    await run("await (await sprite({ id: 1 })).history()"),
    /history: the connected Aseprite extension is 0\.5\.0; update the Aseprite extension to 0\.6\.0/u
  );
  const r = pass(
    await run("return (await sprite({ id: 1 })).undo({ force: true })")
  );
  assert.equal((r.value as { items?: unknown }).items, undefined);
  assert.deepEqual(pixelAt(link, 1, 1, 0), [0, 0, 0, 0]);
});

test("checkpoint, diff and compare against it, list it, and restore it as one undo step", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [4, 4], name: "hero.aseprite" })
      s.cel("Layer 1").px([[0, 0, "#ff0000"]])
      const cp = await s.checkpoint("flat colours")
      s.cel("Layer 1").px([[0, 0, "#0000ff"], [3, 3, "#0000ff"]])
      const diff = await s.diff({ checkpoint: "flat colours" })
      const view = await s.view({ compare: { checkpoint: "flat colours" } })
      return { cp, diff, changed: view.changed, list: await s.checkpoints() }
    `)
  );
  const v = r.value as {
    cp: { name: string; path: string };
    diff: { pixels: number };
    changed: number;
    list: { name: string }[];
  };
  assert.equal(v.cp.name, "flat colours");
  assert.match(
    v.cp.path,
    /checkpoints\/hero\.aseprite\/flat colours\.aseprite$/u
  );
  assert.equal(v.diff.pixels, 2);
  assert.equal(v.changed, 2);
  assert.deepEqual(
    v.list.map((c) => c.name),
    ["flat colours"]
  );
  const steps = link.sprite(1).undo.length;

  const restored = pass(
    await run(`
      const s = await sprite({ id: 1 })
      return s.restore("flat colours")
    `)
  );
  assert.deepEqual(restored.value, { cels: 1, pixels: 2 });
  assert.equal(link.sprite(1).undo.length, steps + 1, "one undo step");
  assert.deepEqual(pixelAt(link, 1, 0, 0), RED);
  assert.deepEqual(pixelAt(link, 1, 3, 3), [0, 0, 0, 0]);

  fail(
    await run('await (await sprite({ id: 1 })).restore("nope")'),
    /No checkpoint 'nope' for 'hero\.aseprite'\. Checkpoints: flat colours/u
  );
  fail(
    await run('await (await sprite({ id: 1 })).checkpoint("../x")'),
    /checkpoint: name must be 1-60 letters/u
  );
  fail(
    await run(`
      const s = await sprite({ id: 1 })
      s.layer("extra")
      await s.restore("flat colours")
    `),
    /restore: checkpoint 'flat colours' does not match: its layers are \["Layer 1"\] and the sprite's are \["Layer 1","extra"\]/u
  );
});

test("a restarted daemon reads a checkpoint back through Aseprite", async () => {
  const { dir, link, run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [4, 4], name: "hero.aseprite" })
      s.cel("Layer 1").px([[2, 2, "#ff0000"]])
      await s.checkpoint("before")
      s.cel("Layer 1").px([[2, 2, "#0000ff"]])
    `)
  );
  const restarted = daemon(link, dir);
  link.log.length = 0;
  const r = pass(
    await restarted(
      'return (await sprite({ id: 1 })).diff({ checkpoint: "before", frame: 0 })'
    )
  );
  assert.equal((r.value as { pixels: number }).pixels, 1);
  assert.ok(link.log.includes("read_file"));
});

test("backups() lists autosave copies and sprite({ open }) opens one as an unsaved copy", async () => {
  const { dir, link, run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [4, 4], name: "hero.aseprite" })
      s.cel("Layer 1").px([[1, 1, "#ff0000"]])
    `)
  );
  const backup = nodePath.join(
    dir,
    "autosave",
    "hero.aseprite",
    "2026-12-17 10.00.00.aseprite"
  );
  await link.request("backup", { path: backup, sprite: 1 });
  await writeFile(nodePath.join(dir, "autosave", "notes.txt"), "x");

  const r = pass(
    await run(`
      const list = await backups()
      const copy = await sprite({ open: list[0].path })
      return { list, name: copy.name, px: copy.cel("Layer 1").read({ rect: [1, 1, 1, 1] }) }
    `)
  );
  const v = r.value as { list: { name: string; path: string }[]; name: string };
  assert.deepEqual(
    v.list.map(({ name, path }) => ({ name, path })),
    [{ name: "hero.aseprite", path: backup }]
  );
  assert.equal(v.name, "2026-12-17 10.00.00.aseprite");
  const copy = link.sprite(2).state;
  assert.equal(
    copy.path,
    null,
    "the copy has no file, so save() cannot overwrite the backup"
  );

  fail(
    await run(
      `await sprite({ open: ${JSON.stringify(nodePath.join(dir, "autosave", "notes.txt"))} })`
    ),
    /outside the allowed folders/u
  );
  fail(
    await run(
      `await sprite({ open: ${JSON.stringify(nodePath.join(dir, "autosave", "..", "x.aseprite"))} })`
    ),
    /outside the allowed folders/u
  );
  fail(
    await run(`await image(${JSON.stringify(backup)})`),
    /outside the allowed folders/u
  );
});

test("a backup opens as a copy even inside an allowed folder; a symlink out of the backups does not open", async () => {
  const { dir, link } = await setup();
  // The autosave folder sits inside an allowed folder, so only the backup check keeps save() off the backup.
  const run = daemon(link, dir, [dir]);
  pass(await run('await sprite({ new: [4, 4], name: "hero" })'));
  const backup = nodePath.join(dir, "autosave", "hero", "b.aseprite");
  await link.request("backup", { path: backup, sprite: 1 });
  pass(await run(`await sprite({ open: ${JSON.stringify(backup)} })`));
  assert.equal(
    link.sprite(2).state.path,
    null,
    "opened as a copy with no file"
  );

  const outside = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-out-"));
  const target = nodePath.join(outside, "secret.aseprite");
  await writeFile(target, "x");
  const strict = daemon(link, dir);
  await symlink(
    target,
    nodePath.join(dir, "autosave", "hero", "link.aseprite")
  );
  fail(
    await strict(
      `await sprite({ open: ${JSON.stringify(nodePath.join(dir, "autosave", "hero", "link.aseprite"))} })`
    ),
    /outside the allowed folders/u
  );
});

test("a checkpoint reads tilemap layers back, and restore names tilemap layers it cannot restore", async () => {
  const { dir, link, run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [4, 2], name: "level.aseprite" })
      s.layer("map", { tilemap: { grid: [2, 2] } })
      s.tileset("map").map(1, { r: "#ff0000" }, ["rr", "rr"])
      s.cel("map").tiles({ a: 1 }, ["a"])
      await s.checkpoint("before")
      s.cel("map").tiles({ a: 1 }, [".a"])
    `)
  );
  const restarted = daemon(link, dir);
  const r = pass(
    await restarted(
      'return (await sprite({ id: 1 })).diff({ checkpoint: "before", frame: 0 })'
    )
  );
  assert.equal(
    (r.value as { pixels: number }).pixels,
    4,
    "read_file brings the tiles"
  );
  fail(
    await restarted('await (await sprite({ id: 1 })).restore("before")'),
    /restore: tilemap layer 'map' differs from checkpoint 'before' on frame 0/u
  );
});
