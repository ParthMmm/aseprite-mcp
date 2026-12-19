// MCP Events (SEP-3415, io.modelcontextprotocol/events): event types, a bounded replay buffer and the
// daemon-side checks that turn Aseprite activity into event occurrences.
import type { Link } from "./link.ts";
import { RpcError } from "./rpc.ts";

export { RpcError } from "./rpc.ts";

export const EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const EVENTS_CAPABILITY = { listChanged: false } as const;

export const ErrorCodes = {
  Forbidden: -32_024,
  InvalidParams: -32_602,
  NotFound: -32_023,
  ResourceExhausted: -32_025,
  Unsupported: -32_026,
} as const;

export const DEFAULT_MAX_EVENTS = 500;
export const DEFAULT_POLL_MS = 5000;
export const DEFAULT_HEARTBEAT_MS = 30_000;
export const MAX_HEARTBEAT_MS = 60_000;
/** The shortest heartbeat a client may get: each heartbeat of an artist stream asks Aseprite for changes. */
export const MIN_HEARTBEAT_MS = 1000;
export const HEARTBEAT_META_KEY = "io.modelcontextprotocol/subscriptionId";

export type EventName =
  | "aseprite.sprite.committed"
  | "aseprite.link.changed"
  | "aseprite.artist.edited";

export interface EventTypeDefinition {
  name: EventName;
  title: string;
  description: string;
  delivery: readonly ["poll", "push"];
  inputSchema: Record<string, unknown>;
  payloadSchema: Record<string, unknown>;
}

export const EVENT_TYPES: readonly EventTypeDefinition[] = [
  {
    delivery: ["poll", "push"],
    description:
      "Fires when an execute program commits sprite edits to Aseprite.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        spriteName: {
          description: "Only events for the sprite with this name.",
          type: "string",
        },
      },
      type: "object",
    },
    name: "aseprite.sprite.committed",
    payloadSchema: {
      additionalProperties: false,
      properties: {
        imageCount: { type: "integer" },
        lost: { type: "integer" },
        merged: { type: "integer" },
        sprites: {
          items: {
            properties: {
              id: { type: "integer" },
              name: { type: "string" },
              path: { type: "string" },
            },
            required: ["id", "name"],
            type: "object",
          },
          type: "array",
        },
      },
      required: ["sprites", "imageCount"],
      type: "object",
    },
    title: "Sprite committed",
  },
  {
    delivery: ["poll", "push"],
    description:
      "Fires when the Aseprite extension connects, disconnects or changes its link error state.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        connected: {
          description: "Only events with this connection state.",
          type: "boolean",
        },
      },
      type: "object",
    },
    name: "aseprite.link.changed",
    payloadSchema: {
      additionalProperties: false,
      properties: {
        aseprite: { type: ["string", "null"] },
        connected: { type: "boolean" },
        error: { type: ["string", "null"] },
        extension: { type: ["string", "null"] },
      },
      required: ["connected", "extension", "aseprite", "error"],
      type: "object",
    },
    title: "Aseprite link changed",
  },
  {
    delivery: ["poll", "push"],
    description:
      "Fires when the artist edits a sprite, either merged during a commit or reported by a changes check.",
    inputSchema: {
      additionalProperties: false,
      properties: {
        spriteName: {
          description: "Only events for the sprite with this name.",
          type: "string",
        },
      },
      type: "object",
    },
    name: "aseprite.artist.edited",
    payloadSchema: {
      additionalProperties: false,
      properties: {
        changeCount: { type: "integer" },
        lost: { type: "integer" },
        merged: { type: "integer" },
        source: { enum: ["commit", "changes"], type: "string" },
        spriteId: { type: "integer" },
        spriteName: { type: "string" },
      },
      required: ["source"],
      type: "object",
    },
    title: "Artist edited",
  },
];

const EVENT_BY_NAME = new Map<string, EventTypeDefinition>(
  EVENT_TYPES.map((event) => [event.name, event])
);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const paramsObject = (params: unknown): Record<string, unknown> => {
  if (params === undefined || params === null) {
    return {};
  }
  if (!isRecord(params)) {
    throw new RpcError(ErrorCodes.InvalidParams, "params must be an object.");
  }
  return params;
};

