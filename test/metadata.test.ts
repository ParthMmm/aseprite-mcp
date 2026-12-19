// Tag, cel and layer metadata (extension 0.6.0): tag colour, repeats, rename and remove; cel opacity, z-index
// and user data; layer kind, flags, colour and data; and where they show in views and Aseprite's sheet JSON.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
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

const setup = async (extension = "0.6.0") => {
  const link = createFakeLink({ extension });
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-meta-"));
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const runtime = createRuntime({ link, workspace });
  return { dir, link, run: (code: string) => runtime.execute(code) };
};

/** A sprite made in Aseprite, before any program runs. */
const artistSprite = async (link: FakeLink, w = 2, h = 1) => {
  const { result } = await link.request<{ spriteId: number }>("new_sprite", {
    height: h,
    width: w,
  });
  return result.spriteId;
};

test("tags: color and repeats round-trip, s.tag(name, o) keeps the rest, rename and remove", async () => {
  const { link, run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [4, 4] })
      s.setFrames(4)
      s.tag("attack", 0, 1, { direction: "pingpong", color: "#f00", repeats: 1 })
      s.tag("idle", 2, 3)`)
  );
  const r = pass(
    await run(`
      const s = await sprite()
      const before = s.tags()
      s.tag("attack", { repeats: 2 })
      s.tag("idle", { rename: "rest" })
      return { before, after: s.tags() }`)
  );
  const { before, after } = r.value as Record<string, unknown>;
  assert.deepEqual(before, [
    {
      color: "#ff0000ff",
      direction: "pingpong",
      from: 0,
      name: "attack",
      repeats: 1,
      to: 1,
    },
    {
      color: null,
      direction: "forward",
      from: 2,
      name: "idle",
      repeats: 0,
      to: 3,
    },
  ]);
  assert.deepEqual(
    (after as { name: string; repeats: number; direction: string }[]).map(
      (t) => [t.name, t.repeats, t.direction]
    ),
    [
      ["attack", 2, "pingpong"],
      ["rest", 0, "forward"],
    ]
  );
  const [{ sprite: id }] = r.commit;
  assert.deepEqual(
    link.sprite(id).state.tags.map((t) => [t.name, t.repeats ?? 0]),
    [
      ["attack", 2],
      ["rest", 0],
    ]
  );

  pass(await run(`(await sprite()).tag("attack", { remove: true })`));
  assert.deepEqual(
    link.sprite(id).state.tags.map((t) => t.name),
    ["rest"]
  );
  fail(
    await run(`(await sprite()).tag("attack", { remove: true })`),
    /no tag 'attack' to remove\. Tags: rest\./u
  );
  fail(
    await run(`(await sprite()).tag("new", { repeats: 1 })`),
    /no tag 'new' yet, so pass its frames/u
  );
  fail(
    await run(`(await sprite()).tag("rest", { repeats: -1 })`),
    /repeats must be a whole number 0-65535/u
  );
});

test("tag color, repeats, rename and remove need extension 0.6.0", async () => {
  const { run } = await setup("0.5.0");
  fail(
    await run(
      `const s = await sprite({ new: [4, 4] }); s.tag("a", 0, 0, { repeats: 1 })`
    ),
    /tag: color, repeats, rename and remove: the connected Aseprite extension is 0\.5\.0; update the Aseprite extension to 0\.6\.0\./u
  );
  pass(await run(`const s = await sprite({ new: [4, 4] }); s.tag("a", 0, 0)`));
});

test("layer locked, color and data need extension 0.6.0", async () => {
  const { run } = await setup("0.5.0");
  fail(
    await run(
      `const s = await sprite({ new: [1, 1] }); s.layer("Layer 1", { locked: true })`
    ),
    /layer: locked, color and data: the connected Aseprite extension is 0\.5\.0/u
  );
});

test("c.set: cel opacity and z-index change what s.read() sees, and round-trip through a commit", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`
      const s = await sprite({ new: [1, 1] })
      s.layer("top")
      s.cel("Layer 1").px([[0, 0, "#ff0000"]])
      s.cel("top").px([[0, 0, "#0000ff"]])
      const plain = s.read().palette[s.read().rows[0]]
      s.cel("Layer 1").set({ z: 1 })
      const raised = s.read().palette[s.read().rows[0]]
      const props = s.cel("Layer 1").set({ opacity: 128, data: "event:Hit", color: "#00ff00" })
      return { plain, raised, props, faded: s.read().palette[s.read().rows[0]] }`)
  );
  const v = r.value as Record<string, unknown>;
  assert.equal(v.plain, "#0000ff");
  assert.equal(v.raised, "#ff0000", "z 1 draws Layer 1 above top");
  assert.deepEqual(v.props, {
    color: "#00ff00ff",
    data: "event:Hit",
    opacity: 128,
    z: 1,
  });
  // Red at 50% over opaque blue.
  assert.match(String(v.faded), /^#7f0080|^#80007f/u);
  const [{ sprite: id }] = r.commit;
  assert.deepEqual(link.sprite(id).state.props?.get("Layer 1@0"), {
    color: "#00ff00ff",
    data: "event:Hit",
    opacity: 128,
    z: 1,
  });

  const again = pass(
    await run(`
      const c = (await sprite()).cel("Layer 1")
      const read = c.set()
      c.set({ color: null, data: "", opacity: 255 })
      return read`)
  );
  assert.deepEqual(again.value, {
    color: "#00ff00ff",
    data: "event:Hit",
    opacity: 128,
    z: 1,
  });
  assert.deepEqual(link.sprite(id).state.props?.get("Layer 1@0"), { z: 1 });

  fail(
    await run(
      `(await sprite()).cel("top", 0).clear(); (await sprite()).cel("top").set({ z: 2 })`
    ),
    /cel 'top'@0 has no pixels, so Aseprite has no cel to hold properties\. Draw on it first\./u
  );
  fail(
    await run(`(await sprite()).cel("Layer 1").set({ z: 40_000 })`),
    /cel: z must be a whole number -32768 to 32767, got 40000\./u
  );
  fail(
    await run(`(await sprite()).cel("Layer 1").set({ alpha: 1 })`),
    /set: unknown option 'alpha'/u
  );
});

test("c.set needs extension 0.6.0, but c.set() reads on any", async () => {
  const { run } = await setup("0.5.0");
  pass(
    await run(
      `const s = await sprite({ new: [1, 1] }); return s.cel("Layer 1").set()`
    )
  );
  fail(
    await run(
      `const s = await sprite({ new: [1, 1] }); const c = s.cel("Layer 1"); c.px([[0, 0, "#fff"]]); c.set({ z: 1 })`
    ),
    /c\.set: the connected Aseprite extension is 0\.5\.0/u
  );
});

test("layers({ info: true }) reports kind and flags; locked and tilemap layers refuse drawing; reference layers stay out of views", async () => {
  const { link, run } = await setup();
  const id = await artistSprite(link);
  const { state } = link.sprite(id);
  state.layers[0].locked = true;
  state.layers[0].background = true;
  state.layers.push(
    {
      blend: "normal",
      group: false,
      opacity: 255,
      path: "ref",
      reference: true,
      visible: true,
    },
    {
      blend: "normal",
      group: false,
      opacity: 255,
      path: "tiles",
      tilemap: true,
      visible: true,
    }
  );
  state.cels.set("ref@0", Uint8Array.from([0, 0, 255, 255, 0, 0, 255, 255]));

  const info = pass(
    await run(
      `const s = await sprite({ id: ${id} }); return { info: s.layers({ info: true }), px: s.read().rows }`
    )
  );
  const v = info.value as { info: Record<string, unknown>[]; px: string[] };
  assert.deepEqual(
    v.info.map((l) => [l.path, l.kind, l.locked, l.background]),
    [
      ["Layer 1", "image", true, true],
      ["ref", "reference", false, false],
      ["tiles", "tilemap", false, false],
    ]
  );
  assert.deepEqual(v.px, [""], "the reference layer's blue is not in the view");

  fail(
    await run(
      `(await sprite({ id: ${id} })).cel("Layer 1").px([[0, 0, "#f00"]])`
    ),
    /Layer 'Layer 1' is locked in Aseprite\. Unlock it first with s\.layer\("Layer 1", \{ locked: false \}\)\./u
  );
  fail(
    await run(
      `(await sprite({ id: ${id} })).cel("tiles").px([[0, 0, "#f00"]])`
    ),
    /'tiles' is a tilemap layer: place tiles with c\.tiles\(keys, rows\)/u
  );
  pass(
    await run(`
      const s = await sprite({ id: ${id} })
      s.layer("Layer 1", { locked: false, color: "#123", data: "body" })
      s.cel("Layer 1").px([[0, 0, "#f00"]])`)
  );
  const [layer] = link.sprite(id).state.layers;
  assert.equal(layer.locked, undefined);
  assert.equal(layer.color, "#112233ff");
  assert.equal(layer.data, "body");
});

test("a locked group locks the layers inside it", async () => {
  const { run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [2, 2], name: "g" })
      s.layer("body", { group: true })
      s.layer("body/arm")
      await s.commit()
      s.layer("body", { locked: true })`)
  );
  fail(
    await run(
      `(await sprite({ name: "g" })).cel("body/arm").px([[0, 0, "#f00"]])`
    ),
    /Group 'body' is locked in Aseprite/u
  );
});

