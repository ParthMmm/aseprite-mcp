// The one aseprite-mcp process per machine. Binding the HTTP port is the lock: a second daemon finds it
// taken and stops. Routes: POST /mcp (stateless MCP: execute and feedback), GET /health, POST /shutdown,
// POST /files (upload to the inbox) and GET /files/<area>/<path> (download from the sprites, views or inbox folder).
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdir, open, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";

import {
  checkArtistChanges,
  cursorFor,
  ErrorCodes,
  eventsListResult,
  EventHub,
  EVENTS_CAPABILITY,
  EVENTS_EXTENSION,
  grantHeartbeatMs,
  MIN_HEARTBEAT_MS,
  HEARTBEAT_META_KEY,
  validateEventsListParams,
  validatePollParams,
  validateStreamParams,
} from "./events.ts";
import type { EventOccurrence } from "./events.ts";
import {
  FEEDBACK_DESCRIPTION,
  FEEDBACK_KINDS,
  submitFeedback,
} from "./feedback.ts";
import type { FeedbackKind } from "./feedback.ts";
import { createWorkspace, UploadError } from "./files.ts";
import type { BackupSprite, Workspace } from "./files.ts";
import { createLink } from "./link.ts";
import type { Link } from "./link.ts";
import type { ExecuteOptions, RuntimeOptions } from "./program.ts";
import { RpcError } from "./rpc.ts";
import { DEFAULT_LIMITS } from "./runtime-options.ts";
import {
  getSkill,
  listSkills,
  listSkillResources,
  readSkillDirectory,
  readSkillResource,
  SKILLS_CAPABILITY,
  SKILLS_EXTENSION,
  SKILL_URI,
} from "./skills.ts";
import type { Tailnet } from "./tailnet.ts";

export type { ExecuteOptions, RuntimeOptions } from "./program.ts";

const HOST = "127.0.0.1";
const MAX_BODY = 16 * 1024 * 1024;
// Download types come from the extension only; anything else is served as bytes.
const FILE_TYPES: Record<string, string> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".png": "image/png",
};
const HOST_HEADER = /^(?:[\w.-]+|\[[\da-f:.]+\])(?::\d{1,5})?$/iu;
const MIN_REMOTE_TOKEN = 16;
const INSTRUCTIONS = `Draw in the user's running Aseprite: send a JavaScript program to execute. Load the aseprite-codemode MCP skill (${SKILL_URI}) for the full workflow and API references; help(topic) inside a program returns the same reference text as a fallback. Report a bug, a confusing step, a missing feature or something that worked well with the feedback tool.`;
const CAPABILITIES = {
  extensions: {
    [EVENTS_EXTENSION]: { ...EVENTS_CAPABILITY },
    [SKILLS_EXTENSION]: { ...SKILLS_CAPABILITY },
  },
  resources: {},
  tools: {},
};
const CUSTOM_METHODS = new Set([
  "events/list",
  "events/poll",
  "events/stream",
  "events/subscribe",
  "events/unsubscribe",
  "resources/directory/read",
  "resources/list",
  "resources/read",
  "server/discover",
  "skills/get",
  "skills/list",
]);
const DISCOVER_CACHE_MS = 300_000;
const MAX_EVENT_STREAMS = 64;
// A stream whose client stops reading is closed once this much output waits in memory.
const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/u;
const BEARER = /^bearer\s+(?<token>\S+)$/iu;

export interface Envelope {
  ok: boolean;
  images?: string[];
  commit?: BackupSprite[];
  [key: string]: unknown;
}

export interface Runtime {
  execute: (code: string, options?: ExecuteOptions) => Promise<Envelope>;
}

export interface Program {
  createRuntime: (options: RuntimeOptions) => Runtime;
  DESCRIPTION: string;
}

type Access = "loopback" | "tailnet" | "remote";

type RequestAuth = { access: Access } | { status: 401 | 403; error: string };

