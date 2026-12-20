// The Program Worker's thread: runs programs with createProgramRunner. Link and Workspace calls go to the
// main thread over the port, so the main thread can end this thread when a program runs past its limit.
import { parentPort, workerData } from "node:worker_threads";

import { Runtime } from "psychoscript";

import type { Link, LinkReply, LinkStatus } from "./link.ts";
import { createProgramRunner, PROGRAM_WORKSPACE_METHODS } from "./program.ts";
import type { ProgramWorkspace } from "./program.ts";
import type { ToWorker, WorkerData } from "./worker.ts";

const port = parentPort;
if (!port) {
  throw new Error("worker-entry.ts runs only as a worker thread.");
}
const data = workerData as WorkerData;
let status: LinkStatus = data.status;

let seq = 0;
const pending = new Map<
  number,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();

const call = (
  target: "link" | "workspace",
  method: string,
  args: unknown[]
): Promise<unknown> => {
  seq += 1;
  const { promise, reject, resolve } = Promise.withResolvers<unknown>();
  pending.set(seq, { reject, resolve });
  port.postMessage({ args, id: seq, method, target, type: "call" });
  return promise;
};

const link: Link = {
  request: <T>(cmd: string, args?: object, blobs?: Uint8Array[]) =>
    call("link", "request", [cmd, args, blobs]) as Promise<LinkReply<T>>,
  status: () => status,
};

const workspace = Object.fromEntries(
  PROGRAM_WORKSPACE_METHODS.map((m) => [
    m,
    (...args: unknown[]) => call("workspace", m, args),
  ])
) as unknown as ProgramWorkspace;
Object.assign(workspace, { libDir: data.libDir });

const extras: { default: Record<string, unknown> } | null = data.globalsModule
  ? await import(data.globalsModule)
  : null;
const runner = createProgramRunner({
  globals: extras?.default ?? {},
  limits: data.limits,
  link,
  owner: data.owner,
  workspace,
});
const controllers = new Map<number, AbortController>();

const run = async (id: number, code: string, baseUrl?: string) => {
  const controller = new AbortController();
  controllers.set(id, controller);
  const result = await runner.execute(code, {
    ...(baseUrl && { baseUrl }),
    onCommit: () => port.postMessage({ run: id, type: "commit" }),
    signal: controller.signal,
  });
  controllers.delete(id);
  try {
    port.postMessage({ result, run: id, type: "result" });
  } catch (error) {
    port.postMessage({
      result: {
        commit: result.commit,
        error: {
          kind: "ExecutionFailure",
          message: `The result could not be sent: ${String(error)}`,
        },
        images: result.images,
        ms: result.ms,
        ok: false,
      },
      run: id,
      type: "result",
    });
  }
};

port.on("message", (m: ToWorker) => {
  switch (m.type) {
    case "reply": {
      const p = pending.get(m.id);
      pending.delete(m.id);
      ({ status } = m);
      if (m.ok) {
        p?.resolve(m.value);
      } else {
        p?.reject(Object.assign(new Error(m.message), { name: m.name }));
      }
      break;
    }
    case "status": {
      ({ status } = m);
      break;
    }
    case "run": {
      void run(m.run, m.code, m.baseUrl);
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
