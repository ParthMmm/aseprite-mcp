// What someone else does in Aseprite while a program runs is never removed or changed without the program being
// told, and edits that do not touch it still go in.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createSpriteStore } from "../src/session.ts";
import type { SpriteDraft } from "../src/session.ts";
import { toRgba } from "../src/wire.ts";
import { createFakeLink, pixel } from "./fake-link.ts";
import type { FakeLink } from "./fake-link.ts";

const R = [255, 0, 0, 255];
const G = [0, 255, 0, 255];
const B = [0, 0, 255, 255];
const K = [0, 0, 0, 255];
const NONE = [0, 0, 0, 0];
const INDEXED = ["#00000000", "#ff0000ff", "#00ff00ff"];

type State = ReturnType<FakeLink["sprite"]>["state"];

/** A 4x1 canvas of these pixels; the rest is transparent. */
const row = (...px: number[][]): Uint8Array => {
  const bytes = new Uint8Array(16);
  bytes.set(px.flat());
  return bytes;
};

const addLayer = (s: State, path: string, bytes?: Uint8Array): void => {
  const at = s.layers.findIndex((l) => path.startsWith(`${l.path}/`));
  const l = {
    blend: "normal",
    group: false,
    opacity: 255,
    path,
    visible: true,
  };
  s.layers.splice(at === -1 ? s.layers.length : at, 0, l);
  if (bytes) {
    s.cels.set(`${path}@0`, bytes);
  }
};

const addFrame = (s: State, bytes?: Uint8Array): void => {
  s.frames.push({ duration: 100 });
  if (bytes) {
    s.cels.set(`Layer 1@${s.frames.length - 1}`, bytes);
  }
};

const addTag = (s: State, name: string, frame: number): void => {
  s.tags.push({ direction: "forward", from: frame, name, to: frame });
};

const rename = (s: State, to: string): void => {
  const [l] = s.layers;
  for (const [k, v] of s.cels.entries().toArray()) {
    if (k.startsWith(`${l.path}@`)) {
      s.cels.delete(k);
      s.cels.set(k.replace(l.path, to), v);
    }
  }
  l.path = to;
};

const at = (s: State, x: number, key = "Layer 1@0") => {
  const raw = s.cels.get(key);
  return raw
    ? pixel(
        toRgba(raw, s.colorMode, s.palette, s.transparentIndex),
        s.width,
        x,
        0
      )
    : null;
};

interface Case {
  name: string;
  /** What the program did before; the artist then acts during this and not during the edit. */
  first?: (d: SpriteDraft) => unknown;
  /** The program's edits; a promise for setPalette and setColorMode. */
  edit: (d: SpriteDraft) => unknown;
  /** What the artist does meanwhile. */
  artist: (s: State, paint: Paint) => unknown;
  /** The error; or what holds once the edit is in. */
  end: RegExp | ((s: State) => void);
  /** An indexed sprite has transparent, red and green; default RGB. */
  mode?: "gray" | "indexed";
  /** Before the program reads the sprite; "Layer 1" holds a red pixel at x = 0. */
  before?: (s: State) => unknown;
  /** Older extensions cannot tell. */
  only?: string;
}
type Paint = (frame: number, x: number, color: number[]) => void;
type Edit = Case["edit"];
type Artist = Case["artist"];
type More = Pick<Case, "before" | "first" | "mode" | "only">;

const CASES: Case[] = [];
const add = (
  name: string,
  edit: Edit,
  artist: Artist,
  end: Case["end"],
  more: More = {}
) => CASES.push({ artist, edit, end, name, ...more });

const ix = { mode: "indexed" } as const;
const newest = { only: "0.7.0" };
const shows =
  (...px: number[][]) =>
  (s: State): void =>
    assert.deepEqual(
      px.map((_, x) => at(s, x)),
      px
    );
const isGray = (s: State): void => assert.equal(s.colorMode, "gray");

const crop: Edit = (d) => d.resize(2, 1, { x: 0, y: 0 });
const grow: Edit = (d) => d.resize(8, 1, { x: 0, y: 0 });
const gray: Edit = (d) => d.setColorMode("gray");
/** Turns green, entry 2, black. */
const black: Edit = (d) =>
  d.setPalette({ colors: ["#00000000", "#ff0000ff", "#000000ff"] });
const blueAt3: Artist = (_s, paint) => paint(0, 3, B);
const renamed: Artist = (s) => rename(s, "ink");
const newTile = (s: State) => s.layers[1].tileset?.tiles.push(Uint8Array.of(2));
const sketch =
  (...px: number[][]): Artist =>
  (s) =>
    addLayer(s, "sketch", row(...px));
/** Moves the cel so that it holds red at x = 2 and, past the canvas edge, blue at x = 5. */
const overEdge: Artist = (s) => {
  const bytes = row(R, NONE, NONE, B);
  s.over = new Map([["Layer 1@0", { bytes, rect: [2, 0, 4, 1] }]]);
  s.cels.set("Layer 1@0", row(NONE, NONE, R));
};
const withFrame = (s: State) => addFrame(s);
const withTilemap = (s: State): void => {
  addLayer(s, "map");
  Object.assign(s.layers[1], {
    tilemap: true,
    tilemaps: new Map(),
    tileset: { grid: [1, 1], tiles: [new Uint8Array(1)] },
  });
};
const placeTile = (s: State, tile: number, x: number): void => {
  const bytes = Uint8Array.of(tile, 0, 0, 0);
  s.layers[1].tilemaps?.set(0, { bytes, cols: 1, rows: 1, x, y: 0 });
};

// Indexed sprites and a new colour
add(
  "crop, a stroke in a new colour outside it",
  crop,
  blueAt3,
  /1 new pixel on 'Layer 1' frame 0/u,
  ix
);
add(
  "remove a layer, a stroke in a new colour on it",
  (d) => {
    d.layer("top");
    d.layer("Layer 1", { remove: true });
  },
  blueAt3,
  /1 new pixel on 'Layer 1' frame 0/u,
  ix
);
add(
  "remove a frame, a stroke in a new colour on it",
  (d) => d.frame(1, { remove: true }),
  (_s, paint) => paint(1, 3, B),
  /1 new pixel on 'Layer 1' frame 1/u,
  { before: withFrame, ...ix }
);
add(
  "draw a new colour, a stroke in another new colour",
  (d) => d.writable("Layer 1", 0).set(K, 4),
  blueAt3,
  (s) => {
    assert.deepEqual(s.palette, [...INDEXED, "#0000ffff", "#000000ff"]);
    shows(R, K, NONE, B)(s);
  },
  ix
);
add(
  "draw red, the red swatch is blue now",
  (d) => d.writable("Layer 1", 0).set(R, 4),
  (s) => s.palette.splice(1, 1, "#0000ffff"),
  shows(B, R),
  ix
);

