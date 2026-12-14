// The feedback tool's delivery: the agent-feedback command when present, the host spool otherwise.
import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, test } from "node:test";

import { fingerprint, submitFeedback } from "../src/feedback.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(nodePath.join(tmpdir(), "mcp-feedback-"));
  dirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of dirs) {
    rmSync(dir, { force: true, recursive: true });
  }
});

const spoolLines = (home: string) =>
  readFileSync(
    nodePath.join(home, ".local", "state", "agent-feedback", "spool.jsonl"),
    "utf-8"
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

test("without agent-feedback, the report goes to the spool with the schema", async () => {
  const home = tempDir();
  const status = await submitFeedback(
    { input: "x".repeat(1500), kind: "bug", text: "y".repeat(2500) },
    { env: { HOME: home, PATH: tempDir() }, version: "9.9.9" }
  );
  assert.match(status, /spooled.*not found/u);
  const [line] = spoolLines(home);
  assert.deepEqual(Object.keys(line).toSorted(), [
    "fp",
    "host",
    "id",
    "input",
    "kind",
    "test",
    "text",
    "tool",
    "ts",
    "v",
    "version",
    "via",
  ]);
  assert.equal(line.v, 1);
  assert.match(line.id, /^fb_[0-9A-HJKMNP-TV-Z]{26}$/u);
  assert.equal(new Date(line.ts).toISOString(), line.ts);
  assert.equal(line.tool, "aseprite-mcp");
  assert.equal(line.version, "9.9.9");
  assert.equal(line.kind, "bug");
  assert.equal(line.text.length, 2000);
  assert.equal(line.input.length, 1000);
  assert.equal(line.via, "mcp");
  assert.equal(line.test, false);
  assert.match(line.host, /^[^.]+$/u);
  assert.match(line.fp, /^[0-9a-f]{16}$/u);
  assert.equal(line.fp, fingerprint("bug", line.text));
});

test("with agent-feedback on PATH, the report goes to it as JSON on stdin", async () => {
  const home = tempDir();
  const bin = tempDir();
  const got = nodePath.join(bin, "got");
  const script = nodePath.join(bin, "agent-feedback");
  writeFileSync(
    script,
    `#!/bin/sh\necho "$@" > "${got}.args"\ncat > "${got}"\necho sent\n`
  );
  chmodSync(script, 0o755);
  const status = await submitFeedback(
    { kind: "friction", text: "help(view) was unclear" },
    { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` }, version: "1.2.3" }
  );
  assert.equal(status, "Feedback recorded: sent");
  assert.equal(readFileSync(`${got}.args`, "utf-8").trim(), "submit --json -");
  assert.deepEqual(JSON.parse(readFileSync(got, "utf-8")), {
    kind: "friction",
    text: "help(view) was unclear",
    tool: "aseprite-mcp",
    version: "1.2.3",
    via: "mcp",
  });
  assert.throws(() => spoolLines(home));
});

test("a failing agent-feedback falls back to the spool", async () => {
  const home = tempDir();
  const bin = tempDir();
  const script = nodePath.join(bin, "agent-feedback");
  writeFileSync(script, "#!/bin/sh\nexit 3\n");
  chmodSync(script, 0o755);
  const status = await submitFeedback(
    { kind: "praise", text: "lint() found a stray pixel" },
    { env: { HOME: home, PATH: bin }, version: "1.2.3" }
  );
  assert.match(status, /spooled.*exit 3/u);
  assert.equal(spoolLines(home)[0].kind, "praise");
});

test("a hung agent-feedback times out and spools", async () => {
  const home = tempDir();
  const bin = tempDir();
  const script = nodePath.join(bin, "agent-feedback");
  writeFileSync(script, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(script, 0o755);
  const status = await submitFeedback(
    { kind: "bug", text: "hang" },
    {
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
      timeoutMs: 200,
      version: "1",
    }
  );
  assert.match(status, /spooled.*timed out/u);
});
