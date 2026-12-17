// Palette discipline through the program API: outline({ palette }), s.colors(), the color global, built-in and
// saved palettes (palette, palettes, delete) and ramp's range and chroma options.
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { test } from "node:test";

import { createWorkspace } from "../src/files.ts";
import { createRuntime } from "../src/program.ts";
import type { ExecuteResult, ExecuteSuccess } from "../src/program.ts";
import { createFakeLink } from "./fake-link.ts";

const PICO8 = [
  "#000000",
  "#1d2b53",
  "#7e2553",
  "#008751",
  "#ab5236",
  "#5f574f",
  "#c2c3c7",
  "#fff1e8",
  "#ff004d",
  "#ffa300",
  "#ffec27",
  "#00e436",
  "#29adff",
  "#83769c",
  "#ff77a8",
  "#ffccaa",
];

const setup = async (saved?: Record<string, Record<string, string>>) => {
  const dir = await mkdtemp(nodePath.join(tmpdir(), "aseprite-mcp-tools-"));
  const palettesFile = nodePath.join(dir, "palettes.json");
  if (saved) {
    await writeFile(palettesFile, JSON.stringify(saved));
  }
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile,
    spritesDir: null,
    viewsDir: nodePath.join(dir, "views"),
  });
  const runtime = createRuntime({ link: createFakeLink(), workspace });
  return (code: string) => runtime.execute(code);
};

const value = <T>(r: ExecuteResult): T => {
  assert.equal(r.ok, true, JSON.stringify(r.ok ? null : r.error));
  return (r as ExecuteSuccess).value as T;
};

const close = (a: number, b: number, eps: number, what: string) =>
  assert.ok(Math.abs(a - b) < eps, `${what}: ${a} vs ${b}`);

const message = (r: ExecuteResult): string => {
  assert.equal(r.ok, false, "the program fails");
  return r.ok ? "" : r.error.message.split("\n")[0];
};

test("outline({ palette }) draws only palette colours; without it the selective outline invents new ones", async () => {
  const run = await setup();
  const out = value<{ plain: string[]; snapped: string[]; n: number }>(
    await run(`
      const P = await palette("pico8")
      const draw = async () => {
        const s = await sprite({ new: [12, 12] })
        const c = s.cel("Layer 1")
        c.rect([2, 2, 4, 6], P.c, { fill: true })
        c.rect([6, 2, 4, 6], P["8"], { fill: true })
        c.rect([4, 8, 4, 2], P.a, { fill: true })
        return [s, c]
      }
      const [a, ca] = await draw()
      ca.outline()
      const [b, cb] = await draw()
      const n = cb.outline({ palette: P })
      return {
        n,
        plain: a.colors().map((e) => e.color),
        snapped: b.colors().map((e) => e.color),
      }
    `)
  );
  assert.ok(out.n > 0);
  const pico = new Set(PICO8);
  assert.ok(
    out.plain.some((c) => !pico.has(c)),
    `the default outline adds off-palette colours: ${out.plain}`
  );
  assert.deepEqual(
    out.snapped.filter((c) => !pico.has(c)),
    [],
    "every pixel is a PICO-8 colour"
  );
  assert.ok(out.snapped.length > 3, "the outline added colours of its own");
});

test("outline palette takes an array, and refuses one with no visible colour", async () => {
  const run = await setup();
  const colors = value<string[]>(
    await run(`
      const s = await sprite({ new: [6, 6] })
      const c = s.cel("Layer 1")
      c.rect([2, 2, 2, 2], "#b13e53", { fill: true })
      c.outline(undefined, { palette: ["#1a1c2c", "#b13e53"] })
      return s.colors().map((e) => e.color)
    `)
  );
  assert.deepEqual(colors.toSorted(), ["#1a1c2c", "#b13e53"]);
  assert.match(
    message(
      await run(`
        const s = await sprite({ new: [6, 6] })
        const c = s.cel("Layer 1")
        c.rect([2, 2, 2, 2], "#b13e53", { fill: true })
        c.outline({ palette: ["#00000000"] })
      `)
    ),
    /outline: palette needs at least one visible colour/u
  );
});

