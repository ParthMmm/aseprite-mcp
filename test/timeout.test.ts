import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { createWorkspace } from "../src/files.ts";
import { createRuntime } from "../src/program.ts";
import { createFakeLink } from "./fake-link.ts";

const TIMEOUT_MS = 500;

test("a loop, a backtracking regex and a blocking capability each stop at timeoutMs, and the next program runs", async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-timeout-"));
  const runtime = createRuntime({
    globalsModule: new URL("fixtures/blocking-globals.ts", import.meta.url),
    limits: { timeoutMs: TIMEOUT_MS },
    link: createFakeLink(),
    workspace: createWorkspace({
      allowedDirs: [dir],
      autosaveDir: null,
      libDir: null,
      palettesFile: nodePath.join(dir, "palettes.json"),
      spritesDir: null,
      viewsDir: nodePath.join(dir, "views"),
    }),
  });
  const sumRuns = async () => {
    const r = await runtime.execute("return 1 + 1");
    assert.deepEqual(r.ok && r.value, 2, JSON.stringify(r));
  };
  // Starts the worker, so the timings below hold only the programs.
  await sumRuns();
  for (const code of [
    "while (true) {}",
    'return /^(a+)+$/.test("a".repeat(40) + "b")',
    "return block(60000)",
  ]) {
    // The main thread must keep its event loop while the program runs.
    let ticks = 0;
    const tick = setInterval(() => {
      ticks += 1;
    }, 50);
    const t0 = Date.now();
    // oxlint-disable-next-line no-await-in-loop
    const r = await runtime.execute(code);
    const ms = Date.now() - t0;
    clearInterval(tick);
    assert.equal(r.ok, false, code);
    assert.equal(!r.ok && r.error.kind, "TimeoutExceeded", JSON.stringify(r));
    assert.ok(ms < 2 * TIMEOUT_MS, `${code} took ${ms} ms`);
    assert.ok(ticks >= 3, `${code}: the main thread ticked ${ticks} times`);
    // oxlint-disable-next-line no-await-in-loop
    await sumRuns();
  }
});

test("a run ended at the deadline still reports the commits it made", async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-timeout-"));
  const runtime = createRuntime({
    globalsModule: new URL("fixtures/blocking-globals.ts", import.meta.url),
    limits: { timeoutMs: TIMEOUT_MS },
    link: createFakeLink(),
    workspace: createWorkspace({
      allowedDirs: [dir],
      autosaveDir: null,
      libDir: null,
      palettesFile: nodePath.join(dir, "palettes.json"),
      spritesDir: null,
      viewsDir: nodePath.join(dir, "views"),
    }),
  });
  const r = await runtime.execute(`
    const s = await sprite({ new: [2, 2] })
    s.cel("Layer 1").px([[0, 0, "#ff0000"]])
    await s.commit()
    await s.view()
    block(60000)
  `);
  assert.equal(!r.ok && r.error.kind, "TimeoutExceeded", JSON.stringify(r));
  assert.equal(r.commit.length, 1);
  assert.equal(r.images.length, 1);
});
