// Built-in palettes for palette(name). Each colour list is copied from its Lospec page's JSON
// (`<source>.json`), never typed by hand. None of these pages states a licence; `basis` names a free, open tool
// that already ships exactly the same colours, which is why the list is safe to ship here.
import type { Palette } from "./color.ts";

export interface BuiltinPalette {
  /** Who made the palette. */
  author: string;
  /** Why the colour list is free to ship. */
  basis: string;
  /** "#rrggbb", in the source's order. */
  colors: readonly string[];
  /** The name palette(name) takes. */
  name: string;
  /** Lospec page; its last path part also works as a name. */
  source: string;
}

export const BUILTIN_PALETTES: readonly BuiltinPalette[] = [
  {
    author: "Lexaloffle Games (Joseph White)",
    basis:
      "PICO-8's fixed 16-colour palette; bundled with Aseprite (pico8-palette extension).",
    colors: [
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
    ],
    name: "pico8",
    source: "https://lospec.com/palette-list/pico-8",
  },
  {
    author: 'Richard "DawnBringer" Fhager',
    basis: "Bundled with Aseprite (dawnbringer-palettes extension).",
    colors: [
      "#140c1c",
      "#442434",
      "#30346d",
      "#4e4a4e",
      "#854c30",
      "#346524",
      "#d04648",
      "#757161",
      "#597dce",
      "#d27d2c",
      "#8595a1",
      "#6daa2c",
      "#d2aa99",
      "#6dc2ca",
      "#dad45e",
      "#deeed6",
    ],
    name: "db16",
    source: "https://lospec.com/palette-list/dawnbringer-16",
  },
  {
    author: 'Richard "DawnBringer" Fhager',
    basis: "Bundled with Aseprite (dawnbringer-palettes extension).",
    colors: [
      "#000000",
      "#222034",
      "#45283c",
      "#663931",
      "#8f563b",
      "#df7126",
      "#d9a066",
      "#eec39a",
      "#fbf236",
      "#99e550",
      "#6abe30",
      "#37946e",
      "#4b692f",
      "#524b24",
      "#323c39",
      "#3f3f74",
      "#306082",
      "#5b6ee1",
      "#639bff",
      "#5fcde4",
      "#cbdbfc",
      "#ffffff",
      "#9badb7",
      "#847e87",
      "#696a6a",
      "#595652",
      "#76428a",
      "#ac3232",
      "#d95763",
      "#d77bba",
      "#8f974a",
      "#8a6f30",
    ],
    name: "db32",
    source: "https://lospec.com/palette-list/dawnbringer-32",
  },
  {
    author: "ENDESGA",
    basis:
      "ShareX (GPL-3.0) ships the same list (ShareX.PixelEditor/Core/Palettes.cs); Aseprite's EDG32 is an older variant.",
    colors: [
      "#be4a2f",
      "#d77643",
      "#ead4aa",
      "#e4a672",
      "#b86f50",
      "#733e39",
      "#3e2731",
      "#a22633",
      "#e43b44",
      "#f77622",
      "#feae34",
      "#fee761",
      "#63c74d",
      "#3e8948",
      "#265c42",
      "#193c3e",
      "#124e89",
      "#0099db",
      "#2ce8f5",
      "#ffffff",
      "#c0cbdc",
      "#8b9bb4",
      "#5a6988",
      "#3a4466",
      "#262b44",
      "#181425",
      "#ff0044",
      "#68386c",
      "#b55088",
      "#f6757a",
      "#e8b796",
      "#c28569",
    ],
    name: "endesga-32",
    source: "https://lospec.com/palette-list/endesga-32",
  },
  {
    author: "GrafxKid (Jay Em)",
    basis:
      "TIC-80's default palette (MIT, src/cart.c; its README credits GrafxKid); ShareX ships it too.",
    colors: [
      "#1a1c2c",
      "#5d275d",
      "#b13e53",
      "#ef7d57",
      "#ffcd75",
      "#a7f070",
      "#38b764",
      "#257179",
      "#29366f",
      "#3b5dc9",
      "#41a6f6",
      "#73eff7",
      "#f4f4f4",
      "#94b0c2",
      "#566c86",
      "#333c57",
    ],
    name: "sweetie-16",
    source: "https://lospec.com/palette-list/sweetie-16",
  },
  {
    author: "Adigun A. Polack",
    basis: "Bundled with Aseprite (adigunpolack-palettes extension).",
    colors: [
      "#060608",
      "#141013",
      "#3b1725",
      "#73172d",
      "#b4202a",
      "#df3e23",
      "#fa6a0a",
      "#f9a31b",
      "#ffd541",
      "#fffc40",
      "#d6f264",
      "#9cdb43",
      "#59c135",
      "#14a02e",
      "#1a7a3e",
      "#24523b",
      "#122020",
      "#143464",
      "#285cc4",
      "#249fde",
      "#20d6c7",
      "#a6fcdb",
      "#ffffff",
      "#fef3c0",
      "#fad6b8",
      "#f5a097",
      "#e86a73",
      "#bc4a9b",
      "#793a80",
      "#403353",
      "#242234",
      "#221c1a",
      "#322b28",
      "#71413b",
      "#bb7547",
      "#dba463",
      "#f4d29c",
      "#dae0ea",
      "#b3b9d1",
      "#8b93af",
      "#6d758d",
      "#4a5462",
      "#333941",
      "#422433",
      "#5b3138",
      "#8e5252",
      "#ba756a",
      "#e9b5a3",
      "#e3e6ff",
      "#b9bffb",
      "#849be4",
      "#588dbe",
      "#477d85",
      "#23674e",
      "#328464",
      "#5daf8d",
      "#92dcba",
      "#cdf7e2",
      "#e4d2aa",
      "#c7b08b",
      "#a08662",
      "#796755",
      "#5a4e44",
      "#423934",
    ],
    name: "aap-64",
    source: "https://lospec.com/palette-list/aap-64",
  },
  {
    author: "Nintendo (DMG-01 screen shades)",
    basis:
      "The original Game Boy's four greens, dark to light; bundled with Aseprite (hardware-palettes, Game Boy) light to dark.",
    colors: ["#0f380f", "#306230", "#8bac0f", "#9bbc0f"],
    name: "gameboy",
    source: "https://lospec.com/palette-list/original-gameboy",
  },
];

/** Keys of a built-in palette, in colour order: "0"-"9", "a"-"z", "A"-"Z", "+", "/". */
export const BUILTIN_KEYS =
  "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/";

/** "PICO-8", "pico_8" and "pico8" are the same name: case, "-", "_" and spaces do not count. */
const fold = (name: string): string =>
  name.toLowerCase().replaceAll(/[-_ ]/gu, "");

const slugOf = (p: BuiltinPalette): string =>
  p.source.slice(p.source.lastIndexOf("/") + 1);

/** The built-in palette with this name or Lospec slug, if any. */
export const findBuiltin = (name: unknown): BuiltinPalette | undefined => {
  if (typeof name !== "string") {
    return undefined;
  }
  const key = fold(name);
  return BUILTIN_PALETTES.find(
    (p) => fold(p.name) === key || fold(slugOf(p)) === key
  );
};

/** A built-in palette as palette(name) returns it: one key per colour, in order. */
export const keyedPalette = (p: BuiltinPalette): Palette =>
  Object.fromEntries(p.colors.map((c, i) => [BUILTIN_KEYS[i], c]));
