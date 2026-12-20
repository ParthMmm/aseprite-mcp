// The Program Worker: one worker thread runs every program (worker-entry.ts) and calls back here for Link and
// Workspace. PsychoScript's own timer cannot stop a backtracking regular expression or a capability that
// blocks, so this thread ends the worker when a program runs past its limit and starts a new one on the
// next call.
import { randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";

import { messageOf } from "./check.ts";
import type { Link, LinkStatus } from "./link.ts";
import type { ExecuteResult } from "./program.ts";
import {
  DEFAULT_LIMITS,
  PROGRAM_WORKSPACE_METHODS,
} from "./runtime-options.ts";
import type {
  ExecuteOptions,
  Limits,
  RuntimeOptions,
} from "./runtime-options.ts";

/** What the worker thread starts with. */
export interface WorkerData {
  limits: Limits;
  owner: string;
  libDir: string | null;
  status: LinkStatus;
  globalsModule?: string;
}

export type ToWorker =
  | { type: "run"; run: number; code: string; baseUrl?: string }
  | { type: "abort"; run: number; reason: unknown }
  | { type: "status"; status: LinkStatus }
  | ({ type: "reply"; id: number; status: LinkStatus } & (
      | { ok: true; value: unknown }
      | { ok: false; name: string; message: string }
    ));

type FromWorker =
  | { type: "ready" }
  | { type: "commit"; run: number }
  | { type: "result"; run: number; result: ExecuteResult }
  | {
      type: "call";
      id: number;
      target: "link" | "workspace";
      method: string;
      args: unknown[];
    };

/** The worker gets this long past `timeoutMs` to stop the program itself, which keeps its logs. */
const graceMs = (timeoutMs: number): number =>
  Math.min(1000, Math.max(50, timeoutMs / 4));
// Pixel buffers are ArrayBuffers outside this heap; this caps program objects only.
const WORKER_HEAP_MB = 2048;
const ENTRY = new URL("worker-entry.ts", import.meta.url);

interface Pending {
  t0: number;
  resolve: (r: ExecuteResult) => void;
  timer?: NodeJS.Timeout;
}

const failure = (t0: number, kind: string, message: string): ExecuteResult => ({
  commit: [],
  error: { kind, message },
  images: [],
  ms: Date.now() - t0,
  ok: false,
});

export const createRuntime = ({
  link,
  workspace,
  limits = {},
  globalsModule,
}: RuntimeOptions): {
  execute: (code: string, options?: ExecuteOptions) => Promise<ExecuteResult>;
} => {
  const lim: Limits = { ...DEFAULT_LIMITS, ...limits };
  // One owner for every worker this runtime starts, so close() still drops sprites made before a restart.
  const owner = randomUUID();
  const allowed = new Set<string>(PROGRAM_WORKSPACE_METHODS);
  const runs = new Map<number, Pending>();
  let seq = 0;
  let current: { worker: Worker; ready: Promise<boolean> } | null = null;

  const post = (worker: Worker, m: ToWorker): void => {
    if (current?.worker === worker) {
      worker.postMessage(m, []);
    }
  };

  const answer = async (worker: Worker, m: FromWorker & { type: "call" }) => {
    try {
      let value: unknown;
      if (m.target === "link" && m.method === "request") {
        const [cmd, args, blobs] = m.args as Parameters<Link["request"]>;
        value = await link.request(cmd, args, blobs);
      } else if (m.target === "workspace" && allowed.has(m.method)) {
        const args =
          m.method === "saveView"
            ? [m.args[0], Buffer.from(m.args[1] as Uint8Array)]
            : m.args;
        const fn = workspace[m.method as keyof typeof workspace] as (
          ...a: unknown[]
        ) => Promise<unknown>;
        value = await fn(...args);
      } else {
        throw new Error(`Unknown call ${m.target}.${m.method}.`);
      }
      post(worker, {
        id: m.id,
        ok: true,
        status: link.status(),
        type: "reply",
        value,
      });
    } catch (error) {
      post(worker, {
        id: m.id,
        message: messageOf(error),
        name: error instanceof Error ? error.name : "Error",
        ok: false,
        status: link.status(),
        type: "reply",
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
              `Execution timed out after ${lim.timeoutMs}ms.`
            )
          : failure(p.t0, "Aborted", why)
      );
    }
    runs.clear();
  };

  const start = (): { worker: Worker; ready: Promise<boolean> } => {
    const data: WorkerData = {
      libDir: workspace.libDir,
      limits: lim,
      owner,
      status: link.status(),
      ...(globalsModule && { globalsModule: String(globalsModule) }),
    };
    const worker = new Worker(ENTRY, {
      resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
      workerData: data,
    });
    worker.unref();
    const ready = Promise.withResolvers<boolean>();
    worker.once("exit", () => ready.resolve(false));
    worker.on("message", (m: FromWorker) => {
      switch (m.type) {
        case "ready": {
          ready.resolve(true);
          break;
        }
        case "call": {
          void answer(worker, m);
          break;
        }
        case "commit": {
          clearTimeout(runs.get(m.run)?.timer);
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
    return { ready: ready.promise, worker };
  };

  link.onStatusChange?.((status) => {
    if (current) {
      post(current.worker, { status, type: "status" });
    }
  });

  /** Runs one program in a ready worker; resolves when its result comes back or the worker ends. */
  const dispatch = (
    worker: Worker,
    code: string,
    t0: number,
    options?: ExecuteOptions
  ): Promise<ExecuteResult> => {
    seq += 1;
    const id = seq;
    const signal = options?.signal;
    const done = Promise.withResolvers<ExecuteResult>();
    const onAbort = () =>
      post(worker, {
        reason: messageOf(signal?.reason),
        run: id,
        type: "abort",
      });
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () =>
        stop(
          worker,
          id,
          "Execution aborted: another program ran past its time limit, so the runtime restarted. Run the program again."
        ),
      lim.timeoutMs + graceMs(lim.timeoutMs)
    );
    runs.set(id, {
      resolve: (r) => {
        signal?.removeEventListener("abort", onAbort);
        done.resolve(r);
      },
      t0,
      timer,
    });
    post(worker, {
      code,
      run: id,
      type: "run",
      ...(options?.baseUrl && { baseUrl: options.baseUrl }),
    });
    return done.promise;
  };

  // Calls in progress; the worker keeps the process alive only while there is one.
  let busy = 0;
  const execute = async (
    code: string,
    options?: ExecuteOptions
  ): Promise<ExecuteResult> => {
    const t0 = Date.now();
    current ??= start();
    const { worker, ready } = current;
    busy += 1;
    worker.ref();
    try {
      if (!(await ready)) {
        return failure(
          t0,
          "ExecutionFailure",
          "The program runtime failed to start."
        );
      }
      if (options?.signal?.aborted) {
        return failure(t0, "Aborted", "Execution aborted.");
      }
      return await dispatch(worker, code, t0, options);
    } finally {
      busy -= 1;
      if (busy === 0) {
        worker.unref();
      }
    }
  };

  return { execute };
};
