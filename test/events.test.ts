// MCP Events (SEP-3415): capability, discovery, poll, replay, push SSE, heartbeat, cleanup and stdio cancellation.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { startDaemon } from "../src/daemon.ts";
import type { Daemon, Program } from "../src/daemon.ts";
import { EventHub, grantHeartbeatMs } from "../src/events.ts";
import { createWorkspace } from "../src/files.ts";
import type { BackupSprite } from "../src/files.ts";
import type { Link, LinkReply, LinkStatus } from "../src/link.ts";
import { BIN, isolatedEnv, waitForHealth } from "./fixtures/daemon-env.ts";

const VERSION = JSON.parse(
  readFileSync(`${nodePath.dirname(import.meta.dirname)}/package.json`, "utf-8")
).version;

interface TestCommit extends BackupSprite {
  label: string;
  cels: number;
  pixels: number;
  merged: number;
  lost: number;
}

const commitOf = (name: string, merged = 0, lost = 0): TestCommit => ({
  cels: 1,
  label: "program",
  lost,
  merged,
  name,
  pixels: 2,
  sprite: 7,
});

const program: Program = {
  DESCRIPTION: "events test runtime",
  createRuntime: () => ({
    execute(code: string) {
      if (code === "commit") {
        return Promise.resolve({
          commit: [commitOf("hero")],
          images: [],
          ok: true,
          value: code,
        });
      }
      if (code === "overlap") {
        return Promise.resolve({
          commit: [commitOf("hero", 1, 3)],
          images: ["/tmp/first.png", "/tmp/second.png"],
          ok: true,
          value: code,
        });
      }
      return Promise.resolve({ commit: [], images: [], ok: true, value: code });
    },
  }),
};

const SUBSCRIPTION_META = "io.modelcontextprotocol/subscriptionId";

interface PollEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor?: string;
}

interface PollResult {
  resultType: string;
  events: PollEvent[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

interface StreamMessage {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: {
    _meta?: Record<string, unknown>;
    cursor?: string | null;
    heartbeatMs?: number;
    truncated?: boolean;
    eventId?: string;
    data?: Record<string, unknown>;
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data?: unknown };
  result?: unknown;
}

let dir: string;
let daemon: Daemon;
let base: string;
let clock = 1_000_000;
let linkStatus: LinkStatus = {
  aseprite: null,
  connected: false,
  error: null,
  extension: null,
  port: 0,
};
let statusListener: ((status: LinkStatus) => void) | undefined;
let changesResult: (() => unknown) | null = null;
let changesGate: Promise<unknown> | null = null;
const hub = new EventHub({ maxEvents: 4, now: () => clock });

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
      if (changesGate) {
        return changesGate.then(() => ({ blobs: [], result: null as T }));
      }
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
    eventHub: hub,
    httpPort: 0,
    link,
    minHeartbeatMs: 1,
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

const rpc = async (
  method: string,
  params?: unknown,
  id: number | string = 1
): Promise<StreamMessage> => {
  const res = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id,
      jsonrpc: "2.0",
      method,
      ...(params !== undefined && { params }),
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    method: "POST",
  });
  assert.equal(res.status, 200);
  return (await res.json()) as StreamMessage;
};