export const validateEventName = (name: unknown): EventName => {
  if (typeof name !== "string" || name.length === 0) {
    throw new RpcError(
      ErrorCodes.InvalidParams,
      "params.name must be a non-empty string."
    );
  }
  if (!EVENT_BY_NAME.has(name)) {
    throw new RpcError(ErrorCodes.NotFound, `Unknown event: ${name}`, {
      kind: "event",
    });
  }
  return name as EventName;
};

export const validateEventArguments = (
  name: EventName,
  argumentsValue: unknown
): Record<string, unknown> => {
  if (argumentsValue === undefined || argumentsValue === null) {
    return {};
  }
  if (!isRecord(argumentsValue)) {
    throw new RpcError(
      ErrorCodes.InvalidParams,
      "params.arguments must be an object."
    );
  }
  const keys = Object.keys(argumentsValue);
  if (name === "aseprite.link.changed") {
    for (const key of keys) {
      if (key !== "connected") {
        throw new RpcError(
          ErrorCodes.InvalidParams,
          `Unknown argument '${key}' for ${name}.`
        );
      }
    }
    if (
      argumentsValue.connected !== undefined &&
      typeof argumentsValue.connected !== "boolean"
    ) {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        "arguments.connected must be a boolean."
      );
    }
  } else {
    for (const key of keys) {
      if (key !== "spriteName") {
        throw new RpcError(
          ErrorCodes.InvalidParams,
          `Unknown argument '${key}' for ${name}.`
        );
      }
    }
    if (
      argumentsValue.spriteName !== undefined &&
      typeof argumentsValue.spriteName !== "string"
    ) {
      throw new RpcError(
        ErrorCodes.InvalidParams,
        "arguments.spriteName must be a string."
      );
    }
  }
  return { ...argumentsValue };
};

const cursorParam = (value: unknown): string | null => {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    throw new RpcError(
      ErrorCodes.InvalidParams,
      "params.cursor must be a string or null."
    );
  }
  return value;
};

const integerParam = (
  value: unknown,
  label: string,
  min: number
): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new RpcError(
      ErrorCodes.InvalidParams,
      `${label} must be a whole number >= ${min}.`
    );
  }
  return value;
};

export const validateEventsListParams = (
  params: unknown
): Record<string, string | undefined> => {
  const { cursor } = paramsObject(params);
  if (cursor !== undefined && typeof cursor !== "string") {
    throw new RpcError(
      ErrorCodes.InvalidParams,
      "params.cursor must be a string."
    );
  }
  return { cursor };
};

export const eventsListResult = (): {
  resultType: "complete";
  events: EventTypeDefinition[];
} => ({
  events: EVENT_TYPES.map((event) => ({
    ...event,
    delivery: [...event.delivery] as unknown as readonly ["poll", "push"],
    inputSchema: structuredClone(event.inputSchema),
    payloadSchema: structuredClone(event.payloadSchema),
  })),
  resultType: "complete",
});

export interface PollRequest {
  name: EventName;
  arguments: Record<string, unknown>;
  cursor: string | null;
  maxAgeMs?: number;
  maxEvents: number;
}

export const validatePollParams = (params: unknown): PollRequest => {
  const object = paramsObject(params);
  const name = validateEventName(object.name);
  const argumentsValue = validateEventArguments(name, object.arguments);
  const cursor = cursorParam(object.cursor);
  const maxAgeMs = integerParam(object.maxAgeMs, "params.maxAgeMs", 0);
  const maxEvents = integerParam(object.maxEvents, "params.maxEvents", 1) ?? 50;
  return {
    arguments: argumentsValue,
    cursor,
    ...(maxAgeMs !== undefined && { maxAgeMs }),
    maxEvents,
    name,
  };
};

export interface StreamRequest {
  name: EventName;
  arguments: Record<string, unknown>;
  cursor: string | null;
  maxAgeMs?: number;
  heartbeatMs?: number;
}

