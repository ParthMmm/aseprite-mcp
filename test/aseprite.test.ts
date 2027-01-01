// Runs extension/handlers.lua inside real Aseprite (batch mode). Skips where Aseprite is not installed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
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

import { BLEND_MODES } from "../src/blend.ts";
import { composite } from "../src/render.ts";
import { createSpriteStore } from "../src/session.ts";
import { decodeFrame, encodeFrame } from "../src/wire.ts";
import { createFakeLink } from "./fake-link.ts";

const here = import.meta.dirname;
const ASEPRITE =
  process.env.ASEPRITE ?? "/Applications/Aseprite.app/Contents/MacOS/aseprite";
const skip = existsSync(ASEPRITE) ? false : `Aseprite not found at ${ASEPRITE}`;

interface BlendFixture {
  width: number;
  height: number;
  opacity: number;
  bottom: number[];
  top: number[];
  modes: Record<string, number[]>;
  mid: number[];
  grouped: number[];
}

interface ZorderFixture {
  colors: number[][];
  cases: {
    spec: {
      name: string;
      group: boolean;
      hideGroup: boolean;
      z: number[];
      celOpacity: number[];
      layerOpacity: number[];
      visible: boolean[];
    };
    rgba: number[];
  }[];
}

interface LuaResult {
  cases: { name: string; ok: boolean; error?: string }[];
  blend?: BlendFixture;
  zorder?: ZorderFixture;
  /** Seconds per step on a big sprite. */
  timing?: Record<string, number>;
  [key: string]: unknown;
}

const runAseprite = (): { dir: string; result: LuaResult } => {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "aseprite-mcp-lua-"));
  const out = nodePath.join(dir, "result.json");
  writeFileSync(
    nodePath.join(dir, "node-frame.bin"),
    encodeFrame(
      { args: { list: [1, true], n: -2.5, text: 'é "q"\n' }, cmd: "x", id: 7 },
      [Uint8Array.of(1, 2, 3), new Uint8Array(0)]
    )
  );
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
      nodePath.join(here, "aseprite-handlers.lua"),
    ],
    { encoding: "utf-8", timeout: 60_000 }
  );
  assert.ok(
    existsSync(out),
    `Aseprite wrote no results (status ${run.status}):\n${run.stdout}\n${run.stderr}`
  );
  return { dir, result: JSON.parse(readFileSync(out, "utf-8")) };
};

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("extension handlers in Aseprite", { skip }, () => {
  const { dir, result } = skip
    ? { dir: "", result: { cases: [] } as LuaResult }
    : runAseprite();
  after(() => {
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  for (const c of result.cases) {
    test(c.name, () => assert.ok(c.ok, c.error ?? "case failed"));
  }

  test("SHA-256 matches node:crypto", () => {
    assert.deepEqual(result.sha, {
      abc: sha("abc"),
      empty: sha(""),
      long: sha("a".repeat(1000)),
    });
  });

  test("HMAC-SHA256 matches node:crypto, so pairing agrees with the daemon", () => {
    assert.equal(
      result.hmac,
      createHmac("sha256", "token-1234567890abcd")
        .update("client|a|b")
        .digest("hex")
    );
    assert.equal(
      result.hmacLongKey,
      createHmac("sha256", "k".repeat(100)).update("server|b|a").digest("hex")
    );
  });

  test("composite matches Aseprite's flattening in every blend mode", () => {
    const f = result.blend as BlendFixture;
    assert.deepEqual(
      Object.keys(f.modes).toSorted(),
      [...BLEND_MODES].toSorted()
    );
    for (const blend of BLEND_MODES) {
      const out = composite(
        [
          { data: Uint8Array.from(f.bottom) },
          { blend, data: Uint8Array.from(f.top), opacity: f.opacity },
        ],
        f.width,
        f.height
      );
      const want = f.modes[blend];
      let worst = 0;
      for (const [i, v] of out.data.entries()) {
        // Aseprite keeps colour under alpha 0; compare only what shows.
        if (want[i - (i % 4) + 3] !== 0 || i % 4 === 3) {
          worst = Math.max(worst, Math.abs(v - want[i]));
        }
      }
      assert.equal(worst, 0, `${blend}: max channel difference ${worst}`);
    }
  });

  test("a multiply layer inside a group blends onto the layers below the group, as Aseprite flattens it", async () => {
    const f = result.blend as BlendFixture;
    const store = createSpriteStore({
      draftBytes: 64 * 1024 * 1024,
      link: createFakeLink(),
    });
    const d = await store.openSession().open({ new: [f.width, f.height] });
    d.writable("Layer 1", 0).set(f.bottom);
    d.layer("g", { group: true });
    d.layer("g/mid");
    d.writable("g/mid", 0).set(f.mid);
    d.layer("g/top", { blend: "multiply", opacity: f.opacity });
    d.writable("g/top", 0).set(f.top);
    const out = d.flatten(0).data;
    let worst = 0;
    for (const [i, v] of out.entries()) {
      if (f.grouped[i - (i % 4) + 3] !== 0 || i % 4 === 3) {
        worst = Math.max(worst, Math.abs(v - f.grouped[i]));
      }
    }
    assert.equal(worst, 0, `max channel difference ${worst}`);
  });

  test("views draw cel z-index and cel opacity in Aseprite's order", async () => {
    const f = result.zorder as ZorderFixture;
    assert.ok(f.cases.length >= 10);
    const check = async ({ spec, rgba }: ZorderFixture["cases"][number]) => {
      const store = createSpriteStore({
        draftBytes: 64 * 1024 * 1024,
        link: createFakeLink({ extension: "0.6.0" }),
      });
      const d = await store.openSession().open({ new: [1, 1] });
      d.layer("Layer 1", { rename: "L1" });
      const paths = spec.group
        ? ["L1", "G/L2", "G/L3", "L4"]
        : ["L1", "L2", "L3", "L4"];
      if (spec.group) {
        d.layer("G", { group: true });
      }
      for (const p of paths.slice(1)) {
        d.layer(p);
      }
      for (const [i, p] of paths.entries()) {
        d.writable(p, 0).set(f.colors[i]);
        d.layer(p, {
          opacity: spec.layerOpacity[i],
          visible: spec.visible[i],
        });
        d.celProps(p, 0, { opacity: spec.celOpacity[i], z: spec.z[i] });
      }
      if (spec.hideGroup) {
        d.layer("G", { visible: false });
      }
      assert.deepEqual(
        d.layers(),
        spec.group ? ["L1", "G/L2", "G/L3", "G", "L4"] : paths,
        spec.name
      );
      assert.deepEqual([...d.flatten(0).data], rgba, spec.name);
    };
    await Promise.all(f.cases.map(check));
  });

  test("refusing an old change number takes no time, also on a big sprite", (t) => {
    t.diagnostic(JSON.stringify(result.timing));
    assert.ok((result.timing?.refused ?? 1) < 0.05);
  });

  test("Node decodes the binary frame Lua encoded", () => {
    const { msg, blobs } = decodeFrame(
      readFileSync(nodePath.join(dir, "lua-frame.bin"))
    );
    assert.deepEqual(msg, {
      id: 9,
      ok: true,
      result: { nested: { a: [1, 2] }, text: "ü\t" },
    });
    assert.deepEqual(
      blobs.map((b) => [...b]),
      [
        [0, 255],
        [120, 121, 122],
      ]
    );
  });
});
