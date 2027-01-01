<p align="center"><img src="assets/banner@4x.gif" alt="Aseprite MCP banner: a brain-in-a-jar wizard robot hovers on rocket jets and casts a spell with a pencil wand at a biting floppy disk, a UFO abducting a cow, a worried planet, a three-eyed jellyfish, a tentacled eyeball and a duck astronaut, while a moon snores and the title glitches" width="960"></p>

# <img src="assets/icon@4x.png" alt="" width="48" height="48" align="top"> Aseprite MCP

Aseprite MCP lets an AI agent draw pixel art live in [Aseprite](https://www.aseprite.org/). The agent writes one JavaScript program per step ("code mode"). The server exposes the `execute` tool, and a `feedback` tool where agents report a bug, a confusing step, a missing feature or something that worked well; it passes the report to the host's `agent-feedback` command, or appends it to `~/.local/state/agent-feedback/spool.jsonl` when that command is missing.

## Why it is fast

- One program is one round trip and one undo step, however many pixels it changes.
- Pixel work runs natively. Methods such as `map`, `rect`, `fill` and `shift` change many pixels per call.
- The tool description is under about 1,000 tokens. The agent reads longer guidance on demand with `help(topic)`.

Measured on an Apple Silicon Mac with Aseprite 1.3.18: a program that draws a 48×48 sprite, builds a 12-frame animation and renders a critique view takes about 80 ms on Node and about 55 ms on Bun, from request to result.

## Install

Requires Aseprite and Node.js 24 or later (it runs the TypeScript sources directly). [Bun](https://bun.sh/) also runs the daemon, about 30% faster. The tests need Node.

1. Clone the repository and build the extension.

   ```sh
   git clone https://github.com/ParthMmm/aseprite-mcp.git
   cd aseprite-mcp
   npm install
   npm run build
   ```

2. In Aseprite, open **Preferences > Extensions**, choose **Add Extension**, and select `dist/aseprite-mcp.aseprite-extension`.
3. Restart Aseprite.
4. Print the pairing token.

   ```sh
   node bin/aseprite-mcp.ts token
   ```

5. In Aseprite, choose **File > Aseprite MCP...**, paste the token, and select **Connect**.

To make a new token, run `node bin/aseprite-mcp.ts token --new`, then paste it in the dialog again.

## Run

Start the shared daemon:

```sh
node bin/aseprite-mcp.ts serve   # or: bun bin/aseprite-mcp.ts serve
```

The daemon serves MCP at `http://127.0.0.1:9124/mcp`. Aseprite connects to it on `ws://127.0.0.1:9123`.

Connect a client in one of two ways:

- **Executor:** use Quick Add with the URL `http://127.0.0.1:9124/mcp`.
- **Any stdio client:** set the command to `node /path/to/aseprite-mcp/bin/aseprite-mcp.ts`. It starts the daemon if none runs.

By default, a view is returned as a file path. Use `http://127.0.0.1:9124/mcp?images=inline` to also get image blocks in the result.

Other commands:

| Command | Action |
| --- | --- |
| `node bin/aseprite-mcp.ts status` | Show whether the daemon runs and Aseprite is connected. |
| `node bin/aseprite-mcp.ts stop` | Stop the daemon. |
| `node bin/aseprite-mcp.ts token [--new]` | Print or rotate the Aseprite pairing token. |
| `node bin/aseprite-mcp.ts token --remote [--new]` | Print or rotate the remote HTTP bearer token. |

### Use it from other machines over Tailscale

If your machines share a [Tailscale](https://tailscale.com) tailnet, agents on any of them can connect to the daemon with one URL.

1. On the machine that runs Aseprite, start the daemon with `--tailscale`:

   ```sh
   node bin/aseprite-mcp.ts serve --tailscale
   ```

   The daemon runs `tailscale serve --bg --https=9124 http://127.0.0.1:9124` and logs the URL, such as `https://machine.example-tailnet.ts.net:9124/mcp`. The daemon itself still listens on `127.0.0.1` only.

2. On the other machine, add that URL to the MCP client as an HTTP server.

By default, only the Tailscale user who owns the machine can connect. To allow other users, set `ASEPRITE_MCP_TAILNET_USERS` to a comma-separated list of logins, such as `alice@example.com,bob@example.com`. The daemon compares each login with the `Tailscale-User-Login` header that `tailscale serve` adds, and refuses all other requests, including requests without that header.

If Serve is not yet enabled for your tailnet, `tailscale serve` prints a link to enable it. Open the link, then start the daemon again. The daemon stops with an error if `tailscale serve` does not finish within 30 seconds.

Tailnet callers differ from local callers in two ways:

- Each result includes view images as image blocks, because the caller cannot read file paths on this machine.
- A tailnet caller cannot stop the daemon.

To stop serving the daemon to the tailnet, run `tailscale serve --https=9124 off`.

If you run `tailscale serve` yourself, start the daemon with plain `serve` and set both `ASEPRITE_MCP_TAILNET_HOST` and `ASEPRITE_MCP_TAILNET_USERS`. `ASEPRITE_MCP_TAILNET_HOST` is the `Host` header the proxy forwards, such as `machine.example-tailnet.ts.net:9124`.

### Use it from other machines without Tailscale Serve

On a LAN, WireGuard, Tailscale without Serve, or behind your own TLS reverse proxy, start the daemon with `--remote`:

```sh
node bin/aseprite-mcp.ts serve --remote
```

The daemon binds HTTP to `0.0.0.0` (or `ASEPRITE_MCP_HTTP_HOST`), prints this machine's reachable Tailscale and LAN URLs, and requires `Authorization: Bearer <token>` from remote callers. Print or rotate the remote bearer token with:

```sh
node bin/aseprite-mcp.ts token --remote
node bin/aseprite-mcp.ts token --remote --new
```

The remote bearer token is separate from the Aseprite pairing token and lives in `~/.config/aseprite-mcp/remote-token` (or `ASEPRITE_MCP_REMOTE_TOKEN`). Remote bearer callers get inline view images and cannot stop the daemon, while local loopback callers on `127.0.0.1` keep working without a header.

Plain HTTP is not encrypted by `aseprite-mcp`. Use `--remote` over Tailscale, WireGuard, or a trusted LAN, or keep `ASEPRITE_MCP_HTTP_HOST=127.0.0.1` with `ASEPRITE_MCP_REMOTE_TOKEN` behind a TLS reverse proxy.

### Move files between machines

An agent on another machine can send a reference image to the daemon and fetch finished files, without passing the bytes through the model. Both routes take the same auth as `/mcp`: loopback, an allowed Tailscale user, or the remote bearer token.

```sh
# Upload the raw bytes (not a form) into the inbox. The reply gives the stored name, the path and a url.
curl -sS -H "Authorization: Bearer $TOKEN" --data-binary @ref.png "http://box:9124/files?name=ref.png"
# {"bytes":1234,"name":"m4x1k2-9f3a01bc-ref.png","path":"/home/me/.cache/aseprite-mcp/inbox/m4x1k2-9f3a01bc-ref.png","url":"http://box:9124/files/inbox/m4x1k2-9f3a01bc-ref.png"}

# Download a file from a url that save(), export() or view() returned.
curl -sS -H "Authorization: Bearer $TOKEN" -o hero.aseprite "http://box:9124/files/sprites/hero.aseprite"
```

- A program passes the upload's `path` to `image(path)` or `sprite({ open: path })`.
- Uploads must be `.png`, `.gif`, `.jpg`, `.jpeg`, `.aseprite` or `.ase`, and the bytes must match the extension. The limit is 16 MB. The daemon picks the stored name and never replaces a file. The inbox keeps the newest 50 uploads.
- `GET /files/<area>/<path>` serves only the sprites folder (`sprites`), the views folder (`views`) and the inbox (`inbox`). Files in other allowed folders, such as `/tmp`, are never served, and a symlink that leads out of its folder is not followed.
- Results carry a `url` on the origin the caller used, only for files a download can serve.

### Start the daemon at login on macOS

Save this as `~/Library/LaunchAgents/com.parthmmm.aseprite-mcp.plist`. Replace both paths: the first is your `node` or `bun` binary (`which bun`), the second is your clone.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.parthmmm.aseprite-mcp</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/you/.bun/bin/bun</string>
    <string>/path/to/aseprite-mcp/bin/aseprite-mcp.ts</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/tmp/aseprite-mcp.log</string>
</dict>
</plist>
```

Then load it:

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.parthmmm.aseprite-mcp.plist
```

After you update the code, restart it with `launchctl kickstart -k gui/$(id -u)/com.parthmmm.aseprite-mcp`. Aseprite reconnects by itself.

### macOS: keep Aseprite awake

macOS App Nap slows apps that sit in the background, and Aseprite then stalls saves until you bring it to the front. Turn App Nap off for Aseprite once, then restart Aseprite:

```sh
defaults write org.aseprite.Aseprite NSAppSleepDisabled -bool YES
```

### Start the daemon at login on Linux

Save this as `~/.config/systemd/user/aseprite-mcp.service`. Replace both paths: the first is your `node` or `bun` binary (`which bun`), the second is your clone. `%h` is your home directory.

```ini
[Unit]
Description=aseprite-mcp daemon

[Service]
ExecStart=%h/.bun/bin/bun %h/path/to/aseprite-mcp/bin/aseprite-mcp.ts serve
Restart=always
RestartSec=2

[Install]
WantedBy=default.target
```

Then start it, and let it run while you are logged out:

```sh
systemctl --user daemon-reload
systemctl --user enable --now aseprite-mcp
loginctl enable-linger "$USER"
```

After you update the code, restart it with `systemctl --user restart aseprite-mcp`. Aseprite reconnects by itself. Read the daemon's log with `journalctl --user -u aseprite-mcp`.

The daemon needs a running Aseprite, and Aseprite needs a desktop session. On a machine that runs unattended, turn on automatic login for your desktop, and start Aseprite at login: copy its desktop entry with `cp /usr/share/applications/aseprite.desktop ~/.config/autostart/`.

The first time the extension connects, Aseprite asks whether the script may open a network connection. Answer it once at the desktop and give the script full trust. Aseprite saves the answer in `~/.config/aseprite/aseprite.ini`, so later starts connect without asking.

### Settings

Set these environment variables for the daemon.

| Variable | Default |
| --- | --- |
| `ASEPRITE_MCP_HTTP_HOST` | `127.0.0.1` (`0.0.0.0` with `serve --remote`) |
| `ASEPRITE_MCP_HTTP_PORT` | `9124` |
| `ASEPRITE_MCP_PORT` | `9123` (WebSocket port for the extension) |
| `ASEPRITE_MCP_TIMEOUT` | `15000` ms per command (at least 60000 for snapshot and commit) |
| `ASEPRITE_MCP_TOKEN` | Token file |
| `ASEPRITE_MCP_TOKEN_FILE` | `~/.config/aseprite-mcp/token` |
| `ASEPRITE_MCP_REMOTE_TOKEN` | Remote token file (only used with `--remote`, non-loopback `ASEPRITE_MCP_HTTP_HOST`, or when set) |
| `ASEPRITE_MCP_REMOTE_TOKEN_FILE` | `~/.config/aseprite-mcp/remote-token` |
| `ASEPRITE_MCP_PALETTE_FILE` | `~/.config/aseprite-mcp/palettes.json` |
| `ASEPRITE_MCP_LIB_DIR` | `~/.config/aseprite-mcp/lib`, where `lib(name, code)` saves helper code |
| `ASEPRITE_MCP_SPRITES_DIR` | `~/Pictures/aseprite-mcp`, where `s.save("name")` writes |
| `ASEPRITE_MCP_FILE_DIRS` | The sprites folder and the temporary directories |
| `ASEPRITE_MCP_VIEWS_DIR` | The user cache directory |
| `ASEPRITE_MCP_INBOX_DIR` | `inbox` beside the views folder, where `POST /files` writes |
| `ASEPRITE_MCP_AUTOSAVE` | `~/.config/aseprite-mcp/autosave`, or `off` |
| `ASEPRITE_MCP_AUTOSAVE_KEEP` | `5` copies per sprite |
| `ASEPRITE_MCP_AUTOSAVE_DAYS` | `14` |
| `ASEPRITE_MCP_AUTOSAVE_MB` | `200` |
| `ASEPRITE_MCP_CHECKPOINTS` | `~/.config/aseprite-mcp/checkpoints`, where `s.checkpoint(name)` writes, or `off` |
| `ASEPRITE_MCP_TAILNET_HOST` | From `tailscale status` with `serve --tailscale`; otherwise no tailnet access |
| `ASEPRITE_MCP_TAILNET_USERS` | The machine's owner with `serve --tailscale`; otherwise no tailnet access |

## The program API

The agent calls `execute` with `{ code, timeoutMs? }`: a JavaScript program and, optionally, a shorter time limit in milliseconds. The server limit (60 seconds) is the default and the maximum. Coordinates are 0-based, with (0,0) at the top left.

Globals:

```text
sprite(o?: { new?: [w, h]; colorMode?: "rgb"|"indexed"|"gray"; open?: path; id?: number; name?: string; activate?: boolean }): Promise<Sprite>
sprites(): Promise<{ id, name, width, height, frames, active }[]>
backups(): Promise<{ name, path, time }[]>
image(path): Promise<Image>
ramp(base: string, keys: string, o?: { hueShift?: number; range?: [dark, light]; chroma?: "arc" | "flat" }): Record<string, string>
color: { oklch(c), hex(L, C, h, alpha?), mix(a, b, t), shift(c, { l?, c?, h? }), nearest(c, colors), distance(a, b) }
palette(name, colors?: Record<string, string> | null): Promise<Record<string, string> | undefined>
palettes(): Promise<{ name, colors, builtin }[]>
lib(name?, code?): Promise<string[] | string>
use(name): void
help(topic?): string
```

- `sprite()` with no arguments returns the active sprite. With `new`, `name: "hero"` sets the new sprite's tab title (a file name without a folder) and `activate: false` keeps the artist's active sprite; without `new`, `name` picks an open sprite. Both need extension `0.5.0`.
- `ramp` makes OKLCH shades, dark to light, one per key. The base color is the key at index `floor(n / 2)`. `range: [dark, light]` sets the OKLCH lightness (0-1) of the two ends and must contain the base's lightness; `chroma: "arc"` lowers chroma towards both ends, more at the light end, instead of keeping the base's chroma (`"flat"`, the default).
- `color` does OKLCH and OKLab math on hex strings: `oklch(c)` returns `[L, C, h]`, `hex(L, C, h, alpha)` goes back (alpha 0-1), `mix(a, b, t)` mixes in OKLab, `shift(c, { l, c, h })` adds to L, chroma and hue, `nearest(c, colors)` picks the nearest entry of a list or palette, and `distance(a, b)` is the OKLab distance. See `help("palette")`.
- `palette` loads a named palette, saves it when you pass colors (saving under an existing name replaces it), or deletes it when you pass `null`. Built-in palettes load by name with exact colors: `pico8`, `db16`, `db32`, `endesga-32`, `sweetie-16`, `aap-64` and `gameboy`. Built-in names are reserved: you cannot save under one or delete one. `palettes()` lists saved palettes, then the built-ins.
- `backups()` lists the daemon's autosave copies, newest first: `{ name, path, time }`, where `name` is the sprite's name. `sprite({ open: path })` opens a backup or a checkpoint as an unsaved copy with no file, so saving it never writes over the backup. Only `.aseprite` files inside the autosave and checkpoints folders open this way; no other call reads those folders. Opening a copy needs extension `0.6.0`.
- `image` loads a PNG as pixels. See [Sprite sheets, GIFs and reference images](#sprite-sheets-gifs-and-reference-images).
- `lib` saves, reads or lists helper code. See [Saved helper code](#saved-helper-code).
- `help` has the topics `maps`, `animation`, `layers`, `critique`, `lint`, `view`, `conflicts`, `files`, `export`, `lib`, `palette` and `tiles`.

A `Sprite` has `layers()`, `frames()`, `selection()`, `cel(layer, frame)`, `cels(layer)`, `layer(name, opts)`, `setFrames(count, opts)`, `frame(index, opts)`, `tag(name, from, to, opts)`, `tags()`, `durations()`, `colors(opts)`, `slice(name, opts)`, `slices()`, `motion(opts)`, `read(opts)`, `diff(opts)`, `view(opts)`, `resize(width, height, opts)`, `lint(opts)`, `palette()`, `setPalette(colors, opts)`, `setColorMode(mode, opts)`, `quantize(colors, opts)`, `commit(label)`, `undo(n, opts)`, `redo(n)`, `history()`, `checkpoint(name)`, `checkpoints()`, `restore(name)`, `changes()`, `save(path)`, `export(name, opts)`, `duplicate(opts)`, `close(opts)` and `tileset(layer)`.

- `await s.duplicate({ name, activate })` copies the sprite in Aseprite with its layers and groups, frames and durations, tags, slices, palette, color mode, blend modes, opacity and cel properties, and returns a handle to the copy. Pending edits of `s` commit first. Without `name`, the copy is called `<name> Copy`.
- `await s.close({ discard })` closes the sprite in Aseprite without a prompt. It never commits or saves, so uncommitted edits and unsaved changes are lost. It works when the sprite has nothing unsaved, or when this daemon made it with `sprite({ new })` or `duplicate()`; otherwise it throws until you save or pass `{ discard: true }`. The handle and its cels throw after `close()`.
- `await s.save(path)` returns `{ path, url? }`. `view()` results and `export()` (as `urls: { sheet?, json?, gif? }`, also on each `parts` entry) also carry download URLs. See [Move files between machines](#move-files-between-machines).
- `s.selection({ mask: true })` returns `{ rect, rows }` with the exact shape of a lasso or magic-wand selection: one string per row of `rect`, `"#"` selected and `"."` not. `s.selection()` and `rect: "selection"` use the bounding rect, except that `clear`, `dither`, `recolor`, `outline` and `rect` with `fill` also keep to the exact shape.
- `duplicate`, `close` and `selection({ mask: true })` need extension `0.5.0`.
- `s.tag(name, from, to, { direction, color, repeats, rename, remove })` sets a tag. `repeats` is how many times it plays (`0`, the default, plays forever). `s.tag(name, opts)` changes a tag that exists without naming its frames again; options left out keep their value. `s.tags()` lists `{ name, from, to, direction, color, repeats }`.
- `s.layers({ info: true })` lists `{ path, kind, visible, locked, background, opacity, blend, color, data }`, where `kind` is `"image"`, `"group"`, `"tilemap"` or `"reference"`. `s.layer(name, { locked, color, data })` sets the lock, colour and user data. Drawing on a locked layer, or on a layer in a locked group, throws until the program unlocks it with `{ locked: false }`. Tilemap layers hold tiles; pixel drawing methods throw on them. Reference layers stay out of views and exports, as in Aseprite's export.
- Tag `color`, `repeats`, `rename` and `remove`, layer `locked`, `color` and `data`, and `c.set` need extension `0.6.0`.
- Tilemaps: `s.layer(name, { tilemap: { grid: [w, h] } })` makes a tilemap layer with its own tileset. `s.tileset(layer)` returns `{ grid, count(), read(i, opts), map(i, palette, rows, opts) }`: `map` sets tile `i`'s pixels in the map format, and `i = count()` adds a tile. `c.tiles(keys, rows, { x, y })` places tiles, one character per grid cell, where `keys` maps a character to a tile index or `{ tile, flip }` (`flip` holds any of `"h"`, `"v"` and `"d"`), and returns the cells changed. `c.readTiles()` returns `{ rows, flips }`. Views, reads and exports draw tilemap layers as Aseprite does. See `help("tiles")`. Needs extension `0.6.0`.

`layer(name, { blend })` sets a layer's blend mode: one of Aseprite's modes in lowercase, such as `"multiply"`, `"screen"`, `"overlay"` or `"color_dodge"` (all 19 are in `help("layers")`). Views and exports draw each mode with Aseprite's own formulas. It needs extension `0.4.0`.

A `Cel` has `map`, `px`, `line`, `rect`, `ellipse`, `fill`, `outline`, `shift`, `copy`, `dither`, `recolor`, `clear`, `mask`, `read`, `bounds` and `set`. Drawing methods return the number of pixels changed. `bounds()` returns `[x, y, w, h]` of the non-transparent pixels, or `null` for an empty cel.

- `c.set({ opacity, z, data, color })` sets the cel's properties and returns `{ opacity, z, color, data }`; `c.set()` only reads them. `opacity` (0-255) multiplies the layer's opacity. `z` is Aseprite's z-index: the cel draws as if its layer sat `z` places higher in the stack, where a group counts as a place. Views and exports draw both as Aseprite does. `data` is free text; Unity's importer reads `event:Name` as an animation event. The cel must have pixels. Linked cels share opacity, colour and data, as in Aseprite.

- Masked drawing: every drawing method takes `mask` in its options, and changes only the pixels inside the mask. `px(points, o)`, `line(x0, y0, x1, y1, color, o)`, `fill(x, y, color, o)` and `clear(r, o)` (or `clear({ mask })`) take the options object last. Pixels outside the mask keep their value and do not count. The mask is read once when the call starts, so `fill` with `mask: "alpha"` sees the cel before the fill, and `fill` floods only through pixels inside the mask. With `shift` or `copy`, pixels that land outside the mask are dropped. `mask` takes:
  - `"alpha"`: only where this cel already has a pixel (alpha > 0), like Aseprite's lock alpha.
  - `"selection"`: the artist's selection with its exact lasso or magic-wand shape (extension `0.5.0`; older extensions use the bounding rect). No selection is an error.
  - a `Cel` or `{ layer, frame? }`: only where that cel has a pixel, so a multiply shading layer stays inside the body. `frame` defaults to the drawing cel's frame.
  - a `Mask` from `c.mask()`.
- `c.mask({ color, tolerance, at, contiguous, alpha, invert })` selects pixels of the cel and returns a `Mask`, `{ mask, count, bounds }`. `color` (a colour or a list) with `tolerance` (OKLab distance, default 0 for exact; black to white is 1) selects by colour. `at: [x, y]` is a magic wand: the pixels of that pixel's colour connected to it, or all of them with `contiguous: false`. `alpha: true` selects the opaque pixels, and `invert: true` flips the result. A `Mask` works only on a canvas of the same size in the same program.

- `copy(from, { rect, x, y, flip, rotate, scale, pivot, method })` cuts `rect` from the source, then flips it, rotates it clockwise by `rotate` degrees, and scales it by `scale` (a number, or `[sx, sy]` for squash and stretch). `(x, y)` is the top-left corner of the result and defaults to the corner of `rect`. A rotation of 90, 180 or 270 with a whole-number scale moves whole pixels, and 90 or 270 swaps width and height. Other angles and scales resample with `method`: `"rotsprite"` (default; Xenowhirl's RotSprite, as in Aseprite: Scale2x to 8x, turn, sample back) or `"nearest"`. Both copy source pixels, so they add no new colours. `pivot: [x, y]` is a source pixel that lands on `(x, y)`; `x` and `y` default to the pivot, so the part turns in place about that pixel.
- `dither(rect, colorA, colorB, { ratio, gradient, pattern })` fills `rect` with an ordered-dither mix. `ratio` is the share of `colorB` (default 0.5). `gradient: "h"` or `"v"` ramps from `colorA` to `colorB` instead. `pattern` is `bayer4` (default), `bayer2`, `bayer8` or `checker`. The pattern follows canvas coordinates, so neighbouring dithered rects tile without a seam.
- `outline(color, { mode, rect, palette, light })`: the default `selective` mode derives each outline pixel from the fill it borders, lighter on the edges that face the light. With `palette` (a list or a palette), each derived color snaps to the nearest palette color, so the outline adds no new colors. `light: [dx, dy]` points to the light (default `[-1, -1]`, top-left); `[1, -1]` lights from the top-right.
- `line(x0, y0, x1, y1, color, { slope })` draws a Bresenham line. When an end run is shorter than every inner run, the result gets a warning such as `line (0,0)-(6,3) has runs 1,2,2,2; (0,0)-(7,3) gives 2,2,2,2` (a 2:1 line of k steps spans dx = 2k − 1). `slope: [run, rise]`, one of them 1, draws equal steps from `(x0, y0)` toward `(x1, y1)` and stops at the last whole step; use it for 3:1 and shallower, where no end points give equal runs.
- `shift(dx, dy, { rect, wrap: true })` moves pixels and brings the ones that leave one edge of `rect` (default: the canvas) back on the other, so no pixel is lost. Use it to move a tile's seams to its middle and repaint them.
- `s.lint({ layer, frame, checks, palette, tiles, fix })` looks for stray pixels, semi-transparent pixels, colours outside `palette`, one-pixel colours, cels with too many colours, equal frame durations and untagged frames. The opt-in `seam` check reports a tile whose left and right or top and bottom edges differ more than any boundary inside it (mean OKLab difference over 1.5x the strongest), for the cel or each rect in `tiles`; `edges` reports variant tiles in `tiles` whose border rows or columns differ from the first tile's. Opt-in craft checks, all `info`: `jaggies` (uneven pixel runs along silhouettes and 1-px lines, with the run sequence), `doubles` (L-corners on 1-px lines), `merge` (a layer that touches a lower layer with almost the same lightness, OKLab ΔL under 0.04, for 6 px or more), `contrast` (the same for two colours on one cel), `banding` (Pixel Fixer's banding pairs: runs of two colours that start and end together), `near-colors` (two colours under 0.03 apart in OKLab) and `loop` (a loop whose last frame equals the first, or whose wrap changes over 3x the median step). `fix: ["doubles"]` removes the doubled pixels as a normal draft edit and adds `fixed` to the result. It returns `{ total, counts, issues }` with at most 50 issues, warnings first. Each issue has `check`, `severity`, `layer`, `frame`, `at`, `count` and `message`.

Colors are `"#rgb"`, `"#rrggbb"` or `"#rrggbbaa"`. A pixel map uses a palette of one-character keys and one string per row:

```js
const s = await sprite({ new: [32, 32] });
const P = { k: "#1a1c2c", ...ramp("#b13e53", "rst") };
const c = s.cel("Layer 1");
c.ellipse([8, 8, 16, 16], P.s, { fill: true });
c.map(P, ["..tt", ".tsst"], { x: 12, y: 10 });
c.outline();
return await s.view({ critique: true });
```

Rules:

- Edits go to a draft. When the program returns, each touched sprite commits as one undo step labeled `MCP: program`.
- A throw or a timeout commits nothing. Call `await s.commit("label")` to end an undo step early, so the edits survive a later throw.
- `s.history()` lists the sprite's undo steps, newest first: `{ undo: [{ label, agent, time? }], redo, undoSteps, redoSteps }`, at most 20 of each. `agent` is true for steps made through MCP, with the commit label; the artist's steps have `label: null` and the time they were made. Steps from before the extension first saw the sprite show as `agent: false` with no time. It needs extension `0.6.0`.
- `await s.undo(n)` and `await s.redo(n)` return `{ steps, items, cels, size? }`: the steps they reverted or reapplied (as in `history()`), and each cel whose pixels changed, with its `rect` and `pixels`. `undo` refuses to revert a step the agent did not make, such as the artist's stroke, and the error names that step; `s.undo({ force: true })` or `s.undo(n, { force: true })` reverts it anyway. The artist's active sprite stays active. With an extension older than `0.6.0`, `undo` refuses when the artist changed the sprite since the daemon last looked, and returns no `items`.
- `const cp = await s.checkpoint("flat colours")` commits pending edits and saves a copy of the sprite under that name in the daemon's checkpoints folder (`ASEPRITE_MCP_CHECKPOINTS`, or `off`). It returns `{ name, path, time }`; the same name replaces it. `s.checkpoints()` lists them, newest first. `await s.diff({ checkpoint: "flat colours", frame, layer })` counts the pixels that differ from it, and `view({ compare: { checkpoint: "flat colours" } })` draws both side by side. `await s.restore("flat colours")` writes the checkpoint's pixels into the draft, so the restore commits as one undo step; it fails and names the difference when the size, colour mode, frames or layers differ. See `help("files")`.
- Do not loop over single pixels in JavaScript. Use `map`, `rect`, `fill` and `shift`, and `mask` to keep paint inside a shape.
- Return only what you need, such as counts or a few rows.
- `view()` writes a PNG and returns its path. With `critique: true`, the image shows color, grayscale values, silhouette and true size. `critique: { panels: [...] }` picks the panels from `color`, `gray`, `values` (lightness in 3 levels), `silhouette`, `squint` (blurred at half scale), `deutan` (as a deuteranope sees it), `1x` and `2x`. `background: "#080707"` draws that color instead of the checkerboard. `grid: true` (or `grid: 16`) draws a pixel grid at scale 4 and up, `rulers: true` adds labelled margins in sprite coordinates (they follow `rect`), `onion: 2` (or `[before, after]`) shows neighbouring frames as faded red and blue ghosts, and `tile: 3` (or `true`, or `[nx, ny]`) repeats the frame or `rect` 3 x 3 in one image so a tile's seams show. `tile` does not work with `compare` or `rulers`. See `help("view")`.
- An options object with a key the method does not know, such as `view({ tiled: 3 })`, throws. The error names the method, the bad key and the valid keys, and suggests a near match, for example `Did you mean 'critique'?`.
- `view({ frame: "all" })`, a tag name or an inclusive `[from, to]` draws a contact sheet: the frames in a grid that wraps, each cell up to 256 px and the image within about 1,500 px. `columns` sets the column count, and `labels: true` writes each frame's number and duration in ms above its cell. A contact sheet keeps only the grid; `critique: true` ignores all three aids and puts the frames side by side in one critique sheet.
- `view({ compare })` draws this frame, another picture and their difference (changed pixels in magenta) side by side, and adds `changed`, the number of pixels that differ, to the result. `compare` takes `{ frame: n }` (another frame of this sprite), `{ checkpoint: name }` (a checkpoint of this sprite), `{ sprite: id, frame? }` or a `Sprite` (another sprite open in the program), or an `Image` from `image(path)`. An image scaled up by a whole factor is shrunk to the sprite's size first; other sizes fail. With `rect`, both sides are cropped to it.
- Pixels that a drawing call puts outside the canvas are dropped. The result's `warnings` list each such call once, for example `map on "body"@0 dropped 12 pixels outside the 48x48 canvas`.
- `s.resize(64, 64, { x, y })` changes the canvas size, not the scale of the art. The art moves by `(x, y)`. By default it stays at the bottom center, so a figure on a baseline stays on it. `resize` returns a handle with the new `width` and `height`, and it commits in the same undo step as the other edits. A crop that would cut pixels the artist painted meanwhile stops. It needs extension 0.2.0 or later.
- `s.layer("body", { group: true })` makes a group. `s.layer("body/arm")` or `s.layer("arm", { parent: "body" })` makes a layer inside it. `{ parent: "body" }`, `{ parent: null }` and `{ below: "body/leg" }` move an existing layer, with its cels, into a group, to the top level or under another layer. In `s.layer()` a name without `/` is a top-level layer. `s.cel("arm")` and `s.cels("arm")` find `"body/arm"` when no top-level layer is called `"arm"` and only one layer has that name; when several do, the call fails and lists their paths. Groups have no cels and no opacity. In `view()` and `export()`, each layer inside a group blends straight onto the layers below the group, and a hidden group hides its layers. Removing a group that holds layers needs `{ remove: true, recursive: true }`.
- `s.frame(2, { insert: 1 })` inserts an empty frame before frame 2, and later frames, cels and tags move up. `{ remove: true }` deletes a frame, `{ moveTo: 3 }` moves it, and `{ duration: 120 }` sets its duration. Tags follow Aseprite: a frame inserted right after a tag's last frame joins the tag, and a tag that loses all its frames is deleted.
- Groups, layer moves and `frame()` with `insert`, `remove` or `moveTo` need extension 0.4.0 or later.
- `s.slice("button", { bounds: [0, 0, 16, 8], center: [3, 3, 10, 2], pivot: [8, 8] })` creates or changes an Aseprite slice. `center` (the 9-patch center) and `pivot` are relative to `bounds`, and `center` must fit inside it. Other options are `color`, `data`, `rename` and `remove: true`; `null` clears `center`, `pivot`, `color` or `data`. `s.slices()` lists `{ name, bounds, center?, pivot?, color?, data? }`. Slices are sprite-level: one key at frame 0. `s.slices()` keeps Aseprite's order, where a new slice comes first until the file is saved and reopened. Both need extension 0.4.0 or later.
- Check work as text: `s.tags()` lists `{ name, from, to, direction, color }` and `s.durations()` lists each frame's duration in milliseconds, both with the edits staged earlier in the program. `s.motion({ tag, layer, rect })` returns one row per frame, `{ f, ms, bbox, center, area, changed, sameAs }`, plus `notes` on identical frames, constant spacing (no easing), area swings over 25%, one-frame 1-2 px flicker, equal durations and the loop's last-to-first jump. `s.diff({ frame, to, layer })` returns the changed pixel count and up to 20 `[x, y, w, h]` rects of the changed regions. `s.read({ frame, rect, palette })` reads the composite of the visible layers (blend modes, opacity and groups as `view()` draws them) in the same format as `c.read()`. See `help("animation")`.
- `s.tag(name, from, to, { direction })` takes `"forward"`, `"reverse"`, `"pingpong"` or `"pingpong_reverse"`. `"pingpong_reverse"` needs extension 0.4.0 or later.

### Palette, color mode and quantize

`s.palette()` returns the sprite's own palette as hex strings. (The global `palette(name)` loads and saves named palettes in your workspace.)

```js
const s = await sprite();
const report = s.quantize(await palette("hero")); // snap every pixel to the nearest color (OKLab)
await s.setPalette(Object.values(await palette("hero")));
const ix = await s.setColorMode("indexed", { dither: "none" });
const p = ix.palette();
await ix.setPalette([p[0], ...p.slice(1).reverse()], { remap: true }); // reorder, art unchanged
return report.off; // colors that were off the palette, most pixels first
```

- `quantize(colors, { layer, dry })` edits the draft like a drawing call. It returns `{ pixels, cels, offColors, off }`, where `off` lists up to 32 off-palette colors with their pixel count and the color each became. `dry: true` only reports.
- `setPalette(colors)` replaces the palette. To change one entry, edit the list from `palette()` and pass it back. On an indexed sprite, pixels keep their index by default, so they take the new colors. `{ remap: true }` moves each pixel to the entry with its old color instead, which keeps the art unchanged.
- `setPalette({ from: "art", max: 16 })` builds a palette from an RGB sprite's art with Aseprite's color quantization.
- `setColorMode("indexed" | "rgb" | "gray", { dither })` uses Aseprite's own conversion. `dither` is `"none"`, `"ordered"` or `"error"`. It returns a handle with the new `colorMode`.
- `setPalette` and `setColorMode` act at once: pending edits commit first, and each change is its own undo step. They stop when they would undo a swatch or recolor pixels that the artist changed meanwhile. They need extension 0.4.0.
- `s.colors({ layer, frame })` lists the colors in use as `{ color, count }`, most pixels first: the visible layers composited as `view()` draws them, over all frames unless you pass `frame`. Fully transparent pixels are left out.
- Built-in palettes (`palette("pico8")` and the others above) come from their [Lospec](https://lospec.com/palette-list) pages; `src/palettes.ts` records each one's source and author. Their keys run `0-9`, `a-z`, `A-Z`, `+`, `/` in palette order, so `Object.values()` gives the list in order.

### Saved helper code

`lib(name, code)` saves JavaScript helpers to `~/.config/aseprite-mcp/lib/<name>.js`. A later program loads them with a top-level `use("name")` statement. Before the program runs, the daemon puts each used library in front of it, dependencies first, so the functions it declares are in scope.

```js
await lib(
  "style",
  'use("base")\nfunction blob(c, x, y) { c.rect([x, y, 4, 4], INK, { fill: true }) }'
);
// next program:
use("style");
const s = await sprite({ new: [48, 48] });
blob(s.cel("Layer 1"), 10, 10);
```

- `lib(name)` returns the source and `lib()` lists the names. A name has 1 to 40 characters from `a-z`, `0-9`, `_` and `-`.
- The daemon parses the code before it saves it. A syntax error names the line, and nothing is saved.
- A library can `use` other libraries. A missing library or a cycle fails before the program runs.
- An error inside a library names the library and its line. Lines in the program stay as you wrote them.

### Sprite sheets, GIFs and reference images

`s.export(name, opts)` writes a sprite sheet and an animated GIF for apps and previews. A bare name such as `"slime"` goes to the sprites folder.

```js
const s = await sprite();
return await s.export("slime", { scale: 4, gif: true, columns: 4 });
// { sheet: ".../slime.png", json: ".../slime.json", gif: ".../slime.gif", frames: 8, width: 192, height: 192 }
```

- `slime.png` holds every frame, composited from the visible layers and scaled up by `scale` with nearest-neighbor sampling. Frames run left to right; `columns` wraps them into a grid.
- `slime.json` gives each frame's `x`, `y`, `w`, `h` and `duration` in milliseconds, the tags with `from`, `to` and `direction`, the sheet `size` and the `scale`.
- `slime.gif` loops and keeps the frame durations. It has one transparent color and at most 255 other colors.
- `tag: "idle"` exports only that tag's frames. `sheet: false` writes only the GIF.
- `json: "aseprite"` writes Aseprite's own JSON-array data instead, the same as `aseprite -b --sheet --data --format json-array --list-tags --list-slices --list-layers`, so game-engine importers can read it: `frames` with `filename`, `frame`, `sourceSize` and `duration`, and `meta` with `frameTags`, the visible `layers` and the `slices`. As in Aseprite, tags carry `repeat` (a string, only when not 0) and `color`, layers carry `color` and `data` when set, and each layer lists `cels` (`frame`, `opacity`, `zIndex`, `color`, `data`) for the cels with user data or a z-index. Slice bounds, centers and pivots scale with `scale`. As in Aseprite, `meta.scale` is `"1"` and `frameTags` keep the sprite's frame numbers when you export one tag. One field differs: `meta.version` lacks the build suffix Aseprite adds (`1.3.18.6`, not `1.3.18.6-x64`). It needs extension 0.4.0 or later.
- `split: "tags"`, `"layers"` or `"slices"` writes one sheet, JSON and GIF per tag, visible pixel layer or slice, named `<name>-<part>` (`slime-walk.png`). The result lists them in `parts`. A slice sheet crops each frame to the slice. Aseprite's CLI puts split parts into one sheet; here each part gets its own files.
- `layers: ["body", "fx/glow"]` exports only those layer paths. As with Aseprite's `--layer`, a named layer shows even when hidden, and a named group brings its children that are not hidden.
- For game engines without an Aseprite importer, these options place frames exactly as Aseprite's CLI does: `trim: true` (`--trim`: each frame cropped to its opaque pixels, with `spriteSourceSize`, `sourceSize` and `trimmed` in the JSON), `padding: n` (`--shape-padding n --border-padding n`), `extrude: true` (`--extrude`), `mergeDuplicates: true` (`--merge-duplicates`) and `ignoreEmpty: true` (`--ignore-empty`; the default JSON then gives each entry's `frame` number).

`image(path)` loads a PNG, such as a reference drawing, as pixels. It returns `{ image, width, height }` with `read(opts)`, `colors(max)` and `downscale(factor)`. `downscale(4)` turns art drawn at 4x back into one pixel per block. To paste it into a cel, pass the handle (or `{ image: ref.image }`): `c.copy(ref, { x: 8, y: 8 })`. The decoder reads 8-bit PNGs and palette PNGs; it refuses interlaced and 16-bit files.

## Safety

- The daemon listens on loopback addresses only (`127.0.0.1`) by default. With `serve --tailscale`, it also accepts requests that `tailscale serve` forwards for the allowed Tailscale users. With `serve --remote` (or a non-loopback `ASEPRITE_MCP_HTTP_HOST`), it requires `Authorization: Bearer <token>` from remote callers, rejects cross-site browser requests, and keeps `/shutdown` loopback-only.
- Aseprite and the daemon pair with a shared token. Each side proves it knows the token with an HMAC-SHA256 exchange, and the extension checks the server too. The token never crosses the connection, unpaired WebSocket messages are capped at 64 KiB, and browser origins are rejected on the extension socket.
- A program can read and write files only inside the allowed folders: by default `~/Pictures/aseprite-mcp` and the temporary directories. Set `ASEPRITE_MCP_FILE_DIRS` to change it.
- Each program runs in a sandboxed interpreter (`psychoscript`) in a worker thread. Defaults: 60 seconds, 64,000 bytes of output and a 64 MB draft. At the time limit the daemon ends the worker, so a slow regular expression or a blocking call cannot hold up other requests.
- The daemon saves backup copies after each commit and removes old ones by count, age and size.

See [DISCLAIMER.md](DISCLAIMER.md).

## Undo and conflicts

Each program is one undo step in Aseprite. Press Ctrl+Z (Cmd+Z on macOS) to undo the whole program. `setPalette` and `setColorMode` add their own undo steps. The extension records which undo steps the agent made, so `s.undo()` never reverts your stroke unless the agent passes `{ force: true }`.

The program edits a private draft of the sprite. At commit, the daemon compares each cel it wrote with what Aseprite holds now. If you changed the same cel meanwhile, the daemon merges both edits. Where you both changed the same pixel, your edit wins, unless the program had already taken it in: a commit takes in the cels it wrote, and `setPalette`, `setColorMode`, `undo`, `redo`, `changes()` and `sprite()` take in the whole sprite. What the agent draws there later covers your pixels. The commit result reports `merged` cels and `lost` pixels (the agent's). New colors from both of you on an indexed sprite go into the palette together.

An edit that would undo anything else you did since the agent read the sprite stops, changes nothing and tells the agent what you changed: a crop that cuts your new pixels, removing a layer or frame you drew on, moving a frame you drew or erased in, a palette or color mode change that recolors your new pixels, or setting a tag, slice, tile, opacity or duration that you set too. The agent calls `sprite()` again to see the sprite as it is now. Edits that do not touch your work go in, and the result's `warnings` tell the agent what you did meanwhile. After that, the agent can still draw in the same program, but edits that could remove or overwrite anything the sprite already held stop until it calls `sprite()` again.

For this the extension (`0.7.0`) numbers every change of a sprite that Aseprite's undo history records. The daemon sends the number its edit was worked out on, and the extension compares it inside Aseprite's transaction before it changes anything. If the numbers differ, the daemon reads the sprite again and either works the edit out on the new state or stops. After three retries it gives up. With an older extension the daemon instead reads the sprite just before `setPalette`, `setColorMode`, every commit that does more than draw, and every commit on an indexed sprite; what you do in the moment between that and the change, or while a resize goes in, can be lost or go unnamed.

`s.changes()` lists what you drew since the agent last looked. Use `s.selection()` or `rect: "selection"` for "this part".

## Development

The code is TypeScript that Node and Bun run directly; there is no build step for the server.

```sh
npm install
npm test             # node --test
npm run typecheck    # tsc, type check only
npm run check        # Ultracite: oxlint and oxfmt
npm run fix          # apply safe fixes, then rerun the tests
```

`node --test` also runs `test/aseprite.test.ts`. It runs `test/aseprite-handlers.lua` in a real Aseprite in batch mode, and it skips when it cannot find the app. Set `ASEPRITE=/path/to/aseprite` to point to the binary.

`npm run build` writes `dist/aseprite-mcp.aseprite-extension` (currently extension `0.7.0`).

The icon and banner in `assets/` come from `scripts/art.lua`. To draw them again, run `aseprite -b --script scripts/art.lua`. It writes the `.aseprite` sources, scaled PNGs and the animated banner GIF.

### Architecture

See [GLOSSARY.md](GLOSSARY.md) for the domain terms used across the codebase.

| Path | Responsibility |
| --- | --- |
| `bin/aseprite-mcp.ts` | CLI (`serve`, `token`, `status`, `stop`, and stdio MCP proxy) |
| `src/daemon.ts` | HTTP MCP server, loopback/tailnet/remote bearer auth, `/health`, `/shutdown` and `/files` upload and download |
| `src/feedback.ts` | `feedback` tool: hands reports to `agent-feedback`, or spools them |
| `src/program.ts` | `psychoscript` sandbox runtime and the `execute` tool API |
| `src/worker.ts`, `src/worker-entry.ts` | Program Worker: runs programs in a worker thread and ends it at the time limit |
| `src/session.ts` | Sprite Session over `Link` (drafts, diffs, compare-and-swap commits, conflict merges, artist changes) |
| `src/changes.ts` | What changed between two states of a sprite, and whether an edit would undo it |
| `src/slices.ts` | Slice staging, checks and the commit op |
| `src/link.ts`, `src/wire.ts` | Authenticated WebSocket transport and binary frame protocol |
| `src/render.ts`, `src/codecs.ts` | Compositing, Views, Critique Sheets, sprite sheet/GIF export, and PNG/GIF codecs |
| `src/aseprite-json.ts` | Aseprite's own JSON-array sprite sheet data for `export({ json: "aseprite" })` |
| `src/raster.ts`, `src/color.ts` | Native pixel drawing operations and OKLCH/hex color math |
| `src/palettes.ts` | Built-in palette data with each palette's source and author |
| `src/files.ts`, `src/library.ts` | Injectable `Workspace` storage (path sandboxing, tokens, views, inbox, backups, palettes) and saved libraries |
| `src/tailnet.ts` | Tailscale Serve integration and LAN/tailnet address discovery |
| `extension/` | Aseprite Lua plugin (`0.7.0`) |

## License

Public domain under [the Unlicense](LICENSE). Use, copy, change and sell it for any purpose, with no conditions and no attribution needed.

One file has its own licence: `src/blend.ts` ports Aseprite's blend functions and pixman's rounding helpers, so it is under the MIT license, with the copyright and permission notice at the top of the file.