export interface DaemonOptions {
  program: Program;
  workspace?: Workspace;
  link?: Link;
  eventHub?: EventHub;
  /** Cap on open events/stream requests; past it a stream request gets ResourceExhausted. */
  maxEventStreams?: number;
  /** Floor for a granted events/stream heartbeat; tests lower it. */
  minHeartbeatMs?: number;
  tailnet?: Tailnet | null;
  httpHost?: string;
  remoteToken?: string | null;
  version: string;
  httpPort: number;
  wsPort: number;
  onShutdown?: () => void;
  log?: (...args: unknown[]) => void;
}

export interface Daemon {
  close: () => Promise<void>;
  port: number;
}

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

interface ServerSetup {
  version: string;
  description: string;
  execute: (code: string, options?: ExecuteOptions) => Promise<Envelope>;
  baseUrl?: string;
}

const ignore = (): null => null;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** True when `address` is a loopback host or IP (IPv4 127.0.0.0/8, ::1, IPv4-mapped loopback, or localhost). */
export const isLoopbackAddress = (address: string | undefined): boolean => {
  if (!address) {
    return false;
  }
  const clean = address
    .trim()
    .toLowerCase()
    .replaceAll(/^\[|\]$/gu, "")
    .replace(/^::ffff:/u, "");
  return clean === "localhost" || clean === "::1" || LOOPBACK_IPV4.test(clean);
};

const loopbackOrigin = (origin: string | undefined): boolean => {
  if (origin === undefined) {
    return true;
  }
  try {
    const url = new URL(origin);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      LOOPBACK.has(url.hostname)
    );
  } catch {
    return false;
  }
};

const fetchSiteAllowed = (value: string | string[] | undefined): boolean =>
  value === undefined ||
  (typeof value === "string" &&
    (value === "" || value === "same-origin" || value === "none"));

const remoteOriginAllowed = (
  origin: string | undefined,
  host: string | undefined
): boolean =>
  origin === undefined ||
  (typeof host === "string" &&
    host.length > 0 &&
    (origin === `http://${host}` || origin === `https://${host}`));

const bearerToken = (header: string | undefined): string | null => {
  if (!header) {
    return null;
  }
  const match = BEARER.exec(header.trim());
  return match?.groups?.token ?? null;
};

const secretsEqual = (expected: string, given: string | null): boolean => {
  if (!given) {
    return false;
  }
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
};

// DNS rebinding, cross-site requests and remote authentication:
// 1. Direct loopback peers with a loopback Host and Origin (never proxied).
// 2. Allowed Tailscale users forwarded by local `tailscale serve`.
// 3. Callers presenting the remote Bearer token (when remote access is enabled).
const classifyRequest = (
  req: IncomingMessage,
  port: number,
  tailnet: Tailnet | null,
  remoteToken: string | null
): RequestAuth => {
  const { host, origin } = req.headers;
  const peerIsLoopback = isLoopbackAddress(req.socket.remoteAddress);
  // `tailscale serve` passes the caller's Host header through unchanged, so a proxied request can claim a
  // loopback Host. The proxy always adds X-Forwarded-For.
  const proxied = req.headers["x-forwarded-for"] !== undefined;
  const loopbackHost =
    host === `127.0.0.1:${port}` ||
    host === `localhost:${port}` ||
    host === `[::1]:${port}`;
  if (peerIsLoopback && !proxied && loopbackHost) {
    return loopbackOrigin(origin) &&
      fetchSiteAllowed(req.headers["sec-fetch-site"])
      ? { access: "loopback" }
      : {
          error: "Cross-origin browser requests are not allowed.",
          status: 403,
        };
  }
  if (tailnet && peerIsLoopback && host === tailnet.host) {
    const login = req.headers["tailscale-user-login"];
    const allowedUser = typeof login === "string" && tailnet.users.has(login);
    const tailnetOrigin =
      origin === undefined || origin === `https://${tailnet.host}`;
    if (
      allowedUser &&
      tailnetOrigin &&
      fetchSiteAllowed(req.headers["sec-fetch-site"])
    ) {
      return { access: "tailnet" };
    }
  }
  if (remoteToken) {
    if (!(
      fetchSiteAllowed(req.headers["sec-fetch-site"]) &&
      remoteOriginAllowed(origin, host)
    )) {
      return {
        error: "Cross-origin browser requests are not allowed.",
        status: 403,
      };
    }
    if (secretsEqual(remoteToken, bearerToken(req.headers.authorization))) {
      return { access: "remote" };
    }
    return {
      error: "Missing or invalid bearer token.",
      status: 401,
    };
  }
  return {
    error:
      "Only loopback callers and allowed Tailscale users may use aseprite-mcp.",
    status: 403,
  };
};