test("s.colors() counts colours over frames, one frame or one layer, most first", async () => {
  const run = await setup();
  const out = value<Record<string, { color: string; count: number }[]>>(
    await run(`
      const s = await sprite({ new: [4, 2] })
      const c = s.cel("Layer 1")
      c.rect([0, 0, 3, 1], "#ff0000", { fill: true })
      c.px([[3, 0, "#0000ff"], [0, 1, "#00ff0080"]])
      s.setFrames(2)
      s.cel("Layer 1", 1).px([[3, 1, "#0000ff"]])
      s.layer("top")
      s.cel("top").px([[2, 1, "#ffffff"]])
      return {
        all: s.colors(),
        f1: s.colors({ frame: 1 }),
        top: s.colors({ layer: "top" }),
      }
    `)
  );
  assert.deepEqual(out.all, [
    { color: "#ff0000", count: 6 },
    { color: "#0000ff", count: 3 },
    { color: "#00ff0080", count: 2 },
    { color: "#ffffff", count: 1 },
  ]);
  assert.deepEqual(out.f1, [
    { color: "#ff0000", count: 3 },
    { color: "#0000ff", count: 2 },
    { color: "#00ff0080", count: 1 },
  ]);
  assert.deepEqual(out.top, [{ color: "#ffffff", count: 1 }]);
  assert.match(
    message(
      await run(
        "const s = await sprite({ new: [2, 2] }); s.colors({ frame: 3 })"
      )
    ),
    /colors: frame 3 does not exist; the sprite has 1 frame/u
  );
});

test("color global: oklch, hex, mix, shift, nearest and distance on known values", async () => {
  const run = await setup();
  const out = value<{
    white: number[];
    black: number[];
    roundTrip: string[];
    half: string;
    mix0: string;
    mix1: string;
    mixMid: number;
    mixAlpha: string;
    lighter: number;
    hueTurn: number;
    clampL: string;
    near: string;
    nearPal: string;
    dBW: number;
    dSame: number;
  }>(
    await run(`
      const P = await palette("pico8")
      return {
        white: color.oklch("#ffffff"),
        black: color.oklch("#000"),
        roundTrip: Object.values(P).map((c) => color.hex(...color.oklch(c))),
        half: color.hex(...color.oklch("#b13e53"), 0.5),
        mix0: color.mix("#000000", "#ffffff", 0),
        mix1: color.mix("#000000", "#ffffff", 1),
        mixMid: color.oklch(color.mix("#000000", "#ffffff", 0.5))[0],
        mixAlpha: color.mix("#ff000000", "#ff0000", 0.5),
        lighter: color.oklch(color.shift("#808080", { l: 0.1 }))[0] - color.oklch("#808080")[0],
        hueTurn: color.oklch(color.shift("#38b764", { h: 180 }))[2] - color.oklch("#38b764")[2],
        clampL: color.shift("#b13e53", { l: 2 }),
        near: color.nearest("#fe1010", ["#000000", "#ff0000", "#ffffff"]),
        nearPal: color.nearest("#fe1010", P),
        dBW: color.distance("#000000", "#ffffff"),
        dSame: color.distance("#b13e53", "#B13E53"),
      }
    `)
  );
  close(out.white[0], 1, 1e-3, "white L");
  close(out.white[1], 0, 1e-3, "white C");
  close(out.black[0], 0, 1e-6, "black L");
  assert.deepEqual(out.roundTrip, PICO8);
  assert.equal(out.half, "#b13e5380");
  assert.equal(out.mix0, "#000000");
  assert.equal(out.mix1, "#ffffff");
  close(out.mixMid, 0.5, 0.01, "OKLab midpoint L");
  assert.equal(out.mixAlpha, "#ff000080");
  close(out.lighter, 0.1, 0.01, "shift l");
  close(Math.abs(out.hueTurn), 180, 25, "shift h");
  assert.equal(out.clampL, "#ffffff");
  assert.equal(out.near, "#ff0000");
  assert.equal(out.nearPal, "#ff004d");
  close(out.dBW, 1, 1e-3, "black to white");
  assert.equal(out.dSame, 0);
});

