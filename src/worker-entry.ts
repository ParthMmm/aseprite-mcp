// The Program Worker's thread: runs programs with createProgramRunner, one runner per Host (createRuntime).
// Link and Workspace calls go to the main thread over the port, so the main thread can end this thread when a
// program runs past its limit.
import { parentPort } from "node:worker_threads";

import { Runtime } from "psychoscript";

import { messageOf } from "./check.ts";
import type { Link, LinkReply, LinkStatus } from "./link.ts";
import { createProgramRunner } from "./program.ts";
import type { ExecuteResult } from "./program.ts";
import { PROGRAM_WORKSPACE_METHODS } from "./runtime-options.ts";
import type { ProgramWorkspace } from "./runtime-options.ts";
import type { HostData, ToWorker } from "./worker.ts";

const port = parentPort;
if (!port) {
  throw new Error("worker-entry.ts runs only as a worker thread.");
}

let seq = 0;
const pending = new Map<
  number,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();
const statuses = new Map<number, LinkStatus>();
type Runner = ReturnType<typeof createProgramRunner>;
const runners = new Map<number, Promise<Runner>>();
const controllers = new Map<number, AbortController>();

const call = (
  host: number,
  target: "link" | "workspace",
  method: string,
  args: unknown[]
): Promise<unknown> => {
  seq += 1;
  const { promise, reject, resolve } = Promise.withResolvers<unknown>();
  pending.set(seq, { reject, resolve });
  port.postMessage({ args, host, id: seq, method, target, type: "call" });
  return promise;
};

const makeRunner = async (host: number, data: HostData): Promise<Runner> => {
  statuses.set(host, data.status);
  const link: Link = {
    request: <T>(cmd: string, args?: object, blobs?: Uint8Array[]) =>
      call(host, "link", "request", [cmd, args, blobs]) as Promise<
        LinkReply<T>
      >,
    status: () => statuses.get(host) ?? data.status,
  };
  const workspace = Object.fromEntries(
    PROGRAM_WORKSPACE_METHODS.map((m) => [
      m,
      (...args: unknown[]) => call(host, "workspace", m, args),
    ])
  ) as unknown as ProgramWorkspace;
  Object.assign(workspace, { libDir: data.libDir });
  const extras: { default: Record<string, unknown> } | null = data.globalsModule
    ? await import(data.globalsModule)
    : null;
  return createProgramRunner({
    globals: extras?.default ?? {},
    limits: data.limits,
    link,
    owner: data.owner,
    workspace,
  });
};

const failed = (message: string, from?: ExecuteResult): ExecuteResult => ({
  commit: from?.commit ?? [],
  error: { kind: "ExecutionFailure", message },
  images: from?.images ?? [],
  ms: from?.ms ?? 0,
  ok: false,
});

const send = (id: number, result: ExecuteResult): void => {
  try {
    port.postMessage({ result, run: id, type: "result" });
  } catch (error) {
    port.postMessage({
      result: failed(`The result could not be sent: ${String(error)}`, result),
      run: id,
      type: "result",
    });
  }
};

const run = async (m: ToWorker & { type: "run" }): Promise<void> => {
  const id = m.run;
  const controller = new AbortController();
  controllers.set(id, controller);
  statuses.set(m.host, m.status);
  try {
    const runner = await runners.get(m.host);
    if (!runner) {
      throw new Error(`No runtime ${m.host} in the Program Worker.`);
    }
    port.postMessage({ run: id, type: "start" });
    send(
      id,
      await runner.execute(m.code, {
        ...(m.baseUrl && { baseUrl: m.baseUrl }),
        onCommit: (info) => port.postMessage({ info, run: id, type: "commit" }),
        onCommitStart: () =>
          port.postMessage({ run: id, type: "commit-start" }),
        onImage: (path) => port.postMessage({ path, run: id, type: "image" }),
        signal: controller.signal,
        timeoutMs: m.timeoutMs,
      })
    );
  } catch (error) {
    send(id, failed(messageOf(error)));
  } finally {
    controllers.delete(id);
  }
};

port.on("message", (m: ToWorker) => {
  switch (m.type) {
    case "reply": {
      const p = pending.get(m.id);
      pending.delete(m.id);
      statuses.set(m.host, m.status);
      if (m.ok) {
        p?.resolve(m.value);
      } else {
        p?.reject(Object.assign(new Error(m.message), { name: m.name }));
      }
      break;
    }
    case "host": {
      const runner = makeRunner(m.host, m.data);
      // run() reports a failed start; this keeps it from counting as unhandled first.
      runner.catch(() => null);
      runners.set(m.host, runner);
      break;
    }
    case "run": {
      void run(m);
      break;
    }
    case "abort": {
      controllers.get(m.run)?.abort(m.reason);
      break;
    }
    default:
  }
});
await Runtime.warmup();
port.postMessage({ type: "ready" });
