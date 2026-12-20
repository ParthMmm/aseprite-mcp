// Options and limits shared by the main-thread runtime (worker.ts) and the in-thread runner (program.ts).
import type { Workspace } from "./files.ts";
import type { Link } from "./link.ts";

export interface Limits {
  draftBytes: number;
  maxOutputBytes: number;
  timeoutMs: number;
}

/** `baseUrl` is the caller's own origin for the daemon, used to build download URLs in results. */
export interface ExecuteOptions {
  signal?: AbortSignal;
  baseUrl?: string;
  /** A shorter limit for this program; the runtime's own `timeoutMs` caps it. */
  timeoutMs?: number;
}

/** The limit one program gets: `requested` when it is a positive number below `max`, else `max`. */
export const runLimit = (max: number, requested?: number): number =>
  typeof requested === "number" && requested > 0
    ? Math.min(max, Math.ceil(requested))
    : max;

export interface RuntimeOptions {
  link: Link;
  workspace: Workspace;
  limits?: Partial<Limits>;
  /** Test seam: a module whose default export holds extra program globals. */
  globalsModule?: string | URL;
}

/** The Workspace methods a program can reach; the Program Worker proxies only these to the main thread. */
export const PROGRAM_WORKSPACE_METHODS = [
  "checkpointPath",
  "deletePalette",
  "fileRoute",
  "listBackups",
  "listCheckpoints",
  "listPalettes",
  "loadPalette",
  "resolveOpen",
  "resolvePath",
  "savePalette",
  "saveView",
] as const;
export type ProgramWorkspace = Pick<
  Workspace,
  (typeof PROGRAM_WORKSPACE_METHODS)[number] | "libDir"
>;

export const DEFAULT_LIMITS: Limits = {
  draftBytes: 64 * 1024 * 1024,
  maxOutputBytes: 64_000,
  timeoutMs: 60_000,
};