// Layers and frames that are new
add(
  "crop, a stroke on a new layer",
  crop,
  sketch(NONE, NONE, NONE, B),
  /1 new pixel on 'sketch' frame 0/u
);
add(
  "crop and draw, a stroke inside the crop",
  (d) => {
    crop(d);
    d.writable("Layer 1", 0).set(B, 0);
  },
  (_s, paint) => paint(0, 1, G),
  (s) => {
    assert.equal(s.width, 2);
    shows(B, G)(s);
  }
);
add(
  "setPalette, a new layer in a colour it changes",
  black,
  (s) => addLayer(s, "sketch", Uint8Array.of(2, 2, 0, 0)),
  /colours of 2 new pixels on 'sketch' frame 0/u,
  ix
);
add(
  "setColorMode gray, a coloured new layer",
  gray,
  sketch(B),
  /colours of 1 new pixel on 'sketch' frame 0/u
);
add(
  "setColorMode indexed, a colour that is not in the palette",
  (d) => d.setColorMode("indexed"),
  sketch(B),
  /colours of 1 new pixel on 'sketch' frame 0/u
);

// The transparent index
add(
  "draw green and clear, green is the transparent index now",
  (d) => {
    d.writable("Layer 1", 0).fill(0, 0, 4);
    d.writable("Layer 1", 0).set(G, 4);
  },
  (s) => {
    s.transparentIndex = 2;
  },
  shows(NONE, G),
  ix
);
add(
  "setPalette, another transparent index and a stroke",
  black,
  (s) => {
    s.transparentIndex = 1;
    s.cels.set("Layer 1@0", Uint8Array.of(2, 2, 2, 2));
  },
  /colours of 4 new pixels on 'Layer 1' frame 0/u,
  ix
);

// Tiles
add(
  "setPalette, a new tile in a colour it changes",
  black,
  newTile,
  /colours of tile 1 of 'map'/u,
  { before: withTilemap, ...ix }
);
add(
  "setColorMode gray, a new coloured tile",
  gray,
  newTile,
  /colours of tile 1 of 'map'/u,
  { before: withTilemap, ...ix }
);
const withTile = {
  before: (s: State): void => {
    withTilemap(s);
    newTile(s);
  },
  ...ix,
};
add(
  "setPalette, a tile placed in a colour it changes",
  black,
  (s) => placeTile(s, 1, 3),
  /colours of 1 new pixel on 'map' frame 0/u,
  withTile
);
add(
  "place a tile, another one on the same cel",
  (d) => d.placeTiles("map", 0, { a: 1 }, ["a"]),
  (s) => placeTile(s, 1, 3),
  /tiles on 'map' frame 0/u,
  { ...withTile, ...newest }
);
add(
  "repaint a tile, a stroke on it",
  (d) => d.tileset("map").writeTile(1).set(R),
  (s) => s.layers[1].tileset?.tiles[1].fill(0),
  /tile 1 of 'map'/u,
  { ...withTile, ...newest }
);

// Removals that hold something new
add(
  "setFrames(1), a new empty frame",
  (d) => d.setFrames(1),
  withFrame,
  /frame 2/u,
  { before: withFrame }
);
add(
  "remove a group, a new layer in it",
  (d) => d.layer("g", { recursive: true, remove: true }),
  (s) => addLayer(s, "g/sketch", row(B)),
  /layer 'g\/sketch'/u,
  {
    before: (s) => {
      addLayer(s, "g");
      s.layers[1].group = true;
      addLayer(s, "g/a");
    },
  }
);
add(
  "remove a frame, a new tag on it alone",
  (d) => d.frame(1, { remove: true }),
  (s) => addTag(s, "hit", 1),
  /tag 'hit'/u,
  { before: withFrame }
);
add(
  "remove frame 1, which is another frame now",
  (d) => d.frame(1, { remove: true }),
  (s) => {
    s.frames.unshift({ duration: 100 });
    s.cels = new Map([
      ["Layer 1@1", row(R)],
      ["Layer 1@2", row(R, G)],
    ]);
  },
  /frame 1/u,
  { before: (s) => addFrame(s, row(R, G)) }
);
add(
  "set a duration, a new frame",
  (d) => d.frame(0, { duration: 50 }),
  (s) => s.frames.push({ duration: 70 }),
  (s) =>
    assert.deepEqual(
      s.frames.map((f) => f.duration),
      [50, 100, 70]
    ),
  { before: withFrame }
);

// Pixels past the canvas edge
add(
  "crop, a cel that hangs over the edge now",
  (d) => d.resize(3, 1, { x: 0, y: 0 }),
  overEdge,
  /2 new pixels on 'Layer 1' frame 0/u,
  newest
);
add(
  "draw on a cel that hangs over the edge now",
  (d) => d.writable("Layer 1", 0).set(G, 4),
  overEdge,
  /2 new pixels on 'Layer 1' frame 0/u,
  newest
);
add(
  "grow, a cel that hangs over the edge now",
  grow,
  overEdge,
  shows(NONE, NONE, R, NONE, NONE, B),
  newest
);

// Renamed layers
add("crop, a renamed layer", crop, renamed, (s) => assert.equal(s.width, 2), {
  before: (s) => s.cels.set("Layer 1@0", row(R, R, R, R)),
});
add(
  "setPalette, a renamed layer",
  (d) => d.setPalette({ colors: ["#00000000", "#0000ffff"] }),
  renamed,
  (s) => assert.equal(s.palette[1], "#0000ffff"),
  ix
);
add(
  "draw on a renamed layer",
  (d) => d.writable("Layer 1", 0).set(G, 4),
  renamed,
  /layer 'Layer 1' (?:was removed or renamed|does not exist)/u
);

// Changes that lose nothing
add(
  "setColorMode rgb, a stroke in a new colour",
  (d) => d.setColorMode("rgb"),
  blueAt3,
  shows(R, NONE, NONE, B),
  ix
);
add(
  "setColorMode gray, a new swatch no pixel uses",
  gray,
  (s) => s.palette.push("#123456ff"),
  isGray
);
add(
  "setColorMode gray, another colour under alpha 0",
  gray,
  (s) => s.cels.set("Layer 1@0", row(R, [9, 9, 9, 0])),
  isGray
);
add(
  "add a layer and a tag, another new layer and tag",
  (d) => {
    d.layer("mine");
    d.tag("run", 0, 0);
  },
  (s) => {
    addLayer(s, "sketch", row(B));
    addTag(s, "walk", 0);
  },
  (s) => {
    assert.deepEqual(
      s.layers.map((l) => l.path),
      ["Layer 1", "sketch", "mine"]
    );
    assert.deepEqual(
      s.tags.map((t) => t.name),
      ["walk", "run"]
    );
  }
);

