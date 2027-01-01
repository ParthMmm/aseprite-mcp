// Tilemap layers (extension 0.6.0): make a layer and its tileset, set tile pixels, place tiles with flips, read
// them back, and see them expanded in reads, views and exports.
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { decodePng } from "../src/codecs.ts";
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
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-tiles-"));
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

/** A 4x2 sprite with a tilemap layer "map" of 2x2 tiles: tile 1 is a b / c d, tile 2 is solid g. */
const MAKE = `
  const s = await sprite({ new: [4, 2] })
  s.layer("map", { tilemap: { grid: [2, 2] } })
  const ts = s.tileset("map")
  const P = { a: "#ff0000", b: "#00ff00", c: "#0000ff", d: "#ffffff", g: "#808080" }
  ts.map(1, P, ["ab", "cd"])
  ts.map(2, P, ["gg", "gg"])
`;

const spriteOf = (link: FakeLink, id = 1) => link.sprite(id).state;

test("a tilemap layer with its own tileset commits tiles and cells, and the next program reads them back", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`${MAKE}
      const c = s.cel("map")
      const changed = c.tiles({ x: 1, G: 2 }, ["xG"])
      return { changed, count: ts.count(), grid: ts.grid, rows: s.read({ palette: P }).rows, tiles: c.readTiles() }
    `)
  );
  assert.deepEqual(r.value, {
    changed: 2,
    count: 3,
    grid: [2, 2],
    rows: ["abgg", "cdgg"],
    tiles: { flips: [], rows: [[1, 2]] },
  });
  assert.equal(r.commit.length, 1);
  assert.equal(r.commit[0].cels, 1);
  const layer = spriteOf(link).layers.find((l) => l.path === "map");
  assert.equal(layer?.tilemap, true);
  assert.equal(layer?.tileset?.tiles.length, 3);
  assert.deepEqual(
    [...(layer?.tilemaps?.get(0)?.bytes ?? [])],
    [1, 0, 0, 0, 2, 0, 0, 0]
  );

  const again = pass(
    await run(`
      const s = await sprite()
      const ts = s.tileset("map")
      return {
        kind: s.layers({ info: true }).find((l) => l.path === "map").kind,
        count: ts.count(),
        tile1: ts.read(1, { palette: { a: "#ff0000", b: "#00ff00", c: "#0000ff", d: "#ffffff" } }).rows,
        tiles: s.cel("map").readTiles(),
        composite: s.read({ palette: { a: "#ff0000", b: "#00ff00", c: "#0000ff", d: "#ffffff", g: "#808080" } }).rows,
      }
    `)
  );
  assert.deepEqual(again.value, {
    composite: ["abgg", "cdgg"],
    count: 3,
    kind: "tilemap",
    tile1: ["ab", "cd"],
    tiles: { flips: [], rows: [[1, 2]] },
  });
  assert.equal(again.commit.length, 0, "reading commits nothing");
});

test("flips: h mirrors, v turns upside down, d swaps x and y, as Aseprite draws them", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`${MAKE}
      s.resize(8, 2, { x: 0, y: 0 })
      const c = s.cel("map")
      c.tiles({ h: { tile: 1, flip: "h" }, v: { tile: 1, flip: "v" }, d: { tile: 1, flip: "d" }, n: 1 }, ["nhvd"])
      return { rows: s.read({ palette: P }).rows, tiles: c.readTiles() }
    `)
  );
  assert.deepEqual(r.value, {
    rows: ["abbacdac", "cddcabbd"],
    tiles: {
      flips: [
        [1, 0, "h"],
        [2, 0, "v"],
        [3, 0, "d"],
      ],
      rows: [[1, 1, 1, 1]],
    },
  });
});

test("tile 0 clears a cell, '.' skips one, and a later tile edit shows in every cell that uses it", async () => {
  const { run } = await setup();
  const r = pass(
    await run(`${MAKE}
      const c = s.cel("map")
      c.tiles({ a: 1, b: 2 }, ["ab"])
      const cleared = c.tiles({ z: 0 }, [".z"])
      ts.map(1, P, ["dd", "dd"])
      return { cleared, rows: s.read({ palette: P }).rows }
    `)
  );
  assert.deepEqual(r.value, { cleared: 1, rows: ["dd", "dd"] });
});

test("a view and an export draw the tilemap layer like an image layer, and split layers keep it", async () => {
  const { dir, run } = await setup();
  const r = pass(
    await run(`${MAKE}
      s.layer("top")
      s.cel("top").px([[3, 1, "#000000"]])
      s.cel("map").tiles({ a: 1 }, ["aa"])
      const v = await s.view()
      const e = await s.export(${JSON.stringify(nodePath.join(dir, "tiles"))}, { split: "layers", json: "aseprite" })
      return { v, names: e.parts.map((p) => p.name) }
    `)
  );
  const { v, names } = r.value as {
    v: { path: string; width: number };
    names: string[];
  };
  assert.deepEqual(names, ["Layer 1", "map", "top"]);
  const png = decodePng(await readFile(v.path));
  const at = (x: number, y: number) => {
    const scale = png.width / 4;
    const i = (y * scale * png.width + x * scale) * 4;
    return [...png.data.subarray(i, i + 4)];
  };
  assert.deepEqual(at(0, 0), [255, 0, 0, 255]);
  assert.deepEqual(at(3, 0), [0, 255, 0, 255]);
  assert.deepEqual(at(3, 1), [0, 0, 0, 255]);
});

