// The daemon-side Program Service: the one place Link and Workspace calls from a program's process land, and
// the store state that outlives one program (owner, last seen base pixels, checkpoints, live result details).
import { randomUUID } from "node:crypto";

import { KitError } from "codemode-kit";

import type { Palette } from "./color.ts";
import { emitCommitEvents, setArtistLink } from "./events.ts";
import type { EventEmitter } from "./events.ts";
import type { BackupSprite, SavedCopy, Workspace } from "./files.ts";
import type { Link, LinkReply, LinkStatus } from "./link.ts";
import { DEFAULT_LIMITS } from "./runtime-options.ts";
import type { Limits } from "./runtime-options.ts";
import type { CelKey, CommitInfo, StoredDraft } from "./session.ts";

const CHECKPOINT_CACHE = 8;
const SEEN_SPRITES = 64;

export interface ProgramConfig {
  owner: string;
  draftBytes: number;
  libDir: string | null;
  globalsModule?: string;
  status: LinkStatus;
}

type MaybePromise<T> = T | Promise<T>;

export interface ProgramService {
  config: () => ProgramConfig;
  linkRequest: (
    runId: string,
    cmd: string,
    args?: object,
    blobs?: Uint8Array[]
  ) => Promise<{ reply: LinkReply; status: LinkStatus }>;
  checkpointPath: (
    runId: string,
    sprite: BackupSprite,
    name: unknown
  ) => Promise<string>;
  deletePalette: (runId: string, name: string) => Promise<void>;
  fileRoute: (runId: string, absPath: string) => Promise<string | null>;
  listBackups: (runId: string) => Promise<SavedCopy[]>;
  listCheckpoints: (
    runId: string,
    sprite: BackupSprite
  ) => Promise<SavedCopy[]>;
  listPalettes: (runId: string) => Promise<Record<string, Palette>>;
  loadPalette: (runId: string, name: string) => Promise<Palette>;
  resolveOpen: (
    runId: string,
    p: unknown
  ) => Promise<{ path: string; copy: boolean }>;
  resolvePath: (
    runId: string,
    p: unknown,
    defaultExt?: string
  ) => Promise<string>;
  savePalette: (runId: string, name: string, colors: Palette) => Promise<void>;
  saveView: (
    runId: string,
    spriteName: string,
    png: Uint8Array
  ) => Promise<string>;
  seenGet: (
    runId: string,
    sprite: number
  ) => MaybePromise<[CelKey, Uint8Array][] | undefined>;
  seenSet: (
    runId: string,
    sprite: number,
    entries: [CelKey, Uint8Array][]
  ) => MaybePromise<void>;
  seenDelete: (runId: string, sprite: number) => MaybePromise<void>;
  checkpointGet: (
    runId: string,
    path: string
  ) => MaybePromise<StoredDraft | undefined>;
  checkpointSet: (
    runId: string,
    path: string,
    draft: StoredDraft
  ) => MaybePromise<void>;
  noteCommit: (runId: string, info: CommitInfo) => MaybePromise<void>;
  noteImage: (runId: string, path: string) => MaybePromise<void>;
}

export interface ServiceContext {
  link: Link;
  workspace: Workspace;
  limits?: Partial<Limits>;
  globalsModule?: string | URL;
  emit?: EventEmitter;
}

export interface ServiceControl {
  abort: (runId: string, reason: unknown) => void;
  begin: (runId: string) => void;
  end: (runId: string) => void;
  live: (runId: string) => { commit: CommitInfo[]; images: string[] };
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
  setArtistLink(link);
  const owner = randomUUID();
  const seen = new Map<number, Map<CelKey, Uint8Array>>();
  const checkpoints = new Map<string, StoredDraft>();
  const lives = new Map<string, { commit: CommitInfo[]; images: string[] }>();
  const aborts = new Map<string, KitError>();
  const ensure = (runId: string): void => {
    const error = aborts.get(runId);
    if (error) {
      throw error;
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
    abort(runId, reason) {
      aborts.set(
        runId,
        new KitError(
          "Aborted",
          `Execution aborted${reason === undefined ? "." : `: ${reason instanceof Error ? reason.message : String(reason)}`}`
        )
      );
    },
    begin(runId) {
      lives.set(runId, { commit: [], images: [] });
      aborts.delete(runId);
    },
    checkpointGet: (runId, path) => {
      ensure(runId);
      return checkpoints.get(path);
    },
    checkpointPath: (runId, sprite, name) => {
      ensure(runId);
      return workspace.checkpointPath(sprite, name);
    },
    checkpointSet: (runId, path, draft) => {
      ensure(runId);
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
    }),
    deletePalette: (runId, name) => {
      ensure(runId);
      return workspace.deletePalette(name);
    },
    dispose: () => {
      offStatus?.();
    },
    end: (runId) => {
      lives.delete(runId);
      aborts.delete(runId);
    },
    fileRoute: (runId, absPath) => {
      ensure(runId);
      return workspace.fileRoute(absPath);
    },
    finish: (details) => {
      emitCommitEvents(emit, details);
    },
    linkRequest: async (runId, cmd, args, blobs) => {
      ensure(runId);
      return {
        reply: await link.request(cmd, args, blobs),
        status: link.status(),
      };
    },
    listBackups: (runId) => {
      ensure(runId);
      return workspace.listBackups();
    },
    listCheckpoints: (runId, sprite) => {
      ensure(runId);
      return workspace.listCheckpoints(sprite);
    },
    listPalettes: (runId) => {
      ensure(runId);
      return workspace.listPalettes();
    },
    live: (runId) => lives.get(runId) ?? { commit: [], images: [] },
    loadPalette: (runId, name) => {
      ensure(runId);
      return workspace.loadPalette(name);
    },
    noteCommit: (runId, info) => {
      lives.get(runId)?.commit.push(info);
    },
    noteImage: (runId, path) => {
      lives.get(runId)?.images.push(path);
    },
    resolveOpen: (runId, p) => {
      ensure(runId);
      return workspace.resolveOpen(p);
    },
    resolvePath: (runId, p, defaultExt) => {
      ensure(runId);
      return workspace.resolvePath(p, defaultExt);
    },
    savePalette: (runId, name, colors) => {
      ensure(runId);
      return workspace.savePalette(name, colors);
    },
    saveView: (runId, spriteName, png) => {
      ensure(runId);
      return workspace.saveView(spriteName, Buffer.from(png));
    },
    seenDelete: (runId, sprite) => {
      ensure(runId);
      seen.delete(sprite);
    },
    seenGet: (runId, sprite) => {
      ensure(runId);
      const map = seen.get(sprite);
      return map ? [...map] : undefined;
    },
    seenSet: (runId, sprite, entries) => {
      ensure(runId);
      seen.delete(sprite);
      seen.set(sprite, new Map(entries));
      while (seen.size > SEEN_SPRITES) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        seen.delete(oldest);
      }
    },
  };
  return service;
};
