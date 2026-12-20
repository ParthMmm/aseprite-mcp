// The Program Worker: one worker thread per process runs every program (worker-entry.ts) and calls back here for
// Link and Workspace. PsychoScript's own timer cannot stop a backtracking regular expression or a capability
// that blocks, so this thread ends the worker when a program runs past its limit and starts a new one on the
// next call. Each createRuntime is a Host in the worker with its own Link, Workspace and limits; the daemon
// has one, tests have many, and they share the worker so each does not pay its start-up.
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

import { messageOf } from "./check.ts";
import type { Link, LinkStatus } from "./link.ts";
import type { CommitInfo, ExecuteResult } from "./program.ts";
import {
  DEFAULT_LIMITS,
  PROGRAM_WORKSPACE_METHODS,
  runLimit,
} from "./runtime-options.ts";
import type {
  ExecuteOptions,
  Limits,
  RuntimeOptions,
} from "./runtime-options.ts";

/** What the worker needs to make a Host's runner. */
export interface HostData {
  limits: Limits;
  owner: string;
  libDir: string | null;
  status: LinkStatus;
  globalsModule?: string;
}

export type ToWorker =
  | { type: "host"; host: number; data: HostData }
  | {
      type: "run";
      host: number;
      run: number;
      code: string;
      baseUrl?: string;
      status: LinkStatus;
      timeoutMs: number;
    }
  | { type: "abort"; run: number; reason: string }
  | ({ type: "reply"; id: number; host: number; status: LinkStatus } & (
      | { ok: true; value: unknown }
      | { ok: false; name: string; message: string }
    ));

type FromWorker =
  | { type: "ready" }
  | { type: "start"; run: number }
  | { type: "commit-start"; run: number }
  | { type: "commit"; run: number; info: CommitInfo }
  | { type: "image"; run: number; path: string }
  | { type: "result"; run: number; result: ExecuteResult }
  | {
      type: "call";
      id: number;
      host: number;
      target: "link" | "workspace";
      method: string;
      args: unknown[];
    };

interface Host {
  link: Link;
  workspace: RuntimeOptions["workspace"];
  data: Omit<HostData, "status">;
}

/** A program in the worker, with the commits and views it made so far. */
interface Pending {
  t0: number;
  limitMs: number;
  resolve: (r: ExecuteResult) => void;
  /** Starts the deadline; the worker calls it when the program starts. */
  arm: () => void;
  timer?: NodeJS.Timeout;
  commit: CommitInfo[];
  images: string[];
}

interface Current {
  worker: Worker;
  ready: Promise<boolean>;
  /** Hosts the worker has a runner for. */
  hosts: Set<number>;
}

/** The worker gets this long past `timeoutMs` to stop the program itself, which keeps its logs. */
const graceMs = (timeoutMs: number): number =>
  Math.min(1000, Math.max(50, timeoutMs / 4));
// Pixel buffers are ArrayBuffers outside this heap; this caps program objects only.
const WORKER_HEAP_MB = 2048;
const ENTRY = new URL("worker-entry.ts", import.meta.url);
const ALLOWED = new Set<string>(PROGRAM_WORKSPACE_METHODS);

const hosts = new Map<number, Host>();
const runs = new Map<number, Pending>();
let hostSeq = 0;
let runSeq = 0;
let current: Current | null = null;
// Calls in progress; the worker keeps the process alive only while there is one.
let busy = 0;

const failure = (
  t0: number,
  kind: string,
  message: string,
  made?: Pick<Pending, "commit" | "images">
): ExecuteResult => ({
  commit: [...(made?.commit ?? [])],
  error: { kind, message },
  images: [...(made?.images ?? [])],
  ms: Date.now() - t0,
  ok: false,
});

const post = (worker: Worker, m: ToWorker): void => {
  if (current?.worker === worker) {
    worker.postMessage(m, []);
  }
};

const callHost = (
  host: Host,
  m: FromWorker & { type: "call" }
): Promise<unknown> => {
  if (m.target === "link" && m.method === "request") {
    const [cmd, args, blobs] = m.args as Parameters<Link["request"]>;
    return host.link.request(cmd, args, blobs);
  }
  if (m.target === "workspace" && ALLOWED.has(m.method)) {
    const args =
      m.method === "saveView"
        ? [m.args[0], Buffer.from(m.args[1] as Uint8Array)]
        : m.args;
    const fn = host.workspace[m.method as keyof Host["workspace"]] as (
      ...a: unknown[]
    ) => Promise<unknown>;
    return fn(...args);
  }
  throw new Error(`Unknown call ${m.target}.${m.method}.`);
};

const answer = async (worker: Worker, m: FromWorker & { type: "call" }) => {
  const host = hosts.get(m.host);
  if (!host) {
    return;
  }
  const base = { host: m.host, id: m.id, type: "reply" } as const;
  try {
    const value = await callHost(host, m);
    post(worker, { ...base, ok: true, status: host.link.status(), value });
  } catch (error) {
    post(worker, {
      ...base,
      message: messageOf(error),
      name: error instanceof Error ? error.name : "Error",
      ok: false,
      status: host.link.status(),
    });
  }
};