const poll = async (
  name: string,
  options: {
    arguments?: Record<string, unknown>;
    cursor?: string | null;
    maxAgeMs?: number;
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
  assert.equal(result.nextPollMs, 5000);
  assert.match(result.cursor, /^v1:\d+$/u);
  return result.cursor;
};

const execute = (code: string): Promise<StreamMessage> =>
  rpc("tools/call", { arguments: { code }, name: "execute" }, 99);

test("initialize and server/discover advertise the events extension", async () => {
  const initialize = await rpc("initialize", {
    capabilities: {},
    clientInfo: { name: "events-test", version: "0" },
    protocolVersion: "2025-11-25",
  });
  const caps = (initialize.result as { capabilities: Record<string, unknown> })
    .capabilities;
  assert.deepEqual(caps.extensions, {
    "io.modelcontextprotocol/events": { listChanged: false },
    "io.modelcontextprotocol/skills": { directoryRead: true },
  });

  const discover = await rpc("server/discover", {});
  const result = discover.result as {
    capabilities: { extensions: Record<string, unknown> };
    resultType: string;
  };
  assert.equal(result.resultType, "complete");
  assert.deepEqual(
    result.capabilities.extensions["io.modelcontextprotocol/events"],
    { listChanged: false }
  );
});

test("events/list describes the three Aseprite event types", async () => {
  const response = await rpc("events/list", {});
  const result = response.result as {
    resultType: string;
    events: {
      name: string;
      delivery: string[];
      inputSchema: { additionalProperties?: boolean };
      payloadSchema: Record<string, unknown>;
    }[];
  };
  assert.equal(result.resultType, "complete");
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

test("events/poll bootstraps with a null cursor and receives committed sprite events", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  const initial = await poll("aseprite.sprite.committed", { cursor });
  assert.deepEqual(initial.events, []);
  assert.equal(initial.cursor, cursor);

  await execute("commit");
  const result = await poll("aseprite.sprite.committed", { cursor });
  assert.equal(result.events.length, 1);
  const [event] = result.events;
  assert.match(event?.eventId ?? "", /^aseprite:\d+$/u);
  assert.equal(event?.name, "aseprite.sprite.committed");
  assert.equal(
    new Date(event?.timestamp ?? "").toISOString(),
    event?.timestamp
  );
  assert.deepEqual(event?.data, {
    imageCount: 0,
    sprites: [{ id: 7, name: "hero" }],
  });
  assert.equal("cursor" in (event ?? {}), false);
  assert.notEqual(result.cursor, cursor);
  assert.equal(result.truncated, false);

  const advanced = await poll("aseprite.sprite.committed", {
    arguments: { spriteName: "hero" },
    cursor: result.cursor,
  });
  assert.equal(advanced.events.length, 0, "cursor advanced past the event");
  const filtered = await poll("aseprite.sprite.committed", {
    arguments: { spriteName: "other" },
    cursor: initial.cursor,
  });
  assert.equal(filtered.events.length, 0);

  await execute("commit");
  const filteredOut = await poll("aseprite.sprite.committed", {
    arguments: { spriteName: "other" },
    cursor: result.cursor,
  });
  assert.deepEqual(filteredOut.events, []);
  const kept = await poll("aseprite.sprite.committed", {
    arguments: { spriteName: "hero" },
    cursor: result.cursor,
  });
  assert.equal(kept.events.length, 1);
});

test("overlap commits emit sprite.committed and artist.edited with merged and lost counts", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  const artistCursor = await bootstrap("aseprite.artist.edited");
  await execute("overlap");

  const committed = await poll("aseprite.sprite.committed", { cursor });
  assert.equal(committed.events.length, 1);
  assert.deepEqual(committed.events[0]?.data, {
    imageCount: 2,
    lost: 3,
    merged: 1,
    sprites: [{ id: 7, name: "hero" }],
  });

  const edited = await poll("aseprite.artist.edited", { cursor: artistCursor });
  assert.equal(edited.events.length, 1);
  assert.deepEqual(edited.events[0]?.data, {
    lost: 3,
    merged: 1,
    source: "commit",
    spriteId: 7,
    spriteName: "hero",
  });

  const named = await poll("aseprite.artist.edited", {
    arguments: { spriteName: "hero" },
    cursor: artistCursor,
  });
  assert.equal(named.events.length, 1);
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
    cursor,
  });
  assert.deepEqual(filtered.events, []);

  await execute("commit");
  const from = await poll("aseprite.link.changed", {
    cursor: connected.cursor,
  });
  setLinkStatus({
    aseprite: null,
    connected: false,
    error: "closed",
    extension: null,
  });
  const disconnected = await poll("aseprite.link.changed", {
    cursor: from.cursor,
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

test("maxEvents and hasMore drain a backlog in order", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  clock += 10;
  await execute("commit");
  clock += 10;
  await execute("commit");
  clock += 10;
  await execute("commit");

  const first = await poll("aseprite.sprite.committed", {
    cursor,
    maxEvents: 2,
  });
  assert.equal(first.events.length, 2);
  assert.equal(first.hasMore, true);
  assert.equal(first.truncated, false);
  assert.equal(first.nextPollMs, 5000);

  const second = await poll("aseprite.sprite.committed", {
    cursor: first.cursor,
    maxEvents: 2,
  });
  assert.equal(second.events.length, 1);
  assert.equal(second.hasMore, false);
  assert.equal(second.truncated, false);
  const allIds = [...first.events, ...second.events].map(
    (event) => event.eventId
  );
  assert.equal(new Set(allIds).size, 3);
});

test("maxAgeMs skips old events and marks the poll truncated", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  clock = 2_000_000;
  await execute("commit");
  clock = 2_001_000;
  await execute("commit");

  const all = await poll("aseprite.sprite.committed", { cursor });
  assert.equal(all.events.length, 2);
  assert.equal(all.truncated, false);

  const recent = await poll("aseprite.sprite.committed", {
    cursor,
    maxAgeMs: 500,
  });
  assert.equal(recent.events.length, 1);
  assert.equal(recent.truncated, true);
  assert.equal(recent.events[0]?.timestamp, new Date(2_001_000).toISOString());
});

test("the ring buffer reports truncated for evicted or invalid cursors", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  for (let i = 0; i < 5; i += 1) {
    clock += 1;
    // Emit commits in order so the ring evicts the oldest one.
    // oxlint-disable-next-line no-await-in-loop
    await execute("commit");
  }
  const evicted = await poll("aseprite.sprite.committed", { cursor });
  assert.equal(evicted.truncated, true);
  assert.equal(evicted.hasMore, false);
  assert.ok(evicted.events.length >= 1);
  assert.ok(evicted.events.length <= 4);

  const invalid = await poll("aseprite.sprite.committed", {
    cursor: "not-a-cursor",
  });
  assert.equal(invalid.truncated, true);
  assert.ok(invalid.events.length >= 1);
});

