// Deep Workspace storage module: owns path sandboxing, pairing token, views cache, saved palettes,
// and debounced autosave backups from explicit configuration (never frozen at import time).
import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir, platform, tmpdir } from "node:os";
import path from "node:path";
import { env as processEnv } from "node:process";

import { formatHex, parseHex, RESERVED_KEYS } from "./color.ts";
import type { Palette } from "./color.ts";
import type { Link } from "./link.ts";

export interface WorkspaceConfig {
  tokenEnv: string | null;
  tokenFile: string;
  remoteTokenEnv: string | null;
  remoteTokenFile: string;
  palettesFile: string;
  libDir: string | null;
  spritesDir: string | null;
  allowedDirs: string[];
  viewsDir: string;
  viewsKeep: number;
  /** Uploads from `POST /files`; null puts it beside viewsDir. */
  inboxDir: string | null;
  inboxKeep: number;
  autosaveDir: string | null;
  checkpointDir: string | null;
  backupKeep: number;
  backupDays: number;
  backupBytes: number;
}

export interface BackupSprite {
  sprite: number;
  name: string;
}

export interface BackupInfo {
  days: number;
  dir: string | null;
  enabled: boolean;
  keep: number;
  lastBackup: string | null;
  lastError: string | null;
}

/** A backup or checkpoint file, for backups() and s.checkpoints(). */
export interface SavedCopy {
  /** The checkpoint name, or the backup folder (the sprite's name). */
  name: string;
  path: string;
  /** When it was written, as an ISO time. */
  time: string;
}

export interface Backups {
  schedule: (sprites: BackupSprite[] | undefined) => void;
  flush: () => Promise<void>;
  cleanup: () => Promise<void>;
  info: () => BackupInfo;
}

/** The folders `GET /files/<area>/<path>` serves. The temp folders in allowedDirs are never served. */
export type FileArea = "sprites" | "views" | "inbox";

/** A refused upload; `status` is the HTTP status for it. */
export class UploadError extends Error {
  readonly status: 400 | 415;
  constructor(status: 400 | 415, message: string) {
    super(message);
    this.name = "UploadError";
    this.status = status;
  }
}

export interface StoredUpload {
  /** The stored file name, which differs from the name sent. */
  name: string;
  /** Absolute path; pass it to image() or sprite({ open }). */
  path: string;
}

export interface Workspace {
  readonly viewsDir: string;
  readonly inboxDir: string;
  readonly libDir: string | null;
  readonly autosaveDir: string | null;
  resolvePath: (p: unknown, defaultExt?: string) => Promise<string>;
  loadToken: (opts?: {
    create?: boolean;
    renew?: boolean;
  }) => Promise<string | null>;
  loadRemoteToken: (opts?: {
    create?: boolean;
    renew?: boolean;
  }) => Promise<string | null>;
  saveView: (spriteName: string, png: Buffer) => Promise<string>;
  pruneViews: () => Promise<void>;
  /** Writes an uploaded file into the inbox under a new name. Throws UploadError for a bad name or content. */
  storeUpload: (name: string, body: Buffer) => Promise<StoredUpload>;
  /** The real path of a regular file `segments` names inside `area`, or null. */
  servedFile: (area: string, segments: string[]) => Promise<string | null>;
  /** "/files/<area>/<path>" for a regular file inside a served area, or null. */
  fileRoute: (absPath: string) => Promise<string | null>;
  loadPalette: (name: string) => Promise<Palette>;
  savePalette: (name: string, colors: Palette) => Promise<void>;
  /** Every saved palette by name, in file order. */
  listPalettes: () => Promise<Record<string, Palette>>;
  /** Removes a saved palette; throws when there is none by that name. */
  deletePalette: (name: string) => Promise<void>;
  readonly checkpointDir: string | null;
  /** The file s.checkpoint(name) writes for this sprite; a checkpoint of the same name is replaced. */
  checkpointPath: (sprite: BackupSprite, name: unknown) => Promise<string>;
  /** This sprite's checkpoints, newest first. */
  listCheckpoints: (sprite: BackupSprite) => Promise<SavedCopy[]>;
  /** Every autosave backup, newest first. */
  listBackups: () => Promise<SavedCopy[]>;
  /** For sprite({ open }): an allowed path, or a backup or checkpoint file, which opens as a copy. */
  resolveOpen: (p: unknown) => Promise<{ path: string; copy: boolean }>;
  createBackups: (opts: {
    link: Link;
    log?: (...args: unknown[]) => void;
  }) => Backups;
}