test("color functions reject bad input with the function's name", async () => {
  const run = await setup();
  assert.match(message(await run('color.oklch("red")')), /Not a colour/u);
  assert.match(
    message(await run('color.hex("0.5", 0, 0)')),
    /color\.hex\(L, C, h, alpha\?\) takes numbers/u
  );
  assert.match(
    message(await run('color.mix("#000", "#fff")')),
    /color\.mix\(a, b, t\): t must be a number/u
  );
  assert.match(
    message(await run('color.shift("#000", { l: "up" })')),
    /color\.shift: l must be a number/u
  );
  assert.match(
    message(await run('color.nearest("#000", [])')),
    /color\.nearest: pass a non-empty list/u
  );
});

test("built-in palettes load by name with exact colours in order", async () => {
  const run = await setup();
  const out = value<{
    pico: Record<string, string>;
    alias: string[];
    sizes: number[];
    aapFirst: string[];
    aapLast: string[];
    gameboy: string[];
  }>(
    await run(`
      const names = ["pico8", "db16", "db32", "endesga-32", "sweetie-16", "aap-64", "gameboy"]
      const all = []
      for (const n of names) all.push(await palette(n))
      const aap = Object.values(await palette("aap-64"))
      return {
        pico: all[0],
        alias: Object.values(await palette("PICO-8")),
        sizes: all.map((p) => Object.keys(p).length),
        aapFirst: aap.slice(0, 3),
        aapLast: aap.slice(-3),
        gameboy: Object.values(await palette("gameboy")),
      }
    `)
  );
  assert.deepEqual(Object.values(out.pico), PICO8);
  assert.equal(out.pico["8"], "#ff004d", "PICO-8 keys are its colour numbers");
  assert.equal(out.pico.f, "#ffccaa");
  assert.deepEqual(out.alias, PICO8);
  assert.deepEqual(out.sizes, [16, 16, 32, 32, 16, 64, 4]);
  assert.deepEqual(out.aapFirst, ["#060608", "#141013", "#3b1725"]);
  assert.deepEqual(out.aapLast, ["#796755", "#5a4e44", "#423934"]);
  assert.deepEqual(out.gameboy, ["#0f380f", "#306230", "#8bac0f", "#9bbc0f"]);
});

test("palettes() lists saved and built-in palettes; palette(name, null) deletes a saved one only", async () => {
  const run = await setup();
  const listed = value<{ name: string; colors: string[]; builtin: boolean }[]>(
    await run(`
      await palette("hero", { k: "#1a1c2c", s: "#b13e53" })
      await palette("hero", { k: "#000000" })
      return await palettes()
    `)
  );
  assert.deepEqual(listed[0], {
    builtin: false,
    colors: ["#000000"],
    name: "hero",
  });
  assert.deepEqual(
    listed.filter((p) => p.builtin).map((p) => p.name),
    ["pico8", "db16", "db32", "endesga-32", "sweetie-16", "aap-64", "gameboy"]
  );
  assert.deepEqual(listed.find((p) => p.name === "pico8")?.colors, PICO8);

  const after = value<string[]>(
    await run(`
      await palette("hero", null)
      return (await palettes()).filter((p) => !p.builtin).map((p) => p.name)
    `)
  );
  assert.deepEqual(after, []);
  assert.match(
    message(await run('await palette("hero")')),
    /No saved palette 'hero'\. Saved: none\. Built-in: pico8, db16/u
  );
  assert.match(
    message(await run('await palette("hero", null)')),
    /No saved palette 'hero'/u
  );
  assert.match(
    message(await run('await palette("pico8", null)')),
    /'pico8' is the built-in palette 'pico8'; built-ins cannot be deleted/u
  );
  assert.match(
    message(await run('await palette("DB-32", { a: "#000" })')),
    /'DB-32' is the built-in palette 'db32'; save under another name/u
  );
});

