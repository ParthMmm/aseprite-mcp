// The kit's test kit checks the shared server rules; the fake-link fixture adds a real program API.
import assert from "node:assert/strict";

import { testServer } from "codemode-kit/test";

testServer(new URL("fixtures/aseprite-server.ts", import.meta.url), {
  programs: [
    {
      name: "draws and commits one sprite",
      code: `const s = await sprite({ new: [8, 8] }); s.cel("Layer 1").px([[0, 0, "#ff0000"]]); return s.id`,
      expect: (envelope) => assert.equal(envelope.value, 1),
    },
    {
      name: "reads the artist event log",
      code: `return await events.wait({ name: "aseprite.artist.edited", seconds: 0 })`,
      expect: (envelope) =>
        assert.equal(
          Array.isArray((envelope.value as { events: unknown[] }).events),
          true
        ),
    },
  ],
});