export const validateStreamParams = (params: unknown): StreamRequest => {
  const object = paramsObject(params);
  const name = validateEventName(object.name);
  const argumentsValue = validateEventArguments(name, object.arguments);
  const cursor = cursorParam(object.cursor);
  const maxAgeMs = integerParam(object.maxAgeMs, "params.maxAgeMs", 0);
  const heartbeatMs = integerParam(object.heartbeatMs, "params.heartbeatMs", 1);
  return {
    arguments: argumentsValue,
    cursor,
    ...(heartbeatMs !== undefined && { heartbeatMs }),
    ...(maxAgeMs !== undefined && { maxAgeMs }),
    name,
  };
};

export const grantHeartbeatMs = (
  requested?: number,
  minHeartbeatMs = MIN_HEARTBEAT_MS
): number => {
  if (requested === undefined) {
    return DEFAULT_HEARTBEAT_MS;
  }
  return Math.min(MAX_HEARTBEAT_MS, Math.max(minHeartbeatMs, requested));
};

const matchesArguments = (
  name: EventName,
  args: Record<string, unknown>,
  data: Record<string, unknown>
): boolean => {
  if (name === "aseprite.link.changed") {
    return args.connected === undefined || data.connected === args.connected;
  }
  if (args.spriteName === undefined) {
    return true;
  }
  if (name === "aseprite.artist.edited") {
    return data.spriteName === args.spriteName;
  }
  const { sprites } = data;
  return (
    Array.isArray(sprites) &&
    sprites.some(
      (sprite) => isRecord(sprite) && sprite.name === args.spriteName
    )
  );
};

export interface EventOccurrence {
  eventId: string;
  name: string;
  timestamp: string;
  data: Record<string, unknown>;
  cursor?: string;
}

interface StoredEvent {
  seq: number;
  eventId: string;
  name: EventName;
  timestamp: string;
  at: number;
  data: Record<string, unknown>;
}

interface Subscriber {
  name: EventName;
  args: Record<string, unknown>;
  listener: (occurrence: EventOccurrence) => void;
}

interface ResolvedStart {
  startSeq: number;
  snapshotSeq: number;
  activeCursor: string;
  truncated: boolean;
}

export interface EventHubOptions {
  maxEvents?: number;
  max?: number;
  now?: () => number;
}

export interface PollResult {
  resultType: "complete";
  events: EventOccurrence[];
  cursor: string;
  truncated: boolean;
  hasMore: boolean;
  nextPollMs: number;
}

export interface StreamOpened {
  activeCursor: string;
  truncated: boolean;
  replay: EventOccurrence[];
  unsubscribe: () => void;
}

export const cursorFor = (seq: number): string => `v1:${Math.max(0, seq)}`;

/** Bounded in-memory event buffer with monotonic v1:<seq> cursors and live listeners. */
export class EventHub {
  #events: StoredEvent[] = [];
  #maxEvents: number;
  #now: () => number;
  #seq = 0;
  #subscribers = new Set<Subscriber>();

  constructor(options: EventHubOptions | number = {}) {
    let maxEvents = DEFAULT_MAX_EVENTS;
    let now: () => number = Date.now;
    if (typeof options === "number") {
      maxEvents = options;
    } else {
      const { max, maxEvents: requested, now: clock } = options;
      if (requested !== undefined) {
        maxEvents = requested;
      } else if (max !== undefined) {
        maxEvents = max;
      }
      if (clock) {
        now = clock;
      }
    }
    if (!Number.isInteger(maxEvents) || maxEvents < 1) {
      throw new Error("EventHub maxEvents must be a whole number >= 1.");
    }
    this.#maxEvents = maxEvents;
    this.#now = now;
  }

  get maxEvents(): number {
    return this.#maxEvents;
  }

  get size(): number {
    return this.#events.length;
  }

