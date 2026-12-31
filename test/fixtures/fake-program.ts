// Stands in for src/program.ts when a test starts the daemon with ASEPRITE_MCP_PROGRAM=<this file>.
// execute("view") writes a 1x1 PNG into the workspace views dir; "throw" fails; any other code echoes back,
// with timeoutMs when the caller sent one. Built on the real kit server definition, with execute replaced.
import type { Envelope, Kit } from "codemode-kit";

import { encodePng } from "../../src/codecs.ts";
import { createProgramKit as createRealProgramKit } from "../../src/program.ts";
import type { ProgramKitOptions } from "../../src/program.ts";

export const DESCRIPTION = "FAKE execute: test runtime";

export const createProgramKit = async (
  options: ProgramKitOptions
): Promise<Kit> => {
  const kit = await createRealProgramKit(options);
  const { link, workspace } = options;
  kit.runner.execute = async (code, executeOptions) => {
    const limits = {
      maxOutputBytes: executeOptions?.maxOutputBytes ?? 64_000,
      timeoutMs: executeOptions?.timeoutMs ?? 60_000,
    };
    const details: { commit: never[]; images: string[] } = {
      commit: [],
      images: [],
    };
    if (code === "throw") {
      const envelope: Envelope = {
        details,
        error: { kind: "ExecutionFailure", message: "Error: boom" },
        limits,
        logs: [],
        ms: 0,
        ok: false,
        toolCalls: [],
        toolCallsDropped: 0,
        truncated: false,
        warnings: [],
      };
      return { envelope, pictures: [] };
    }
    let picture: Uint8Array | undefined;
    if (code === "view") {
      const png = encodePng(1, 1, Uint8Array.of(255, 0, 0, 255));
      details.images.push(await workspace.saveView("fake", png));
      const caller = executeOptions?.caller as { inline?: boolean } | undefined;
      if (caller?.inline === true) {
        picture = png;
      }
    }
    const envelope: Envelope = {
      details,
      limits,
      logs: [],
      ms: 0,
      ok: true,
      toolCalls: [],
      toolCallsDropped: 0,
      truncated: false,
      value: {
        code,
        connected: link.status().connected,
        ...(executeOptions?.timeoutMs !== undefined && {
          timeoutMs: executeOptions.timeoutMs,
        }),
      },
      warnings: [],
    };
    return {
      envelope,
      pictures: picture ? [{ data: picture, mimeType: "image/png" }] : [],
    };
  };
  return kit;
};
