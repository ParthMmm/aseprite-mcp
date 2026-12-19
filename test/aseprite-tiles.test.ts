// Tilemaps end to end in real Aseprite (batch mode). Skips where Aseprite is not installed.
// The daemon's own commit frames go through extension/handlers.lua; Aseprite's snapshot of the result comes back
// through the daemon, and its view of every frame must match Aseprite's own CLI sheet pixel for pixel.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, describe, test } from "node:test";

import { decodePng } from "../src/codecs.ts";
import type { Link } from "../src/link.ts";
import { createSpriteStore } from "../src/session.ts";
import type { SpriteDraft } from "../src/session.ts";
import { decodeFrame, encodeFrame } from "../src/wire.ts";
import type { ColorMode } from "../src/wire.ts";
import { createFakeLink } from "./fake-link.ts";

const here = import.meta.dirname;
const ASEPRITE =
  process.env.ASEPRITE ?? "/Applications/Aseprite.app/Contents/MacOS/aseprite";
const skip = existsSync(ASEPRITE) ? false : `Aseprite not found at ${ASEPRITE}`;
const DRAFT_BYTES = 64 * 1024 * 1024;

interface Scenario {
  name: string;
  width: number;
  height: number;
  colorMode: ColorMode;
  /** Each step edits the draft; the step's commit is recorded as one frame. */
  steps: ((d: SpriteDraft) => void)[];
}

/** Fills tile `i` of the layer's tileset with `px(x, y)`. */
const paintTile = (
  d: SpriteDraft,
  layer: string,
  i: number,
  px: (x: number, y: number) => [number, number, number, number]
): void => {
  const ts = d.tileset(layer);
  const data = ts.writeTile(i);
  const [w, h] = ts.grid;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      data.set(px(x, y), (y * w + x) * 4);
    }
  }
};

const ALL_FLIPS = {
  A: { flip: "hvd", tile: 1 },
  D: { flip: "hd", tile: 1 },
  H: { flip: "hv", tile: 1 },
  V: { flip: "vd", tile: 1 },
  d: { flip: "d", tile: 1 },
  h: { flip: "h", tile: 1 },
  n: 1,
  v: { flip: "v", tile: 1 },
};

const SCENARIOS: Scenario[] = [
  {
    colorMode: "rgb",
    height: 8,
    name: "flips-blend-frames-offset",
    steps: [
      (d) => {
        const bg = d.writable("Layer 1", 0);
        for (let i = 0; i < bg.length; i += 4) {
          bg.set([40 + ((i / 4) % 16) * 12, 200, 90, 255], i);
        }
        d.layer("map", {
          blend: "multiply",
          opacity: 200,
          tilemap: { grid: [4, 4] },
        });
        // Every pixel of tile 1 differs, and one is transparent, so each flip shows.
        paintTile(d, "map", 1, (x, y) =>
          x === 3 && y === 3 ? [0, 0, 0, 0] : [x * 70, y * 70, 128, 255]
        );
        paintTile(d, "map", 2, () => [250, 30, 30, 128]);
        d.placeTiles("map", 0, ALL_FLIPS, ["nhvd", "HDVA"]);
        d.setFrames(2);
        d.placeTiles("map", 1, { b: 2, z: 0 }, ["b", ".z"]);
      },
      (d) => {
        // Canvas resize moves the cel off the tile grid; new tiles keep the cel's own grid.
        d.resize(19, 10, { x: 3, y: 1 });
        paintTile(d, "map", 2, (x) => [30, 30, 250, x === 0 ? 255 : 160]);
        d.placeTiles("map", 0, { b: 2, n: 1 }, ["bn"], { x: 0, y: 2 });
      },
    ],
    width: 16,
  },
  {
    colorMode: "indexed",
    height: 8,
    name: "indexed",
    steps: [
      (d) => {
        d.layer("map", { tilemap: { grid: [4, 4] } });
        paintTile(d, "map", 1, (x, y) =>
          (x + y) % 2 ? [255, 0, 0, 255] : [0, 0, 255, 255]
        );
        d.placeTiles("map", 0, { a: 1, h: { flip: "h", tile: 1 } }, [
          "ah",
          ".a",
        ]);
      },
    ],
    width: 8,
  },
];

/** Runs a scenario through the daemon with a fake Aseprite and records the commit frames it sends, in order. */
const recordScenario = async (dir: string, s: Scenario): Promise<void> => {
  const fake = createFakeLink({ extension: "0.6.0" });
  let commits = 0;
  const link: Link = {
    ...fake,
    request: (cmd, args, blobs) => {
      if (cmd === "commit") {
        commits += 1;
        writeFileSync(
          nodePath.join(dir, `${s.name}-${commits}.bin`),
          encodeFrame({ args, cmd, id: commits }, blobs ?? [])
        );
      }
      return fake.request(cmd, args, blobs);
    },
  };
  const store = createSpriteStore({ draftBytes: DRAFT_BYTES, link });
  const d = await store.openSession().open({
    colorMode: s.colorMode,
    new: [s.width, s.height],
  });
  for (const step of s.steps) {
    step(d);
    // Each step is one commit frame, applied in order.
    // oxlint-disable-next-line no-await-in-loop
    await d.commit("step");
  }
  writeFileSync(
    nodePath.join(dir, `${s.name}.json`),
    JSON.stringify({ ...s, commits, steps: undefined })
  );
};