// What an edit would overwrite
add(
  "setPalette from a list that is out of date",
  (d) => d.setPalette({ colors: [...INDEXED, "#0000ffff"] }),
  (s) => s.palette.splice(2, 1, "#ffff00ff"),
  /palette entry 2 is #ffff00ff now, it was #00ff00ff/u,
  ix
);
add(
  "setPalette from the art, a new swatch",
  (d) => d.setPalette({ from: "art" }),
  (s) => s.palette.push("#123456ff"),
  /palette entry 0 is #123456ff now/u
);
add(
  "crop, another canvas size",
  crop,
  (s) => {
    s.width = 5;
    s.cels.set("Layer 1@0", new Uint8Array(20).fill(255));
  },
  /the sprite is 5x1 rgb now/u
);
add(
  "setColorMode, another colour mode",
  (d) => d.setColorMode("indexed"),
  (s) => {
    s.colorMode = "gray";
    s.cels.set("Layer 1@0", new Uint8Array(8).fill(255));
  },
  /the sprite is 4x1 gray now/u
);
add(
  "set an opacity the artist set",
  (d) => d.layer("Layer 1", { opacity: 50 }),
  (s) => {
    s.layers[0].opacity = 99;
  },
  /the opacity of layer 'Layer 1'/u,
  newest
);
add(
  "move a layer the artist moved",
  (d) => d.layer("c", { below: "Layer 1" }),
  (s) => s.layers.splice(1, 0, ...s.layers.splice(2, 1)),
  /the place of layer 'c'/u,
  {
    before: (s) => {
      addLayer(s, "b");
      addLayer(s, "c");
    },
    ...newest,
  }
);
add(
  "set a cel's opacity the artist set",
  (d) => d.celProps("Layer 1", 0, { opacity: 9 }),
  (s) => {
    s.props = new Map([["Layer 1@0", { opacity: 99 }]]);
  },
  /the opacity of the cel 'Layer 1' frame 0/u,
  newest
);
add(
  "set a tag the artist moved",
  (d) => d.tag("walk", 0, 0, { direction: "reverse" }),
  (s) => {
    s.tags[0].to = 1;
  },
  /tag 'walk'/u,
  {
    before: (s) => {
      addFrame(s);
      addTag(s, "walk", 0);
    },
    ...newest,
  }
);
add(
  "remove a slice the artist moved",
  (d) => d.slice("hit", { remove: true }),
  (s) => {
    s.slices[0].bounds = [1, 0, 1, 1];
  },
  /slice 'hit'/u,
  {
    before: (s) => s.slices.push({ bounds: [0, 0, 1, 1], name: "hit" }),
    ...newest,
  }
);

// Several steps in one program: the artist acts during the first
const select: Artist = (s) => {
  s.selection = [0, 0, 1, 1];
};
const draw =
  (x: number, color: number[]): Edit =>
  (d) =>
    d.writable("Layer 1", 0).set(color, x * 4);
const drawn =
  (x: number, color: number[]) =>
  async (d: SpriteDraft): Promise<void> => {
    draw(x, color)(d);
    await d.commit("first");
  };
const undone =
  (edit: Edit) =>
  async (d: SpriteDraft): Promise<void> => {
    edit(d);
    await d.commit("first");
    await d.undo();
  };
const repalette: Edit = (d) => d.setPalette({ colors: [...INDEXED] });

add("draw, undo and draw again, a selection", draw(1, K), select, shows(R, K), {
  first: undone(draw(1, K)),
});
add(
  "undo a resize and crop old art, a selection",
  crop,
  select,
  (s) => assert.equal(s.width, 2),
  {
    before: (s) => s.cels.set("Layer 1@0", row(R, R, R, R)),
    first: undone(grow),
  }
);
const ink = { first: drawn(3, R), mode: "gray" } as const;
add(
  "crop the program's own red, which gray shows as gray, a selection",
  crop,
  select,
  (s) => assert.equal(s.width, 2),
  ink
);
add(
  "repaint the program's own red in gray, a selection",
  draw(3, K),
  select,
  (s) => assert.deepEqual(at(s, 3), K),
  ink
);
add(
  "setColorMode and then setPalette, a swatch",
  (d) => d.setPalette({ colors: [...INDEXED.slice(0, 2), "#00ff00ff"] }),
  (s) => s.palette.splice(2, 1, "#123456ff"),
  /^setPalette stopped: .*the palette/u,
  { first: (d) => d.setColorMode("rgb"), ...ix }
);
add(
  "set an opacity after setPalette, another opacity",
  (d) => d.layer("Layer 1", { opacity: 50 }),
  (s) => {
    s.layers[0].opacity = 99;
  },
  /layer 'Layer 1'/u,
  { first: repalette }
);
add(
  "setFrames(1) after setPalette, a new empty frame",
  (d) => d.setFrames(1),
  withFrame,
  /frame 2/u,
  { before: withFrame, first: repalette }
);
add(
  "set a tag after a commit, the tag moved",
  (d) => d.tag("walk", 1, 1),
  (s) => {
    s.tags[0].to = 1;
  },
  /tag 'walk'/u,
  {
    before: (s) => {
      addFrame(s);
      addTag(s, "walk", 0);
    },
    first: drawn(1, K),
  }
);
add(
  "remove a slice after undo, the slice moved",
  (d) => d.slice("hit", { remove: true }),
  (s) => {
    s.slices[0].bounds = [1, 0, 1, 1];
  },
  /slice 'hit'/u,
  {
    before: (s) => s.slices.push({ bounds: [0, 0, 1, 1], name: "hit" }),
    first: undone(draw(1, K)),
  }
);
add(
  "repaint a tile after setPalette, a stroke on it",
  (d) => d.tileset("map").writeTile(1).set(G),
  (s) => s.layers[1].tileset?.tiles[1].fill(0),
  /tile 1 of 'map'/u,
  { ...withTile, first: repalette }
);
add(
  "place a tile after setPalette, another one on that cel",
  (d) => d.placeTiles("map", 0, { a: 1 }, ["a"]),
  (s) => placeTile(s, 1, 3),
  /'map' frame 0/u,
  { ...withTile, first: repalette }
);
add("crop after a commit, a stroke", crop, blueAt3, /'Layer 1' frame 0/u, {
  first: drawn(1, K),
});
add(
  "draw after a commit, a stroke on another layer at the same place",
  (d) => d.writable("b", 0).set(G, 12),
  (s) => s.cels.set("b@0", row(NONE, NONE, NONE, B)),
  (s) => assert.deepEqual(at(s, 3, "b@0"), B),
  { before: (s) => addLayer(s, "b"), first: drawn(1, K) }
);

