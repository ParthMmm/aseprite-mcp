// MCP Events (SEP-3415) on 2026-07-28: discovery, poll, filters, live stream and the daemon's artist checks.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { Envelope } from "codemode-kit";

import { startDaemon } from "../src/daemon.ts";
import type { Daemon, Program } from "../src/daemon.ts";
import { emitCommitEvents } from "../src/events.ts";
import { createWorkspace } from "../src/files.ts";
import type { Link, LinkReply, LinkStatus } from "../src/link.ts";
import { createProgramKit } from "../src/program.ts";
import type { CommitInfo } from "../src/program.ts";

const VERSION = JSON.parse(
  readFileSync(`${nodePath.dirname(import.meta.dirname)}/package.json`, "utf-8")
).version;

const commitOf = (
  name: string,
  merged = 0,
  lost = 0
): CommitInfo & { label: string } => ({
  cels: 1,
  label: "program",
  lost,
  merged,
  name,
  pixels: 2,
  sprite: 7,
});

const program: Program = {
  createProgramKit: async (options) => {
    const kit = await createProgramKit(options);
    kit.runner.execute = (code, executeOptions) => {
      const details: {
        commit: CommitInfo[];
        images: string[];
      } = { commit: [], images: [] };
      if (code === "commit") {
        details.commit = [commitOf("hero")];
      } else if (code === "overlap") {
        details.commit = [commitOf("hero", 1, 3)];
        details.images = ["/tmp/first.png", "/tmp/second.png"];
      }
      const envelope: Envelope = {
        details,
        limits: {
          maxOutputBytes: executeOptions?.maxOutputBytes ?? 64_000,
          timeoutMs: executeOptions?.timeoutMs ?? 60_000,
        },
        logs: [],
        ms: 0,
        ok: true,
        toolCalls: [],
        toolCallsDropped: 0,
        truncated: false,
        value: code,
        warnings: [],
      };
      emitCommitEvents(
        (name, payload) => kit.events.emit(name, payload),
        details
      );
      return Promise.resolve({ envelope, pictures: [] });
    };
    return kit;
  },
};

interface PollEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
}

interface PollResult {
  events: PollEvent[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
}

let dir: string;
let daemon: Daemon;
let base: string;
let linkStatus: LinkStatus = {
  aseprite: null,
  connected: false,
  error: null,
  extension: null,
  port: 0,
};
let statusListener: ((status: LinkStatus) => void) | undefined;
let changesResult: (() => unknown) | null = null;

const link: Link = {
  onStatusChange: (listener) => {
    statusListener = listener;
    return () => {
      if (statusListener === listener) {
        statusListener = undefined;
      }
    };
  },
  request<T = unknown>(cmd: string): Promise<LinkReply<T>> {
    if (cmd === "changes") {
      if (!changesResult) {
        return Promise.reject(new Error("Unknown command 'changes'."));
      }
      return Promise.resolve({ blobs: [], result: changesResult() as T });
    }
    return Promise.reject(new Error("Aseprite is not connected."));
  },
  status: () => linkStatus,
};

const setLinkStatus = (next: Partial<LinkStatus>): void => {
  linkStatus = { ...linkStatus, ...next };
  statusListener?.(linkStatus);
};

before(async () => {
  dir = mkdtempSync(nodePath.join(tmpdir(), "mcp-events-"));
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: dir,
    tokenEnv: "t".repeat(48),
    tokenFile: nodePath.join(dir, "token"),
    viewsDir: nodePath.join(dir, "views"),
  });
  const started = await startDaemon({
    httpPort: 0,
    link,
    program,
    version: VERSION,
    workspace,
    wsPort: 0,
  });
  assert.ok(started);
  daemon = started;
  base = `http://127.0.0.1:${daemon.port}`;
});

after(async () => {
  await daemon.close().catch(() => null);
  rmSync(dir, { force: true, recursive: true });
});