const sendJson = (
  res: ServerResponse,
  status: number,
  body: unknown,
  headers?: Record<string, string>
): void => {
  res
    .writeHead(status, { "content-type": "application/json", ...headers })
    .end(JSON.stringify(body));
};

/** The origin the caller used to reach the daemon, or undefined when its Host header is missing or odd. */
const callerOrigin = (
  req: IncomingMessage,
  access: Access,
  tailnet: Tailnet | null
): string | undefined => {
  if (access === "tailnet" && tailnet) {
    return `https://${tailnet.host}`;
  }
  const { host } = req.headers;
  if (!(host && HOST_HEADER.test(host))) {
    return undefined;
  }
  const secure =
    access === "remote" && req.headers["x-forwarded-proto"] === "https";
  return `${secure ? "https" : "http"}://${host}`;
};

const readBytes = async (
  req: IncomingMessage,
  limit: number
): Promise<Buffer | null> => {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const part = chunk as Buffer;
    size += part.length;
    if (size > limit) {
      return null;
    }
    chunks.push(part);
  }
  return Buffer.concat(chunks);
};

const tooLarge = (res: ServerResponse): void => {
  // Close the connection rather than read the rest of a body that is too large.
  sendJson(
    res,
    413,
    { error: `Uploads are limited to ${MAX_BODY / 1024 / 1024} MB.` },
    { connection: "close" }
  );
};

const upload = async (
  req: IncomingMessage,
  res: ServerResponse,
  workspace: Workspace,
  url: URL,
  origin: string | undefined
): Promise<void> => {
  const type = (req.headers["content-type"] ?? "").toLowerCase();
  if (
    type.startsWith("multipart/") ||
    type.startsWith("application/x-www-form-urlencoded")
  ) {
    sendJson(res, 415, {
      error:
        "Send the raw file bytes as the body (curl --data-binary @ref.png), not a form.",
    });
    return;
  }
  if (Number(req.headers["content-length"]) > MAX_BODY) {
    tooLarge(res);
    return;
  }
  const body = await readBytes(req, MAX_BODY);
  if (!body) {
    tooLarge(res);
    return;
  }
  try {
    const stored = await workspace.storeUpload(
      url.searchParams.get("name") ?? "",
      body
    );
    const route = await workspace.fileRoute(stored.path);
    sendJson(res, 201, {
      bytes: body.length,
      ...stored,
      ...(origin && route && { url: origin + route }),
    });
  } catch (error) {
    if (error instanceof UploadError) {
      sendJson(res, error.status, { error: error.message });
      return;
    }
    throw error;
  }
};

const download = async (
  res: ServerResponse,
  workspace: Workspace,
  pathname: string
): Promise<void> => {
  const [area = "", ...rest] = pathname.slice("/files/".length).split("/");
  let segments: string[];
  try {
    segments = rest.map((s) => decodeURIComponent(s));
  } catch {
    sendJson(res, 400, { error: "Bad percent-encoding in the file path." });
    return;
  }
  const real = await workspace.servedFile(area, segments);
  if (!real) {
    sendJson(res, 404, {
      error:
        "No such file. Downloads serve /files/sprites/, /files/views/ and /files/inbox/ only.",
    });
    return;
  }
  const handle = await open(real, "r");
  try {
    const info = await handle.stat();
    const name = segments.at(-1) ?? "file";
    const ext = name.slice(name.lastIndexOf(".")).toLowerCase();
    res.writeHead(200, {
      "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
      "content-length": String(info.size),
      "content-security-policy": "default-src 'none'; sandbox",
      "content-type": Object.hasOwn(FILE_TYPES, ext)
        ? FILE_TYPES[ext]
        : "application/octet-stream",
      "x-content-type-options": "nosniff",
    });
    await pipeline(handle.createReadStream({ autoClose: false }), res);
  } finally {
    await handle.close();
  }
};