// Cel properties and links
const opacity: Edit = (d) => d.celProps("Layer 1", 0, { opacity: 9 });
add("set a cel's opacity, the layer renamed", opacity, renamed, /'Layer 1'/u);
add(
  "set a cel's opacity, the cel cleared",
  opacity,
  (s) => s.cels.delete("Layer 1@0"),
  /'Layer 1'.*has no pixels/u
);
add(
  "clear a cel, its user data set",
  (d) => d.writable("Layer 1", 0).fill(0),
  (s) => {
    s.props = new Map([["Layer 1@0", { data: "note" }]]);
  },
  /the data of the cel 'Layer 1' frame 0/u
);
add(
  "remove a frame, a second tag of a name on it",
  (d) => d.frame(1, { remove: true }),
  (s) => addTag(s, "walk", 1),
  /tag 'walk'/u,
  {
    before: (s) => {
      addFrame(s);
      addTag(s, "walk", 0);
    },
  }
);
add(
  "setFrames(4), a new frame",
  (d) => d.setFrames(4),
  withFrame,
  (s) => assert.equal(s.frames.length, 4),
  { before: withFrame }
);
add(
  "remove the first of two linked frames, a stroke on both",
  (d) => d.frame(0, { remove: true }),
  (s) => {
    s.cels.set("Layer 1@0", row(R, B));
    s.cels.set("Layer 1@1", row(R, B));
  },
  shows(R, B),
  {
    before: (s) => {
      addFrame(s, row(R));
      s.links = new Map([
        ["Layer 1@0", 0],
        ["Layer 1@1", 0],
      ]);
    },
  }
);

// What the artist erased
const moveFirst: Edit = (d) => d.frame(0, { moveTo: 1 });
const twoFrames = (s: State): void => {
  s.cels.set("Layer 1@0", row(R, G));
  addFrame(s, row(R, G));
};
const erase =
  (frame: number): Artist =>
  (s) =>
    s.cels.set(`Layer 1@${frame}`, row(R));
add(
  "move a frame, a pixel erased in it",
  moveFirst,
  erase(0),
  /1 pixel erased on 'Layer 1' frame 0/u,
  { before: twoFrames }
);
add(
  "move a frame and grow, its cel deleted",
  (d) => {
    moveFirst(d);
    d.resize(8, 1, { x: 4, y: 0 });
  },
  (s) => s.cels.delete("Layer 1@0"),
  /2 pixels erased on 'Layer 1' frame 0/u,
  { before: twoFrames }
);
add(
  "move a frame, its tiles deleted",
  moveFirst,
  (s) => s.layers[1].tilemaps?.clear(),
  /1 pixel erased on 'map' frame 0/u,
  {
    before: (s) => {
      withTile.before(s);
      placeTile(s, 1, 3);
      addFrame(s);
    },
    ...ix,
  }
);
add(
  "remove a frame and place tiles on another, its tiles deleted",
  (d) => {
    d.frame(1, { remove: true });
    d.placeTiles("map", 0, { a: 1 }, ["a.a."]);
  },
  (s) => s.layers[1].tilemaps?.delete(1),
  (s) => assert.equal(s.layers[1].tilemaps?.get(0)?.bytes[8], 1),
  {
    before: (s) => {
      withTile.before(s);
      placeTile(s, 1, 0);
      addFrame(s);
      const [[, tiles]] = s.layers[1].tilemaps ?? [];
      s.layers[1].tilemaps?.set(1, { ...tiles });
    },
    ...ix,
  }
);
add(
  "move a frame, a pixel erased in another one",
  moveFirst,
  erase(1),
  (s) => {
    shows(R, NONE)(s);
    assert.deepEqual(at(s, 1, "Layer 1@1"), G);
  },
  { before: twoFrames }
);
add(
  "remove a frame and draw on another, a pixel erased in the first",
  (d) => {
    d.frame(1, { remove: true });
    draw(2, B)(d);
  },
  erase(1),
  shows(R, G, B),
  { before: twoFrames }
);
add(
  "add a copy of the last frame, a pixel erased in it",
  (d) => d.setFrames(3),
  erase(1),
  (s) => assert.deepEqual(at(s, 1, "Layer 1@1"), NONE),
  { before: twoFrames }
);
add(
  "set a tag, the tag removed",
  (d) => d.tag("walk", 0, 0, { direction: "reverse" }),
  (s) => s.tags.pop(),
  /tag 'walk' is gone/u,
  { before: (s) => addTag(s, "walk", 0) }
);

// A cel past the edge, which a commit that grows the canvas meets as a conflict
add(
  "draw on a cel that hangs over the edge and grow, a selection",
  (d) => {
    draw(1, G)(d);
    grow(d);
  },
  select,
  shows(NONE, G, R, NONE, NONE, B),
  { before: (s) => overEdge(s, () => {}) }
);

const open = async (extension = "0.7.0") => {
  const link = createFakeLink({ extension });
  const store = createSpriteStore({ draftBytes: 1e8, link });
  const session = store.openSession();
  const d = await session.open({ new: [4, 1] });
  d.writable("Layer 1", 0).set(R, 0);
  await d.commit("seed");
  const now = (): State => link.sprite(d.id).state;
  return { d, link, now, session, store };
};

const landed = (info: { lost: number; merged: number }): void =>
  assert.deepEqual([info.lost, info.merged], [0, 0]);

/** Runs something once, just before Aseprite gets this request. */
const during = (link: FakeLink, name: string, fn: () => void): void => {
  link.beforeRequest = (cmd) => {
    if (cmd === name) {
      link.beforeRequest = null;
      fn();
    }
  };
};

