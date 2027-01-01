import { defineConfig } from "oxlint";
import core from "ultracite/oxlint/core";

export default defineConfig({
  extends: [core],
  ignorePatterns: core.ignorePatterns,
  overrides: [
    {
      // Pixel packing, pixman-style rounding, PNG/zip CRCs and colour-key hashing are bitwise by nature.
      files: [
        "scripts/build-extension.ts",
        "src/blend.ts",
        "src/changes.ts",
        "src/codecs.ts",
        "src/lint.ts",
        "src/program.ts",
        "src/raster.ts",
        "src/render.ts",
        "src/rotsprite.ts",
        "src/session.ts",
        "src/tilemap.ts",
        "src/wire.ts",
        "test/codecs.test.ts",
        "test/render.test.ts",
        "test/wire.test.ts",
      ],
      rules: { "no-bitwise": "off" },
    },
  ],
});