/** POST /files uploads; GET /files/<area>/<path> downloads. */
const files = async (
  req: IncomingMessage,
  res: ServerResponse,
  workspace: Workspace,
  url: URL,
  origin: string | undefined
): Promise<void> => {
  const root = url.pathname === "/files";
  if (root && req.method === "POST") {
    await upload(req, res, workspace, url, origin);
  } else if (!root && req.method === "GET") {
    await download(res, workspace, url.pathname);
  } else {
    res.writeHead(405, { allow: root ? "POST" : "GET" }).end();
  }
};

const readBody = async (req: IncomingMessage): Promise<string> => {
  const body = await readBytes(req, MAX_BODY);
  if (!body) {
    throw new Error("Request body too large.");
  }
  return body.toString("utf-8");
};

/** Envelope -> MCP content: one JSON text block, then one image block per view when `inline`. */
const toContent = async (
  envelope: Envelope,
  inline: boolean
): Promise<Content[]> => {
  const content: Content[] = [{ text: JSON.stringify(envelope), type: "text" }];
  if (!inline) {
    return content;
  }
  const images = await Promise.all(
    (envelope.images ?? []).map((path) => readFile(path).catch(ignore))
  );
  for (const data of images) {
    if (data) {
      content.push({
        data: data.toString("base64"),
        mimeType: "image/png",
        type: "image",
      });
    }
  }
  return content;
};

const feedback = (args: unknown, version: string): Promise<string> => {
  const { kind, text, input } = (args ?? {}) as Record<string, unknown>;
  if (
    !FEEDBACK_KINDS.includes(kind as FeedbackKind) ||
    typeof text !== "string" ||
    !text.trim() ||
    (input !== undefined && typeof input !== "string")
  ) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `feedback needs { kind: ${FEEDBACK_KINDS.join(" | ")}; text: string; input?: string }.`
    );
  }
  return submitFeedback(
    { input, kind: kind as FeedbackKind, text },
    { version }
  );
};