const run = async (c: Case, extension: string): Promise<void> => {
  const link = createFakeLink({ extension });
  const session = createSpriteStore({ draftBytes: 1e8, link }).openSession();
  const { id } = await session.open({
    colorMode: c.mode ?? "rgb",
    new: [4, 1],
  });
  const now = (): State => link.sprite(id).state;
  if (c.mode === "indexed") {
    now().palette = [...INDEXED];
  }
  const red = {
    gray: Uint8Array.of(54, 255, 0, 0, 0, 0, 0, 0),
    indexed: Uint8Array.of(1, 0, 0, 0),
    rgb: row(R),
  };
  now().cels.set("Layer 1@0", red[c.mode ?? "rgb"]);
  c.before?.(now());
  const d = await session.open({ id });

  const artist = (): void => {
    c.artist(now(), (frame, x, color) =>
      link.artist(id, "Layer 1", frame, (bytes) => bytes.set(color, x * 4))
    );
  };
  // With a change number the artist may be as late as the request itself; without one, as late as the last look.
  let done = false;
  let left = "";
  const late =
    extension === "0.7.0"
      ? ["commit", "palette", "color_mode"]
      : ["snapshot", "commit"];
  link.beforeRequest = (cmd) => {
    if (!done && late.includes(cmd)) {
      done = true;
      artist();
      left = JSON.stringify([...now().cels, now()]);
    }
  };
  if (c.first) {
    await c.first(d);
    assert.ok(done);
    left = JSON.stringify([...now().cels, now()]);
  }
  const go = async (): Promise<void> => {
    await c.edit(d);
    await d.commit("edit");
  };
  const { end } = c;
  if (!(end instanceof RegExp)) {
    await go();
    assert.ok(done);
    end(now());
    return;
  }
  await assert.rejects(go, (error: Error) => {
    assert.match(error.message, end);
    assert.match(error.message, /Call sprite\(\) again/u);
    return true;
  });
  assert.equal(JSON.stringify([...now().cels, now()]), left, "nothing changed");
  // The same program goes on: sprite() shows the sprite as it is now.
  const again = await session.open({ id });
  assert.deepEqual(
    [again.width, again.colorMode, again.palette(), again.layers()],
    [
      now().width,
      now().colorMode,
      now().palette,
      now().layers.map((l) => l.path),
    ]
  );
  assert.deepEqual(session.discarded(), []);
  again.layer("next");
  await again.commit("next");
  assert.ok(now().layers.some((l) => l.path === "next"));
};

for (const c of CASES) {
  for (const extension of c.only ? [c.only] : ["0.7.0", "0.6.0"]) {
    test(`${c.name}: ${c.end instanceof RegExp ? "stops" : "goes in"} (extension ${extension})`, () =>
      run(c, extension));
  }
}

test("crop with two layers of one name, a stroke on the lower one", async () => {
  const { d, link, now, session } = await open();
  const lower = row(G);
  const { request } = link;
  link.request = async (cmd, args, blobs) => {
    const reply = await request(cmd, args, blobs);
    if (cmd === "snapshot") {
      // The fake keys cels by layer name, so the lower layer is added to the reply.
      const r = reply.result as { cels: object[]; layers: object[] };
      r.layers.unshift({ ...r.layers[0] });
      r.cels.unshift({
        blob: reply.blobs.push(Uint8Array.from(lower)) - 1,
        frame: 0,
        layer: "Layer 1",
      });
    }
    return reply as never;
  };
  await session.open({ id: d.id });
  crop(d);
  addTag(now(), "new", 0);
  lower.set(B, 12);
  await assert.rejects(d.commit("crop"), /1 new pixel on 'Layer 1' frame 0/u);
  assert.equal(now().width, 4);
});

test("a resize staged while another commit is under way goes in with the next one", async () => {
  const { d, link, now } = await open();
  d.layer("top");
  during(link, "commit", () => grow(d));
  await d.commit("layer");
  await d.commit("grow");
  assert.equal(now().width, 8);

  d.writable("Layer 1", 0).set(G, 4);
  during(link, "commit", () => crop(d));
  await d.commit("pixels");
  d.writable("Layer 1", 0).set(B, 0);
  const info = await d.commit("crop");
  assert.equal(info.merged, 0);
  assert.deepEqual([now().width, at(now(), 0), at(now(), 1)], [2, B, G]);
});

test("two programs draw new colours on one indexed sprite, and one undo takes back one of them", async () => {
  const { link, now, store, d: rgb } = await open();
  await rgb.setPalette({ colors: INDEXED.slice(0, 2) });
  await rgb.setColorMode("indexed");
  const [a, b] = await Promise.all(
    [0, 1].map(() => store.openSession().open({ id: rgb.id }))
  );
  a.writable("Layer 1", 0).set(G, 4);
  b.writable("Layer 1", 0).set(B, 8);
  await a.commit("a");
  const info = await b.commit("b");
  assert.deepEqual([info.merged, info.lost], [1, 0]);
  const colours = () => [0, 1, 2].map((x) => at(now(), x));
  assert.deepEqual(colours(), [R, G, B]);
  const steps = link.sprite(rgb.id).undo.length;
  await b.undo();
  assert.equal(link.sprite(rgb.id).undo.length, steps - 1);
  assert.deepEqual(colours(), [R, G, NONE]);
});

test("changes() still reports a stroke that a commit worked around", async () => {
  const { d, link } = await open();
  d.layer("top");
  await d.commit("top");
  d.writable("top", 0).set(G, 0);
  link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(B, 12));
  await d.commit("draw");
  const seen = await d.changes();
  assert.deepEqual(
    seen.map((c) => [c.layer, c.frame, c.rect]),
    [["Layer 1", 0, [3, 0, 1, 1]]]
  );
  assert.deepEqual(await d.changes(), []);
  // On a cel the commit wrote too, without the program's own pixel next to it.
  draw(1, G)(d);
  link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(K, 8));
  const info = await d.commit("same cel");
  assert.equal(info.merged, 1);
  const beside = await d.changes();
  assert.deepEqual(
    beside.map((c) => c.rect),
    [[2, 0, 1, 1]]
  );
  assert.deepEqual(await d.changes(), []);
});

test("changes() reports a stroke erased after another program's commit", async () => {
  const { d, link, store } = await open();
  const other = await store.openSession().open({ id: d.id });
  link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(B, 12));
  const first = await d.changes();
  assert.equal(first.length, 1);
  other.layer("other");
  other.writable("other", 0).set(G, 0);
  await other.commit("other");
  link.artist(d.id, "Layer 1", 0, (bytes) => bytes.fill(0, 12, 16));
  const erased = await d.changes();
  assert.deepEqual(
    erased.map((c) => [c.layer, c.rect]),
    [["Layer 1", [3, 0, 1, 1]]]
  );
});

test("changes() leaves out a cel that the program cleared, linked frames included", async () => {
  const { d, now } = await open();
  d.setFrames(2);
  await d.commit("frames");
  const { cels, links } = now();
  cels.set("Layer 1@1", Uint8Array.from(cels.get("Layer 1@0") ?? []));
  links.set("Layer 1@0", 0).set("Layer 1@1", 0);
  await d.changes();
  d.writable("Layer 1", 1).fill(0);
  await d.commit("clear");
  assert.equal(now().cels.size, 0);
  assert.deepEqual(await d.changes(), []);
});

test("a commit after the artist enlarged the canvas lands and is reported", async () => {
  const { d, link, now, store } = await open();
  const entry = link.sprite(d.id);
  const cels = new Map(
    [...now().cels].map(([k, bytes]) => {
      const wide = new Uint8Array(32);
      wide.set(bytes);
      return [k, wide] as const;
    })
  );
  entry.state = { ...now(), cels, width: 8 };
  const session = store.openSession();
  const e = await session.open({ id: d.id });
  e.writable("Layer 1", 0).set(G, 28);
  landed(await e.commit("right end"));
  assert.equal(session.commits.length, 1);
  assert.deepEqual(pixel(now().cels.get("Layer 1@0"), 8, 7, 0), G);
  assert.deepEqual(await e.changes(), []);
});

