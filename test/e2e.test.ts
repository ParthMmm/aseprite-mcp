import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
// End to end through the command MCP clients launch: `aseprite-mcp` (stdio proxy) starts the daemon
// detached and pipes JSON-RPC to it. The daemon runs the fake runtime (test/fixtures/fake-program.ts).
import { test } from "node:test";

import {
  BIN,
  isolatedEnv,
  serve,
  waitForHealth,
} from "./fixtures/daemon-env.ts";

interface Reply {
  id?: number;
  result?: {
    content?: {
      type: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }[];
    tools?: { name: string }[];
  };
  error?: { code: number; message: string };
}

const connectProxy = async (env: NodeJS.ProcessEnv) => {
  const child = spawn(process.execPath, [BIN], {
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const pending = new Map<number, (reply: Reply) => void>();
  let buffer = "";
  child.stdout?.setEncoding("utf-8");
  child.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        const reply = JSON.parse(line) as Reply;
        if (typeof reply.id === "number") {
          pending.get(reply.id)?.(reply);
          pending.delete(reply.id);
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  let id = 0;
  const request = (method: string, params: unknown): Promise<Reply> => {
    id += 1;
    const wanted = id;
    const { promise, resolve } = Promise.withResolvers<Reply>();
    pending.set(wanted, resolve);
    child.stdin?.write(
      `${JSON.stringify({ id: wanted, jsonrpc: "2.0", method, params })}\n`
    );
    return promise;
  };
  const initialized = await request("initialize", {
    capabilities: {},
    clientInfo: { name: "e2e", version: "0" },
    protocolVersion: "2025-11-25",
  });
  assert.ok(initialized.result);
  child.stdin?.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
  );
  return {
    callTool: (name: string, args: unknown): Promise<Reply> =>
      request("tools/call", { arguments: args, name }),
    close: () => child.stdin?.end(),
    listTools: (): Promise<Reply> => request("tools/list", {}),
  };
};

test("the stdio proxy starts a daemon, lists the one tool and inlines views", async (t) => {
  const ctx = await isolatedEnv();
  t.after(() => ctx.cleanup());
  assert.equal(
    await fetch(`${ctx.base}/health`).catch(() => null),
    null,
    "no daemon before the proxy runs"
  );

  const client = await connectProxy(ctx.env);
  const listed = await client.listTools();
  assert.deepEqual(
    listed.result?.tools?.map((tool) => tool.name),
    ["execute", "feedback"]
  );

  const res = await client.callTool("execute", { code: "view" });
  const [text, image] = res.result?.content ?? [];
  const envelope = JSON.parse(text?.text ?? "");
  assert.equal(envelope.ok, true);
  assert.deepEqual(image, {
    data: readFileSync(envelope.details.images[0]).toString("base64"),
    mimeType: "image/png",
    type: "image",
  });

  const { pid } = await waitForHealth(ctx.base);
  client.close();
  const { pid: pidAfter } = await waitForHealth(ctx.base);
  assert.equal(pidAfter, pid, "the daemon outlives the proxy");
});

test("the proxy reuses a running daemon instead of starting another", async (t) => {
  const ctx = await isolatedEnv();
  t.after(() => ctx.cleanup());
  const daemon = serve(ctx.env);
  await waitForHealth(ctx.base);

  const client = await connectProxy(ctx.env);
  const res = await client.callTool("execute", { code: "1" });
  assert.deepEqual(JSON.parse(res.result?.content?.[0]?.text ?? "").value, {
    code: "1",
    connected: false,
  });
  const { pid } = await waitForHealth(ctx.base);
  assert.equal(pid, daemon.child.pid);
  client.close();
});

test("status and stop talk to the daemon", async (t) => {
  const ctx = await isolatedEnv();
  t.after(() => ctx.cleanup());
  const run = (cmd: string) =>
    spawnSync(process.execPath, [BIN, cmd], {
      encoding: "utf-8",
      env: ctx.env,
    });

  assert.equal(run("status").status, 1, "status fails without a daemon");
  const daemon = serve(ctx.env);
  await waitForHealth(ctx.base);
  const status = run("status");
  assert.equal(status.status, 0);
  assert.equal(JSON.parse(status.stdout).pid, daemon.child.pid);
  assert.match(run("stop").stdout, /Stopped/u);
  const { code } = await daemon.exited;
  assert.equal(code, 0);
});
