import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, test } from "node:test";

import { createWorkspace } from "../src/files.ts";
import { createProgramKit, createRuntime } from "../src/program.ts";
import { toRgba } from "../src/wire.ts";
import { createFakeLink, pixel } from "./fake-link.ts";
import type { FakeLink } from "./fake-link.ts";

const dirs: string[] = [];
after(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const setup = async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-process-"));
  dirs.push(dir);
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    checkpointDir: nodePath.join(dir, "checkpoints"),
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const link = createFakeLink({ extension: "0.6.0" });
  const runtime = createRuntime({ link, workspace });
  return { dir, link, runtime, workspace };
};

const filesIn = async (dir: string): Promise<Record<string, string>> => {
  const out: Record<string, string> = {};
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    await Promise.all(
      entries.map(async (entry) => {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        const full = nodePath.join(current, entry.name);
        if (entry.isDirectory()) {
          await walk(full, rel);
        } else {
          const bytes = await readFile(full);
          out[rel] = bytes.toString("base64");
        }
      })
    );
  };
  await walk(dir, "");
  return out;
};

const spriteState = (link: FakeLink, dir: string) => {
  const entry = link.sprite(1);
  const { state } = entry;
  return JSON.parse(
    JSON.stringify({
      cels: [...state.cels.entries()].map(([key, bytes]) => [
        key,
        Buffer.from(bytes).toString("base64"),
      ]),
      colorMode: state.colorMode,
      frames: state.frames,
      height: state.height,
      layers: state.layers,
      modified: state.modified,
      name: state.name,
      palette: state.palette,
      path: state.path,
      props: state.props ? [...state.props.entries()] : null,
      slices: state.slices,
      tags: state.tags,
      transparentIndex: state.transparentIndex,
      undo: entry.undo.map((step) => step.label),
      width: state.width,
    }).replaceAll(dir, "<dir>")
  );
};

const runCase = async (
  action: (dir: string) => string,
  ending: "return" | "throw",
  awaited: boolean
) => {
  const { dir, link, runtime } = await setup();
  try {
    const call = action(dir);
    const tail =
      ending === "return"
        ? "return { id: s.id }"
        : 'throw new Error("after action")';
    const outcome = await runtime.execute(`
      const s = await sprite({ new: [8, 8], name: "hero.aseprite" })
      s.cel("Layer 1").px([[1, 2, "#ff0000"]])
      ${awaited ? "await " : ""}${call}
      ${tail}
    `);
    return {
      files: await filesIn(dir),
      outcome,
      sprite: spriteState(link, dir),
    };
  } finally {
    await runtime.dispose();
  }
};

test("unawaited checkpoint, save and commit finish before a return or a throw", async () => {
  const actions = [
    { code: () => 's.checkpoint("a")', name: "checkpoint" },
    {
      code: (dir: string) =>
        `s.save(${JSON.stringify(nodePath.join(dir, "saved.aseprite"))})`,
      name: "save",
    },
    { code: () => 's.commit("hero")', name: "commit" },
  ];
  for (const action of actions) {
    for (const ending of ["return", "throw"] as const) {
      // oxlint-disable-next-line no-await-in-loop
      const expected = await runCase(action.code, ending, true);
      // oxlint-disable-next-line no-await-in-loop
      const actual = await runCase(action.code, ending, false);
      const expectedError = expected.outcome.ok
        ? null
        : expected.outcome.error.message;
      const actualError = actual.outcome.ok
        ? null
        : actual.outcome.error.message;
      assert.equal(
        actual.outcome.ok,
        expected.outcome.ok,
        `${action.name}/${ending} result`
      );
      assert.equal(
        actualError,
        expectedError,
        `${action.name}/${ending} error`
      );
      assert.deepEqual(
        actual.sprite,
        expected.sprite,
        `${action.name}/${ending} sprite`
      );
      assert.deepEqual(
        actual.files,
        expected.files,
        `${action.name}/${ending} files`
      );
    }
  }
});

test("two programs drawing on one sprite commit side by side for 50 rounds", async () => {
  const { link, runtime } = await setup();
  try {
    const created = await runtime.execute(
      "return (await sprite({ new: [64, 64] })).id"
    );
    assert.equal(created.ok, true, JSON.stringify(created));
    let successes = 0;
    const expected = new Map<string, [number, number, number, number]>();
    for (let round = 0; round < 50; round += 1) {
      const x = round;
      const draw = (y: number, color: string, label: string) => `
        const s = await sprite()
        s.cel("Layer 1").px([[${x}, ${y}, "${color}"]])
        return await s.commit("${label}")
      `;
      // oxlint-disable-next-line no-await-in-loop
      const [first, second] = await Promise.all([
        runtime.execute(draw(0, "#ff0000", `a-${round}`)),
        runtime.execute(draw(1, "#00ff00", `b-${round}`)),
      ]);
      for (const [result, y, color, label] of [
        [first, 0, [255, 0, 0, 255], `a-${round}`],
        [second, 1, [0, 255, 0, 255], `b-${round}`],
      ] as const) {
        if (!result.ok) {
          assert.ok(result.error, JSON.stringify(result));
          assert.deepEqual(result.commit, []);
          continue;
        }
        successes += 1;
        assert.equal(result.commit.length, 1, JSON.stringify(result));
        assert.equal(result.commit[0]?.label, label);
        assert.equal(result.commit[0]?.sprite, 1);
        assert.ok(result.commit[0].pixels >= 1);
        expected.set(`${x},${y}`, [...color]);
      }
    }
    assert.equal(successes, 100, `only ${successes} commits succeeded`);
    assert.equal(
      link.sprite(1).undo.length,
      successes,
      "every successful commit landed exactly once"
    );
    const { state } = link.sprite(1);
    const raw = state.cels.get("Layer 1@0");
    assert.ok(raw);
    const rgba = toRgba(
      raw,
      state.colorMode,
      state.palette,
      state.transparentIndex
    );
    for (const [key, color] of expected) {
      const [x, y] = key.split(",").map(Number);
      assert.deepEqual(pixel(rgba, 64, x, y), color, `pixel ${key}`);
    }
    const read = await runtime.execute(
      'const s = await sprite(); return s.cel("Layer 1").read({ rect: [0, 0, 50, 2] }).rows.length'
    );
    assert.equal(read.ok && read.value, 2, JSON.stringify(read));
  } finally {
    await runtime.dispose();
  }
});

test("a view picture is sent even when the program throws afterwards", async () => {
  const { link, runtime, workspace } = await setup();
  const kit = await createProgramKit({ link, workspace });
  try {
    const outcome = await kit.runner.execute(
      `
        const s = await sprite({ new: [2, 2] })
        await s.view()
        throw new Error("after view")
      `,
      { caller: { inline: true } }
    );
    assert.equal(outcome.envelope.ok, false);
    assert.match(outcome.envelope.error?.message ?? "", /after view/u);
    assert.equal(outcome.pictures.length, 1);
    assert.equal(outcome.pictures[0]?.mimeType, "image/png");
  } finally {
    await kit.dispose();
    await runtime.dispose();
  }
});
