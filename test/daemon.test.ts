import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
// The daemon HTTP/MCP surface tested in-process with an injected Workspace and Link adapter.
import { after, before, test } from "node:test";

import { isLoopbackAddress, startDaemon } from "../src/daemon.ts";
import type { Daemon } from "../src/daemon.ts";
import { createWorkspace } from "../src/files.ts";
import type { Link } from "../src/link.ts";
import { rawRequest, root, waitForHealth } from "./fixtures/daemon-env.ts";
import * as fakeProgram from "./fixtures/fake-program.ts";
import { readMcp } from "./fixtures/mcp-reply.ts";

const VERSION = JSON.parse(
  readFileSync(`${root}/package.json`, "utf-8")
).version;

const disconnectedLink = (): Link => ({
  request: () => Promise.reject(new Error("not connected")),
  status: () => ({
    connected: false,
    error: null,
    extension: null,
    port: 0,
  }),
});

let dir: string;
let viewsDir: string;
let daemon: Daemon;
let base: string;
let shutdownCalled = false;

interface Block {
  type: string;
  text: string;
  data?: string;
  mimeType?: string;
}
const blocks = (res: unknown) => (res as { content: Block[] }).content;

before(async () => {
  dir = mkdtempSync(nodePath.join(tmpdir(), "mcp-daemon-"));
  viewsDir = nodePath.join(dir, "views");
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: dir,
    tokenEnv: "t".repeat(48),
    tokenFile: nodePath.join(dir, "token"),
    viewsDir,
  });
  const started = await startDaemon({
    httpPort: 0,
    link: disconnectedLink(),
    onShutdown: () => {
      shutdownCalled = true;
    },
    program: fakeProgram,
    version: VERSION,
    workspace,
    wsPort: 0,
  });
  assert.ok(started);
  daemon = started;
  base = `http://127.0.0.1:${daemon.port}`;
});

after(async () => {
  if (!shutdownCalled) {
    await daemon.close().catch(() => null);
  }
  rmSync(dir, { force: true, recursive: true });
});

const post = async (
  method: string,
  params: unknown,
  headers: Record<string, string> = {},
  query = ""
) => {
  const res = await fetch(`${base}/mcp${query}`, {
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...headers,
    },
    method: "POST",
  });
  return {
    body: readMcp(await res.text()) as {
      result?: Record<string, unknown>;
      error?: { code: number; message: string };
    },
    status: res.status,
  };
};

const connect = (query = "") => ({
  close: async () => {},
  callTool: async ({
    arguments: args,
    name,
  }: {
    arguments: unknown;
    name: string;
  }) => {
    const { body } = await post(
      "tools/call",
      { arguments: args, name },
      {},
      query
    );
    if (body.error) {
      throw new Error(body.error.message);
    }
    return body.result as { content: Block[]; isError?: boolean };
  },
  listTools: async () => {
    const { body } = await post("tools/list", {});
    const result = body.result as {
      tools: {
        description: string;
        inputSchema: { properties: object; required: string[] };
        name: string;
      }[];
    };
    return { tools: result.tools };
  },
});

const rawGet = async (path: string, headers: Record<string, string>) => {
  const { status } = await rawRequest(daemon.port, "GET", path, headers);
  return status;
};

test("/health reports version, pid and the extension status", async () => {
  const h = await waitForHealth(base);
  assert.equal(h.version, VERSION);
  assert.equal(h.pid, process.pid);
  assert.deepEqual(h.extension, {
    connected: false,
    error: null,
    extension: null,
    port: 0,
  });
});

test("tools/list shows execute and feedback", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => ({
      name: t.name,
      required: t.inputSchema.required,
    })),
    [
      { name: "execute", required: ["code"] },
      { name: "feedback", required: ["kind", "text"] },
    ]
  );
  assert.match(tools[0]?.description ?? "", /Run one JavaScript program/u);
});

test("initialize answers 2025 clients, while modern 2026-07-28 requests need no initialize", async () => {
  for (const protocolVersion of ["2025-11-25", "2024-01-01"]) {
    // oxlint-disable-next-line no-await-in-loop
    const { body, status } = await post("initialize", {
      capabilities: {},
      clientInfo: { name: "version-test", version: "0" },
      protocolVersion,
    });
    assert.equal(status, 200);
    assert.equal(body.result?.protocolVersion, "2025-11-25");
  }
  const modern = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        },
        arguments: { code: "1" },
        name: "execute",
      },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-name": "execute",
      "mcp-protocol-version": "2026-07-28",
    },
    method: "POST",
  });
  assert.equal(modern.status, 200);
  const body = readMcp(await modern.text()) as {
    result?: { structuredContent?: { value?: unknown } };
  };
  assert.deepEqual(body.result?.structuredContent?.value, {
    code: "1",
    connected: false,
  });
});