  get lastSeq(): number {
    return this.#seq;
  }

  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  watermark(): string {
    return cursorFor(this.#seq);
  }

  emit(
    name: EventName,
    data: Record<string, unknown>,
    at = this.#now()
  ): EventOccurrence {
    this.#seq += 1;
    const seq = this.#seq;
    const record: StoredEvent = {
      at,
      data,
      eventId: `aseprite:${seq}`,
      name,
      seq,
      timestamp: new Date(at).toISOString(),
    };
    this.#events.push(record);
    while (this.#events.length > this.#maxEvents) {
      this.#events.shift();
    }
    const occurrence: EventOccurrence = {
      cursor: cursorFor(seq),
      data: record.data,
      eventId: record.eventId,
      name: record.name,
      timestamp: record.timestamp,
    };
    for (const subscriber of this.#subscribers) {
      if (
        subscriber.name === name &&
        matchesArguments(name, subscriber.args, data)
      ) {
        try {
          subscriber.listener(occurrence);
        } catch {
          /* A closed stream listener must not break other subscribers. */
        }
      }
    }
    return occurrence;
  }

  #resolveStart(
    cursor: string | null,
    maxAgeMs: number | undefined,
    now: number
  ): ResolvedStart {
    const snapshotSeq = this.#seq;
    if (cursor === null) {
      return {
        activeCursor: cursorFor(snapshotSeq),
        snapshotSeq,
        startSeq: snapshotSeq + 1,
        truncated: false,
      };
    }
    const match = /^v1:(?<seq>0|[1-9]\d*)$/u.exec(cursor);
    const requested = match?.groups?.seq
      ? Number(match.groups.seq)
      : Number.NaN;
    const oldest = this.#events[0]?.seq ?? snapshotSeq + 1;
    // An unreadable cursor, or one ahead of this process (a daemon restart), replays from the oldest
    // retained event; the age cutoff below still applies.
    const valid =
      match !== null &&
      Number.isSafeInteger(requested) &&
      requested <= snapshotSeq;
    let startSeq = valid ? requested + 1 : oldest;
    let truncated = !valid;
    if (startSeq < oldest) {
      startSeq = oldest;
      truncated = true;
    }
    if (maxAgeMs !== undefined) {
      const cutoff = now - maxAgeMs;
      const firstByAge =
        this.#events.find((event) => event.at >= cutoff)?.seq ??
        snapshotSeq + 1;
      if (firstByAge > startSeq) {
        startSeq = firstByAge;
        truncated = true;
      }
    }
    return {
      activeCursor: truncated ? cursorFor(startSeq - 1) : cursor,
      snapshotSeq,
      startSeq,
      truncated,
    };
  }

  poll(request: PollRequest): PollResult {
    const resolved = this.#resolveStart(
      request.cursor,
      request.maxAgeMs,
      this.#now()
    );
    const matching = this.#events.filter(
      (event) =>
        event.seq >= resolved.startSeq &&
        event.name === request.name &&
        matchesArguments(request.name, request.arguments, event.data)
    );
    const selected = matching.slice(0, request.maxEvents);
    const hasMore = matching.length > selected.length;
    const last = selected.at(-1);
    const cursor =
      hasMore && last ? cursorFor(last.seq) : cursorFor(resolved.snapshotSeq);
    return {
      cursor,
      events: selected.map((event) => ({
        data: event.data,
        eventId: event.eventId,
        name: event.name,
        timestamp: event.timestamp,
      })),
      hasMore,
      nextPollMs: DEFAULT_POLL_MS,
      resultType: "complete",
      truncated: resolved.truncated,
    };
  }

  openStream(
    request: StreamRequest,
    listener: (occurrence: EventOccurrence) => void
  ): StreamOpened {
    const resolved = this.#resolveStart(
      request.cursor,
      request.maxAgeMs,
      this.#now()
    );
    const subscriber: Subscriber = {
      args: request.arguments,
      listener,
      name: request.name,
    };
    this.#subscribers.add(subscriber);
    const replay = this.#events
      .filter(
        (event) =>
          event.seq >= resolved.startSeq &&
          event.name === request.name &&
          matchesArguments(request.name, request.arguments, event.data)
      )
      .map((event) => ({
        cursor: cursorFor(event.seq),
        data: event.data,
        eventId: event.eventId,
        name: event.name,
        timestamp: event.timestamp,
      }));
    let active = true;
    return {
      activeCursor: resolved.activeCursor,
      replay,
      truncated: resolved.truncated,
      unsubscribe: () => {
        if (!active) {
          return;
        }
        active = false;
        this.#subscribers.delete(subscriber);
      },
    };
  }
}