test("events methods return the specified JSON-RPC error codes", async () => {
  const unknown = await rpc("events/poll", {
    cursor: null,
    name: "aseprite.nope",
  });
  assert.equal(unknown.error?.code, -32_023);
  assert.deepEqual(unknown.error?.data, { kind: "event" });

  const badArgs = await rpc("events/poll", {
    arguments: { spriteName: 5 },
    cursor: null,
    name: "aseprite.sprite.committed",
  });
  assert.equal(badArgs.error?.code, -32_602);

  const badLimit = await rpc("events/poll", {
    cursor: null,
    maxEvents: 0,
    name: "aseprite.sprite.committed",
  });
  assert.equal(badLimit.error?.code, -32_602);

  await Promise.all(
    ["events/subscribe", "events/unsubscribe"].map(async (method) => {
      const unsupported = await rpc(method, {
        name: "aseprite.sprite.committed",
      });
      assert.equal(unsupported.error?.code, -32_026, method);
      assert.deepEqual(
        unsupported.error?.data,
        { feature: "deliveryMode", value: "webhook" },
        method
      );
    })
  );

  const badHeartbeat = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: 7,
      jsonrpc: "2.0",
      method: "events/stream",
      params: { heartbeatMs: 0, name: "aseprite.sprite.committed" },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    method: "POST",
  });
  assert.equal(badHeartbeat.status, 200);
  assert.match(
    badHeartbeat.headers.get("content-type") ?? "",
    /application\/json/u
  );
  const badBody = (await badHeartbeat.json()) as StreamMessage;
  assert.equal(badBody.error?.code, -32_602);

  const unknownStream = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: 8,
      jsonrpc: "2.0",
      method: "events/stream",
      params: { name: "aseprite.nope" },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    method: "POST",
  });
  const unknownBody = (await unknownStream.json()) as StreamMessage;
  assert.equal(unknownBody.error?.code, -32_023);
  assert.deepEqual(unknownBody.error?.data, { kind: "event" });
});

interface SseReader {
  messages: StreamMessage[];
  next: (
    predicate: (message: StreamMessage) => boolean,
    timeoutMs?: number
  ) => Promise<StreamMessage>;
}

