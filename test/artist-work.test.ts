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
  /** The program's edits; a promise for setPalette and setColorMode. */
  edit: (d: SpriteDraft) => unknown;
  /** What the artist does meanwhile. */
  artist: (s: State, paint: Paint) => unknown;
  /** The error; or what holds once the edit is in. */
  end: RegExp | ((s: State) => void);
  /** An indexed sprite with transparent, red and green; else RGB. */
  indexed?: boolean;
  /** Before the program reads the sprite; "Layer 1" holds a red pixel at x = 0. */
  before?: (s: State) => unknown;
  /** Older extensions cannot tell. */
  only?: string;
}
type Paint = (frame: number, x: number, color: number[]) => void;
type Edit = Case["edit"];
type Artist = Case["artist"];
type More = Pick<Case, "before" | "indexed" | "only">;

const CASES: Case[] = [];
const add = (
  name: string,
  edit: Edit,
  artist: Artist,
  end: Case["end"],
  more: More = {}
) => CASES.push({ artist, edit, end, name, ...more });

const ix = { indexed: true };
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
  /1 new pixel on 'Layer 1' frame 0 outside the 2x1 canvas/u,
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
  { before: withFrame, indexed: true }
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
  "crop, a stroke on a new frame",
  crop,
  (s) => addFrame(s, row(NONE, NONE, NONE, B)),
  /1 new pixel on 'Layer 1' frame 1/u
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
  { before: withTilemap, indexed: true }
);
add(
  "setColorMode gray, a new coloured tile",
  gray,
  newTile,
  /colours of tile 1 of 'map'/u,
  { before: withTilemap, indexed: true }
);
const withTile = {
  before: (s: State): void => {
    withTilemap(s);
    newTile(s);
  },
  indexed: true,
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
  (s) => s.layers[1].tileset?.tiles[1].fill(1),
  /tile 1 of 'map'/u,
  { ...withTile, ...newest }
);

// Removals that hold something new
add(
  "setFrames(1), a new empty frame",
  (d) => d.setFrames(1),
  withFrame,
  /frame 2 is new/u,
  { before: withFrame }
);
add(
  "remove a group, a new layer in it",
  (d) => d.layer("g", { recursive: true, remove: true }),
  (s) => addLayer(s, "g/sketch", row(B)),
  /layer 'g\/sketch' is new/u,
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
  /frame 1 is not the one the program read/u,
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
  /1 new pixel on 'Layer 1' frame 0/u,
  newest
);
add(
  "draw on a cel that hangs over the edge now",
  (d) => d.writable("Layer 1", 0).set(G, 4),
  overEdge,
  /pixels past the canvas edge on 'Layer 1' frame 0/u,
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
add("grow, a renamed layer", grow, renamed, (s) => assert.equal(s.width, 8));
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
add("setColorMode gray, a renamed layer", gray, renamed, isGray);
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
  /the canvas is 5x1 now/u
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

const run = async (c: Case, extension: string): Promise<void> => {
  const link = createFakeLink({ extension });
  const session = createSpriteStore({ draftBytes: 1e8, link }).openSession();
  const { id } = await session.open({
    colorMode: c.indexed ? "indexed" : "rgb",
    new: [4, 1],
  });
  const now = (): State => link.sprite(id).state;
  if (c.indexed) {
    now().palette = [...INDEXED];
  }
  now().cels.set("Layer 1@0", c.indexed ? Uint8Array.of(1, 0, 0, 0) : row(R));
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

for (const extension of ["0.2.0", "0.3.0"]) {
  test(`growing the canvas needs no check (extension ${extension})`, async () => {
    const { d, now } = await open(extension);
    grow(d);
    await d.commit("grow");
    assert.equal(now().width, 8);
    assert.deepEqual(at(now(), 0), R);
  });
}

for (const painted of [false, true]) {
  test(`crop with two layers of one name, ${painted ? "a stroke on" : "nothing new on"} the lower one`, async () => {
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
    if (painted) {
      lower.set(B, 12);
      await assert.rejects(
        d.commit("crop"),
        /1 new pixel on 'Layer 1' frame 0 outside/u
      );
    } else {
      await d.commit("crop");
    }
    assert.equal(now().width, painted ? 4 : 2);
  });
}

test("a resize staged while another commit is under way goes in with the next one", async () => {
  const { d, link, now } = await open();
  const during = (fn: () => void): void => {
    link.beforeRequest = (cmd) => {
      if (cmd === "commit") {
        link.beforeRequest = null;
        fn();
      }
    };
  };
  d.layer("top");
  during(() => grow(d));
  await d.commit("layer");
  await d.commit("grow");
  assert.equal(now().width, 8);

  d.writable("Layer 1", 0).set(G, 4);
  during(() => crop(d));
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