const BACKUP_DELAY_MS = 3000;
// The first bytes each upload type must start with (.aseprite: magic number 0xA5E0 at offset 4).
const UPLOAD_TYPES: Record<string, (b: Buffer) => boolean> = {
  ".ase": (b) => b.length >= 128 && b.readUInt16LE(4) === 0xa5_e0,
  ".aseprite": (b) => b.length >= 128 && b.readUInt16LE(4) === 0xa5_e0,
  ".gif": (b) => /^GIF8[79]a/u.test(b.subarray(0, 6).toString("latin1")),
  ".jpeg": (b) => b.subarray(0, 3).equals(Buffer.of(0xff, 0xd8, 0xff)),
  ".jpg": (b) => b.subarray(0, 3).equals(Buffer.of(0xff, 0xd8, 0xff)),
  ".png": (b) =>
    b
      .subarray(0, 8)
      .equals(Buffer.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
};
// Path separators and characters Windows forbids in file names; control characters are checked apart.
const BAD_NAME_CHARS = /[/\\:*?"<>|]/u;
// What storeUpload names a file: base-36 time, 8 hex digits, the sent name's stem.
const STORED_NAME = /^[\da-z]+-[\da-f]{8}-[\w-]*\.[a-z]+$/u;

/** True for an empty name, a dot name ("..", ".token"), or one with a separator or control character. */
const badName = (name: string): boolean =>
  !name ||
  name.startsWith(".") ||
  BAD_NAME_CHARS.test(name) ||
  [...name].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

const inside = (base: string, real: string): boolean =>
  real === base ||
  real.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
const DAY_MS = 86_400_000;

const positive = (text: string | undefined, fallback: number): number =>
  Number(text) > 0 ? Number(text) : fallback;

const newToken = (): string => randomBytes(24).toString("hex");
const ignore = (): null => null;
const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** Reads a WorkspaceConfig snapshot from `env` (defaults to `process.env`). */
export const workspaceConfigFromEnv = (
  env: NodeJS.ProcessEnv = processEnv
): WorkspaceConfig => {
  const home = homedir();
  const configDir = path.join(
    env.XDG_CONFIG_HOME ?? path.join(home, ".config"),
    "aseprite-mcp"
  );
  const spritesDir =
    env.ASEPRITE_MCP_SPRITES_DIR ?? path.join(home, "Pictures", "aseprite-mcp");
  // macOS reports its temp dir as /var/folders/..., yet most tools write to /tmp.
  const defaultDirs = [
    spritesDir,
    tmpdir(),
    ...(platform() === "win32" ? [] : ["/tmp"]),
  ];
  const allowedDirs = [
    ...new Set(
      (env.ASEPRITE_MCP_FILE_DIRS ?? defaultDirs.join(path.delimiter))
        .split(path.delimiter)
        .filter(Boolean)
    ),
  ];
  const cacheRoot =
    platform() === "darwin"
      ? path.join(home, "Library", "Caches")
      : (env.XDG_CACHE_HOME ?? path.join(home, ".cache"));
  const autosaveDir =
    env.ASEPRITE_MCP_AUTOSAVE === "off"
      ? null
      : env.ASEPRITE_MCP_AUTOSAVE || path.join(configDir, "autosave");
  const checkpointDir =
    env.ASEPRITE_MCP_CHECKPOINTS === "off"
      ? null
      : env.ASEPRITE_MCP_CHECKPOINTS || path.join(configDir, "checkpoints");
  return {
    allowedDirs,
    autosaveDir,
    backupBytes: positive(env.ASEPRITE_MCP_AUTOSAVE_MB, 200) * 1024 * 1024,
    backupDays: positive(env.ASEPRITE_MCP_AUTOSAVE_DAYS, 14),
    backupKeep: positive(env.ASEPRITE_MCP_AUTOSAVE_KEEP, 5),
    checkpointDir,
    inboxDir: env.ASEPRITE_MCP_INBOX_DIR || null,
    inboxKeep: 50,
    libDir: env.ASEPRITE_MCP_LIB_DIR ?? path.join(configDir, "lib"),
    palettesFile:
      env.ASEPRITE_MCP_PALETTE_FILE ?? path.join(configDir, "palettes.json"),
    remoteTokenEnv: env.ASEPRITE_MCP_REMOTE_TOKEN || null,
    remoteTokenFile:
      env.ASEPRITE_MCP_REMOTE_TOKEN_FILE ??
      path.join(configDir, "remote-token"),
    spritesDir,
    tokenEnv: env.ASEPRITE_MCP_TOKEN || null,
    tokenFile: env.ASEPRITE_MCP_TOKEN_FILE ?? path.join(configDir, "token"),
    viewsDir:
      env.ASEPRITE_MCP_VIEWS_DIR ??
      path.join(cacheRoot, "aseprite-mcp", "views"),
    viewsKeep: 200,
  };
};

// Resolves symlinks, falling back to the parent folder for a file that does not exist yet.
const realOrParent = async (abs: string): Promise<string> => {
  try {
    return await realpath(abs);
  } catch {
    const parent = path.dirname(abs);
    const dir = await realpath(parent).catch(() => parent);
    return path.join(dir, path.basename(abs));
  }
};

const pad = (v: number): string => String(v).padStart(2, "0");

const stampNow = (): string => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
};

// Every new sprite is called "Sprite" until saved, and ids can repeat after a restart of Aseprite, so untitled copies
// are kept apart by daemon start time plus id; otherwise trimming one sprite's folder would delete another's copies.
const folderName = (name: unknown, id: number, session: string): string => {
  const safe = String(name)
    .replaceAll(/[^\w. -]+/gu, "_")
    .trim()
    .slice(0, 60);
  return safe && safe !== "Sprite" ? safe : `untitled ${session} ${id}`;
};

const writeTokenFile = async (file: string, token: string): Promise<void> => {
  await mkdir(path.dirname(file), { mode: 0o700, recursive: true });
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  // writeFile keeps the mode of a file that already exists.
  await chmod(file, 0o600);
};

const loadSecret = async (
  tokenEnv: string | null,
  tokenFile: string,
  { create = true, renew = false }: { create?: boolean; renew?: boolean } = {}
): Promise<string | null> => {
  if (renew) {
    const token = newToken();
    await writeTokenFile(tokenFile, token);
    return token;
  }
  if (tokenEnv) {
    return tokenEnv;
  }
  try {
    const text = await readFile(tokenFile, "utf-8");
    const token = text.trim();
    if (token) {
      return token;
    }
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
  }
  if (!create) {
    return null;
  }
  const token = newToken();
  await writeTokenFile(tokenFile, token);
  return token;
};

const readPalettesFile = async (
  file: string
): Promise<Record<string, Palette>> => {
  const text = await readFile(file, "utf-8").catch((error) => {
    if (!isMissing(error)) {
      throw error;
    }
    return null;
  });
  if (text === null) {
    return {};
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`The palettes file ${file} is not valid JSON.`);
  }
};