const MODERN = "2026-07-28";
const meta = {
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "events-test", version: "0" },
  "io.modelcontextprotocol/protocolVersion": MODERN,
};

const rpc = async (
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1
): Promise<Record<string, unknown>> => {
  const name = params.name ?? params.uri;
  const res = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id,
      jsonrpc: "2.0",
      method,
      params: { ...params, _meta: meta },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-protocol-version": MODERN,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
    },
    method: "POST",
  });
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
};

const poll = async (
  name: string,
  options: {
    arguments?: Record<string, unknown>;
    cursor?: string | null;
    maxEvents?: number;
  } = {}
): Promise<PollResult> => {
  const response = await rpc("events/poll", { name, ...options });
  assert.equal(response.error, undefined, JSON.stringify(response));
  return response.result as PollResult;
};

const bootstrap = async (name: string): Promise<string> => {
  const result = await poll(name, { cursor: null });
  assert.deepEqual(result.events, []);
  assert.equal(result.truncated, false);
  assert.equal(result.hasMore, false);
  return result.cursor;
};

const execute = (code: string) =>
  rpc("tools/call", { arguments: { code }, name: "execute" }, 99);

test("2026-07-28 advertises the events extension; legacy initialize does not", async () => {
  const discover = await rpc("server/discover");
  const result = discover.result as {
    capabilities: { extensions: Record<string, unknown> };
    supportedVersions: string[];
  };
  assert.deepEqual(result.capabilities.extensions, {
    "io.modelcontextprotocol/skills": { directoryRead: true },
    "io.modelcontextprotocol/events": {},
  });
  assert.deepEqual(result.supportedVersions, [MODERN]);

  const initialize = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "events-test", version: "0" },
        protocolVersion: "2025-11-25",
      },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    method: "POST",
  });
  const legacy = (await initialize.json()) as {
    result: { capabilities: { extensions: Record<string, unknown> } };
  };
  assert.deepEqual(legacy.result.capabilities.extensions, {
    "io.modelcontextprotocol/skills": { directoryRead: true },
  });
});

test("events/list describes the three Aseprite event types", async () => {
  const response = await rpc("events/list");
  const result = response.result as {
    events: {
      name: string;
      delivery: string[];
      inputSchema: { additionalProperties?: boolean };
      payloadSchema: { type?: string };
    }[];
  };
  assert.deepEqual(
    result.events.map((event) => event.name),
    [
      "aseprite.sprite.committed",
      "aseprite.link.changed",
      "aseprite.artist.edited",
    ]
  );
  for (const event of result.events) {
    assert.deepEqual(event.delivery, ["poll", "push"]);
    assert.equal(event.inputSchema.additionalProperties, false);
    assert.equal(event.payloadSchema.type, "object");
  }
});

test("events/poll receives committed events and filters by spriteName", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  await execute("commit");
  const result = await poll("aseprite.sprite.committed", { cursor });
  assert.equal(result.events.length, 1);
  const [event] = result.events;
  assert.equal(event.name, "aseprite.sprite.committed");
  assert.equal(new Date(event.timestamp).toISOString(), event.timestamp);
  assert.deepEqual(event.data, {
    imageCount: 0,
    sprites: [{ id: 7, name: "hero" }],
  });
  assert.notEqual(result.cursor, cursor);
  assert.equal(result.truncated, false);

  const other = await poll("aseprite.sprite.committed", {
    arguments: { spriteName: "other" },
    cursor: result.cursor,
  });
  assert.deepEqual(other.events, []);
  await execute("commit");
  const kept = await poll("aseprite.sprite.committed", {
    arguments: { spriteName: "hero" },
    cursor: result.cursor,
  });
  assert.equal(kept.events.length, 1);
});

