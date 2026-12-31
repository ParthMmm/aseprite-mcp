// MCP Events for Aseprite: the three event types, their filters and the daemon-side checks that turn Aseprite
// activity into events.
import { event, z } from "codemode-kit";

import type { Link } from "./link.ts";
import type { CommitInfo } from "./session.ts";

const KEEP = 500;

interface ArtistEvent {
  seq: number;
  eventId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

let artistLink: Link | undefined;
const artistEvents: ArtistEvent[] = [];
let artistSeq = 0;

/** The link that the artist.edited event's check reads. One daemon owns one link per process. */
export const setArtistLink = (link: Link): void => {
  artistLink = link;
};

const appendArtist = (data: Record<string, unknown>): void => {
  artistSeq += 1;
  artistEvents.push({
    data,
    eventId: `aseprite:${artistSeq}`,
    seq: artistSeq,
    timestamp: new Date().toISOString(),
  });
  if (artistEvents.length > KEEP) {
    artistEvents.shift();
  }
};

export const EVENTS = {
  "aseprite.sprite.committed": event({
    description:
      "Fires when an execute program commits sprite edits to Aseprite.",
    filter: z.strictObject({
      spriteName: z.string().optional(),
    }),
    match: (payload, filter) =>
      filter.spriteName === undefined ||
      payload.sprites.some((sprite) => sprite.name === filter.spriteName),
    payload: z.strictObject({
      imageCount: z.number().int(),
      lost: z.number().int().optional(),
      merged: z.number().int().optional(),
      sprites: z.array(
        z.object({
          id: z.number().int(),
          name: z.string(),
          path: z.string().optional(),
        })
      ),
    }),
  }),
  "aseprite.link.changed": event({
    description:
      "Fires when the Aseprite extension connects, disconnects or changes its link error state.",
    filter: z.strictObject({
      connected: z.boolean().optional(),
    }),
    payload: z.strictObject({
      aseprite: z.string().nullable(),
      connected: z.boolean(),
      error: z.string().nullable(),
      extension: z.string().nullable(),
    }),
  }),
  "aseprite.artist.edited": event({
    check: async (filter, cursor, limit) => {
      await checkArtistChanges();
      const wanted = (filter as { spriteName?: string }).spriteName;
      let from = artistSeq;
      if (cursor !== null) {
        const parsed = /^v1:(?<seq>\d+)$/u.exec(cursor)?.groups?.seq;
        from =
          parsed === undefined
            ? (artistEvents[0]?.seq ?? artistSeq + 1) - 1
            : Number(parsed);
      }
      const matched = artistEvents.filter(
        (entry) =>
          entry.seq > from &&
          (wanted === undefined || entry.data.spriteName === wanted)
      );
      const selected = matched.slice(0, limit);
      const hasMore = matched.length > selected.length;
      const last = selected.at(-1);
      const next = hasMore && last ? last.seq : artistSeq;
      const oldest = artistEvents[0]?.seq ?? artistSeq + 1;
      return {
        cursor: `v1:${next}`,
        events: selected.map(({ data, eventId, timestamp }) => ({
          data,
          eventId,
          timestamp,
        })),
        hasMore,
        truncated: cursor !== null && from + 1 < oldest,
      };
    },
    description:
      "Fires when the artist edits a sprite, either merged during a commit or reported by a changes check.",
    filter: z.strictObject({
      spriteName: z.string().optional(),
    }),
    payload: z.strictObject({
      changeCount: z.number().int().optional(),
      lost: z.number().int().optional(),
      merged: z.number().int().optional(),
      source: z.enum(["commit", "changes"]),
      spriteId: z.number().int().optional(),
      spriteName: z.string().optional(),
    }),
  }),
} as const;

export type EventName = keyof typeof EVENTS;
export type EventEmitter = (name: string, payload: unknown) => void;

interface CommitEventInfo extends CommitInfo {
  path?: unknown;
}

/** Emits the commit event and records the artist edits for the artist.edited check log. */
export const emitCommitEvents = (
  emit: EventEmitter,
  details: { commit?: readonly CommitInfo[]; images?: readonly string[] }
): void => {
  const commits = (details.commit ?? []) as CommitEventInfo[];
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
  emit("aseprite.sprite.committed", {
    sprites: [...sprites.values()],
    ...(merged > 0 && { merged }),
    ...(lost > 0 && { lost }),
    imageCount: details.images?.length ?? 0,
  });
  for (const commit of commits) {
    const commitMerged = commit.merged ?? 0;
    const commitLost = commit.lost ?? 0;
    if (commitMerged > 0 || commitLost > 0) {
      appendArtist({
        ...(commitMerged > 0 && { merged: commitMerged }),
        ...(commitLost > 0 && { lost: commitLost }),
        source: "commit",
        spriteId: commit.sprite,
        spriteName: commit.name,
      });
    }
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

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

const recordChangeEntries = (entries: unknown[]): void => {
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
    appendArtist({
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

const recordChanges = (result: unknown): void => {
  if (Array.isArray(result)) {
    recordChangeEntries(result);
    return;
  }
  if (!isRecord(result)) {
    return;
  }
  const list = listFromResult(result);
  if (list) {
    recordChangeEntries(list);
    return;
  }
  const changeCount = extractNumericChanges(result);
  if (changeCount <= 0) {
    return;
  }
  const identity = spriteIdentity(result);
  appendArtist({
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

/** Lightweight artist-edit check used while an artist.edited subscription polls, streams or waits. */
const pendingChecks = new WeakMap<Link, Promise<void>>();

export const checkArtistChanges = async (): Promise<void> => {
  const link = artistLink;
  if (!link || !link.status().connected) {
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
    recordChanges(reply.result);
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
