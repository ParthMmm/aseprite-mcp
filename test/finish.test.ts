import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, test } from "node:test";

import type { FunctionContext } from "codemode-kit";

import { encodePng } from "../src/codecs.ts";
import { createWorkspace } from "../src/files.ts";
import { createProgramExtras } from "../src/program.ts";
import { createProgramService } from "../src/service.ts";
import { createFakeLink } from "./fake-link.ts";

const dirs: string[] = [];
after(async () => {
  await Promise.all(
    dirs.map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

const FINISHED = Symbol.for("aseprite-mcp.finished");

const assertFinished = (value: unknown, path: string): void => {
  if (typeof value === "function") {
    assert.equal(
      (value as unknown as Record<symbol, unknown>)[FINISHED],
      true,
      `${path} must go through ctx.finish`
    );
    return;
  }
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    for (const [key, field] of Object.entries(value)) {
      assertFinished(field, `${path}.${key}`);
    }
  }
};

test("every async handle and global method goes through ctx.finish", async () => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-finish-"));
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
  const service = createProgramService({
    link: createFakeLink({ extension: "0.6.0" }),
    workspace,
  });
  service.begin("run-test");
  let finishCalls = 0;
  const extras = await createProgramExtras({
    caller: { runId: "run-test" },
    finish: (work: Promise<unknown>) => {
      finishCalls += 1;
      return work;
    },
    image: () => ({ bytes: 0, image: "img", mimeType: "image/png" }),
    service: () => service,
  } as unknown as FunctionContext);
  try {
    const globals = extras.globals as Record<string, unknown>;
    assertFinished(globals, "globals");
    const sprite = (await (
      globals.sprite as (...args: unknown[]) => Promise<Record<string, unknown>>
    )({
      name: "hero.aseprite",
      new: [8, 8],
    })) as Record<string, unknown> & {
      cel: (layer: string, frame?: number) => Record<string, unknown>;
      layer: (name: string, options: object) => void;
      tileset: (layer: string) => Record<string, unknown>;
    };
    assertFinished(sprite, "sprite");
    const cel = sprite.cel("Layer 1", 0);
    assertFinished(cel, "cel");
    sprite.layer("map", { tilemap: { grid: [2, 2] } });
    const tileset = sprite.tileset("map");
    assertFinished(tileset, "tileset");
    const imagePath = nodePath.join(dir, "image.png");
    await writeFile(
      imagePath,
      encodePng(1, 1, new Uint8Array([255, 0, 0, 255]))
    );
    const image = await (
      globals.image as (path: string) => Promise<Record<string, unknown>>
    )(imagePath);
    assertFinished(image, "image");
    assert.ok(finishCalls >= 2, "async globals registered with finish");
  } finally {
    service.end("run-test");
    service.dispose();
  }
});