const firstNumber = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
};

const firstString = (...values: unknown[]): string | undefined => {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
};

const spriteIdentity = (
  value: unknown
): { spriteId?: number; spriteName?: string } => {
  if (!isRecord(value)) {
    return {};
  }
  const { name, sprite, spriteId, spriteName } = value;
  const spriteObject = isRecord(sprite) ? sprite : {};
  const id = firstNumber(
    spriteId,
    typeof sprite === "number" ? sprite : undefined,
    spriteObject.id
  );
  const label = firstString(spriteName, spriteObject.name, name);
  return {
    ...(id !== undefined && { spriteId: id }),
    ...(label !== undefined && { spriteName: label }),
  };
};

const extractNumericChanges = (value: Record<string, unknown>): number => {
  const direct = firstNumber(
    value.changeCount,
    value.changes,
    value.count,
    value.changed
  );
  return direct !== undefined && direct > 0 ? direct : 0;
};

interface ChangeGroup {
  spriteId?: number;
  spriteName?: string;
  changeCount: number;
}

const groupKey = (identity: { spriteId?: number; spriteName?: string }) => {
  if (identity.spriteId !== undefined) {
    return `id:${identity.spriteId}`;
  }
  if (identity.spriteName !== undefined) {
    return `name:${identity.spriteName}`;
  }
  return "*";
};

const emitChangeEntries = (hub: EventHub, entries: unknown[]): void => {
  if (entries.length === 0) {
    return;
  }
  const groups = new Map<string, ChangeGroup>();
  for (const entry of entries) {
    const identity = spriteIdentity(entry);
    const key = groupKey(identity);
    const record = isRecord(entry) ? entry : {};
    const count = Math.max(1, extractNumericChanges(record));
    const group = groups.get(key);
    if (group) {
      group.changeCount += count;
    } else {
      groups.set(key, { ...identity, changeCount: count });
    }
  }
  for (const group of groups.values()) {
    hub.emit("aseprite.artist.edited", {
      ...(group.spriteId !== undefined && { spriteId: group.spriteId }),
      ...(group.spriteName !== undefined && {
        spriteName: group.spriteName,
      }),
      changeCount: group.changeCount,
      source: "changes",
    });
  }
};

const listFromResult = (result: Record<string, unknown>): unknown[] | null => {
  if (Array.isArray(result.changes)) {
    return result.changes;
  }
  if (Array.isArray(result.edits)) {
    return result.edits;
  }
  if (Array.isArray(result.sprites)) {
    return result.sprites;
  }
  return null;
};

const emitChanges = (hub: EventHub, result: unknown): void => {
  if (Array.isArray(result)) {
    emitChangeEntries(hub, result);
    return;
  }
  if (!isRecord(result)) {
    return;
  }
  const list = listFromResult(result);
  if (list) {
    emitChangeEntries(hub, list);
    return;
  }
  const changeCount = extractNumericChanges(result);
  if (changeCount <= 0) {
    return;
  }
  const identity = spriteIdentity(result);
  hub.emit("aseprite.artist.edited", {
    ...(identity.spriteId !== undefined && {
      spriteId: identity.spriteId,
    }),
    ...(identity.spriteName !== undefined && {
      spriteName: identity.spriteName,
    }),
    changeCount,
    source: "changes",
  });
};

/**
 * Lightweight artist-edit check used while an artist.edited subscription polls or streams.
 * The extension has no changes command yet, so a missing or failing command is ignored.
 */
const pendingChecks = new WeakMap<Link, Promise<void>>();

export const checkArtistChanges = async (
  link: Link,
  hub: EventHub
): Promise<void> => {
  if (!link.status().connected) {
    return;
  }
  const running = pendingChecks.get(link);
  if (running) {
    await running;
    return;
  }
  const check = (async () => {
    let reply: { result: unknown };
    try {
      reply = await link.request<unknown>("changes");
    } catch {
      return;
    }
    emitChanges(hub, reply.result);
  })();
  pendingChecks.set(link, check);
  try {
    await check;
  } finally {
    if (pendingChecks.get(link) === check) {
      pendingChecks.delete(link);
    }
  }
};