const recordCommits = async (dir: string): Promise<void> => {
  await Promise.all(SCENARIOS.map((s) => recordScenario(dir, s)));
  writeFileSync(
    nodePath.join(dir, "scenarios.json"),
    JSON.stringify(SCENARIOS.map((s) => s.name))
  );
};

interface LuaScenario {
  name: string;
  ok: boolean;
  error: string;
  commits: { applied: boolean; message?: string }[];
  undone: { layers: number; tilesets: number };
}

const runAseprite = (dir: string): LuaScenario[] => {
  const out = nodePath.join(dir, "result.json");
  const run = spawnSync(
    ASEPRITE,
    [
      "-b",
      "--script-param",
      `ext=${nodePath.join(here, "..", "extension")}`,
      "--script-param",
      `dir=${dir}`,
      "--script-param",
      `out=${out}`,
      "--script",
      nodePath.join(here, "aseprite-tiles.lua"),
    ],
    { encoding: "utf-8", timeout: 60_000 }
  );
  assert.ok(
    existsSync(out),
    `Aseprite wrote no results (status ${run.status}):\n${run.stdout}\n${run.stderr}`
  );
  return JSON.parse(readFileSync(out, "utf-8")).scenarios;
};

/** A daemon draft of Aseprite's own snapshot. */
const draftOf = (dir: string, name: string): Promise<SpriteDraft> => {
  const snap = decodeFrame(
    readFileSync(nodePath.join(dir, `${name}-snap.bin`))
  );
  const fake = createFakeLink({ extension: "0.6.0" });
  const link: Link = {
    ...fake,
    request: (cmd, args, blobs) =>
      cmd === "snapshot"
        ? Promise.resolve({
            blobs: snap.blobs,
            result: snap.msg.result,
          } as never)
        : fake.request(cmd, args, blobs),
  };
  const store = createSpriteStore({ draftBytes: DRAFT_BYTES, link });
  return store.openSession().open({ id: 1 });
};

/** Aseprite's CLI sheet of every frame side by side. */
const cliFrames = (dir: string, name: string) => {
  const png = nodePath.join(dir, `${name}-sheet.png`);
  const run = spawnSync(
    ASEPRITE,
    [
      "-b",
      nodePath.join(dir, `${name}.aseprite`),
      "--sheet",
      png,
      "--sheet-type",
      "horizontal",
    ],
    { encoding: "utf-8", timeout: 60_000 }
  );
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  return decodePng(readFileSync(png));
};

describe("tilemaps in Aseprite", { skip }, () => {
  const dir = skip
    ? ""
    : mkdtempSync(nodePath.join(tmpdir(), "aseprite-mcp-tiles-"));
  after(() => {
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  });
  const lua: LuaScenario[] = [];

  test("Aseprite applies the daemon's tilemap commits, one undo step each", async () => {
    await recordCommits(dir);
    lua.push(...runAseprite(dir));
    for (const s of lua) {
      assert.ok(s.ok, `${s.name}: ${s.error}`);
      for (const c of s.commits) {
        assert.equal(c.applied, true, `${s.name}: ${c.message}`);
      }
      assert.deepEqual(s.undone, { layers: 1, tilesets: 0 }, s.name);
    }
  });

  for (const s of SCENARIOS) {
    test(`${s.name}: the daemon draws Aseprite's tilemap exactly as Aseprite's own sheet`, async () => {
      assert.ok(lua.find((x) => x.name === s.name)?.ok, "Aseprite ran it");
      const d = await draftOf(dir, s.name);
      const sheet = cliFrames(dir, s.name);
      const { width: w, height: h } = d;
      const shown = d.readable("map", 0).filter((v, i) => i % 4 === 3 && v);
      assert.ok(shown.length > 8, "the tilemap layer shows tiles");
      assert.equal(sheet.width, w * d.frames());
      for (let f = 0; f < d.frames(); f += 1) {
        const ours = d.flatten(f).data;
        let differ = 0;
        for (let y = 0; y < h; y += 1) {
          for (let x = 0; x < w; x += 1) {
            const i = (y * w + x) * 4;
            const j = (y * sheet.width + f * w + x) * 4;
            const want = sheet.data.subarray(j, j + 4);
            const got = ours.subarray(i, i + 4);
            // Aseprite keeps colour under alpha 0; compare only what shows.
            const same =
              want[3] === 0 && got[3] === 0
                ? true
                : want.every((v, k) => v === got[k]);
            differ += same ? 0 : 1;
          }
        }
        assert.equal(differ, 0, `frame ${f}: ${differ} pixels differ`);
      }
    });
  }

  test("the snapshot reads back the cells and tiles the daemon wrote", async () => {
    const d = await draftOf(dir, "flips-blend-frames-offset");
    assert.deepEqual(d.tileset("map").grid, [4, 4]);
    assert.equal(d.tileset("map").count(), 3);
    // The resize moved the cel to (3, 1): grid cell (0, 0) starts at (-1, -3), so the first frame-1 cell is (1, 1).
    const f0 = d.readTiles("map", 0);
    assert.deepEqual(f0.rows[1], [0, 1, 1, 1, 1]);
    assert.deepEqual(
      f0.rows[2],
      [2, 1, 1, 1, 1],
      "step 2's tiles in new cells"
    );
    assert.deepEqual(f0.flips.slice(0, 3), [
      [2, 1, "h"],
      [3, 1, "v"],
      [4, 1, "d"],
    ]);
    const t = d.readTiles("map", 1);
    assert.deepEqual(t.rows[1].slice(1, 3), [2, 1]);
    assert.deepEqual(t.flips[0], [2, 1, "h"]);
  });
});