/** Ends the worker; the program that ran too long gets TimeoutExceeded, the others an Aborted envelope. */
const stop = (worker: Worker, culprit: number | null, why: string): void => {
  if (current?.worker !== worker) {
    return;
  }
  current = null;
  void worker.terminate();
  for (const [id, p] of runs) {
    clearTimeout(p.timer);
    p.resolve(
      id === culprit
        ? failure(
            p.t0,
            "TimeoutExceeded",
            `Execution timed out after ${p.limitMs}ms; the runtime ended it and restarted.`,
            p
          )
        : failure(p.t0, "Aborted", why, p)
    );
  }
  runs.clear();
};

const onMessage = (worker: Worker, m: FromWorker): void => {
  switch (m.type) {
    case "call": {
      void answer(worker, m);
      break;
    }
    case "start": {
      runs.get(m.run)?.arm();
      break;
    }
    case "commit-start": {
      clearTimeout(runs.get(m.run)?.timer);
      break;
    }
    case "commit": {
      runs.get(m.run)?.commit.push(m.info);
      break;
    }
    case "image": {
      runs.get(m.run)?.images.push(m.path);
      break;
    }
    case "result": {
      const p = runs.get(m.run);
      runs.delete(m.run);
      if (p) {
        clearTimeout(p.timer);
        p.resolve(m.result);
      }
      break;
    }
    default:
  }
};

const start = (): Current => {
  const worker = new Worker(ENTRY, {
    resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
  });
  worker.unref();
  const ready = Promise.withResolvers<boolean>();
  worker.once("exit", () => ready.resolve(false));
  worker.on("message", (m: FromWorker) => {
    if (m.type === "ready") {
      ready.resolve(true);
    } else {
      onMessage(worker, m);
    }
  });
  worker.on("error", (error) => {
    stop(
      worker,
      null,
      `The program runtime stopped: ${messageOf(error)}. Run the program again.`
    );
  });
  worker.on("exit", (code) => {
    stop(
      worker,
      null,
      `The program runtime exited with code ${code}. Run the program again.`
    );
  });
  return { hosts: new Set(), ready: ready.promise, worker };
};

/** Runs one program in a ready worker; resolves when its result comes back or the worker ends. */
const dispatch = (
  cur: Current,
  hostId: number,
  code: string,
  t0: number,
  options?: ExecuteOptions
): Promise<ExecuteResult> => {
  const host = hosts.get(hostId) as Host;
  const { worker } = cur;
  if (!cur.hosts.has(hostId)) {
    cur.hosts.add(hostId);
    post(worker, {
      data: { ...host.data, status: host.link.status() },
      host: hostId,
      type: "host",
    });
  }
  runSeq += 1;
  const id = runSeq;
  const signal = options?.signal;
  const done = Promise.withResolvers<ExecuteResult>();
  const onAbort = () =>
    post(worker, { reason: messageOf(signal?.reason), run: id, type: "abort" });
  signal?.addEventListener("abort", onAbort, { once: true });
  const limitMs = runLimit(host.data.limits.timeoutMs, options?.timeoutMs);
  const pending: Pending = {
    arm: () => {
      clearTimeout(pending.timer);
      pending.timer = setTimeout(
        () =>
          stop(
            worker,
            id,
            "Execution aborted: another program ran past its time limit, so the runtime restarted. The commits listed here landed; a commit in flight may also have landed, so check the sprite before you run the program again."
          ),
        limitMs + graceMs(limitMs)
      );
    },
    commit: [],
    images: [],
    limitMs,
    resolve: (r) => {
      signal?.removeEventListener("abort", onAbort);
      done.resolve(r);
    },
    t0,
  };
  runs.set(id, pending);
  post(worker, {
    code,
    host: hostId,
    run: id,
    status: host.link.status(),
    timeoutMs: limitMs,
    type: "run",
    ...(options?.baseUrl && { baseUrl: options.baseUrl }),
  });
  return done.promise;
};

export const createRuntime = ({
  link,
  workspace,
  limits = {},
  globalsModule,
}: RuntimeOptions): {
  execute: (code: string, options?: ExecuteOptions) => Promise<ExecuteResult>;
} => {
  hostSeq += 1;
  const hostId = hostSeq;
  hosts.set(hostId, {
    data: {
      libDir: workspace.libDir,
      limits: { ...DEFAULT_LIMITS, ...limits },
      // One owner for every worker this runtime uses, so close() still drops sprites made before a restart.
      owner: randomUUID(),
      ...(globalsModule && { globalsModule: String(globalsModule) }),
    },
    link,
    workspace,
  });

  const execute = async (
    code: string,
    options?: ExecuteOptions
  ): Promise<ExecuteResult> => {
    const t0 = Date.now();
    current ??= start();
    const cur = current;
    busy += 1;
    cur.worker.ref();
    try {
      if (!(await cur.ready)) {
        return failure(
          t0,
          "ExecutionFailure",
          "The program runtime failed to start."
        );
      }
      if (options?.signal?.aborted) {
        return failure(t0, "Aborted", "Execution aborted.");
      }
      return await dispatch(cur, hostId, code, t0, options);
    } finally {
      busy -= 1;
      if (busy === 0) {
        cur.worker.unref();
        current?.worker.unref();
      }
    }
  };

  return { execute };
};