test("server/discover advertises 2026-07-28, and modern requests use it", async () => {
  const meta = {
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  };
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "mcp-method": "server/discover",
    "mcp-protocol-version": "2026-07-28",
  };
  const discover = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "server/discover",
      params: { _meta: meta },
    }),
    headers,
    method: "POST",
  });
  const body = readMcp(await discover.text()) as {
    result?: { supportedVersions: string[] };
  };
  assert.deepEqual(body.result?.supportedVersions, ["2026-07-28"]);
  const listed = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: 2,
      jsonrpc: "2.0",
      method: "tools/list",
      params: { _meta: meta },
    }),
    headers: { ...headers, "mcp-method": "tools/list" },
    method: "POST",
  });
  assert.equal(listed.status, 200);
  const listing = readMcp(await listed.text()) as {
    result?: { tools: { name: string }[] };
  };
  assert.deepEqual(
    listing.result?.tools.map((tool) => tool.name),
    ["execute", "feedback"]
  );
});

test("feedback rejects an unknown kind", async () => {
  const client = await connect();
  const result = await client.callTool({
    arguments: { kind: "rant", text: "x" },
    name: "feedback",
  });
  assert.equal(result.isError, true);
  assert.match(
    result.content.map((block) => block.text).join(" "),
    /kind|validation/u
  );
  await client.close();
});

test("execute returns the envelope as one JSON text block, image paths in details without image blocks", async () => {
  const client = await connect();
  const res = await client.callTool({
    arguments: { code: "view" },
    name: "execute",
  });
  assert.equal(blocks(res).length, 1);
  const envelope = JSON.parse(blocks(res)[0]?.text ?? "");
  assert.equal(envelope.ok, true);
  assert.equal(envelope.ms, 0);
  assert.deepEqual(envelope.value, { code: "view", connected: false });
  assert.deepEqual(envelope.details.commit, []);
  assert.equal(envelope.details.images.length, 1);
  assert.ok(envelope.details.images[0].startsWith(viewsDir));
  await client.close();
});

test("execute passes timeoutMs to the program and refuses one that is not a positive number", async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const schema = tools.find((t) => t.name === "execute")?.inputSchema;
  assert.deepEqual(Object.keys(schema?.properties ?? {}), [
    "code",
    "timeoutMs",
  ]);
  const res = await client.callTool({
    arguments: { code: "1", timeoutMs: 250 },
    name: "execute",
  });
  assert.deepEqual(JSON.parse(blocks(res)[0]?.text ?? "").value, {
    code: "1",
    connected: false,
    timeoutMs: 250,
  });
  for (const timeoutMs of [0, -5, "300"]) {
    // oxlint-disable-next-line no-await-in-loop
    const result = await client.callTool({
      arguments: { code: "1", timeoutMs },
      name: "execute",
    });
    assert.equal(result.isError, true);
    assert.match(
      result.content.map((block) => block.text).join(" "),
      /timeoutMs|validation/u
    );
  }
  await client.close();
});

test("a failed program is an MCP tool error; a successful one is not", async () => {
  const client = await connect();
  const failed = await client.callTool({
    arguments: { code: "throw" },
    name: "execute",
  });
  assert.equal(failed.isError, true);
  assert.equal(
    JSON.parse(blocks(failed)[0]?.text ?? "").error.message,
    "Error: boom"
  );
  const ok = await client.callTool({
    arguments: { code: "1" },
    name: "execute",
  });
  assert.notEqual(ok.isError, true);
  await client.close();
});

test("?images=inline adds one PNG image block per view", async () => {
  const client = await connect("?images=inline");
  const res = await client.callTool({
    arguments: { code: "view" },
    name: "execute",
  });
  const [text, image] = blocks(res);
  const [path] = JSON.parse(text?.text ?? "").details.images;
  assert.deepEqual(image, {
    data: readFileSync(path).toString("base64"),
    mimeType: "image/png",
    type: "image",
  });
  assert.equal(blocks(res).length, 2);
  const plain = await client.callTool({
    arguments: { code: "1" },
    name: "execute",
  });
  assert.equal(blocks(plain).length, 1, "no views, no image blocks");
  await client.close();
});

test("a second daemon on the same port returns null and the first keeps serving", async () => {
  const second = await startDaemon({
    httpPort: daemon.port,
    link: disconnectedLink(),
    program: fakeProgram,
    version: VERSION,
    workspace: createWorkspace({ autosaveDir: null, viewsDir }),
    wsPort: 0,
  });
  assert.equal(second, null);
  const { pid } = await waitForHealth(base);
  assert.equal(pid, process.pid);
});

