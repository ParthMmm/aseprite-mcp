// POST /files and GET /files/<area>/<path>: auth, names, traversal, symlinks, size and content types, and the
// `url` that save(), export() and view() return. Uses the real program with test/fake-link.ts.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { encodePng } from "../src/codecs.ts";
import { startDaemon } from "../src/daemon.ts";
import type { Daemon, Program } from "../src/daemon.ts";
import { createWorkspace } from "../src/files.ts";
import * as programModule from "../src/program.ts";
import { createFakeLink } from "./fake-link.ts";
import { readMcp } from "./fixtures/mcp-reply.ts";

const REMOTE_TOKEN = "r".repeat(48);
const TAILNET_HOST = "box.example-tailnet.ts.net:9124";
const PNG = encodePng(2, 1, Uint8Array.of(255, 0, 0, 255, 0, 0, 255, 255));

interface Reply {
  status: number | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** Sends `path` exactly as given (no URL normalisation) with a binary body. */
const send = (
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Buffer | string
): Promise<Reply> => {
  const { promise, resolve, reject } = Promise.withResolvers<Reply>();
  const req = request(
    { headers, host: "127.0.0.1", method, path, port },
    (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d: Buffer) => chunks.push(d));
      res.on("end", () =>
        resolve({
          body: Buffer.concat(chunks),
          headers: res.headers,
          status: res.statusCode,
        })
      );
    }
  );
  // The daemon may answer and close before the whole body is sent.
  req.on("error", (error: NodeJS.ErrnoException) =>
    error.code === "EPIPE" || error.code === "ECONNRESET" ? null : reject(error)
  );
  req.end(body);
  return promise;
};

const json = (r: Reply) => JSON.parse(r.body.toString("utf-8"));
const statusOf = async (reply: Promise<Reply>) => {
  const { status } = await reply;
  return status;
};

let dir: string;
let spritesDir: string;
let viewsDir: string;
let inboxDir: string;
let tempDir: string;
let outside: string;
let daemon: Daemon;
let port: number;
let local: Record<string, string>;

