// The `feedback` tool: passes an agent's report to the shared `agent-feedback` command, or appends it
// to the host spool when that command is missing or fails. It never throws and never blocks for long.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { hostname } from "node:os";
import nodePath from "node:path";
import { promisify } from "node:util";

export const FEEDBACK_KINDS = ["bug", "friction", "missing", "praise"] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_DESCRIPTION =
  "Report a bug, a confusing step, a missing feature, or something that worked well in aseprite-mcp. It never blocks your work. Never include secrets.";

const TOOL = "aseprite-mcp";
const COMMAND = "agent-feedback";
const TIMEOUT_MS = 10_000;
const MAX_TEXT = 2000;
const MAX_INPUT = 1000;
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface FeedbackReport {
  kind: FeedbackKind;
  text: string;
  input?: string;
}

export interface FeedbackOptions {
  version: string;
  /** Environment for the command lookup, the spawn and the spool path; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** A 26-character ULID: 48-bit millisecond time, then 80 random bits, in Crockford base32. */
const ulid = (now = Date.now()): string => {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i += 1) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const random = [...randomBytes(16)].map((b) => CROCKFORD[b % 32]).join("");
  return time + random;
};

const normalize = (text: string): string =>
  text
    .toLowerCase()
    .replaceAll(/(?:~|\.{0,2})?\/[^\s"'`]+/gu, "<path>")
    .replaceAll(/\b(?:0x)?[0-9a-f]{8,}\b/gu, "<hex>")
    .replaceAll(/\d+/gu, "0")
    .replaceAll(/\s+/gu, " ")
    .trim();

export const fingerprint = (kind: string, text: string): string =>
  createHash("sha256")
    .update(`${TOOL}|${kind}|${normalize(text)}`)
    .digest("hex")
    .slice(0, 16);

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const findCommand = (env: NodeJS.ProcessEnv): string | null => {
  const dirs = (env.PATH ?? "").split(nodePath.delimiter).filter(Boolean);
  if (env.HOME) {
    dirs.push(nodePath.join(env.HOME, ".local", "bin"));
  }
  for (const dir of dirs) {
    const file = nodePath.join(dir, COMMAND);
    if (isExecutable(file)) {
      return file;
    }
  }
  return null;
};

const execFileAsync = promisify(execFile);

const runCommand = async (
  file: string,
  payload: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<{ ok: true; status: string } | { ok: false; why: string }> => {
  const run = execFileAsync(file, ["submit", "--json", "-"], {
    env,
    timeout: timeoutMs,
  });
  run.child.stdin?.on("error", () => {
    // The rejected promise reports the failure.
  });
  run.child.stdin?.end(payload);
  try {
    const { stdout } = await run;
    return { ok: true, status: stdout.trim().split("\n").at(-1) ?? "" };
  } catch (error) {
    const { code, killed, message } = error as NodeJS.ErrnoException & {
      killed?: boolean;
    };
    if (killed) {
      return { ok: false, why: "timed out" };
    }
    return {
      ok: false,
      why: typeof code === "number" ? `exit ${code}` : message,
    };
  }
};

const spool = async (
  report: FeedbackReport,
  version: string,
  env: NodeJS.ProcessEnv
): Promise<void> => {
  const home = env.HOME;
  if (!home) {
    throw new Error("HOME is not set");
  }
  const dir = nodePath.join(home, ".local", "state", "agent-feedback");
  const text = report.text.slice(0, MAX_TEXT);
  const line = {
    fp: fingerprint(report.kind, text),
    host: hostname().split(".")[0].toLowerCase(),
    id: `fb_${ulid()}`,
    ...(report.input === undefined
      ? {}
      : { input: report.input.slice(0, MAX_INPUT) }),
    kind: report.kind,
    test: false,
    text,
    tool: TOOL,
    ts: new Date().toISOString(),
    v: 1,
    version,
    via: "mcp",
  };
  await mkdir(dir, { recursive: true });
  await appendFile(
    nodePath.join(dir, "spool.jsonl"),
    `${JSON.stringify(line)}\n`
  );
};

/** Delivers one report and returns a one-line status. Never throws. */
export const submitFeedback = async (
  report: FeedbackReport,
  { version, env = process.env, timeoutMs = TIMEOUT_MS }: FeedbackOptions
): Promise<string> => {
  const file = findCommand(env);
  let why = `${COMMAND} not found`;
  if (file) {
    const payload = JSON.stringify({
      kind: report.kind,
      text: report.text,
      tool: TOOL,
      version,
      via: "mcp",
      ...(report.input === undefined ? {} : { input: report.input }),
    });
    const result = await runCommand(file, payload, env, timeoutMs);
    if (result.ok) {
      return `Feedback recorded: ${result.status || "sent"}`;
    }
    why = `${COMMAND} failed: ${result.why}`;
  }
  try {
    await spool(report, version, env);
    return `Feedback spooled on this host (${why}).`;
  } catch (error) {
    return `Feedback not recorded (${why}; spool failed: ${(error as Error).message}).`;
  }
};
