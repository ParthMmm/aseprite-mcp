// The one aseprite-mcp process per machine. Binding the HTTP port is the lock: a second daemon finds it
// taken and stops. Routes: POST /mcp (MCP through codemode-kit), GET /health, POST /shutdown,
// POST /files (upload to the inbox) and GET /files/<area>/<path> (download from the sprites, views or inbox folder).
import { timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { mkdir, open, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { mcpHandler } from "codemode-kit";
import type { Kit, McpHandler } from "codemode-kit";

import { checkArtistChanges } from "./events.ts";
import { createWorkspace, UploadError } from "./files.ts";
import type { BackupSprite, Workspace } from "./files.ts";
import { createLink } from "./link.ts";
import type { Link } from "./link.ts";
import type { ProgramKitOptions } from "./program.ts";
import { requestContext } from "./service.ts";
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
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/u;
const BEARER = /^bearer\s+(?<token>\S+)$/iu;

export interface Program {
  createProgramKit: (options: ProgramKitOptions) => Promise<Kit>;
}

type Access = "loopback" | "tailnet" | "remote";

type RequestAuth = { access: Access } | { status: 401 | 403; error: string };

export interface DaemonOptions {
  program: Program;
  workspace?: Workspace;
  link?: Link;
  /** Accepted for older tests; the kit owns the event hub. */
  eventHub?: unknown;
  maxEventStreams?: number;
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

const ignore = (): null => null;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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

const readRawBody = async (req: IncomingMessage): Promise<Buffer> => {
  const body = await readBytes(req, MAX_BODY);
  if (!body) {
    throw new Error("Request body too large.");
  }
  return body;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface McpMessage {
  id?: unknown;
  result?: {
    content?: {
      type?: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }[];
    structuredContent?: Record<string, unknown>;
  };
}

const imagesOf = (message: McpMessage): string[] => {
  if (!message.result) {
    return [];
  }
  let envelope: unknown = message.result.structuredContent;
  if (!isRecord(envelope)) {
    const text = message.result.content?.find((block) => block.type === "text");
    try {
      envelope = JSON.parse(text?.text ?? "{}");
    } catch {
      return [];
    }
  }
  if (!isRecord(envelope) || !isRecord(envelope.details)) {
    return [];
  }
  const { images } = envelope.details;
  return Array.isArray(images)
    ? images.filter((path): path is string => typeof path === "string")
    : [];
};

const addImageBlocks = async (
  message: McpMessage,
  requestId: unknown
): Promise<McpMessage> => {
  if (message.id !== requestId) {
    return message;
  }
  const images = imagesOf(message);
  if (images.length === 0 || !message.result?.content) {
    return message;
  }
  const found = await Promise.all(
    images.map(async (path) => {
      const data = await readFile(path).catch(ignore);
      return data
        ? {
            data: data.toString("base64"),
            mimeType: "image/png",
            type: "image",
          }
        : null;
    })
  );
  const blocks = found.filter(
    (block): block is NonNullable<typeof block> => block !== null
  );
  if (blocks.length === 0) {
    return message;
  }
  const { content } = message.result;
  const text = content.find((block) => block.type === "text");
  message.result.content = [
    ...(text ? [text] : []),
    ...blocks,
    ...content.filter((block) => block.type !== "text"),
  ];
  return message;
};

const augmentBody = async (
  text: string,
  contentType: string,
  requestId: unknown
): Promise<string> => {
  if (contentType.includes("text/event-stream")) {
    const frames = text.split("\n\n");
    const next = await Promise.all(
      frames.map(async (frame) => {
        const lines = frame.split("\n");
        const data = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => {
            const value = line.slice(5);
            return value.startsWith(" ") ? value.slice(1) : value;
          })
          .join("\n");
        if (!data) {
          return frame;
        }
        let message: McpMessage;
        try {
          message = JSON.parse(data) as McpMessage;
        } catch {
          return frame;
        }
        if ((await addImageBlocks(message, requestId)) === message) {
          return frame;
        }
        return lines
          .map((line) =>
            line.startsWith("data:") ? `data: ${JSON.stringify(message)}` : line
          )
          .join("\n");
      })
    );
    return next.join("\n\n");
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    let messages: Record<string, unknown>[] = [];
    if (Array.isArray(parsed)) {
      messages = parsed.filter(isRecord);
    } else if (isRecord(parsed)) {
      messages = [parsed];
    }
    await Promise.all(
      messages.map((message) =>
        addImageBlocks(message as McpMessage, requestId)
      )
    );
    return JSON.stringify(parsed);
  } catch {
    return text;
  }
};

const sseMessages = (text: string): McpMessage[] => {
  const messages: McpMessage[] = [];
  for (const frame of text.split("\n\n")) {
    const data = frame
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => {
        const value = line.slice(5);
        return value.startsWith(" ") ? value.slice(1) : value;
      })
      .join("\n");
    if (!data) {
      continue;
    }
    try {
      messages.push(JSON.parse(data) as McpMessage);
    } catch {
      // Keep the frame's text as it was.
    }
  }
  return messages;
};

const finalizeMcpResponse = async (
  response: Response,
  parsed: unknown,
  inline: boolean
): Promise<Response> => {
  const streamMethod =
    isRecord(parsed) &&
    (parsed.method === "events/stream" ||
      parsed.method === "subscriptions/listen");
  const contentType = response.headers.get("content-type") ?? "";
  if (!streamMethod && contentType.includes("text/event-stream")) {
    const text = await response.text();
    const messages = sseMessages(text);
    if (messages.length !== 1) {
      return new Response(text, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      });
    }
    const [message] = messages;
    if (message && inline && isExecuteCall(parsed) && parsed.id !== undefined) {
      await addImageBlocks(message, parsed.id);
    }
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("content-type", "application/json");
    responseHeaders.delete("content-length");
    return Response.json(message, {
      headers: responseHeaders,
      status: response.status,
      statusText: response.statusText,
    });
  }
  if (
    inline &&
    isExecuteCall(parsed) &&
    parsed.id !== undefined &&
    !contentType.includes("text/event-stream")
  ) {
    const text = await response.text();
    const changed = await augmentBody(text, contentType, parsed.id);
    const responseHeaders = new Headers(response.headers);
    responseHeaders.delete("content-length");
    return new Response(changed, {
      headers: responseHeaders,
      status: response.status,
      statusText: response.statusText,
    });
  }
  return response;
};

const isExecuteCall = (
  body: unknown
): body is {
  id?: unknown;
  method: "tools/call";
  params?: { name?: string };
} => {
  if (!isRecord(body)) {
    return false;
  }
  const params = isRecord(body.params) ? body.params : {};
  return body.method === "tools/call" && params.name === "execute";
};

const requestsArtistCheck = (body: unknown): boolean => {
  if (!isRecord(body)) {
    return false;
  }
  if (body.method !== "events/poll" && body.method !== "events/stream") {
    return false;
  }
  return isRecord(body.params) && body.params.name === "aseprite.artist.edited";
};

/** Starts the daemon, or returns null when another process holds `httpPort`. */
export const startDaemon = async ({
  program,
  workspace = createWorkspace(),
  link: injectedLink,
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

  // Requests that arrive while the link starts wait for it.
  const ready = (async (): Promise<{
    backups: ReturnType<Workspace["createBackups"]>;
    handler: McpHandler;
    kit: Kit;
    link: Link;
    ownedLink: ReturnType<typeof createLink> | null;
  }> => {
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
    const backups = workspace.createBackups({ link, log });
    setTimeout(() => backups.cleanup(), 2000).unref();
    await mkdir(workspace.viewsDir, { recursive: true });
    const kit = await program.createProgramKit({
      link,
      onDetails: (details) => {
        backups.schedule([...(details.commit ?? [])] as BackupSprite[]);
        if ((details.images ?? []).length > 0) {
          void Promise.allSettled([workspace.pruneViews()]);
        }
      },
      workspace,
    });
    return { backups, handler: mcpHandler(kit), kit, link, ownedLink };
  })();

  const close = async (): Promise<void> => {
    const { backups, handler, kit, ownedLink } = await ready;
    await handler.close();
    await kit.dispose();
    await backups.flush().catch(ignore);
    if (ownedLink) {
      await ownedLink.close();
    }
    http.closeAllConnections();
    const stopped = once(http, "close");
    http.close();
    await stopped;
  };

  const handleMcp = async (
    req: IncomingMessage,
    res: ServerResponse,
    context: { handler: McpHandler; kit: Kit; link: Link },
    url: URL,
    access: Access
  ): Promise<void> => {
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const body = await readRawBody(req);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf-8"));
    } catch {
      parsed = undefined;
    }
    if (requestsArtistCheck(parsed)) {
      await checkArtistChanges(context.link, (name, payload) => {
        try {
          context.kit.events.emit(name, payload);
        } catch (error) {
          log?.("Event failed:", errorMessage(error));
        }
      });
    }
    const inline =
      access !== "loopback" || url.searchParams.get("images") === "inline";
    const baseUrl = callerOrigin(req, access, tailnet);
    const headers = new Headers();
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i];
      const value = req.rawHeaders[i + 1];
      if (name !== undefined && value !== undefined) {
        headers.append(name, value);
      }
    }
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        controller.abort();
      }
    });
    const request = new Request(
      `http://${req.headers.host ?? `${HOST}:${port}`}/mcp`,
      { body, headers, method: "POST", signal: controller.signal }
    );
    const response = await requestContext.run(
      {
        ...(baseUrl !== undefined && { baseUrl }),
        inline,
      },
      () => context.handler.fetch(request)
    );
    const final = await finalizeMcpResponse(response, parsed, inline);
    res.writeHead(final.status, Object.fromEntries(final.headers.entries()));
    if (final.body) {
      await pipeline(Readable.fromWeb(final.body as never), res);
    } else {
      res.end();
    }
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
    const context = await ready;
    const { backups, link } = context;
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
    await handleMcp(req, res, context, url, access);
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