const createSseReader = (res: Response): SseReader => {
  const messages: StreamMessage[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  let streamError: unknown = null;
  let finished = false;
  const pump = async (): Promise<void> => {
    if (!res.body) {
      finished = true;
      return;
    }
    const reader = res.body.getReader();
    try {
      for (;;) {
        // Parse SSE frames in arrival order.
        // oxlint-disable-next-line no-await-in-loop
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let match = /\r?\n\r?\n/u.exec(buffer);
        while (match) {
          const frame = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          const data = frame
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => {
              const rest = line.slice(5);
              return rest.startsWith(" ") ? rest.slice(1) : rest;
            })
            .join("\n");
          if (data.length > 0) {
            messages.push(JSON.parse(data) as StreamMessage);
          }
          match = /\r?\n\r?\n/u.exec(buffer);
        }
      }
    } catch (error) {
      streamError = error;
    } finally {
      finished = true;
    }
  };
  void pump();
  const next = async (
    predicate: (message: StreamMessage) => boolean,
    timeoutMs = 4000
  ): Promise<StreamMessage> => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const found = messages.find(predicate);
      if (found) {
        return found;
      }
      if (streamError) {
        throw streamError;
      }
      if (finished) {
        throw new Error(`SSE stream ended early: ${JSON.stringify(messages)}`);
      }
      if (Date.now() >= end) {
        throw new Error(
          `Timed out waiting for SSE: ${JSON.stringify(messages)}`
        );
      }
      // oxlint-disable-next-line no-await-in-loop
      await sleep(10);
    }
  };
  return { messages, next };
};

const subscriptionId = (message: StreamMessage): unknown =>
  message.params?._meta?.[SUBSCRIPTION_META];

test("events/stream over HTTP sends active, replays, pushes live events, heartbeats and cleans up on abort", async () => {
  const cursor = await bootstrap("aseprite.sprite.committed");
  clock += 10;
  await execute("commit");

  const controller = new AbortController();
  const response = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: "stream-1",
      jsonrpc: "2.0",
      method: "events/stream",
      params: {
        cursor,
        heartbeatMs: 40,
        name: "aseprite.sprite.committed",
      },
    }),
    headers: {
      accept: "text/event-stream",
      "content-type": "application/json",
    },
    method: "POST",
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /^text\/event-stream; charset=utf-8/u
  );
  assert.equal(response.headers.get("cache-control"), "no-cache");
  assert.equal(response.headers.get("connection"), "keep-alive");
  const sse = createSseReader(response);

  const active = await sse.next(
    (message) => message.method === "notifications/events/active"
  );
  assert.equal(active.params?.cursor, cursor);
  assert.equal(active.params?.truncated, false);
  assert.equal(active.params?.heartbeatMs, 40);
  assert.equal(subscriptionId(active), "stream-1");

  const replayed = await sse.next(
    (message) => message.method === "notifications/events/event"
  );
  assert.equal(replayed.params?.name, "aseprite.sprite.committed");
  assert.equal(subscriptionId(replayed), "stream-1");
  assert.match(String(replayed.params?.cursor), /^v1:\d+$/u);

  clock += 10;
  await execute("commit");
  const live = await sse.next(
    (message) =>
      message.method === "notifications/events/event" &&
      message.params?.eventId !== replayed.params?.eventId
  );
  assert.equal(live.params?.name, "aseprite.sprite.committed");
  assert.equal(subscriptionId(live), "stream-1");

  const heartbeat = await sse.next(
    (message) => message.method === "notifications/events/heartbeat"
  );
  assert.match(String(heartbeat.params?.cursor), /^v1:\d+$/u);
  assert.equal(subscriptionId(heartbeat), "stream-1");

  const subscribersBeforeAbort = hub.subscriberCount;
  assert.ok(subscribersBeforeAbort >= 1);
  controller.abort();
  const cleanupEnd = Date.now() + 1500;
  while (
    hub.subscriberCount >= subscribersBeforeAbort &&
    Date.now() < cleanupEnd
  ) {
    // oxlint-disable-next-line no-await-in-loop
    await sleep(10);
  }
  assert.equal(hub.subscriberCount, subscribersBeforeAbort - 1);
});

