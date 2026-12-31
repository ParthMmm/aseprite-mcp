import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { createWorkspace } from "../src/files.ts";
import { createProgramService } from "../src/service.ts";
import { createFakeLink } from "./fake-link.ts";

test("the service bounds seen pixels and checkpoint snapshots across programs", async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-service-"));
  const service = createProgramService({
    link: createFakeLink(),
    workspace: createWorkspace({
      allowedDirs: [dir],
      autosaveDir: null,
      checkpointDir: nodePath.join(dir, "checkpoints"),
      libDir: null,
      palettesFile: nodePath.join(dir, "palettes.json"),
      spritesDir: null,
      viewsDir: nodePath.join(dir, "views"),
    }),
  });
  service.begin("run");
  for (let id = 1; id <= 100; id += 1) {
    // oxlint-disable-next-line no-await-in-loop
    await service.seenSet("run", id, [[`Layer 1@0`, new Uint8Array(4)]]);
  }
  const seen = await Promise.all(
    Array.from({ length: 100 }, (_, index) => service.seenGet("run", index + 1))
  );
  const kept = seen.filter((each) => each !== undefined).length;
  assert.equal(kept, 64);
  assert.equal(await service.seenGet("run", 1), undefined);
  assert.notEqual(await service.seenGet("run", 100), undefined);
  assert.equal(await service.seenGet("run", 36), undefined);
  assert.notEqual(await service.seenGet("run", 37), undefined);

  for (let i = 1; i <= 20; i += 1) {
    // oxlint-disable-next-line no-await-in-loop
    await service.checkpointSet("run", `checkpoint-${i}`, {} as never);
  }
  const checkpoints = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      service.checkpointGet("run", `checkpoint-${index + 1}`)
    )
  );
  const saved = checkpoints.filter((each) => each !== undefined).length;
  assert.equal(saved, 8);
  assert.equal(await service.checkpointGet("run", "checkpoint-12"), undefined);
  assert.notEqual(
    await service.checkpointGet("run", "checkpoint-13"),
    undefined
  );
  service.end("run");
  service.dispose();
});