test("drawing methods on a tilemap cel throw and name the tile methods", async () => {
  const { run } = await setup();
  fail(
    await run(`${MAKE}
      s.cel("map").px([[0, 0, "#ff0000"]])
    `),
    /tilemap layer: place tiles with c\.tiles\(keys, rows\).*s\.tileset\("map"\)\.map/u
  );
});

test("bad keys, tiles past the tileset, and d on non-square tiles throw before changing anything", async () => {
  const { run } = await setup();
  fail(
    await run(`${MAKE}
      s.cel("map").tiles({ a: 1 }, ["aq"])
    `),
    /key "q", which is not in keys/u
  );
  fail(
    await run(`${MAKE}
      s.cel("map").tiles({ a: 3 }, ["a"])
    `),
    /names tile 3; the tileset has tiles 0-2/u
  );
  fail(
    await run(`
      const s = await sprite({ new: [4, 4] })
      s.layer("wide", { tilemap: { grid: [2, 1] } })
      s.tileset("wide").map(1, { r: "#ff0000" }, ["rr"])
      s.cel("wide").tiles({ a: { tile: 1, flip: "d" } }, ["a"])
    `),
    /flip "d" swaps x and y, so it needs square tiles/u
  );
  fail(
    await run(`${MAKE}
      ts.map(4, P, ["a"])
    `),
    /pass 1-2 to change a tile or 3 to add one/u
  );
});

test("tilemaps need extension 0.6.0", async () => {
  const { run } = await setup("0.5.0");
  fail(
    await run(`
      const s = await sprite({ new: [4, 4] })
      s.layer("map", { tilemap: { grid: [2, 2] } })
    `),
    /layer: tilemap: the connected Aseprite extension is 0\.5\.0; update the Aseprite extension to 0\.6\.0/u
  );
});

test("tiles the artist changed after the program read them fail the commit and change nothing", async () => {
  const { link, run } = await setup();
  pass(
    await run(`${MAKE}
      s.cel("map").tiles({ a: 1 }, ["a"])
    `)
  );
  const before = link.sprite(1).undo.length;
  link.beforeRequest = (cmd) => {
    if (cmd === "commit") {
      // The artist paints tile 2 into the first cell in Aseprite while the program runs.
      const map = spriteOf(link)
        .layers.find((l) => l.path === "map")
        ?.tilemaps?.get(0);
      assert.ok(map);
      map.bytes[0] = 2;
    }
    return null;
  };
  const r = await run(`
    const s = await sprite()
    s.cel("map").tiles({ b: 2 }, [".b"])
  `);
  link.beforeRequest = null;
  assert.equal(r.ok, false);
  assert.match(
    JSON.stringify(r),
    /tiles on 'map'@0 changed in Aseprite after the program read them/u
  );
  assert.equal(link.sprite(1).undo.length, before);
});

test("an indexed sprite adds the tile colours to its palette", async () => {
  const { link, run } = await setup();
  pass(
    await run(`
      const s = await sprite({ new: [2, 2], colorMode: "indexed" })
      s.layer("map", { tilemap: { grid: [2, 2] } })
      s.tileset("map").map(1, { r: "#ff0000", b: "#0000ff" }, ["rb", "br"])
      s.cel("map").tiles({ a: 1 }, ["a"])
    `)
  );
  const sprite = spriteOf(link);
  assert.ok(sprite.palette.includes("#ff0000ff"));
  assert.ok(sprite.palette.includes("#0000ffff"));
  const tile = sprite.layers.find((l) => l.path === "map")?.tileset?.tiles[1];
  assert.equal(tile?.length, 4);
  const again = pass(
    await run(`
      const s = await sprite()
      return s.read({ palette: { r: "#ff0000", b: "#0000ff" } }).rows
    `)
  );
  assert.deepEqual(again.value, ["rb", "br"]);
});

test("new frames copy the last frame's tiles, and resize moves the cells with the art", async () => {
  const { run } = await setup();
  pass(
    await run(`${MAKE}
      s.cel("map").tiles({ a: 1 }, ["a"])
      s.setFrames(2)
    `)
  );
  const r = pass(
    await run(`
      const s = await sprite()
      const P = { a: "#ff0000", b: "#00ff00", c: "#0000ff", d: "#ffffff" }
      const frame1 = s.read({ frame: 1, palette: P }).rows
      const r = s.resize(5, 3, { x: 1, y: 1 })
      return { frame1, moved: r.read({ palette: P }).rows }
    `)
  );
  assert.deepEqual(r.value, {
    frame1: ["ab", "cd"],
    moved: ["", ".ab", ".cd"],
  });
  const after = pass(
    await run(`
      const s = await sprite()
      return s.read({ palette: { a: "#ff0000", b: "#00ff00", c: "#0000ff", d: "#ffffff" } }).rows
    `)
  );
  assert.deepEqual(after.value, ["", ".ab", ".cd"]);
});

