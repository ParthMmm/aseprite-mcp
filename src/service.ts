// The daemon-side Program Service: the one place Link and Workspace calls from a program's process land, and
// the store state that outlives one program (owner, last seen base pixels, checkpoints, live result details).
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import { KitError } from "codemode-kit";

import type { Palette } from "./color.ts";
import { emitCommitEvents } from "./events.ts";
import type { EventEmitter } from "./events.ts";
import type { BackupSprite, SavedCopy, Workspace } from "./files.ts";
import type { Link, LinkReply, LinkStatus } from "./link.ts";
import { DEFAULT_LIMITS } from "./runtime-options.ts";
import type { Limits } from "./runtime-options.ts";
import type { CelKey, CommitInfo, StoredDraft } from "./session.ts";

const CHECKPOINT_CACHE = 8;

export interface ProgramConfig {
  owner: string;
  draftBytes: number;
  libDir: string | null;
  globalsModule?: string;
  status: LinkStatus;
  baseUrl?: string;
  inline: boolean;
  libraries: readonly string[];
}

type MaybePromise<T> = T | Promise<T>;

export interface ProgramService {
  config: () => ProgramConfig;
  linkRequest: (
    cmd: string,
    args?: object,
    blobs?: Uint8Array[]
  ) => Promise<{ reply: LinkReply; status: LinkStatus }>;
  checkpointPath: (sprite: BackupSprite, name: unknown) => Promise<string>;
  deletePalette: (name: string) => Promise<void>;
  fileRoute: (absPath: string) => Promise<string | null>;
  listBackups: () => Promise<SavedCopy[]>;
  listCheckpoints: (sprite: BackupSprite) => Promise<SavedCopy[]>;
  listPalettes: () => Promise<Record<string, Palette>>;
  loadPalette: (name: string) => Promise<Palette>;
  resolveOpen: (p: unknown) => Promise<{ path: string; copy: boolean }>;
  resolvePath: (p: unknown, defaultExt?: string) => Promise<string>;
  savePalette: (name: string, colors: Palette) => Promise<void>;
  saveView: (spriteName: string, png: Uint8Array) => Promise<string>;
  seenGet: (sprite: number) => MaybePromise<[CelKey, Uint8Array][] | undefined>;
  seenSet: (
    sprite: number,
    entries: [CelKey, Uint8Array][]
  ) => MaybePromise<void>;
  seenDelete: (sprite: number) => MaybePromise<void>;
  checkpointGet: (path: string) => MaybePromise<StoredDraft | undefined>;
  checkpointSet: (path: string, draft: StoredDraft) => MaybePromise<void>;
  noteCommit: (info: CommitInfo) => MaybePromise<void>;
  noteImage: (path: string) => MaybePromise<void>;
}

export interface RequestInfo {
  readonly baseUrl?: string;
  readonly inline: boolean;
}
export const requestContext = new AsyncLocalStorage<RequestInfo>();

export interface ServiceContext {
  link: Link;
  workspace: Workspace;
  limits?: Partial<Limits>;
  globalsModule?: string | URL;
  emit?: EventEmitter;
}

export interface ServiceControl {
  abort: (reason: unknown) => void;
  begin: (request: { baseUrl?: string; inline: boolean }) => void;
  setLibraries: (names: readonly string[]) => void;
  live: () => { commit: CommitInfo[]; images: string[] };
  finish: (details: {
    commit?: readonly CommitInfo[];
    images?: readonly string[];
  }) => void;
  dispose: () => void;
}

export type Service = ProgramService & ServiceControl;

export const createProgramService = ({
  link,
  workspace,
  limits = {},
  globalsModule,
  emit = () => {
    /* No event listener. */
  },
}: ServiceContext): Service => {
  const owner = randomUUID();
  const seen = new Map<number, Map<CelKey, Uint8Array>>();
  const checkpoints = new Map<string, StoredDraft>();
  let request: { baseUrl?: string; inline: boolean } = { inline: false };
  let libraries: readonly string[] = [];
  let live = { commit: [] as CommitInfo[], images: [] as string[] };
  let abortError: KitError | undefined;
  const ensure = (): void => {
    if (abortError) {
      throw abortError;
    }
  };
  const offStatus = link.onStatusChange?.((status) => {
    emit("aseprite.link.changed", {
      aseprite: status.aseprite ?? null,
      connected: status.connected,
      error: status.error,
      extension: status.extension,
    });
  });
  const service: Service = {
    abort(reason) {
      abortError = new KitError(
        "Aborted",
        `Execution aborted${reason === undefined ? "." : `: ${reason instanceof Error ? reason.message : String(reason)}`}`
      );
    },
    begin(next) {
      request = next;
      live = { commit: [], images: [] };
      abortError = undefined;
    },
    checkpointGet: (path) => {
      ensure();
      return checkpoints.get(path);
    },
    checkpointPath: (sprite, name) => {
      ensure();
      return workspace.checkpointPath(sprite, name);
    },
    checkpointSet: (path, draft) => {
      ensure();
      checkpoints.delete(path);
      checkpoints.set(path, draft);
      for (const old of [...checkpoints.keys()].slice(0, -CHECKPOINT_CACHE)) {
        checkpoints.delete(old);
      }
    },
    config: () => ({
      owner,
      draftBytes: { ...DEFAULT_LIMITS, ...limits }.draftBytes,
      libDir: workspace.libDir,
      ...(globalsModule !== undefined && {
        globalsModule: String(globalsModule),
      }),
      status: link.status(),
      ...(request.baseUrl !== undefined && { baseUrl: request.baseUrl }),
      inline: request.inline,
      libraries,
    }),
    deletePalette: (name) => {
      ensure();
      return workspace.deletePalette(name);
    },
    dispose: () => {
      offStatus?.();
    },
    fileRoute: (absPath) => {
      ensure();
      return workspace.fileRoute(absPath);
    },
    finish: (details) => {
      emitCommitEvents(emit, details);
    },
    linkRequest: async (cmd, args, blobs) => {
      ensure();
      return {
        reply: await link.request(cmd, args, blobs),
        status: link.status(),
      };
    },
    listBackups: () => {
      ensure();
      return workspace.listBackups();
    },
    listCheckpoints: (sprite) => {
      ensure();
      return workspace.listCheckpoints(sprite);
    },
    listPalettes: () => {
      ensure();
      return workspace.listPalettes();
    },
    live: () => live,
    loadPalette: (name) => {
      ensure();
      return workspace.loadPalette(name);
    },
    noteCommit: (info) => {
      live.commit.push(info);
    },
    noteImage: (path) => {
      live.images.push(path);
    },
    resolveOpen: (p) => {
      ensure();
      return workspace.resolveOpen(p);
    },
    resolvePath: (p, defaultExt) => {
      ensure();
      return workspace.resolvePath(p, defaultExt);
    },
    savePalette: (name, colors) => {
      ensure();
      return workspace.savePalette(name, colors);
    },
    saveView: (spriteName, png) => {
      ensure();
      return workspace.saveView(spriteName, Buffer.from(png));
    },
    setLibraries: (names) => {
      libraries = names;
    },
    seenDelete: (sprite) => {
      ensure();
      seen.delete(sprite);
    },
    seenGet: (sprite) => {
      ensure();
      const map = seen.get(sprite);
      return map ? [...map] : undefined;
    },
    seenSet: (sprite, entries) => {
      ensure();
      seen.set(sprite, new Map(entries));
    },
  };
  return service;
};