const mcpServer = (
  { version, description, execute, baseUrl }: ServerSetup,
  inline: boolean
): Server => {
  const server = new Server(
    { name: "aseprite", version },
    { capabilities: structuredClone(CAPABILITIES), instructions: INSTRUCTIONS }
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        description,
        inputSchema: {
          additionalProperties: false,
          properties: {
            code: {
              description:
                "JavaScript program body; its return value becomes `value`.",
              type: "string",
            },
            timeoutMs: {
              description: `Optional: end the program after this many milliseconds. Default and maximum: ${DEFAULT_LIMITS.timeoutMs}.`,
              exclusiveMinimum: 0,
              type: "number",
            },
          },
          required: ["code"],
          type: "object",
        },
        name: "execute",
      },
      {
        description: FEEDBACK_DESCRIPTION,
        inputSchema: {
          additionalProperties: false,
          properties: {
            input: {
              description: "Optional: the program or call that failed.",
              type: "string",
            },
            kind: { enum: FEEDBACK_KINDS, type: "string" },
            text: {
              description: "What happened, what you expected, or what helped.",
              type: "string",
            },
          },
          required: ["kind", "text"],
          type: "object",
        },
        name: "feedback",
      },
    ],
  }));
  server.setRequestHandler(
    CallToolRequestSchema,
    async ({ params }, { signal }) => {
      if (params.name === "feedback") {
        return {
          content: [
            { text: await feedback(params.arguments, version), type: "text" },
          ],
        };
      }
      if (params.name !== "execute") {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Unknown tool: ${params.name}`
        );
      }
      const code = params.arguments?.code;
      if (typeof code !== "string") {
        throw new McpError(
          ErrorCode.InvalidParams,
          "execute needs { code: string }."
        );
      }
      const timeoutMs = params.arguments?.timeoutMs;
      if (
        timeoutMs !== undefined &&
        !(typeof timeoutMs === "number" && timeoutMs > 0)
      ) {
        throw new McpError(
          ErrorCode.InvalidParams,
          "execute: timeoutMs must be a positive number of milliseconds."
        );
      }
      const envelope = await execute(code, {
        baseUrl,
        signal,
        ...(timeoutMs !== undefined && { timeoutMs }),
      });
      return {
        content: await toContent(envelope, inline),
        isError: !envelope.ok,
      };
    }
  );
  return server;
};

interface ExtensionContext {
  activeStreams: Set<() => void>;
  hub: EventHub;
  link: Link;
  maxEventStreams: number;
  minHeartbeatMs: number;
  version: string;
}

const sendRpcError = (
  res: ServerResponse,
  id: unknown,
  error: RpcError
): void => {
  sendJson(res, 200, {
    error: {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined && { data: error.data }),
    },
    id,
    jsonrpc: "2.0",
  });
};

const discoverResult = (version: string) => ({
  _meta: {
    "io.modelcontextprotocol/serverInfo": { name: "aseprite", version },
  },
  cacheScope: "public",
  capabilities: structuredClone(CAPABILITIES),
  instructions: INSTRUCTIONS,
  resultType: "complete",
  // Only versions the SDK transport accepts. A modern (2026-07-28) client that finds none it speaks
  // falls back to initialize; listing a version the transport rejects breaks every later request.
  supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
  ttlMs: DISCOVER_CACHE_MS,
});

const streamEvents = (
  req: IncomingMessage,
  res: ServerResponse,
  id: unknown,
  params: unknown,
  ctx: ExtensionContext
): void => {
  let request: ReturnType<typeof validateStreamParams>;
  try {
    request = validateStreamParams(params);
  } catch (error) {
    sendRpcError(
      res,
      id,
      error instanceof RpcError
        ? error
        : new RpcError(-32_603, errorMessage(error))
    );
    return;
  }
  if (ctx.activeStreams.size >= ctx.maxEventStreams) {
    sendRpcError(
      res,
      id,
      new RpcError(
        ErrorCodes.ResourceExhausted,
        `At most ${ctx.maxEventStreams} event streams may be open.`,
        { limit: "subscriptions", max: ctx.maxEventStreams }
      )
    );
    return;
  }
  const grantedHeartbeatMs = grantHeartbeatMs(
    request.heartbeatMs,
    ctx.minHeartbeatMs
  );
  res.writeHead(200, {
    "cache-control": "no-cache",
    connection: "keep-alive",
    "content-type": "text/event-stream; charset=utf-8",
  });
  res.flushHeaders();
  let closed = false;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let checking = false;
  const meta = { [HEARTBEAT_META_KEY]: id };
  const stream: { opened?: ReturnType<EventHub["openStream"]> } = {};
  const shutdown = { stop: (): void => undefined };
  const cleanup = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    clearTimeout(heartbeatTimer);
    heartbeatTimer = undefined;
    stream.opened?.unsubscribe();
    ctx.activeStreams.delete(shutdown.stop);
    if (!(res.writableEnded || res.destroyed)) {
      try {
        res.end();
      } catch {
        /* Connection already closed. */
      }
    }
  };
  const heartbeat: { run: () => void } = {
    run: () => {
      /* Assigned below once the send helpers exist. */
    },
  };
  const scheduleHeartbeat = (): void => {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = setTimeout(() => {
      heartbeat.run();
    }, grantedHeartbeatMs);
    heartbeatTimer.unref();
  };
  const write = (message: unknown): boolean => {
    if (closed || res.destroyed || res.writableEnded) {
      cleanup();
      return false;
    }
    try {
      res.write(`data: ${JSON.stringify(message)}\n\n`);
    } catch {
      cleanup();
      return false;
    }
    if (res.writableLength > MAX_STREAM_BUFFER_BYTES) {
      res.destroy();
      cleanup();
      return false;
    }
    scheduleHeartbeat();
    return true;
  };
  const sendEvent = (occurrence: EventOccurrence): void => {
    write({
      jsonrpc: "2.0",
      method: "notifications/events/event",
      params: {
        _meta: meta,
        cursor: occurrence.cursor ?? cursorFor(ctx.hub.lastSeq),
        data: occurrence.data,
        eventId: occurrence.eventId,
        name: occurrence.name,
        timestamp: occurrence.timestamp,
      },
    });
  };
  const sendHeartbeat = (): void => {
    write({
      jsonrpc: "2.0",
      method: "notifications/events/heartbeat",
      params: {
        _meta: meta,
        cursor: ctx.hub.watermark(),
      },
    });
  };
  // Starts a changes check without waiting for it, so a slow Aseprite cannot delay heartbeats.
  const runChangesCheck = async (): Promise<void> => {
    if (checking) {
      return;
    }
    checking = true;
    try {
      await checkArtistChanges(ctx.link, ctx.hub);
    } catch {
      /* A missing changes command is ignored. */
    } finally {
      checking = false;
    }
  };
  const onHeartbeat = (): void => {
    if (closed) {
      return;
    }
    sendHeartbeat();
    if (request.name === "aseprite.artist.edited") {
      void runChangesCheck();
    }
  };
  heartbeat.run = onHeartbeat;

  // Server-initiated close (daemon shutdown) ends the stream with the StreamEventsResult frame.
  shutdown.stop = () => {
    write({
      id,
      jsonrpc: "2.0",
      result: { _meta: meta, resultType: "complete" },
    });
    cleanup();
  };
  stream.opened = ctx.hub.openStream(request, sendEvent);
  ctx.activeStreams.add(shutdown.stop);
  res.on("close", cleanup);
  res.on("error", cleanup);
  req.on("aborted", cleanup);
  write({
    jsonrpc: "2.0",
    method: "notifications/events/active",
    params: {
      _meta: meta,
      cursor: stream.opened.activeCursor,
      heartbeatMs: grantedHeartbeatMs,
      truncated: stream.opened.truncated,
    },
  });
  for (const occurrence of stream.opened.replay) {
    sendEvent(occurrence);
  }
  if (request.name === "aseprite.artist.edited") {
    void runChangesCheck();
  }
};

const routeCustomRequest = async (
  method: string,
  params: unknown,
  ctx: ExtensionContext
): Promise<unknown> => {
  switch (method) {
    case "events/list": {
      validateEventsListParams(params);
      return eventsListResult();
    }
    case "events/poll": {
      const request = validatePollParams(params);
      if (request.name === "aseprite.artist.edited") {
        await checkArtistChanges(ctx.link, ctx.hub);
      }
      return ctx.hub.poll(request);
    }
    case "events/subscribe":
    case "events/unsubscribe": {
      throw new RpcError(
        ErrorCodes.Unsupported,
        "Webhook delivery is not supported.",
        { feature: "deliveryMode", value: "webhook" }
      );
    }
    case "resources/directory/read": {
      return readSkillDirectory(params);
    }
    case "resources/list": {
      return listSkillResources();
    }
    case "resources/read": {
      return readSkillResource(params);
    }
    case "server/discover": {
      return discoverResult(ctx.version);
    }
    case "skills/get": {
      return getSkill(params);
    }
    case "skills/list": {
      return listSkills(params);
    }
    default: {
      throw new RpcError(-32_601, `Method not found: ${method}`);
    }
  }
};

const isCustomRequest = (
  body: unknown
): body is { id: unknown; method: string; params?: unknown } => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return false;
  }
  const message = body as Record<string, unknown>;
  return (
    message.jsonrpc === "2.0" &&
    typeof message.method === "string" &&
    CUSTOM_METHODS.has(message.method) &&
    Object.hasOwn(message, "id")
  );
};

const handleExtensionRequest = async (
  body: unknown,
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ExtensionContext
): Promise<boolean> => {
  if (!isCustomRequest(body)) {
    return false;
  }
  // The same plain 400 the SDK transport gives MCP methods. A modern client reads it as a legacy server
  // and falls back to initialize; a -32022 error would tell it to stay modern.
  const requested = req.headers["mcp-protocol-version"];
  if (
    typeof requested === "string" &&
    !SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
  ) {
    sendJson(res, 400, {
      error: {
        code: -32_000,
        message: `Bad Request: Unsupported protocol version: ${requested} (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
      },
      id: null,
      jsonrpc: "2.0",
    });
    return true;
  }
  const { id, method, params } = body;
  if (method === "events/stream") {
    try {
      streamEvents(req, res, id, params, ctx);
    } catch (error) {
      if (!res.headersSent) {
        sendRpcError(
          res,
          id,
          error instanceof RpcError
            ? error
            : new RpcError(-32_603, errorMessage(error))
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    }
    return true;
  }
  try {
    const result = await routeCustomRequest(method, params, ctx);
    sendJson(res, 200, { id, jsonrpc: "2.0", result });
  } catch (error) {
    if (error instanceof RpcError) {
      sendRpcError(res, id, error);
    } else {
      sendRpcError(res, id, new RpcError(-32_603, errorMessage(error)));
    }
  }
  return true;
};

interface CommitEventInfo extends BackupSprite {
  merged?: number;
  lost?: number;
  path?: unknown;
}

const emitCommitEvents = (hub: EventHub, envelope: Envelope): void => {
  const commits = (envelope.commit ?? []) as CommitEventInfo[];
  if (commits.length === 0) {
    return;
  }
  const sprites = new Map<
    number,
    { id: number; name: string; path?: string }
  >();
  let merged = 0;
  let lost = 0;
  for (const commit of commits) {
    merged += commit.merged ?? 0;
    lost += commit.lost ?? 0;
    if (!sprites.has(commit.sprite)) {
      sprites.set(commit.sprite, {
        id: commit.sprite,
        name: commit.name,
        ...(typeof commit.path === "string" && { path: commit.path }),
      });
    }
  }
  hub.emit("aseprite.sprite.committed", {
    sprites: [...sprites.values()],
    ...(merged > 0 && { merged }),
    ...(lost > 0 && { lost }),
    imageCount: envelope.images?.length ?? 0,
  });
  for (const commit of commits) {
    const commitMerged = commit.merged ?? 0;
    const commitLost = commit.lost ?? 0;
    if (commitMerged > 0 || commitLost > 0) {
      hub.emit("aseprite.artist.edited", {
        ...(commitMerged > 0 && { merged: commitMerged }),
        ...(commitLost > 0 && { lost: commitLost }),
        source: "commit",
        spriteId: commit.sprite,
        spriteName: commit.name,
      });
    }
  }
};

/** Starts the daemon, or returns null when another process holds `httpPort`. */
export const startDaemon = async ({
  program,
  workspace = createWorkspace(),
  link: injectedLink,
  eventHub,
  maxEventStreams = MAX_EVENT_STREAMS,
  minHeartbeatMs = MIN_HEARTBEAT_MS,
  version,
  httpHost = HOST,
  httpPort,
  wsPort,
  onShutdown,
  log,
  tailnet = null,
  remoteToken = null,
}: DaemonOptions): Promise<Daemon | null> => {
  if (remoteToken !== null && remoteToken.length < MIN_REMOTE_TOKEN) {
    throw new Error(
      `The remote token must have at least ${MIN_REMOTE_TOKEN} characters.`
    );
  }
  if (!(isLoopbackAddress(httpHost) || remoteToken)) {
    throw new Error(
      "Listening on a non-loopback HTTP host requires a remote token."
    );
  }
  const http = createServer();
  http.listen(httpPort, httpHost);
  try {
    await once(http, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
      return null;
    }
    throw error;
  }
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : httpPort;
  const hub = eventHub ?? new EventHub();
  const activeStreams = new Set<() => void>();

  // Requests that arrive while the link starts wait for it.
  const ready = (async () => {
    let ownedLink: ReturnType<typeof createLink> | null = null;
    let link: Link;
    if (injectedLink) {
      link = injectedLink;
    } else {
      ownedLink = createLink({
        autosaveDir: workspace.autosaveDir,
        log,
        port: wsPort,
        token: (await workspace.loadToken()) ?? "",
      });
      link = ownedLink;
    }
    const offStatus = link.onStatusChange?.((status) => {
      hub.emit("aseprite.link.changed", {
        aseprite: status.aseprite ?? null,
        connected: status.connected,
        error: status.error,
        extension: status.extension,
      });
    });
    const backups = workspace.createBackups({ link, log });
    setTimeout(() => backups.cleanup(), 2000).unref();
    await mkdir(workspace.viewsDir, { recursive: true });
    const runtime = program.createRuntime({
      limits: {},
      link,
      workspace,
    });
    const execute = async (
      code: string,
      options?: ExecuteOptions
    ): Promise<Envelope> => {
      const envelope = await runtime.execute(code, options);
      backups.schedule(envelope.commit ?? []);
      if (envelope.images?.length) {
        void Promise.allSettled([workspace.pruneViews()]);
      }
      emitCommitEvents(hub, envelope);
      return envelope;
    };
    return { backups, execute, link, offStatus, ownedLink };
  })();

  const close = async (): Promise<void> => {
    const { ownedLink, backups, offStatus } = await ready;
    offStatus?.();
    for (const stop of activeStreams) {
      stop();
    }
    activeStreams.clear();
    await backups.flush().catch(ignore);
    if (ownedLink) {
      await ownedLink.close();
    }
    http.closeAllConnections();
    const stopped = once(http, "close");
    http.close();
    await stopped;
  };

  const handle = async (
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> => {
    const auth = classifyRequest(req, port, tailnet, remoteToken);
    if (!("access" in auth)) {
      sendJson(
        res,
        auth.status,
        { error: auth.error },
        auth.status === 401 ? { "www-authenticate": "Bearer" } : undefined
      );
      return;
    }
    const { access } = auth;
    const { link, backups, execute } = await ready;
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host || `${HOST}:${port}`}`
    );
    if (url.pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        autosave: backups.info(),
        extension: link.status(),
        name: "aseprite-mcp",
        pid: process.pid,
        version,
      });
      return;
    }
    if (url.pathname === "/shutdown" && req.method === "POST") {
      if (access !== "loopback") {
        sendJson(res, 403, {
          error: "Only loopback callers may stop the daemon.",
        });
        return;
      }
      sendJson(res, 200, { ok: true });
      log?.("Shutting down on request.");
      await close();
      onShutdown?.();
      return;
    }
    if (url.pathname === "/files" || url.pathname.startsWith("/files/")) {
      await files(req, res, workspace, url, callerOrigin(req, access, tailnet));
      return;
    }
    if (url.pathname !== "/mcp") {
      sendJson(res, 404, { error: "Not found." });
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      sendJson(res, 400, {
        error: {
          code: -32_700,
          message: `Parse error: ${errorMessage(error)}`,
        },
        id: null,
        jsonrpc: "2.0",
      });
      return;
    }
    if (
      await handleExtensionRequest(body, req, res, {
        activeStreams,
        hub,
        link,
        maxEventStreams,
        minHeartbeatMs,
        version,
      })
    ) {
      return;
    }
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
      sessionIdGenerator: undefined,
    });
    res.on("close", () => transport.close());
    await mcpServer(
      {
        baseUrl: callerOrigin(req, access, tailnet),
        description: program.DESCRIPTION,
        execute,
        version,
      },
      // Remote callers run on other machines and cannot open local view paths.
      access !== "loopback" || url.searchParams.get("images") === "inline"
    ).connect(transport);
    await transport.handleRequest(req, res, body);
  };

  http.on("request", async (req: IncomingMessage, res: ServerResponse) => {
    try {
      await handle(req, res);
    } catch (error) {
      log?.("Request failed:", errorMessage(error));
      if (res.headersSent) {
        res.end();
      } else {
        sendJson(res, 500, { error: errorMessage(error) });
      }
    }
  });

  await ready;
  log?.(`aseprite-mcp ${version} on http://${httpHost}:${port}/mcp`);
  return { close, port };
};