test("changes() knows the program's pixels in cels that the artist unlinked meanwhile", async () => {
  const { d, link, now } = await open();
  d.setFrames(2);
  await d.commit("frames");
  const { cels, links } = now();
  cels.set("Layer 1@1", Uint8Array.from(cels.get("Layer 1@0") ?? []));
  links.set("Layer 1@0", 0).set("Layer 1@1", 0);
  await d.changes();
  d.writable("Layer 1", 0).set(G, 4);
  now().links.clear();
  link.artist(d.id, "Layer 1", 1, (bytes) => bytes.set(B, 12));
  await d.commit("draw");
  const found = await d.changes();
  assert.deepEqual(
    found.map((c) => [c.frame, c.rect]),
    [[1, [3, 0, 1, 1]]]
  );
});

test("pixels that all lose to the artist's are reported, with no undo step", async () => {
  const { d, link, session } = await open();
  d.writable("Layer 1", 0).set(G, 4);
  link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(B, 4));
  const steps = link.sprite(d.id).undo.length;
  await session.commitAll();
  const info = session.commits.at(-1);
  assert.deepEqual([info?.cels, info?.lost, info?.merged], [0, 1, 1]);
  assert.equal(link.sprite(d.id).undo.length, steps);
});

test("frames linked since the program read them keep both drawings", async () => {
  const { d, now } = await open();
  d.setFrames(2);
  await d.commit("frames");
  d.writable("Layer 1", 0).set(G, 4);
  d.writable("Layer 1", 1).set(B, 8);
  now().links = new Map([
    ["Layer 1@0", 0],
    ["Layer 1@1", 0],
  ]);
  await d.commit("both");
  assert.deepEqual(
    [1, 2].map((x) => at(now(), x)),
    [G, NONE]
  );
  assert.deepEqual(
    [1, 2].map((x) => at(now(), x, "Layer 1@1")),
    [NONE, B]
  );
});

test("painting a frame after linked frames were cleared paints only that frame", async () => {
  const { d, now, session } = await open("0.6.0");
  addFrame(now(), row(R));
  now().links = new Map([
    ["Layer 1@0", 0],
    ["Layer 1@1", 0],
  ]);
  await session.open({ id: d.id });
  d.writable("Layer 1", 1).fill(0);
  await d.commit("clear");
  d.writable("Layer 1", 1).set(G, 4);
  await d.commit("paint");
  assert.deepEqual([at(now(), 1), at(now(), 1, "Layer 1@1")], [null, G]);
  d.layer("mine");
  await d.commit("mine");
  assert.deepEqual(session.notes, []);
});

test("a sprite that keeps changing ends the commit after 3 retries", async () => {
  const { d, link } = await open();
  d.layer("top");
  link.beforeRequest = (cmd) => {
    if (cmd === "commit") {
      link.artist(d.id, "Layer 1", 0, (bytes) => {
        bytes[0] -= 1;
      });
    }
  };
  await assert.rejects(
    d.commit("busy"),
    /gave up after 3 retries.*sprite\(\)/u
  );
});

test("edits staged while a commit meets a conflict go in with the next one", async () => {
  const { d, link, now, session } = await open("0.6.0");
  addLayer(now(), "b");
  await session.open({ id: d.id });
  // The daemon reads the sprite before this commit, and the conflict comes after that.
  d.layer("b", { remove: true });
  draw(1, G)(d);
  let tries = 0;
  link.beforeRequest = (cmd) => {
    tries += cmd === "commit" ? 1 : 0;
    if (cmd === "commit" && tries === 1) {
      link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(B, 12));
      d.layer("mine");
      draw(2, K)(d);
    }
  };
  await d.commit("one");
  assert.equal(tries, 2);
  await d.commit("two");
  shows(R, G, K, B)(now());
  assert.ok(now().layers.some((l) => l.path === "mine"));
});

for (const extension of ["0.7.0", "0.6.0"]) {
  test(`edits of every kind staged in flight go in (extension ${extension})`, async () => {
    const { d, link, now, session } = await open(extension);
    withTilemap(now());
    now().layers[1].tileset = { grid: [1, 1], tiles: [new Uint8Array(4)] };
    now().slices.push({ bounds: [0, 0, 1, 1], name: "hit0" });
    await session.open({ id: d.id });
    const edit = (n: number, color: number[]): void => {
      draw(1, color)(d);
      d.slice(`hit${n - 1}`, { rename: `hit${n}` });
      d.celProps("Layer 1", 0, { opacity: n });
      d.tileset("map").writeTile(1).set(color);
      d.placeTiles("map", 0, { a: 1 }, ["a".repeat(n)]);
    };
    edit(1, G);
    link.beforeRequest = (cmd) => {
      if (cmd === "commit") {
        link.beforeRequest = null;
        // Only raises the change number, so the commit tries again.
        now().selection = [0, 0, 1, 1];
        edit(2, K);
        d.layer("mine");
      }
    };
    await d.commit("one");
    await d.commit("two");
    const s = now();
    assert.deepEqual(at(s, 1), K);
    assert.equal(s.slices[0].name, "hit2");
    assert.equal(s.props?.get("Layer 1@0")?.opacity, 2);
    assert.deepEqual([...(s.layers[1].tileset?.tiles[1] ?? [])], K);
    assert.equal(s.layers[1].tilemaps?.get(0)?.bytes[4], 1);
    assert.equal(s.layers[2].path, "mine");
  });
}

test("a stroke right after undo, setPalette or setColorMode counts as new", async () => {
  const steps: Edit[] = [
    undone(grow),
    repalette,
    (d) => d.setColorMode("indexed"),
  ];
  await Promise.all(
    steps.map(async (step) => {
      const { d, link } = await open();
      await d.setPalette({ colors: [...INDEXED, "#0000ffff"] });
      link.afterRequest = (cmd) => {
        if (["history", "palette", "color_mode"].includes(cmd)) {
          link.afterRequest = null;
          link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(B, 12));
        }
      };
      await step(d);
      assert.equal(link.afterRequest, null);
      crop(d);
      await assert.rejects(d.commit("crop"), /1 new pixel on 'Layer 1'/u);
    })
  );
});

test("a commit that cannot be planned stops like any other, and sprite() recovers", async () => {
  const { d, session } = await open();
  await d.setPalette({ colors: Array.from({ length: 256 }, () => "#ff0000") });
  await d.setColorMode("indexed");
  draw(1, G)(d);
  await assert.rejects(
    d.commit("full"),
    /palette would need 257 colours.*Call sprite\(\) again/u
  );
  await session.open({ id: d.id });
  assert.deepEqual(session.discarded(), []);
});

