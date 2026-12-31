// The real server definition with a fake Aseprite link and a temporary Workspace, for codemode-kit's test kit.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { createWorkspace } from "../../src/files.ts";
import { createAsepriteServer } from "../../src/program.ts";
import { createProgramService } from "../../src/service.ts";
import { createFakeLink } from "../fake-link.ts";

export default createAsepriteServer((ctx) => {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "aseprite-mcp-test-server-"));
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: nodePath.join(dir, "lib"),
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: nodePath.join(dir, "sprites"),
    viewsDir: nodePath.join(dir, "views"),
  });
  const service = createProgramService({
    emit: ctx.emit,
    link: createFakeLink({ extension: "0.6.0" }),
    workspace,
  });
  return {
    ...service,
    dispose: () => {
      service.dispose();
      rmSync(dir, { force: true, recursive: true });
    },
  };
});
