// Compares export's sheet options with Aseprite's own CLI sheet export. Skips where Aseprite is not installed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, describe, test } from "node:test";

import { decodePng } from "../src/codecs.ts";
import { crop } from "../src/raster.ts";
import { buildSpriteExport } from "../src/render.ts";
import type { SheetOptions } from "../src/render.ts";

const ASEPRITE =
  process.env.ASEPRITE ?? "/Applications/Aseprite.app/Contents/MacOS/aseprite";
const skip = existsSync(ASEPRITE) ? false : `Aseprite not found at ${ASEPRITE}`;

const TAGS = [
  { direction: "forward", from: 0, name: "walk", to: 1 },
  { direction: "forward", from: 2, name: "jump", to: 3 },
];
const DURATIONS = [100, 200, 300, 400];

const aseprite = (args: string[]): void => {
  const run = spawnSync(ASEPRITE, ["-b", ...args], {
    encoding: "utf-8",
    timeout: 60_000,
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
};

interface Case {
  name: string;
  cli: string[];
  pre?: string[];
  o: SheetOptions & { scale?: number; columns?: number; tag?: string };
}
const CASES: Case[] = [
  { cli: [], name: "plain", o: {} },
  { cli: ["--trim"], name: "trim", o: { trim: true } },
  {
    cli: ["--shape-padding", "1", "--border-padding", "1"],
    name: "padding",
    o: { padding: 1 },
  },
  { cli: ["--extrude"], name: "extrude", o: { extrude: true } },
  {
    cli: [
      "--trim",
      "--extrude",
      "--sheet-columns",
      "2",
      "--shape-padding",
      "2",
      "--border-padding",
      "2",
    ],
    name: "trim, extrude, padding and columns",
    o: { columns: 2, extrude: true, padding: 2, trim: true },
  },
  { cli: ["--merge-duplicates"], name: "merge", o: { mergeDuplicates: true } },
  { cli: ["--ignore-empty"], name: "ignore empty", o: { ignoreEmpty: true } },
  {
    cli: ["--merge-duplicates", "--ignore-empty", "--trim"],
    name: "merge, ignore empty and trim",
    o: { ignoreEmpty: true, mergeDuplicates: true, trim: true },
  },
  {
    cli: ["--scale", "2", "--trim", "--extrude"],
    name: "scale, trim and extrude",
    o: { extrude: true, scale: 2, trim: true },
  },
  {
    cli: ["--trim", "--merge-duplicates"],
    name: "tag",
    o: { mergeDuplicates: true, tag: "walk", trim: true },
    pre: ["--tag", "walk"],
  },
];

const FIELDS = [
  "filename",
  "frame",
  "spriteSourceSize",
  "sourceSize",
  "trimmed",
  "duration",
] as const;
const framesOf = (data: { frames: Record<string, unknown>[] }) =>
  data.frames.map((f) => FIELDS.map((k) => f[k]));

describe("sheet export matches Aseprite's CLI", { skip }, () => {
  const dir = skip
    ? ""
    : mkdtempSync(nodePath.join(tmpdir(), "aseprite-mcp-sheet-"));
  after(() => {
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  });
  const sprite = nodePath.join(dir, "t.aseprite");
  // Aseprite applies `pre` flags (--tag, --layer) to the next file only, and `flags` (--scale) to the file before.
  const cliSheet = (name: string, flags: string[], pre: string[] = []) => {
    const png = nodePath.join(dir, `${name}.png`);
    const json = nodePath.join(dir, `${name}.json`);
    aseprite([
      ...pre,
      sprite,
      ...flags,
      "--sheet",
      png,
      "--data",
      json,
      "--format",
      "json-array",
    ]);
    return {
      data: JSON.parse(readFileSync(json, "utf-8")),
      png: decodePng(readFileSync(png)),
    };
  };
  if (!skip) {
    aseprite([
      "--script-param",
      `out=${sprite}`,
      "--script",
      nodePath.join(import.meta.dirname, "fixtures", "sheet-sprite.lua"),
    ]);
  }
  // The frames as Aseprite composites them, cut from its plain sheet.
  const strip = skip ? undefined : cliSheet("frames", []).png;
  const frames = strip
    ? DURATIONS.map((_, n) => crop(strip, [n * 8, 0, 8, 8]))
    : [];

  for (const c of CASES) {
    test(c.name, () => {
      const want = cliSheet(`case-${CASES.indexOf(c)}`, c.cli, c.pre);
      const built = buildSpriteExport({
        aseprite: {
          layers: [],
          slices: [],
          title: "t.aseprite",
          version: null,
        },
        durations: DURATIONS,
        frames,
        tags: TAGS,
        ...c.o,
      });
      const data = JSON.parse(built.sheetJson ?? "");
      assert.deepEqual(framesOf(data), framesOf(want.data));
      assert.deepEqual(data.meta.size, want.data.meta.size);
      const got = decodePng(built.sheetPng ?? Buffer.alloc(0));
      assert.deepEqual(
        [got.width, got.height],
        [want.png.width, want.png.height]
      );
      assert.ok(
        Buffer.from(got.data).equals(Buffer.from(want.png.data)),
        "sheet pixels differ from Aseprite's"
      );
    });
  }
});