test("overlap commits emit sprite.committed and artist.edited with merged and lost", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  const artistCursor = await bootstrap("aseprite.artist.edited");
  await execute("overlap");
  const committed = await poll("aseprite.sprite.committed", { cursor });
  assert.deepEqual(committed.events[0]?.data, {
    imageCount: 2,
    lost: 3,
    merged: 1,
    sprites: [{ id: 7, name: "hero" }],
  });
  const edited = await poll("aseprite.artist.edited", { cursor: artistCursor });
  assert.deepEqual(edited.events[0]?.data, {
    lost: 3,
    merged: 1,
    source: "commit",
    spriteId: 7,
    spriteName: "hero",
  });
  const other = await poll("aseprite.artist.edited", {
    arguments: { spriteName: "other" },
    cursor: artistCursor,
  });
  assert.deepEqual(other.events, []);
});

test("link status changes emit aseprite.link.changed and filter by connected", async () => {
  const cursor = await bootstrap("aseprite.link.changed");
  setLinkStatus({
    aseprite: "1.3.18-x64",
    connected: true,
    error: null,
    extension: "0.6.0",
  });
  const connected = await poll("aseprite.link.changed", { cursor });
  assert.equal(connected.events.length, 1);
  assert.deepEqual(connected.events[0]?.data, {
    aseprite: "1.3.18-x64",
    connected: true,
    error: null,
    extension: "0.6.0",
  });
  const filtered = await poll("aseprite.link.changed", {
    arguments: { connected: false },
    cursor: connected.cursor,
  });
  assert.deepEqual(filtered.events, []);
  setLinkStatus({
    aseprite: null,
    connected: false,
    error: "closed",
    extension: null,
  });
  const disconnected = await poll("aseprite.link.changed", {
    cursor: connected.cursor,
  });
  assert.equal(disconnected.events.length, 1);
  assert.equal(disconnected.events[0]?.data.connected, false);
  assert.equal(disconnected.events[0]?.data.error, "closed");
  setLinkStatus({
    aseprite: null,
    connected: false,
    error: null,
    extension: null,
  });
});

test("artist changes checks emit aseprite.artist.edited while connected", async () => {
  setLinkStatus({
    aseprite: "1.3.18",
    connected: true,
    error: null,
    extension: "0.6.0",
  });
  changesResult = null;
  const cursor = await bootstrap("aseprite.artist.edited");
  changesResult = () => ({
    changes: [
      { count: 2, spriteId: 9, spriteName: "mona" },
      { spriteId: 9, spriteName: "mona" },
    ],
  });
  const result = await poll("aseprite.artist.edited", { cursor });
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0]?.data, {
    changeCount: 3,
    source: "changes",
    spriteId: 9,
    spriteName: "mona",
  });
  changesResult = null;
  const empty = await poll("aseprite.artist.edited", { cursor: result.cursor });
  assert.deepEqual(empty.events, []);
});

test("events/stream over 2026-07-28 pushes live events", async () => {
  const controller = new AbortController();
  const response = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: "stream-1",
      jsonrpc: "2.0",
      method: "events/stream",
      params: {
        _meta: meta,
        cursor: null,
        heartbeatMs: 1000,
        name: "aseprite.link.changed",
      },
    }),
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
      "mcp-method": "events/stream",
      "mcp-name": "aseprite.link.changed",
      "mcp-protocol-version": MODERN,
    },
    method: "POST",
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /^text\/event-stream/u
  );
  const { body } = response;
  assert.ok(body);
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const pump = (async () => {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
  })();
  const waitFor = async (needle: string) => {
    const end = Date.now() + 3000;
    while (!text.includes(needle) && Date.now() < end) {
      // oxlint-disable-next-line no-await-in-loop
      await sleep(10);
    }
    assert.ok(text.includes(needle), text);
  };
  await waitFor("notifications/events/active");
  setLinkStatus({
    aseprite: "1.3.18",
    connected: true,
    error: null,
    extension: "0.6.0",
  });
  await waitFor('"aseprite.link.changed"');
  controller.abort();
  await pump.catch(() => {});
});
