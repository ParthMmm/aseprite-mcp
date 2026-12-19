// What MCP clients that launch a command (Claude Code, Cursor, ...) run: make sure the daemon is up,
// then pipe stdio JSON-RPC to its /mcp?images=inline endpoint.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

import { compareVersions } from "./link.ts";

const START_WAIT_MS = 5000;
const POLL_MS = 100;
const base = (port: number): string => `http://127.0.0.1:${port}`;

export interface Health {
  name: string;
  pid: number;
  version: string;
  autosave: unknown;
  extension: unknown;
}

export interface ProxyOptions {
  port: number;
  version: string;
  binPath: string;
  log?: (...args: unknown[]) => void;
}

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The daemon's /health, or null when nothing answers on `port`. */
export const health = async (port: number): Promise<Health | null> => {
  try {
    const res = await fetch(`${base(port)}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok ? ((await res.json()) as Health) : null;
  } catch {
    return null;
  }
};

export const shutdown = async (port: number): Promise<boolean> => {
  try {
    const res = await fetch(`${base(port)}/shutdown`, {
      method: "POST",
      signal: AbortSignal.timeout(5000),
    });
    return res.ok;
  } catch {
    return false;
  }
};

// The first truthy answer from `check`, or null once the wait runs out.
const waitFor = async <T>(
  check: () => Promise<T>,
  end = Date.now() + START_WAIT_MS
): Promise<T | null> => {
  if (Date.now() >= end) {
    return null;
  }
  const result = await check();
  if (result) {
    return result;
  }
  await sleep(POLL_MS);
  return waitFor(check, end);
};

/** Converges on one running daemon at least as new as `version`; spawns `node <binPath> serve` detached when needed. */
export const ensureDaemon = async ({
  port,
  version,
  binPath,
  log,
}: ProxyOptions): Promise<Health> => {
  const running = await health(port);
  if (running && compareVersions(version, running.version) <= 0) {
    return running;
  }
  if (running) {
    log?.(
      `Replacing the aseprite-mcp ${running.version} daemon with ${version}.`
    );
    await shutdown(port);
    await waitFor(async () => !(await health(port)));
  }
  spawn(process.execPath, [binPath, "serve"], {
    detached: true,
    env: process.env,
    stdio: "ignore",
  }).unref();
  const started = await waitFor(() => health(port));
  if (!started) {
    throw new Error(
      `The aseprite-mcp daemon did not answer on ${base(port)} within ${START_WAIT_MS / 1000} s. Run \`aseprite-mcp serve\` to see why.`
    );
  }
  return started;
};

const streamKey = (id: string | number): string => `${typeof id}:${String(id)}`;

const cancelRequestId = (msg: JSONRPCMessage): string | number | undefined => {
  if (
    !("method" in msg) ||
    msg.method !== "notifications/cancelled" ||
    !("params" in msg)
  ) {
    return undefined;
  }
  const params = msg.params as unknown;
  if (typeof params !== "object" || params === null) {
    return undefined;
  }
  const { requestId } = params as { requestId?: unknown };
  return typeof requestId === "string" || typeof requestId === "number"
    ? requestId
    : undefined;
};

const isEventsStreamRequest = (
  msg: JSONRPCMessage
): msg is JSONRPCMessage & {
  id: string | number;
  method: "events/stream";
  params?: unknown;
} =>
  "method" in msg &&
  msg.method === "events/stream" &&
  "id" in msg &&
  (typeof msg.id === "string" || typeof msg.id === "number");

const readSse = async (
  body: ReadableStream<Uint8Array>,
  onMessage: (data: string) => Promise<void>
): Promise<void> => {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      // Each SSE chunk must be parsed in order.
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
            const valuePart = line.slice(5);
            return valuePart.startsWith(" ") ? valuePart.slice(1) : valuePart;
          })
          .join("\n");
        if (data.length > 0) {
          // Forward one stream frame before reading the next.
          // oxlint-disable-next-line no-await-in-loop
          await onMessage(data);
        }
        match = /\r?\n\r?\n/u.exec(buffer);
      }
    }
  } finally {
    reader.releaseLock();
  }
};

export const runProxy = async ({
  port,
  version,
  binPath,
  log,
}: ProxyOptions): Promise<void> => {
  await ensureDaemon({ binPath, log, port, version });
  const local = new StdioServerTransport();
  const upstream = new StreamableHTTPClientTransport(
    new URL(`${base(port)}/mcp?images=inline`)
  );
  const eventStreams = new Map<string, AbortController>();

  const openEventStream = async (
    message: JSONRPCMessage & {
      id: string | number;
      method: "events/stream";
      params?: unknown;
    }
  ): Promise<void> => {
    const { id } = message;
    const key = streamKey(id);
    const controller = new AbortController();
    // A reused request id replaces its earlier stream instead of leaking it.
    eventStreams.get(key)?.abort();
    eventStreams.set(key, controller);
    try {
      const response = await fetch(`${base(port)}/mcp?images=inline`, {
        body: JSON.stringify(message),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}${text ? `: ${text}` : ""}`);
      }
      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      if (type.includes("text/event-stream")) {
        if (!response.body) {
          return;
        }
        await readSse(response.body, async (data) => {
          let parsed: JSONRPCMessage;
          try {
            parsed = JSON.parse(data) as JSONRPCMessage;
          } catch (parseError) {
            log?.("Daemon sent invalid SSE JSON:", errorMessage(parseError));
            return;
          }
          await local.send(parsed);
        });
        return;
      }
      const text = await response.text();
      if (text.trim()) {
        await local.send(JSON.parse(text) as JSONRPCMessage);
      }
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError")
      ) {
        return;
      }
      const reason = errorMessage(error);
      log?.("Daemon request failed:", reason);
      await local.send({
        error: {
          code: -32_000,
          message: `aseprite-mcp daemon unreachable: ${reason}`,
        },
        id,
        jsonrpc: "2.0",
      });
      try {
        await ensureDaemon({ binPath, log, port, version });
      } catch (restartError) {
        log?.(errorMessage(restartError));
      }
    } finally {
      if (eventStreams.get(key) === controller) {
        eventStreams.delete(key);
      }
    }
  };

  // The SDK transports take callback properties, not DOM events.
  Object.assign(local, {
    onmessage: async (msg: JSONRPCMessage) => {
      const requestId = cancelRequestId(msg);
      if (requestId !== undefined) {
        const key = streamKey(requestId);
        const controller = eventStreams.get(key);
        if (controller) {
          eventStreams.delete(key);
          controller.abort();
          return;
        }
      }
      if (isEventsStreamRequest(msg)) {
        void openEventStream(msg);
        return;
      }
      try {
        await upstream.send(msg);
      } catch (error) {
        const reason = errorMessage(error);
        log?.("Daemon request failed:", reason);
        if ("method" in msg && "id" in msg && msg.id !== undefined) {
          await local.send({
            error: {
              code: -32_000,
              message: `aseprite-mcp daemon unreachable: ${reason}`,
            },
            id: msg.id,
            jsonrpc: "2.0",
          });
        }
        try {
          await ensureDaemon({ binPath, log, port, version });
        } catch (restartError) {
          log?.(errorMessage(restartError));
        }
      }
    },
  });
  Object.assign(upstream, {
    onerror: (error: Error) => log?.("Daemon transport error:", error.message),
    onmessage: (msg: JSONRPCMessage) => local.send(msg),
  });
  await upstream.start();
  await local.start();
  process.stdin.on("end", () => process.exit(0));
};