before(async () => {
  dir = mkdtempSync(nodePath.join(tmpdir(), "mcp-files-"));
  spritesDir = nodePath.join(dir, "sprites");
  viewsDir = nodePath.join(dir, "cache", "views");
  inboxDir = nodePath.join(dir, "cache", "inbox");
  tempDir = nodePath.join(dir, "temp");
  outside = nodePath.join(dir, "outside");
  for (const d of [spritesDir, tempDir, outside]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(nodePath.join(outside, "secret.png"), PNG);
  writeFileSync(nodePath.join(tempDir, "other.png"), PNG);
  // The inbox is not listed: image() must still read it.
  const workspace = createWorkspace({
    allowedDirs: [spritesDir, tempDir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir,
    tokenEnv: "t".repeat(48),
    tokenFile: nodePath.join(dir, "token"),
    viewsDir,
  });
  const started = await startDaemon({
    httpHost: "0.0.0.0",
    httpPort: 0,
    link: createFakeLink(),
    // ExecuteResult lacks Envelope's index signature; the CLI loads the program the same way.
    program: programModule as unknown as Program,
    remoteToken: REMOTE_TOKEN,
    tailnet: { host: TAILNET_HOST, users: new Set(["alice@example.com"]) },
    version: "0.0.0",
    workspace,
    wsPort: 0,
  });
  assert.ok(started);
  daemon = started;
  ({ port } = daemon);
  local = { host: `127.0.0.1:${port}` };
});

after(async () => {
  await daemon.close();
  rmSync(dir, { force: true, recursive: true });
});

const inbox = (): string[] => {
  try {
    return readdirSync(inboxDir);
  } catch {
    return [];
  }
};

const upload = (
  name: string,
  body: Buffer | string = PNG,
  headers = local
): Promise<Reply> =>
  send(port, "POST", `/files?name=${encodeURIComponent(name)}`, headers, body);

const execute = async (code: string, headers = local) => {
  const r = await send(
    port,
    "POST",
    "/mcp",
    {
      ...headers,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { arguments: { code }, name: "execute" },
    })
  );
  assert.equal(r.status, 200, r.body.toString());
  const reply = readMcp(r.body.toString("utf-8"));
  assert.ok(reply.result?.content);
  const text = reply.result.content[0]?.text;
  assert.ok(text);
  const envelope = JSON.parse(text);
  assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
  return envelope.value;
};

test("upload: stores raw bytes under a new name in the inbox, and the url downloads the same bytes", async () => {
  const r = await upload("my ref.png");
  assert.equal(r.status, 201, r.body.toString());
  const body = json(r);
  assert.match(body.name, /^[\da-z]+-[\da-f]{8}-my_ref\.png$/u);
  assert.equal(nodePath.dirname(body.path), inboxDir);
  assert.equal(body.bytes, PNG.length);
  assert.equal(body.url, `http://127.0.0.1:${port}/files/inbox/${body.name}`);
  const got = await send(port, "GET", new URL(body.url).pathname, local);
  assert.equal(got.status, 200);
  assert.deepEqual(got.body, PNG);
  assert.equal(got.headers["content-type"], "image/png");
  assert.equal(got.headers["x-content-type-options"], "nosniff");
  assert.match(String(got.headers["content-disposition"]), /^attachment;/u);
  assert.match(String(got.headers["content-security-policy"]), /sandbox/u);
});

test("auth: foreign hosts, missing or wrong bearer tokens and unknown tailnet users are refused on both routes", async () => {
  const count = inbox().length;
  const { name } = json(await upload("auth.png"));
  const path = `/files/inbox/${name}`;
  const refused: [Record<string, string>, number][] = [
    [{ host: `evil.example:${port}` }, 401],
    [{ authorization: `Bearer ${"x".repeat(48)}`, host: "mybox.lan" }, 401],
    [
      { host: TAILNET_HOST, "tailscale-user-login": "mallory@example.com" },
      401,
    ],
    [{ host: TAILNET_HOST }, 401],
    // A loopback caller with a cross-site Origin is refused like on /mcp.
    [{ ...local, origin: "https://evil.example" }, 403],
    [
      {
        authorization: `Bearer ${REMOTE_TOKEN}`,
        host: "mybox.lan",
        "sec-fetch-site": "cross-site",
      },
      403,
    ],
  ];
  const got = await Promise.all(
    refused.map(([headers]) =>
      Promise.all([
        statusOf(upload("x.png", PNG, headers)),
        statusOf(send(port, "GET", path, headers)),
      ])
    )
  );
  assert.deepEqual(
    got,
    refused.map(([, status]) => [status, status])
  );
  assert.equal(inbox().length, count + 1, "refused uploads write nothing");
});

test("auth: remote bearer callers and allowed tailnet users get URLs on their own origin", async () => {
  const remote = {
    authorization: `Bearer ${REMOTE_TOKEN}`,
    host: "mybox.lan:7",
  };
  const r = json(await upload("remote.png", PNG, remote));
  assert.equal(r.url, `http://mybox.lan:7/files/inbox/${r.name}`);
  const proxied = json(
    await upload("tls.png", PNG, { ...remote, "x-forwarded-proto": "https" })
  );
  assert.match(proxied.url, /^https:\/\/mybox\.lan:7\//u);
  const tailnet = {
    host: TAILNET_HOST,
    "tailscale-user-login": "alice@example.com",
  };
  const t = json(await upload("tail.png", PNG, tailnet));
  assert.equal(t.url, `https://${TAILNET_HOST}/files/inbox/${t.name}`);
  const got = await send(port, "GET", `/files/inbox/${t.name}`, tailnet);
  assert.deepEqual(got.body, PNG);
});

test("upload names: folders, traversal, separators, control characters and leading dots are refused", async () => {
  const count = inbox().length;
  const names = [
    "",
    "../x.png",
    "a/b.png",
    "a\\b.png",
    ".hidden.png",
    "x\u0000.png",
    "x\n.png",
    "C:x.png",
    `${"a".repeat(200)}.png`,
  ];
  const statuses = await Promise.all(names.map((n) => statusOf(upload(n))));
  assert.deepEqual(
    statuses,
    names.map(() => 400)
  );
  const noName = await send(port, "POST", "/files", local, PNG);
  assert.equal(noName.status, 400);
  assert.equal(inbox().length, count);
});

test("upload content: unknown extensions, bodies that do not match the extension and form posts get 415", async () => {
  const count = inbox().length;
  assert.equal(await statusOf(upload("page.html", "<script>1</script>")), 415);
  assert.equal(await statusOf(upload("pic.svg", "<svg/>")), 415);
  assert.equal(await statusOf(upload("fake.png", "<html>")), 415);
  assert.equal(await statusOf(upload("fake.aseprite", PNG)), 415);
  const form = await send(
    port,
    "POST",
    "/files?name=a.png",
    { ...local, "content-type": "multipart/form-data; boundary=x" },
    PNG
  );
  assert.equal(form.status, 415);
  assert.equal(inbox().length, count);
  const gif = Buffer.from(
    "GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000;",
    "latin1"
  );
  assert.equal(await statusOf(upload("anim.GIF", gif)), 201);
});

test("upload size: a body over 16 MB gets 413 by Content-Length or by streamed size, and writes nothing", async () => {
  const count = inbox().length;
  const declared = await send(
    port,
    "POST",
    "/files?name=big.png",
    { ...local, "content-length": String(17 * 1024 * 1024) },
    PNG
  );
  assert.equal(declared.status, 413);
  const big = Buffer.concat([PNG, Buffer.alloc(32 * 1024 * 1024)]);
  // No Content-Length: Node sends it chunked.
  const streamed = await send(
    port,
    "POST",
    "/files?name=big.png",
    { ...local, "transfer-encoding": "chunked" },
    big
  );
  assert.equal(streamed.status, 413);
  assert.equal(inbox().length, count);
});

test("download paths: traversal, encoded separators, dot files, unknown areas and folders get 400 or 404", async () => {
  writeFileSync(nodePath.join(spritesDir, ".token"), "secret");
  mkdirSync(nodePath.join(spritesDir, "sub"), { recursive: true });
  writeFileSync(nodePath.join(spritesDir, "sub", "ok.png"), PNG);
  const ok = await send(port, "GET", "/files/sprites/sub/ok.png", local);
  assert.equal(ok.status, 200);
  const cases: [string, number][] = [
    ["/files/sprites/..%2Foutside%2Fsecret.png", 404],
    ["/files/sprites/%2e%2e/outside/secret.png", 404],
    ["/files/sprites/../../outside/secret.png", 404],
    ["/files/sprites/sub%5C..%5C..%5Coutside%5Csecret.png", 404],
    ["/files/sprites/%2Fetc%2Fpasswd", 404],
    ["/files/sprites/ok.png%00", 404],
    ["/files/sprites/.token", 404],
    ["/files/sprites/sub", 404],
    ["/files/sprites/", 404],
    ["/files/temp/other.png", 404],
    [
      `/files/sprites/${encodeURIComponent(nodePath.join(tempDir, "other.png"))}`,
      404,
    ],
    ["/files/sprites/%E0%A4%A", 400],
  ];
  const replies = await Promise.all(
    cases.map(([path]) => send(port, "GET", path, local))
  );
  assert.deepEqual(
    replies.map((r, i) => [cases[i][0], r.status]),
    cases
  );
  for (const r of replies) {
    assert.notDeepEqual(r.body, PNG);
  }
  assert.equal(
    await statusOf(send(port, "PUT", "/files/sprites/sub/ok.png", local)),
    405
  );
  assert.equal(await statusOf(send(port, "GET", "/files", local)), 405);
});

test("download symlinks: a link inside a served folder that points outside it is not served", async () => {
  symlinkSync(
    nodePath.join(outside, "secret.png"),
    nodePath.join(spritesDir, "link.png")
  );
  symlinkSync(outside, nodePath.join(spritesDir, "linkdir"));
  symlinkSync(
    nodePath.join(tempDir, "other.png"),
    nodePath.join(spritesDir, "temp-link.png")
  );
  const links = [
    "/files/sprites/link.png",
    "/files/sprites/linkdir/secret.png",
    "/files/sprites/temp-link.png",
  ];
  const statuses = await Promise.all(
    links.map((path) => statusOf(send(port, "GET", path, local)))
  );
  assert.deepEqual(
    statuses,
    links.map(() => 404)
  );
});

test("programs: image() reads an inbox upload; view(), export() and save() return download URLs", async () => {
  const { path } = json(await upload("ref.png"));
  // The fake link does not write files; save() gets a url only for a file that exists.
  writeFileSync(nodePath.join(spritesDir, "hero.aseprite"), "fake");
  const v = await execute(`
    const ref = await image(${JSON.stringify(path)})
    const s = await sprite({ new: [ref.width, ref.height] })
    s.cel("Layer 1").copy(ref)
    return {
      view: await s.view(),
      exported: await s.export("hero", { gif: true }),
      saved: await s.save("hero"),
      odd: await s.export("odd:name"),
      missing: await s.save("never-written"),
    }
  `);
  const origin = `http://127.0.0.1:${port}`;
  assert.match(
    v.view.url,
    new RegExp(`^${origin}/files/views/[^/]+\\.png$`, "u")
  );
  const viewPng = await send(port, "GET", new URL(v.view.url).pathname, local);
  assert.deepEqual(viewPng.body, readFileSync(v.view.path));
  assert.deepEqual(v.exported.urls, {
    gif: `${origin}/files/sprites/hero.gif`,
    json: `${origin}/files/sprites/hero.json`,
    sheet: `${origin}/files/sprites/hero.png`,
  });
  const sheet = await send(port, "GET", "/files/sprites/hero.json", local);
  assert.equal(sheet.headers["content-type"], "application/json");
  assert.deepEqual(v.saved, {
    path: nodePath.join(spritesDir, "hero.aseprite"),
    url: `${origin}/files/sprites/hero.aseprite`,
  });
  // A name GET would refuse gets no url, though the files exist.
  assert.equal(v.odd.urls, undefined);
  assert.ok(v.odd.sheet);
  assert.deepEqual(v.missing, {
    path: nodePath.join(spritesDir, "never-written.aseprite"),
  });
  // Each split part carries its own URLs.
  const split = await execute(`
    const s = await sprite({ new: [4, 4] })
    s.setFrames(2)
    s.tag("idle", 0, 0)
    s.tag("walk", 1, 1)
    return (await s.export("hero", { split: "tags" })).parts.map((p) => p.urls.sheet)
  `);
  assert.deepEqual(split, [
    `${origin}/files/sprites/hero-idle.png`,
    `${origin}/files/sprites/hero-walk.png`,
  ]);
  // A file in an allowed temp folder is never served.
  writeFileSync(nodePath.join(tempDir, "t.aseprite"), "fake");
  const again = await execute(
    `return await (await sprite()).save(${JSON.stringify(nodePath.join(tempDir, "t.aseprite"))})`
  );
  assert.deepEqual(again, { path: nodePath.join(tempDir, "t.aseprite") });
});

test("inbox pruning keeps the newest uploads and never deletes files the daemon did not store", async () => {
  const own = mkdtempSync(nodePath.join(tmpdir(), "mcp-inbox-"));
  try {
    const workspace = createWorkspace({
      allowedDirs: [],
      autosaveDir: null,
      inboxDir: own,
      inboxKeep: 2,
      libDir: null,
      spritesDir: null,
      viewsDir: nodePath.join(own, "views"),
    });
    writeFileSync(nodePath.join(own, "notes.txt"), "mine");
    const first = await workspace.storeUpload("a.png", PNG);
    await sleep(20);
    const second = await workspace.storeUpload("b.png", PNG);
    await sleep(20);
    const third = await workspace.storeUpload("c.png", PNG);
    assert.deepEqual(
      readdirSync(own).toSorted(),
      [second.name, third.name, "notes.txt"].toSorted()
    );
    assert.notEqual(first.name, second.name);
  } finally {
    rmSync(own, { force: true, recursive: true });
  }
});