test("after a resize that moves the cel off the tile grid, tiles land in new cells and keep the old ones", async () => {
  const { link, run } = await setup();
  const r = pass(
    await run(`${MAKE}
      s.cel("map").tiles({ a: 1, b: 2 }, ["ab"])
      const r = s.resize(7, 4, { x: 1, y: 1 })
      // The cel is at (1, 1), so grid cell (0, 0) covers pixels -1..0 and the old tiles are cells (1, 1) and (2, 1).
      const c = r.cel("map")
      const changed = c.tiles({ a: 1, b: 2 }, ["b..a"], { y: 0 })
      return { changed, tiles: c.readTiles().rows }
    `)
  );
  assert.deepEqual(r.value, {
    changed: 2,
    tiles: [
      [2, 0, 0, 1],
      [0, 1, 2, 0],
      [0, 0, 0, 0],
    ],
  });
  const again = pass(
    await run('return (await sprite()).cel("map").readTiles().rows')
  );
  assert.deepEqual(again.value, (r.value as { tiles: number[][] }).tiles);
  const map = spriteOf(link)
    .layers.find((l) => l.path === "map")
    ?.tilemaps?.get(0);
  assert.equal(map?.x, -1, "the cel keeps its own grid");
});

test("a c.tiles call that changes nothing stages no write", async () => {
  const { run } = await setup();
  pass(
    await run(`${MAKE}
      s.cel("map").tiles({ a: 1 }, ["a"])
    `)
  );
  const r = pass(
    await run(`
      const s = await sprite()
      return s.cel("map").tiles({ a: 1 }, ["a"])
    `)
  );
  assert.equal(r.value, 0);
  assert.equal(r.commit.length, 0);
});

test("frame moveTo keeps tilemap cels", async () => {
  const { run } = await setup();
  pass(
    await run(`${MAKE}
      s.setFrames(2)
      s.cel("map", 0).tiles({ a: 1 }, ["a"])
      s.cel("map", 1).tiles({ b: 2 }, [".b"])
    `)
  );
  const r = pass(
    await run(`
      const s = await sprite()
      s.frame(0, { moveTo: 1 })
      return [s.cel("map", 0).readTiles().rows, s.cel("map", 1).readTiles().rows]
    `)
  );
  assert.deepEqual(r.value, [[[0, 2]], [[1, 0]]]);
  const again = pass(
    await run(`
      const s = await sprite()
      return [s.cel("map", 0).readTiles().rows, s.cel("map", 1).readTiles().rows]
    `)
  );
  assert.deepEqual(again.value, [[[0, 2]], [[1, 0]]]);
});

test("an artist's cel smaller than the canvas grows when the program places tiles past it, also on copied frames", async () => {
  const { link, run } = await setup();
  pass(
    await run(`${MAKE}
      s.cel("map").tiles({ a: 1 }, ["a"])
    `)
  );
  // In Aseprite the artist's cel covers one cell, at (2, 0).
  const layer = spriteOf(link).layers.find((l) => l.path === "map");
  layer?.tilemaps?.set(0, {
    bytes: Uint8Array.of(2, 0, 0, 0),
    cols: 1,
    rows: 1,
    x: 2,
    y: 0,
  });
  const r = pass(
    await run(`
      const s = await sprite()
      s.setFrames(2)
      const n = s.cel("map", 1).tiles({ a: 1 }, ["a"])
      return { n, f0: s.cel("map", 0).readTiles().rows, f1: s.cel("map", 1).readTiles().rows }
    `)
  );
  assert.deepEqual(r.value, { f0: [[0, 2]], f1: [[1, 2]], n: 1 });
  const again = pass(
    await run(
      'const s = await sprite(); return s.cel("map", 1).readTiles().rows'
    )
  );
  assert.deepEqual(again.value, [[1, 2]]);
});

for (const extension of ["0.6.0", "0.7.0"]) {
  test(`a program can clear a tilemap cel and place tiles in it again (extension ${extension})`, async () => {
    const { run } = await setup(extension);
    const r = pass(
      await run(`${MAKE}
        const c = s.cel("map")
        c.tiles({ x: 1 }, ["x"])
        c.tiles({ o: 0 }, ["o"])
        await s.commit("placed and cleared")
        c.tiles({ x: 1 }, ["x"])
        await s.commit("placed")
        c.tiles({ o: 0 }, ["o"])
        await s.commit("cleared")
        c.tiles({ G: 2 }, [".G"])
        await s.commit("placed again")
        return c.readTiles().rows
      `)
    );
    assert.deepEqual(r.value, [[0, 2]]);
    assert.equal(r.commit.length, 4);
  });
}