const startProxy = (
  env: Record<string, string>
): {
  child: ChildProcess;
  messages: StreamMessage[];
  next: (
    predicate: (message: StreamMessage) => boolean,
    timeoutMs?: number
  ) => Promise<StreamMessage>;
  send: (message: unknown) => void;
} => {
  const child = spawn(process.execPath, [BIN], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const messages: StreamMessage[] = [];
  let buffer = "";
  let finished = false;
  let streamError: unknown = null;
  child.stderr?.on("data", () => {
    /* stderr is diagnostics */
  });
  child.stdout?.setEncoding("utf-8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) {
        try {
          messages.push(JSON.parse(line) as StreamMessage);
        } catch (error) {
          streamError = error;
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  child.once("exit", () => {
    finished = true;
  });
  const next = async (
    predicate: (message: StreamMessage) => boolean,
    timeoutMs = 5000
  ): Promise<StreamMessage> => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const found = messages.find(predicate);
      if (found) {
        return found;
      }
      if (streamError) {
        throw streamError;
      }
      if (finished) {
        throw new Error(`Proxy exited early: ${JSON.stringify(messages)}`);
      }
      if (Date.now() >= end) {
        throw new Error(
          `Timed out waiting for proxy: ${JSON.stringify(messages)}`
        );
      }
      // oxlint-disable-next-line no-await-in-loop
      await sleep(10);
    }
  };
  return {
    child,
    messages,
    next,
    send: (message) => {
      child.stdin?.write(`${JSON.stringify(message)}\n`);
    },
  };
};

test("the stdio proxy runs concurrent event streams and cancels one on notifications/cancelled", async (t) => {
  const ctx = await isolatedEnv();
  t.after(() => ctx.cleanup());
  const proxy = startProxy(ctx.env);
  try {
    await waitForHealth(ctx.base, 10_000);
    proxy.send({
      id: "s1",
      jsonrpc: "2.0",
      method: "events/stream",
      params: {
        cursor: null,
        heartbeatMs: 1000,
        name: "aseprite.sprite.committed",
      },
    });
    proxy.send({
      id: "s2",
      jsonrpc: "2.0",
      method: "events/stream",
      params: {
        cursor: null,
        heartbeatMs: 1000,
        name: "aseprite.link.changed",
      },
    });
    const active1 = await proxy.next(
      (message) =>
        message.method === "notifications/events/active" &&
        subscriptionId(message) === "s1"
    );
    assert.equal(active1.params?.heartbeatMs, 1000);
    const active2 = await proxy.next(
      (message) =>
        message.method === "notifications/events/active" &&
        subscriptionId(message) === "s2"
    );
    assert.equal(active2.params?.heartbeatMs, 1000);

    proxy.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { reason: "done", requestId: "s1" },
    });
    const mark = proxy.messages.length;
    await proxy.next(
      (message) =>
        proxy.messages.indexOf(message) >= mark &&
        message.method === "notifications/events/heartbeat" &&
        subscriptionId(message) === "s2"
    );
    const s2Heartbeat = proxy.messages
      .toReversed()
      .find(
        (message) =>
          message.method === "notifications/events/heartbeat" &&
          subscriptionId(message) === "s2"
      );
    const heartbeatMark = s2Heartbeat
      ? proxy.messages.indexOf(s2Heartbeat) + 1
      : mark;
    // Longer than one heartbeat, so a stream that was not cancelled would have sent one.
    await sleep(1100);
    const tail = proxy.messages.slice(heartbeatMark);
    assert.equal(
      tail.some((message) => subscriptionId(message) === "s1"),
      false,
      "cancelled stream should stop delivering"
    );
    assert.ok(
      proxy.messages
        .slice(mark)
        .some(
          (message) =>
            message.method === "notifications/events/heartbeat" &&
            subscriptionId(message) === "s2"
        ),
      "the other stream stays active"
    );

    proxy.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { reason: "done", requestId: "s2" },
    });
    proxy.child.stdin?.end();
    const exitEnd = Date.now() + 2000;
    while (proxy.child.exitCode === null && Date.now() < exitEnd) {
      // oxlint-disable-next-line no-await-in-loop
      await sleep(10);
    }
    assert.notEqual(proxy.child.exitCode, null);
  } finally {
    proxy.child.kill();
  }
});

test("an invalid cursor falls back to the oldest event and still applies maxAgeMs", () => {
  let now = 1000;
  const fresh = new EventHub({ now: () => now });
  fresh.emit("aseprite.sprite.committed", { imageCount: 0, sprites: [] });
  now = 10_000;
  for (const cursor of ["bogus", "v1:99"]) {
    const polled = fresh.poll({
      arguments: {},
      cursor,
      maxAgeMs: 500,
      maxEvents: 50,
      name: "aseprite.sprite.committed",
    });
    assert.deepEqual(polled.events, [], cursor);
    assert.equal(polled.truncated, true, cursor);
    assert.equal(polled.cursor, "v1:1", cursor);

    const opened = fresh.openStream(
      {
        arguments: {},
        cursor,
        maxAgeMs: 500,
        name: "aseprite.sprite.committed",
      },
      () => null
    );
    opened.unsubscribe();
    assert.deepEqual(opened.replay, [], cursor);
    assert.equal(opened.truncated, true, cursor);
    assert.equal(opened.activeCursor, "v1:1", cursor);
  }
});