test("a palette saved earlier under a built-in name is listed, loads as the built-in, and can be deleted", async () => {
  const run = await setup({ pico8: { a: "#123456" } });
  const out = value<{ loaded: string[]; listed: unknown[] }>(
    await run(`
      return {
        loaded: Object.values(await palette("pico8")),
        listed: (await palettes()).filter((p) => p.name === "pico8"),
      }
    `)
  );
  assert.deepEqual(out.loaded, PICO8);
  assert.deepEqual(out.listed, [
    { builtin: false, colors: ["#123456"], name: "pico8" },
    { builtin: true, colors: PICO8, name: "pico8" },
  ]);
  const left = value<boolean[]>(
    await run(`
      await palette("pico8", null)
      return (await palettes()).filter((p) => p.name === "pico8").map((p) => p.builtin)
    `)
  );
  assert.deepEqual(left, [true]);
  assert.match(
    message(await run('await palette("pico8", null)')),
    /built-ins cannot be deleted/u
  );
});

test("ramp range sets the end lightness and chroma: arc lowers chroma at both ends", async () => {
  const run = await setup();
  const out = value<{
    ends: number[];
    base: string;
    flat: number[];
    arc: number[];
    old: string[];
    same: string[];
  }>(
    await run(`
      const L = (c) => color.oklch(c)[0]
      const C = (c) => color.oklch(c)[1]
      const r = ramp("#b13e53", "abcde", { range: [0.2, 0.9] })
      const flat = Object.values(ramp("#8a6f30", "abcde", { range: [0.3, 0.8] }))
      const arc = Object.values(ramp("#8a6f30", "abcde", { range: [0.3, 0.8], chroma: "arc" }))
      return {
        ends: [L(r.a), L(r.e)],
        base: r.c,
        flat: flat.map(C),
        arc: arc.map(C),
        old: Object.values(ramp("#b13e53", "abc")),
        same: Object.values(ramp("#b13e53", "abc", { chroma: "flat" })),
      }
    `)
  );
  assert.ok(Math.abs(out.ends[0] - 0.2) < 0.01, `dark end ${out.ends[0]}`);
  assert.ok(Math.abs(out.ends[1] - 0.9) < 0.01, `light end ${out.ends[1]}`);
  assert.equal(out.base, "#b13e53");
  assert.ok(
    Math.abs(out.arc[2] - out.flat[2]) < 1e-9,
    "the base keeps its chroma"
  );
  assert.ok(
    out.arc[0] < out.flat[0] - 0.01,
    `dark end: ${out.arc} vs ${out.flat}`
  );
  assert.ok(
    out.arc[4] < out.flat[4] - 0.01,
    `light end: ${out.arc} vs ${out.flat}`
  );
  assert.ok(
    out.arc[0] < out.arc[2] && out.arc[4] < out.arc[2],
    "chroma peaks at the base"
  );
  assert.deepEqual(out.same, out.old, "chroma: flat is the default");

  assert.match(
    message(await run('ramp("#b13e53", "abc", { range: [0.6, 0.9] })')),
    /ramp: range \[0\.6,0\.9\] must contain the base's L 0\.5\d\d/u
  );
  assert.match(
    message(await run('ramp("#b13e53", "abc", { range: [0.9, 0.2] })')),
    /ramp: range is \[dark, light\]/u
  );
  assert.match(
    message(await run('ramp("#b13e53", "abc", { chroma: "peak" })')),
    /ramp: chroma must be "arc" or "flat"/u
  );
});