test("export json: aseprite writes tag repeat and color, layer color and data, and cel properties as Aseprite does", async () => {
  const { dir, run } = await setup();
  const out = nodePath.join(dir, "hero");
  const r = pass(
    await run(`
      const s = await sprite({ new: [2, 2] })
      s.setFrames(3)
      s.layer("Layer 1", { color: "#ff0000", data: "layer-data" })
      for (const c of s.cels("Layer 1")) c.px([[0, 0, "#0f0"]])
      s.cel("Layer 1", 0).set({ opacity: 128, z: 2, data: "event:Hit", color: "#0000ff" })
      s.cel("Layer 1", 1).set({ opacity: 10 })
      s.cel("Layer 1", 2).set({ z: 1 })
      s.tag("attack", 0, 1, { repeats: 1, color: "#0a141e" })
      s.tag("idle", 2, 2)
      return (await s.export(${JSON.stringify(out)}, { json: "aseprite", tag: "idle" })).json`)
  );
  const data = JSON.parse(await readFile(String(r.value), "utf-8"));
  assert.deepEqual(data.meta.frameTags, [
    {
      color: "#0a141eff",
      direction: "forward",
      from: 0,
      name: "attack",
      repeat: "1",
      to: 1,
    },
    { color: "#000000ff", direction: "forward", from: 2, name: "idle", to: 2 },
  ]);
  // Aseprite lists cels with user data or a z-index only, with sprite frame numbers even for a one-tag sheet.
  assert.deepEqual(data.meta.layers, [
    {
      blendMode: "normal",
      cels: [
        {
          color: "#0000ffff",
          data: "event:Hit",
          frame: 0,
          opacity: 128,
          zIndex: 2,
        },
        { frame: 2, zIndex: 1 },
      ],
      color: "#ff0000ff",
      data: "layer-data",
      name: "Layer 1",
      opacity: 255,
    },
  ]);
});

test('export split: "layers" leaves out reference layers and keeps tilemap layers, as Aseprite does', async () => {
  const { dir, link, run } = await setup();
  const id = await artistSprite(link);
  const { state } = link.sprite(id);
  state.cels.set("Layer 1@0", Uint8Array.from([255, 0, 0, 255, 0, 0, 0, 0]));
  for (const [path, flag] of [
    ["ref", "reference"],
    ["tiles", "tilemap"],
  ] as const) {
    state.layers.push({
      blend: "normal",
      group: false,
      opacity: 255,
      path,
      [flag]: true,
      visible: true,
    });
  }
  const out = nodePath.join(dir, "hero");
  const r = pass(
    await run(
      `const e = await (await sprite({ id: ${id} })).export(${JSON.stringify(out)}, { split: "layers" }); return e.parts.map((p) => p.name)`
    )
  );
  assert.deepEqual(r.value, ["Layer 1", "tiles"]);
});