test(
  "heartbeats keep flowing while an artist changes check is slow",
  { timeout: 10_000 },
  async () => {
    const gate = Promise.withResolvers<null>();
    changesGate = gate.promise;
    setLinkStatus({
      aseprite: "1.3.18",
      connected: true,
      error: null,
      extension: "0.6.0",
    });
    const controller = new AbortController();
    try {
      const response = await fetch(`${base}/mcp`, {
        body: JSON.stringify({
          id: "slow-check",
          jsonrpc: "2.0",
          method: "events/stream",
          params: {
            cursor: null,
            heartbeatMs: 20,
            name: "aseprite.artist.edited",
          },
        }),
        headers: {
          accept: "text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
        signal: controller.signal,
      });
      const sse = createSseReader(response);
      await sse.next(
        (message) =>
          message.method === "notifications/events/heartbeat" &&
          sse.messages.filter(
            (seen) => seen.method === "notifications/events/heartbeat"
          ).length >= 2,
        3000
      );
    } finally {
      changesGate = null;
      gate.resolve(null);
      controller.abort();
    }
  }
);

test(
  "events/stream refuses streams past the cap and ends open streams on close",
  { timeout: 10_000 },
  async (t) => {
    const capDir = mkdtempSync(nodePath.join(tmpdir(), "mcp-events-cap-"));
    const capped = await startDaemon({
      eventHub: new EventHub(),
      httpPort: 0,
      // Without onStatusChange, so the main daemon keeps the shared status listener.
      link: { request: link.request, status: link.status },
      maxEventStreams: 1,
      program,
      version: VERSION,
      workspace: createWorkspace({
        allowedDirs: [capDir],
        autosaveDir: null,
        libDir: null,
        palettesFile: nodePath.join(capDir, "palettes.json"),
        spritesDir: capDir,
        tokenEnv: "t".repeat(48),
        tokenFile: nodePath.join(capDir, "token"),
        viewsDir: nodePath.join(capDir, "views"),
      }),
      wsPort: 0,
    });
    assert.ok(capped);
    const controller = new AbortController();
    let closed = false;
    t.after(async () => {
      controller.abort();
      if (!closed) {
        await capped.close().catch(() => null);
      }
      rmSync(capDir, { force: true, recursive: true });
    });
    const open = (id: string, signal?: AbortSignal): Promise<Response> =>
      fetch(`http://127.0.0.1:${capped.port}/mcp`, {
        body: JSON.stringify({
          id,
          jsonrpc: "2.0",
          method: "events/stream",
          params: { cursor: null, name: "aseprite.sprite.committed" },
        }),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
        ...(signal && { signal }),
      });
    const first = await open("first", controller.signal);
    const firstSse = createSseReader(first);
    await firstSse.next(
      (message) => message.method === "notifications/events/active"
    );
    const refused = await open("second", AbortSignal.timeout(3000));
    const second = (await refused.json()) as StreamMessage;
    assert.equal(second.error?.code, -32_025);
    assert.deepEqual(second.error?.data, { limit: "subscriptions", max: 1 });

    closed = true;
    await capped.close();
    const final = await firstSse.next((message) => message.id === "first");
    assert.deepEqual(final.result, {
      _meta: { [SUBSCRIPTION_META]: "first" },
      resultType: "complete",
    });
  }
);

test("grantHeartbeatMs clamps to 1 s and 60 s and defaults to 30 s", () => {
  assert.deepEqual(
    [
      grantHeartbeatMs(1),
      grantHeartbeatMs(5000),
      grantHeartbeatMs(10 ** 9),
      grantHeartbeatMs(),
    ],
    [1000, 5000, 60_000, 30_000]
  );
});

test(
  "events/stream drops a client that stops reading once 1 MiB waits in memory",
  { timeout: 10_000 },
  async (t) => {
    const dropDir = mkdtempSync(nodePath.join(tmpdir(), "mcp-events-drop-"));
    const dropHub = new EventHub({ maxEvents: 1 });
    const dropped = await startDaemon({
      eventHub: dropHub,
      httpPort: 0,
      // Without onStatusChange, so the main daemon keeps the shared status listener.
      link: { request: link.request, status: link.status },
      program,
      version: VERSION,
      workspace: createWorkspace({
        allowedDirs: [dropDir],
        autosaveDir: null,
        libDir: null,
        palettesFile: nodePath.join(dropDir, "palettes.json"),
        spritesDir: dropDir,
        tokenEnv: "t".repeat(48),
        tokenFile: nodePath.join(dropDir, "token"),
        viewsDir: nodePath.join(dropDir, "views"),
      }),
      wsPort: 0,
    });
    assert.ok(dropped);
    t.after(async () => {
      await dropped.close().catch(() => null);
      rmSync(dropDir, { force: true, recursive: true });
    });
    const req = httpRequest({
      headers: {
        accept: "text/event-stream",
        "content-type": "application/json",
      },
      host: "127.0.0.1",
      method: "POST",
      path: "/mcp",
      port: dropped.port,
    });
    req.end(
      JSON.stringify({
        id: "slow-reader",
        jsonrpc: "2.0",
        method: "events/stream",
        params: { cursor: null, name: "aseprite.sprite.committed" },
      })
    );
    // The client never reads the body, so the daemon's socket buffer only grows.
    const [res] = (await once(req, "response")) as [IncomingMessage];
    assert.equal(res.statusCode, 200);
    assert.equal(dropHub.subscriberCount, 1);
    const name = "x".repeat(64 * 1024);
    // 64 MiB is far past the 1 MiB cap plus what the kernel socket buffers hold.
    for (let i = 0; i < 1024 && dropHub.subscriberCount > 0; i += 1) {
      dropHub.emit("aseprite.sprite.committed", {
        imageCount: 0,
        sprites: [{ id: i, name }],
      });
    }
    assert.equal(dropHub.subscriberCount, 0, "the stalled stream was dropped");
    // The daemon destroyed the socket, so the client sees the response abort and close.
    const closed = Promise.withResolvers<null>();
    res.on("error", () => null);
    res.on("close", () => closed.resolve(null));
    res.resume();
    await closed.promise;
  }
);

test(
  "the stdio proxy closes the earlier stream when a request id is reused",
  { timeout: 15_000 },
  async (t) => {
    // A fake daemon that holds every events/stream open and records it.
    const streams: ServerResponse[] = [];
    let arrived = Promise.withResolvers<null>();
    const fake = createHttpServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ name: "aseprite-mcp", pid: 0, version: "999.0.0" })
        );
        return;
      }
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk));
      req.on("end", () => {
        const { id } = JSON.parse(body) as { id: string };
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/events/active",
            params: { _meta: { [SUBSCRIPTION_META]: id }, cursor: "v1:0" },
          })}\n\n`
        );
        streams.push(res);
        arrived.resolve(null);
      });
    });
    fake.listen(0, "127.0.0.1");
    await once(fake, "listening");
    const ctx = await isolatedEnv();
    const proxy = startProxy({
      ...ctx.env,
      ASEPRITE_MCP_HTTP_PORT: String((fake.address() as AddressInfo).port),
    });
    t.after(async () => {
      proxy.child.kill();
      fake.closeAllConnections();
      fake.close();
      await ctx.cleanup();
    });
    const open = async (): Promise<ServerResponse> => {
      arrived = Promise.withResolvers<null>();
      proxy.send({
        id: "dup",
        jsonrpc: "2.0",
        method: "events/stream",
        params: { cursor: null, name: "aseprite.sprite.committed" },
      });
      await arrived.promise;
      const res = streams.at(-1);
      assert.ok(res);
      return res;
    };
    const first = await open();
    const firstClosed = once(first, "close");
    const second = await open();
    await firstClosed;
    assert.equal(
      second.destroyed,
      false,
      "the reused id's new stream stays open"
    );
    const secondClosed = once(second, "close");
    proxy.send({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: "dup" },
    });
    await secondClosed;
  }
);
