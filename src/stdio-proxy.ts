// What MCP clients that launch a command (Claude Code, Cursor, ...) run: make sure the daemon is up,
// then pipe stdio JSON-RPC to its /mcp?images=inline endpoint. Event streams stay open beside other calls.
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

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

interface JsonRpcMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  [key: string]: unknown;
}

const streamKey = (id: unknown): string => `${typeof id}:${String(id)}`;

const hasId = (message: JsonRpcMessage): boolean =>
  typeof message.id === "string" || typeof message.id === "number";

const cancelRequestId = (message: JsonRpcMessage): unknown => {
  if (message.method !== "notifications/cancelled") {
    return undefined;
  }
  if (typeof message.params !== "object" || message.params === null) {
    return undefined;
  }
  const { requestId } = message.params as { requestId?: unknown };
  return typeof requestId === "string" || typeof requestId === "number"
    ? requestId
    : undefined;
};

const isEventsStreamRequest = (
  message: JsonRpcMessage
): message is JsonRpcMessage & {
  id: string | number;
  method: "events/stream";
} => message.method === "events/stream" && hasId(message);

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

const sendLocal = (message: unknown): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

export const runProxy = async ({
  port,
  version,
  binPath,
  log,
}: ProxyOptions): Promise<void> => {
  await ensureDaemon({ binPath, log, port, version });
  const eventStreams = new Map<string, AbortController>();
  const url = `${base(port)}/mcp?images=inline`;

  const forward = async (message: JsonRpcMessage): Promise<void> => {
    try {
      const response = await fetch(url, {
        body: JSON.stringify(message),
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        method: "POST",
      });
      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(`HTTP ${response.status}${text ? `: ${text}` : ""}`);
      }
      if (type.includes("text/event-stream")) {
        if (response.body) {
          await readSse(response.body, (data) => {
            try {
              sendLocal(JSON.parse(data));
            } catch (parseError) {
              log?.("Daemon sent invalid SSE JSON:", errorMessage(parseError));
            }
            return Promise.resolve();
          });
        }
        return;
      }
      const text = await response.text();
      if (text.trim()) {
        sendLocal(JSON.parse(text));
      }
    } catch (error) {
      const reason = errorMessage(error);
      log?.("Daemon request failed:", reason);
      if (hasId(message) && message.method !== undefined) {
        sendLocal({
          error: {
            code: -32_000,
            message: `aseprite-mcp daemon unreachable: ${reason}`,
          },
          id: message.id,
          jsonrpc: "2.0",
        });
      }
      try {
        await ensureDaemon({ binPath, log, port, version });
      } catch (restartError) {
        log?.(errorMessage(restartError));
      }
    }
  };

  const openEventStream = async (
    message: JsonRpcMessage & { id: string | number; method: "events/stream" }
  ): Promise<void> => {
    const { id } = message;
    const key = streamKey(id);
    const controller = new AbortController();
    eventStreams.get(key)?.abort();
    eventStreams.set(key, controller);
    try {
      const response = await fetch(url, {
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
        await readSse(response.body, (data) => {
          try {
            sendLocal(JSON.parse(data));
          } catch (parseError) {
            log?.("Daemon sent invalid SSE JSON:", errorMessage(parseError));
          }
          return Promise.resolve();
        });
        return;
      }
      const text = await response.text();
      if (text.trim()) {
        sendLocal(JSON.parse(text));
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
      sendLocal({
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

  const onMessage = (message: JsonRpcMessage): void => {
    const requestId = cancelRequestId(message);
    if (requestId !== undefined) {
      const key = streamKey(requestId);
      const controller = eventStreams.get(key);
      if (controller) {
        eventStreams.delete(key);
        controller.abort();
        return;
      }
    }
    if (isEventsStreamRequest(message)) {
      void openEventStream(message);
      return;
    }
    void forward(message);
  };

  let buffer = "";
  process.stdin.setEncoding("utf-8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line.length > 0) {
        try {
          onMessage(JSON.parse(line) as JsonRpcMessage);
        } catch (error) {
          log?.("Invalid stdin JSON:", errorMessage(error));
        }
      }
      newline = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => process.exit(0));
};