test("foreign Host headers and non-loopback Origins are rejected", async () => {
  const { port } = daemon;
  assert.equal(await rawGet("/health", { host: `127.0.0.1:${port}` }), 200);
  assert.equal(
    await rawGet("/health", {
      host: `localhost:${port}`,
      origin: "http://localhost:3000",
    }),
    200
  );
  assert.equal(await rawGet("/health", { host: `evil.example:${port}` }), 403);
  assert.equal(
    await rawGet("/health", {
      host: `127.0.0.1:${port}`,
      origin: "https://evil.example",
    }),
    403
  );
  assert.equal(await rawGet("/health", { host: `127.0.0.1:${port + 1}` }), 403);
  // Extension methods the daemon answers itself sit behind the same Host check.
  for (const method of [
    "skills/list",
    "resources/directory/read",
    "events/poll",
    "events/stream",
  ]) {
    // oxlint-disable-next-line no-await-in-loop
    const res = await rawRequest(
      port,
      "POST",
      "/mcp",
      { "content-type": "application/json", host: `evil.example:${port}` },
      { id: 1, jsonrpc: "2.0", method, params: {} }
    );
    assert.equal(res.status, 403, method);
  }
});

test("POST /shutdown stops the daemon cleanly", async () => {
  const res = await fetch(`${base}/shutdown`, { method: "POST" });
  assert.equal(res.status, 200);
  assert.equal(shutdownCalled, true);
  const down = await fetch(`${base}/health`).catch(() => null);
  assert.equal(down, null);
});

test("isLoopbackAddress distinguishes loopback from network addresses", () => {
  for (const addr of [
    "127.0.0.1",
    "127.0.0.42",
    "::1",
    "[::1]",
    "::ffff:127.0.0.1",
    "localhost",
  ]) {
    assert.equal(isLoopbackAddress(addr), true, addr);
  }
  for (const addr of [
    "0.0.0.0",
    "::",
    "100.64.0.1",
    "192.168.1.5",
    "::ffff:10.0.0.1",
    "",
    undefined,
  ]) {
    assert.equal(isLoopbackAddress(addr), false, String(addr));
  }
});

test("startDaemon refuses a non-loopback HTTP host without a remote token, or a short token", async () => {
  const workspace = createWorkspace({ autosaveDir: null, viewsDir });
  await assert.rejects(
    startDaemon({
      httpHost: "0.0.0.0",
      httpPort: 0,
      link: disconnectedLink(),
      program: fakeProgram,
      version: VERSION,
      workspace,
      wsPort: 0,
    }),
    /requires a remote token/u
  );
  await assert.rejects(
    startDaemon({
      httpHost: "0.0.0.0",
      httpPort: 0,
      link: disconnectedLink(),
      program: fakeProgram,
      remoteToken: "short",
      version: VERSION,
      workspace,
      wsPort: 0,
    }),
    /at least 16 characters/u
  );
});