const addStroke = (link: FakeLink, id: number, layer: string): void =>
  link.artist(id, layer, 0, (bytes) => bytes.set(R, 4));

const withBackground = async (extension: string) => {
  const it = await open(extension);
  const s = it.now();
  withTilemap(s);
  const tiles = [new Uint8Array(4), Uint8Array.from(B)];
  s.layers[1].tileset = { grid: [1, 1], tiles };
  s.layers[0].background = true;
  s.cels.set("Layer 1@0", row(R, R, R, R));
  await it.session.open({ id: it.d.id });
  return it;
};
for (const extension of ["0.7.0", "0.6.0"]) {
  test(`what a larger background layer is filled with is nobody's edit (extension ${extension})`, async () => {
    const { d, now, session } = await withBackground(extension);
    d.placeTiles("map", 0, { a: 1 }, ["a"]);
    grow(d);
    landed(await d.commit("grow"));
    assert.equal(now().layers[1].tilemaps?.get(0)?.bytes[0], 1);
    draw(6, G)(d);
    landed(await d.commit("draw"));
    // Growing and painting the new part in one commit.
    d.resize(10, 1, { x: 0, y: 0 });
    draw(9, G)(d);
    landed(await d.commit("both"));
    assert.deepEqual(
      [5, 6, 8, 9].map((x) => at(now(), x)),
      [K, G, K, G]
    );
    crop(d);
    await d.commit("crop");
    assert.deepEqual(session.notes, []);
  });

  test(`what a new frame holds on a background layer is nobody's edit (extension ${extension})`, async () => {
    const { d, now, session } = await withBackground(extension);
    d.frame(1, { insert: 1 });
    d.writable("Layer 1", 1).set(G, 0);
    landed(await d.commit("insert and draw"));
    // The new frame is a copy of the last one.
    d.setFrames(3);
    await d.commit("add");
    d.writable("Layer 1", 2).set(G, 4);
    landed(await d.commit("draw"));
    assert.deepEqual(
      [0, 1].flatMap((x) => [1, 2].map((f) => at(now(), x, `Layer 1@${f}`))),
      [G, G, K, G]
    );
    crop(d);
    await d.commit("crop");
    d.setFrames(1);
    await d.commit("one");
    assert.deepEqual([now().frames.length, session.notes], [1, []]);
  });

  const additions: Record<string, Edit> = {
    "a larger canvas": grow,
    "a new last frame": (d) => d.setFrames(2),
    "an inserted frame": (d) => d.frame(1, { insert: 1 }),
  };
  for (const [what, enlarge] of Object.entries(additions)) {
    test(`a stroke beside a background layer still wins after ${what} (extension ${extension})`, async () => {
      const { d, link, now, session } = await withBackground(extension);
      d.layer("ink");
      d.layer("paint");
      await d.commit("layers");
      await session.open({ id: d.id });
      d.writable("paint", 0).set(G, 0);
      addStroke(link, d.id, "ink");
      await d.commit("paint");
      enlarge(d);
      await d.commit("add");
      d.writable("ink", 0).set(G, 4);
      const info = await d.commit("over it");
      assert.deepEqual([info.lost, at(now(), 1, "ink@0")], [1, R]);
    });
  }

  for (const mode of ["rgb", "indexed"] as const) {
    test(`a stroke on a transparent part of a background layer wins (${mode}, extension ${extension})`, async () => {
      const { d, link, now, session } = await open(extension);
      if (mode === "indexed") {
        await d.setPalette({ colors: INDEXED });
        await d.setColorMode("indexed");
      }
      now().layers[0].background = true;
      await session.open({ id: d.id });
      draw(1, G)(d);
      draw(2, G)(d);
      during(link, "commit", () =>
        link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(R, 4))
      );
      const info = await d.commit("green");
      assert.deepEqual([info.lost, info.merged], [1, 1]);
      shows(R, R, G)(now());
    });
  }

  test(`edits staged while a background layer grows go in (extension ${extension})`, async () => {
    const { d, link, now, session } = await withBackground(extension);
    grow(d);
    during(link, "commit", () => draw(6, G)(d));
    await d.commit("grow");
    const info = await d.commit("draw");
    assert.deepEqual([info.lost, info.merged, at(now(), 6)], [0, 0, G]);
    crop(d);
    await d.commit("crop");
    assert.deepEqual([now().width, session.notes], [2, []]);
  });

  test(`pixels that a larger canvas brings into view are nobody's edit (extension ${extension})`, async () => {
    const { d, now, session } = await open(extension);
    overEdge(now(), () => {});
    await session.open({ id: d.id });
    grow(d);
    await d.commit("grow");
    await d.setPalette({ colors: ["#ffffff"] });
    await d.setPalette({ colors: ["#000000"] });
    crop(d);
    await d.commit("crop");
    assert.deepEqual([now().width, session.notes], [2, []]);
  });

  test(`a program's own changes that it does not wait for are not someone else's (extension ${extension})`, async () => {
    const { d, link, now, session } = await open(extension);
    const first = d.setPalette({ colors: INDEXED });
    draw(1, G)(d);
    await Promise.all([
      first,
      d.setPalette({ colors: INDEXED.slice(0, 2) }),
      d.commit("green"),
    ]);
    draw(0, K)(d);
    await d.commit("black");
    const back = d.undo();
    d.layer("mine");
    await Promise.all([back, d.commit("layer"), d.changes()]);
    // sprite() reads the sprite while this goes in.
    let top: Promise<unknown> = Promise.resolve();
    d.layer("top");
    during(link, "snapshot", () => {
      top = d.commit("top");
    });
    await session.open({ id: d.id });
    await top;
    crop(d);
    await d.commit("crop");
    shows(R, G)(now());
    assert.deepEqual(
      [now().layers.map((l) => l.path), now().palette, session.notes],
      [["Layer 1", "mine", "top"], INDEXED.slice(0, 2), []]
    );
  });

  test(`edits staged while setPalette or undo runs go in (extension ${extension})`, async () => {
    const { d, link, now, session } = await open(extension);
    during(link, "palette", () => draw(3, G)(d));
    await d.setPalette({ colors: INDEXED });
    await d.commit("green");
    shows(R, NONE, NONE, G)(now());
    d.writable("Layer 1", 0).fill(0, 12);
    await d.commit("clear");
    // The crop cuts what undo brings back.
    during(link, "history", () => crop(d));
    await d.undo();
    await d.commit("crop");
    assert.deepEqual([now().width, session.notes], [2, []]);
  });

  test(`what changes() cannot list stays in the warning and guards later edits (extension ${extension})`, async () => {
    const { d, now, session } = await withBackground(extension);
    await d.changes();
    placeTile(now(), 1, 3);
    assert.deepEqual(await d.changes(), []);
    assert.match(session.notes.join(","), /tiles on 'map' frame 0/u);
    now().layers[1].tilemaps?.clear();
    assert.deepEqual(await d.changes(), []);
    assert.match(session.notes.join(","), /1 pixel erased on 'map' frame 0/u);
    placeTile(now(), 1, 3);
    await d.changes();
    d.placeTiles("map", 0, { a: 1 }, ["a"]);
    await assert.rejects(d.commit("tiles"), /tiles on 'map' frame 0/u);
  });
}