/** .aseprite files in `folder`, newest first, named by `nameOf(file)`. */
const savedIn = async (
  folder: string,
  nameOf: (file: string) => string
): Promise<SavedCopy[]> => {
  const files = await readdir(folder).catch(() => [] as string[]);
  const found = await Promise.all(
    files
      .filter((f) => f.endsWith(".aseprite"))
      .map(async (f) => {
        const target = path.join(folder, f);
        const info = await stat(target).catch(ignore);
        return info?.isFile()
          ? [{ name: nameOf(f), path: target, t: info.mtimeMs }]
          : [];
      })
  );
  return found
    .flat()
    .toSorted((a, b) => b.t - a.t)
    .map(({ name, path: p, t }) => ({
      name,
      path: p,
      time: new Date(t).toISOString(),
    }));
};

/** Creates a Workspace storage module from explicit config (merged over environment defaults). */
export const createWorkspace = (
  overrides: Partial<WorkspaceConfig> = {},
  env: NodeJS.ProcessEnv = processEnv
): Workspace => {
  const cfg: WorkspaceConfig = {
    ...workspaceConfigFromEnv(env),
    ...overrides,
  };
  const inboxDir =
    cfg.inboxDir ?? path.join(path.dirname(cfg.viewsDir), "inbox");
  let viewSeq = 0;
  // Names untitled sprites' backup and checkpoint folders for this daemon run.
  const session = stampNow();

  // The inbox is always readable, so image() takes upload paths whatever ASEPRITE_MCP_FILE_DIRS says.
  const insideAllowedDir = async (real: string): Promise<boolean> => {
    const bases = await Promise.all(
      [...cfg.allowedDirs, inboxDir].map((dir) => realpath(dir).catch(ignore))
    );
    return bases.some((base) => base !== null && inside(base, real));
  };

  // Symlinks are resolved first, so a link inside an allowed folder cannot reach outside it.
  const resolvePath = async (
    p: unknown,
    defaultExt = ".aseprite"
  ): Promise<string> => {
    if (typeof p !== "string" || !p) {
      throw new Error("Pass a file path as a string.");
    }
    let target = p;
    if (cfg.spritesDir && /^[^/\\~]+$/u.test(target)) {
      await mkdir(cfg.spritesDir, { recursive: true });
      target = path.join(
        cfg.spritesDir,
        path.extname(target) ? target : `${target}${defaultExt}`
      );
    }
    if (!path.isAbsolute(target) && !target.startsWith("~")) {
      throw new Error(
        `'${target}' is relative; pass a name such as "slime" or an absolute path.`
      );
    }
    const abs = path.resolve(target.replace(/^~(?=\/|$)/u, homedir()));
    const real = await realOrParent(abs);
    if (!(await insideAllowedDir(real))) {
      throw new Error(
        `'${abs}' is outside the allowed folders: ${cfg.allowedDirs.join(", ") || "(none configured)"}.`
      );
    }
    return real;
  };

  const loadToken = (opts?: {
    create?: boolean;
    renew?: boolean;
  }): Promise<string | null> => loadSecret(cfg.tokenEnv, cfg.tokenFile, opts);

  const loadRemoteToken = (opts?: {
    create?: boolean;
    renew?: boolean;
  }): Promise<string | null> =>
    loadSecret(cfg.remoteTokenEnv, cfg.remoteTokenFile, opts);

  const saveView = async (spriteName: string, png: Buffer): Promise<string> => {
    await mkdir(cfg.viewsDir, { recursive: true });
    const safe = spriteName.replaceAll(/[^\w.-]+/gu, "_").slice(0, 40);
    viewSeq += 1;
    const outPath = path.join(
      cfg.viewsDir,
      `${Date.now()}-${process.pid}-${viewSeq}-${safe}.png`
    );
    await writeFile(outPath, png);
    return outPath;
  };

  const pruneViews = async (): Promise<void> => {
    const listing = await readdir(cfg.viewsDir).catch(() => [] as string[]);
    const names = listing.filter((n) => n.endsWith(".png"));
    if (names.length <= cfg.viewsKeep) {
      return;
    }
    const dated = await Promise.all(
      names.map(async (n) => {
        const info = await stat(path.join(cfg.viewsDir, n)).catch(ignore);
        return { path: path.join(cfg.viewsDir, n), t: info?.mtimeMs ?? 0 };
      })
    );
    dated.sort((a, b) => b.t - a.t);
    await Promise.all(
      dated.slice(cfg.viewsKeep).map((f) => unlink(f.path).catch(ignore))
    );
  };

  const areas = (): [FileArea, string][] => [
    ...(cfg.spritesDir
      ? [["sprites", cfg.spritesDir] as [FileArea, string]]
      : []),
    ["views", cfg.viewsDir],
    ["inbox", inboxDir],
  ];

  const pruneInbox = async (): Promise<void> => {
    // Only names storeUpload made: the inbox folder may be one the user also keeps other files in.
    const all = await readdir(inboxDir).catch(() => [] as string[]);
    const listing = all.filter((n) => STORED_NAME.test(n));
    if (listing.length <= cfg.inboxKeep) {
      return;
    }
    const dated = await Promise.all(
      listing.map(async (n) => {
        const info = await stat(path.join(inboxDir, n)).catch(ignore);
        return { path: path.join(inboxDir, n), t: info?.mtimeMs ?? 0 };
      })
    );
    dated.sort((a, b) => b.t - a.t);
    await Promise.all(
      dated.slice(cfg.inboxKeep).map((f) => unlink(f.path).catch(ignore))
    );
  };

  const storeUpload = async (
    name: string,
    body: Buffer
  ): Promise<StoredUpload> => {
    if (name.length > 200 || badName(name)) {
      throw new UploadError(
        400,
        "Pass ?name= with a plain file name such as ref.png: no folders, no leading dot."
      );
    }
    const ext = path.extname(name).toLowerCase();
    const matches = Object.hasOwn(UPLOAD_TYPES, ext) ? UPLOAD_TYPES[ext] : null;
    if (!matches) {
      throw new UploadError(
        415,
        `Uploads must be one of ${Object.keys(UPLOAD_TYPES).join(", ")}; got '${ext || name}'.`
      );
    }
    if (!matches(body)) {
      throw new UploadError(
        415,
        `The body is not a ${ext} file. Send the raw file bytes, not a form.`
      );
    }
    const stem = path
      .basename(name, path.extname(name))
      .replaceAll(/[^\w-]+/gu, "_")
      .slice(0, 60);
    const stored = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}-${stem}${ext}`;
    await mkdir(inboxDir, { recursive: true });
    const target = path.join(inboxDir, stored);
    // "wx" fails on any existing entry, symlinks included, so an upload never writes through a link.
    const handle = await open(target, "wx", 0o600);
    try {
      await handle.writeFile(body);
    } finally {
      await handle.close();
    }
    await pruneInbox();
    return { name: stored, path: await realpath(target) };
  };

  const servedFile = async (
    area: string,
    segments: string[]
  ): Promise<string | null> => {
    const root = areas().find(([a]) => a === area)?.[1];
    if (!root || segments.length === 0 || segments.some(badName)) {
      return null;
    }
    const base = await realpath(root).catch(ignore);
    if (!base) {
      return null;
    }
    // realpath follows every symlink, so a link that points out of the area fails the inside() check.
    const real = await realpath(path.join(base, ...segments)).catch(ignore);
    if (!(real && inside(base, real) && real !== base)) {
      return null;
    }
    const info = await stat(real).catch(ignore);
    return info?.isFile() ? real : null;
  };

  const fileRoute = async (absPath: string): Promise<string | null> => {
    const real = await realpath(absPath).catch(ignore);
    const info = real ? await stat(real).catch(ignore) : null;
    if (!(real && info?.isFile())) {
      return null;
    }
    const bases = await Promise.all(
      areas().map(async ([area, dir]) => ({
        area,
        base: await realpath(dir).catch(ignore),
      }))
    );
    // Most specific area first: the views folder may sit inside the sprites folder.
    const found = bases
      .filter(
        (b): b is { area: FileArea; base: string } =>
          b.base !== null && inside(b.base, real) && b.base !== real
      )
      .toSorted((a, b) => b.base.length - a.base.length);
    for (const { area, base } of found) {
      const segments = path.relative(base, real).split(path.sep);
      if (!segments.some(badName)) {
        return `/files/${area}/${segments.map(encodeURIComponent).join("/")}`;
      }
    }
    return null;
  };

  const writePalettes = async (all: Record<string, Palette>): Promise<void> => {
    await mkdir(path.dirname(cfg.palettesFile), { recursive: true });
    const tmp = `${cfg.palettesFile}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(all, null, 2)}\n`);
    await rename(tmp, cfg.palettesFile);
  };

  const loadPalette = async (name: string): Promise<Palette> => {
    const all = await readPalettesFile(cfg.palettesFile);
    if (!Object.hasOwn(all, name)) {
      throw new Error(
        `No saved palette '${name}'. Saved: ${Object.keys(all).join(", ") || "none"}`
      );
    }
    return all[name];
  };

  const savePalette = async (name: string, colors: Palette): Promise<void> => {
    const clean: Palette = {};
    for (const [key, color] of Object.entries(colors)) {
      if ([...key].length !== 1 || RESERVED_KEYS.has(key)) {
        throw new Error(
          `${JSON.stringify(key)} cannot be palette keys: use one character other than "." and space.`
        );
      }
      clean[key] = formatHex(parseHex(color));
    }
    const all = await readPalettesFile(cfg.palettesFile);
    all[name] = clean;
    await writePalettes(all);
  };

  const listPalettes = (): Promise<Record<string, Palette>> =>
    readPalettesFile(cfg.palettesFile);

  const deletePalette = async (name: string): Promise<void> => {
    const all = await readPalettesFile(cfg.palettesFile);
    if (!Object.hasOwn(all, name)) {
      throw new Error(
        `No saved palette '${name}'. Saved: ${Object.keys(all).join(", ") || "none"}`
      );
    }
    await writePalettes(
      Object.fromEntries(Object.entries(all).filter(([key]) => key !== name))
    );
  };

  const createBackups = ({
    link,
    log,
  }: {
    link: Link;
    log?: (...args: unknown[]) => void;
  }): Backups => {
    const dir = cfg.autosaveDir;
    const queue = new Map<number, string>();
    let timer: NodeJS.Timeout | undefined;
    let chain: Promise<void> = Promise.resolve();
    let lastBackup: string | null = null;
    let lastError: string | null = null;

    const trimFolder = async (folder: string): Promise<void> => {
      const listing = await readdir(folder);
      const files = listing
        .filter((f) => f.endsWith(".aseprite"))
        .toSorted()
        .toReversed();
      await Promise.all(
        files
          .slice(cfg.backupKeep)
          .map((f) => unlink(path.join(folder, f)).catch(ignore))
      );
    };

    const backupOne = async (id: number, name: string): Promise<void> => {
      const folder = path.join(dir ?? "", folderName(name, id, session));
      try {
        await mkdir(folder, { recursive: true });
        await link.request("backup", {
          path: path.join(folder, `${stampNow()}.aseprite`),
          sprite: id,
        });
        await trimFolder(folder);
        lastBackup = new Date().toISOString();
        lastError = null;
      } catch (error) {
        lastError = errorMessage(error);
        log?.(`Backup of '${name}' failed: ${lastError}`);
      }
    };

    const backupAll = async (batch: [number, string][]): Promise<void> => {
      const [first, ...rest] = batch;
      if (!first) {
        return;
      }
      await backupOne(...first);
      await backupAll(rest);
    };

    const runAfter = async (
      previous: Promise<void>,
      batch: [number, string][]
    ): Promise<void> => {
      await previous;
      try {
        await backupAll(batch);
      } catch (error) {
        lastError = errorMessage(error);
        log?.("Backup failed:", lastError);
      }
    };

    const drain = (): Promise<void> => {
      clearTimeout(timer);
      timer = undefined;
      const batch = [...queue];
      queue.clear();
      if (batch.length === 0) {
        return chain;
      }
      chain = runAfter(chain, batch);
      return chain;
    };

    const cleanup = async (): Promise<void> => {
      if (!dir) {
        return;
      }
      const folders = await readdir(dir).catch(() => [] as string[]);
      const listed = await Promise.all(
        folders.map(async (folder) => {
          const files = await readdir(path.join(dir, folder)).catch(
            () => [] as string[]
          );
          return Promise.all(
            files
              .filter((file) => file.endsWith(".aseprite"))
              .map(async (file) => {
                const target = path.join(dir, folder, file);
                return { info: await stat(target).catch(ignore), target };
              })
          );
        })
      );
      const found = listed
        .flat()
        .flatMap(({ info, target }) =>
          info?.isFile()
            ? [{ path: target, size: info.size, t: info.mtimeMs }]
            : []
        )
        .toSorted((a, b) => b.t - a.t);
      let total = 0;
      const doomed: string[] = [];
      for (const f of found) {
        total += f.size;
        if (
          Date.now() - f.t > cfg.backupDays * DAY_MS ||
          total > cfg.backupBytes
        ) {
          doomed.push(f.path);
        }
      }
      await Promise.all(
        doomed.map((doomedPath) => rm(doomedPath, { force: true }))
      );
      // Only succeeds when empty.
      await Promise.all(
        folders.map((folder) => rmdir(path.join(dir, folder)).catch(ignore))
      );
    };

    return {
      cleanup,
      flush: drain,
      info: () => ({
        days: cfg.backupDays,
        dir,
        enabled: dir !== null,
        keep: cfg.backupKeep,
        lastBackup,
        lastError,
      }),
      schedule: (sprites) => {
        if (!dir || !sprites?.length) {
          return;
        }
        for (const s of sprites) {
          queue.set(s.sprite, s.name);
        }
        clearTimeout(timer);
        timer = setTimeout(drain, BACKUP_DELAY_MS);
        timer.unref();
      },
    };
  };

  const checkpointFolder = (sprite: BackupSprite): string => {
    if (!cfg.checkpointDir) {
      throw new Error(
        "checkpoint: checkpoints are turned off in this daemon (ASEPRITE_MCP_CHECKPOINTS=off)."
      );
    }
    return path.join(
      cfg.checkpointDir,
      folderName(sprite.name, sprite.sprite, session)
    );
  };

  const checkpointPath = async (
    sprite: BackupSprite,
    name: unknown
  ): Promise<string> => {
    if (typeof name !== "string" || !/^\w[\w .-]{0,59}$/u.test(name)) {
      throw new Error(
        `checkpoint: name must be 1-60 letters, digits, spaces, "_", "-" or ".", starting with a letter or digit; got ${JSON.stringify(name)}.`
      );
    }
    const folder = checkpointFolder(sprite);
    await mkdir(folder, { recursive: true });
    return path.join(folder, `${name}.aseprite`);
  };

  const listCheckpoints = (sprite: BackupSprite): Promise<SavedCopy[]> =>
    savedIn(checkpointFolder(sprite), (f) => f.slice(0, -".aseprite".length));

  const listBackups = async (): Promise<SavedCopy[]> => {
    const dir = cfg.autosaveDir;
    if (!dir) {
      return [];
    }
    const folders = await readdir(dir).catch(() => [] as string[]);
    const all = await Promise.all(
      folders.map((folder) => savedIn(path.join(dir, folder), () => folder))
    );
    return all.flat().toSorted((a, b) => (a.time < b.time ? 1 : -1));
  };

  /** The real path of an existing .aseprite file inside the backup or checkpoint folder, or null. */
  const savedCopyPath = async (p: unknown): Promise<string | null> => {
    if (
      typeof p !== "string" ||
      !path.isAbsolute(p) ||
      !p.endsWith(".aseprite")
    ) {
      return null;
    }
    const real = await realpath(p).catch(ignore);
    const info = real ? await stat(real).catch(ignore) : null;
    if (!(real && info?.isFile())) {
      return null;
    }
    const roots = await Promise.all(
      [cfg.autosaveDir, cfg.checkpointDir].map((dir) =>
        dir ? realpath(dir).catch(ignore) : null
      )
    );
    return roots.some(
      (root) => root !== null && real !== root && inside(root, real)
    )
      ? real
      : null;
  };

  // Backups and checkpoints are not allowed folders, so save, export and image() cannot reach them. An existing
  // .aseprite file inside them opens, always as a copy with no file, even when an allowed folder holds them.
  const resolveOpen = async (
    p: unknown
  ): Promise<{ path: string; copy: boolean }> => {
    const saved = await savedCopyPath(p);
    return saved
      ? { copy: true, path: saved }
      : { copy: false, path: await resolvePath(p) };
  };

  return {
    autosaveDir: cfg.autosaveDir,
    checkpointDir: cfg.checkpointDir,
    checkpointPath,
    createBackups,
    deletePalette,
    fileRoute,
    inboxDir,
    libDir: cfg.libDir,
    listBackups,
    listCheckpoints,
    listPalettes,
    loadPalette,
    loadRemoteToken,
    loadToken,
    pruneViews,
    resolveOpen,
    resolvePath,
    savePalette,
    saveView,
    servedFile,
    storeUpload,
    viewsDir: cfg.viewsDir,
  };
};