test("remote bearer mode authenticates remote callers, inlines views, blocks cross-site requests and refuses shutdown", async () => {
  const remoteToken = "r".repeat(48);
  const remoteDir = mkdtempSync(nodePath.join(tmpdir(), "mcp-remote-"));
  const remoteViewsDir = nodePath.join(remoteDir, "views");
  const workspace = createWorkspace({
    allowedDirs: [remoteDir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(remoteDir, "palettes.json"),
    spritesDir: remoteDir,
    tokenEnv: "t".repeat(48),
    tokenFile: nodePath.join(remoteDir, "token"),
    viewsDir: remoteViewsDir,
  });
  const remoteDaemon = await startDaemon({
    httpHost: "0.0.0.0",
    httpPort: 0,
    link: disconnectedLink(),
    program: fakeProgram,
    remoteToken,
    version: VERSION,
    workspace,
    wsPort: 0,
  });
  assert.ok(remoteDaemon);
  const { port } = remoteDaemon;
  const remoteHost = `mybox.lan:${port}`;
  try {
    // Loopback callers still work without a bearer token and get paths only.
    const localHealth = await rawRequest(port, "GET", "/health", {
      host: `127.0.0.1:${port}`,
    });
    assert.equal(localHealth.status, 200);

    // Non-loopback Host without or with wrong bearer token gets 401 + WWW-Authenticate.
    const missing = await rawRequest(port, "GET", "/health", {
      host: remoteHost,
    });
    assert.equal(missing.status, 401);
    assert.equal(missing.headers["www-authenticate"], "Bearer");

    const wrong = await rawRequest(port, "GET", "/health", {
      authorization: `Bearer ${"x".repeat(48)}`,
      host: remoteHost,
    });
    assert.equal(wrong.status, 401);

    // Valid bearer token accesses /health and gets inline PNG blocks on /mcp.
    const okHealth = await rawRequest(port, "GET", "/health", {
      authorization: `Bearer ${remoteToken}`,
      host: remoteHost,
    });
    assert.equal(okHealth.status, 200);

    const mcp = await rawRequest(
      port,
      "POST",
      "/mcp",
      {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${remoteToken}`,
        "content-type": "application/json",
        host: remoteHost,
      },
      {
        id: 1,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { code: "view" }, name: "execute" },
      }
    );
    assert.equal(mcp.status, 200, mcp.body);
    const reply = readMcp(mcp.body);
    assert.ok(reply.result);
    const [text, image, ...extra] = reply.result.content as Block[];
    const [imgPath] = JSON.parse(text?.text ?? "").details.images;
    assert.deepEqual(image, {
      data: readFileSync(imgPath).toString("base64"),
      mimeType: "image/png",
      type: "image",
    });
    assert.deepEqual(extra, []);

    // Extension methods the daemon answers itself get the same auth checks as the SDK handler.
    const extensionCalls = [
      { method: "skills/list", params: {} },
      {
        method: "skills/get",
        params: { uri: "skill://aseprite/aseprite-codemode/SKILL.md" },
      },
      {
        method: "resources/directory/read",
        params: { uri: "skill://aseprite" },
      },
      {
        method: "resources/read",
        params: { uri: "skill://aseprite/aseprite-codemode/SKILL.md" },
      },
      { method: "server/discover", params: {} },
      {
        method: "events/poll",
        params: { cursor: null, name: "aseprite.sprite.committed" },
      },
      {
        method: "events/stream",
        params: { cursor: null, name: "aseprite.sprite.committed" },
      },
    ];
    const jsonHeaders = {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    };
    for (const { method, params } of extensionCalls) {
      const body = { id: 1, jsonrpc: "2.0", method, params };
      // oxlint-disable-next-line no-await-in-loop
      const noToken = await rawRequest(
        port,
        "POST",
        "/mcp",
        { ...jsonHeaders, host: remoteHost },
        body
      );
      assert.equal(noToken.status, 401, method);
      // oxlint-disable-next-line no-await-in-loop
      const badToken = await rawRequest(
        port,
        "POST",
        "/mcp",
        {
          ...jsonHeaders,
          authorization: `Bearer ${"x".repeat(48)}`,
          host: remoteHost,
        },
        body
      );
      assert.equal(badToken.status, 401, method);
      // oxlint-disable-next-line no-await-in-loop
      const crossOrigin = await rawRequest(
        port,
        "POST",
        "/mcp",
        {
          ...jsonHeaders,
          authorization: `Bearer ${remoteToken}`,
          host: remoteHost,
          origin: "https://evil.example",
        },
        body
      );
      assert.equal(crossOrigin.status, 403, method);
    }
    const skills = await rawRequest(
      port,
      "POST",
      "/mcp",
      {
        ...jsonHeaders,
        authorization: `Bearer ${remoteToken}`,
        host: remoteHost,
        "mcp-method": "skills/list",
        "mcp-protocol-version": "2026-07-28",
      },
      {
        id: 1,
        jsonrpc: "2.0",
        method: "skills/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          },
        },
      }
    );
    assert.equal(skills.status, 200, skills.body);
    assert.equal(readMcp(skills.body).result?.skills?.length, 1);

    // Cross-site Origin and Sec-Fetch-Site are rejected even with a valid bearer token.
    const foreignOrigin = await rawRequest(port, "GET", "/health", {
      authorization: `Bearer ${remoteToken}`,
      host: remoteHost,
      origin: "https://evil.example",
    });
    assert.equal(foreignOrigin.status, 403);

    const crossSite = await rawRequest(port, "GET", "/health", {
      authorization: `Bearer ${remoteToken}`,
      host: remoteHost,
      "sec-fetch-site": "cross-site",
    });
    assert.equal(crossSite.status, 403);

    // Remote bearer callers cannot stop the daemon.
    const stop = await rawRequest(port, "POST", "/shutdown", {
      authorization: `Bearer ${remoteToken}`,
      host: remoteHost,
    });
    assert.equal(stop.status, 403);
  } finally {
    await remoteDaemon.close();
    rmSync(remoteDir, { force: true, recursive: true });
  }
});