test("changes() leaves pixels past the canvas edge in the warning, and a later edit does not cut them", async () => {
  const { d, now, session } = await open();
  // The cel's first pixel lies left of the canvas.
  const bytes = row(B, R);
  now().over = new Map([["Layer 1@0", { bytes, rect: [-1, 0, 4, 1] }]]);
  assert.deepEqual(await d.changes(), []);
  assert.match(session.notes.join(","), /1 new pixel on 'Layer 1' frame 0/u);
  draw(1, G)(d);
  await assert.rejects(d.commit("draw"), /new pixels? on 'Layer 1' frame 0/u);
});

test("edits that no longer fit what was done meanwhile are dropped with an error, and the program goes on", async () => {
  const { d, link, now, session } = await open();
  during(link, "color_mode", () => draw(1, G)(d));
  await assert.rejects(
    d.setColorMode("gray"),
    /setColorMode is in Aseprite, but the edits.*dropped: the sprite is 4x1 gray now/u
  );
  assert.equal(now().colorMode, "gray");
  draw(2, K)(d);
  await d.commit("black");
  assert.deepEqual([at(now(), 1), at(now(), 2)], [NONE, K]);
  during(link, "history", () => draw(2, R)(d));
  await assert.rejects(d.undo(), /undo\(\) is in Aseprite.*pixels that it/u);
  assert.deepEqual(at(now(), 2), NONE);
  // For a program that did not await them.
  assert.equal(session.notes.length, 2);
  assert.match(session.notes[0], /^setColorMode is in.*are dropped/u);
  assert.match(session.notes[1], /^undo\(\) is in.*are dropped/u);
});

test("sprite() keeps edits made after a commit that followed a stopped one", async () => {
  const { d, now, session } = await open();
  await d.setPalette({ colors: Array.from({ length: 256 }, () => "#ff0000") });
  await d.setColorMode("indexed");
  draw(1, G)(d);
  await assert.rejects(d.commit("full"), /palette would need 257 colours/u);
  draw(1, R)(d);
  await d.commit("red");
  draw(2, R)(d);
  await session.open({ id: d.id });
  await d.commit("more");
  shows(R, R, R)(now());

  draw(3, G)(d);
  await assert.rejects(d.commit("full"), /palette would need 257 colours/u);
  draw(3, NONE)(d);
  await repalette(d);
  draw(3, G)(d);
  await session.open({ id: d.id });
  await d.commit("green");
  shows(R, R, R, G)(now());
});

test("the warnings name what is gone", async () => {
  const cases: [(s: State) => unknown, string][] = [
    [(s) => s.layers.pop(), "layer 'b' is gone"],
    [(s) => s.tags.pop(), "tag 'walk' is gone"],
    [(s) => s.slices.pop(), "slice 'hit' is gone"],
    [(s) => s.frames.pop(), "the sprite has 1 frame now"],
    [(s) => s.cels.delete("Layer 1@0"), "1 pixel erased on 'Layer 1' frame 0"],
  ];
  await Promise.all(
    cases.map(async ([remove, text]) => {
      const { d, now, session } = await open();
      addFrame(now());
      addLayer(now(), "b");
      addTag(now(), "walk", 0);
      now().slices.push({ bounds: [0, 0, 1, 1], name: "hit" });
      await session.open({ id: d.id });
      remove(now());
      d.layer("mine");
      await d.commit("mine");
      assert.match(session.notes.join(","), new RegExp(`ran: ${text}$`, "u"));
    })
  );
});

test("a second tag just like the program's own counts as new", async () => {
  const { d, now } = await open();
  d.setFrames(2);
  d.tag("walk", 1, 1);
  await d.commit("tag");
  now().tags.push({ ...now().tags[0], color: "#0000ffff" });
  d.frame(1, { remove: true });
  await assert.rejects(d.commit("frame"), /tag 'walk'/u);
  assert.equal(now().tags.length, 2);
});

const hit = (data: string): State["slices"][number] => ({
  bounds: [0, 0, 1, 1],
  data,
  name: "hit",
});
test("slices of one name keep what each holds", async () => {
  const { d, link, now, session } = await open();
  const held = () => now().slices.map((x) => x.data);
  now().slices.push(hit("a"));
  await session.open({ id: d.id });
  link.beforeRequest = () => {
    link.beforeRequest = null;
    now().slices.push(hit("b"));
  };
  draw(1, G)(d);
  await d.commit("draw");
  assert.deepEqual(held(), ["a", "b"]);
  const again = await session.open({ id: d.id });
  again.slice("hit", { data: "c" });
  await again.commit("set");
  assert.deepEqual(held(), ["c", "b"]);
  again.slice("hit", { remove: true });
  await again.commit("remove");
  assert.deepEqual(held(), ["b"]);
});

test("edits staged during a commit that stops are not sent without the rest", async () => {
  const { d, link, now, session } = await open();
  crop(d);
  link.beforeRequest = (cmd) => {
    if (cmd === "commit") {
      link.beforeRequest = null;
      link.artist(d.id, "Layer 1", 0, (bytes) => bytes.set(B, 12));
      d.layer("mine");
    }
  };
  await assert.rejects(d.commit("crop"), /1 new pixel on 'Layer 1'/u);
  await assert.rejects(
    d.commit("again"),
    /staged during a commit.*sprite\(\)/u
  );
  const again = await session.open({ id: d.id });
  again.layer("next");
  await again.commit("next");
  assert.deepEqual(
    now().layers.map((l) => l.path),
    ["Layer 1", "next"]
  );
});

test("a tileset kept over a commit that tried again still draws", async () => {
  const { d, now, session } = await open();
  withTilemap(now());
  now().layers[1].tileset = { grid: [1, 1], tiles: [new Uint8Array(4)] };
  await session.open({ id: d.id });
  const tiles = d.tileset("map");
  tiles.writeTile(1).set(R);
  // Only raises the change number, so the commit tries again.
  now().selection = [0, 0, 1, 1];
  await d.commit("one");
  tiles.writeTile(1).set(G);
  await d.commit("two");
  assert.deepEqual([...(now().layers[1].tileset?.tiles[1] ?? [])], G);
});
