// MCP Skills (SEP-2640): capability declaration, skills/list/get, resources, directory reads and digests.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { after, before, test } from "node:test";

import { startDaemon } from "../src/daemon.ts";
import type { Daemon } from "../src/daemon.ts";
import { createWorkspace } from "../src/files.ts";
import { TOPICS, TOPIC_ORDER, help } from "../src/help.ts";
import type { Link } from "../src/link.ts";
import { SKILL_DESCRIPTION, SKILL_URI } from "../src/skill.ts";
import * as fakeProgram from "./fixtures/fake-program.ts";

const VERSION = JSON.parse(
  readFileSync(`${nodePath.dirname(import.meta.dirname)}/package.json`, "utf-8")
).version;

const disconnectedLink = (): Link => ({
  request: () => Promise.reject(new Error("not connected")),
  status: () => ({
    connected: false,
    error: null,
    extension: null,
    port: 0,
  }),
});

let dir: string;
let daemon: Daemon;
let base: string;

before(async () => {
  dir = mkdtempSync(nodePath.join(tmpdir(), "mcp-skills-"));
  const workspace = createWorkspace({
    allowedDirs: [dir],
    autosaveDir: null,
    libDir: null,
    palettesFile: nodePath.join(dir, "palettes.json"),
    spritesDir: dir,
    tokenEnv: "t".repeat(48),
    tokenFile: nodePath.join(dir, "token"),
    viewsDir: nodePath.join(dir, "views"),
  });
  const started = await startDaemon({
    httpPort: 0,
    link: disconnectedLink(),
    program: fakeProgram,
    version: VERSION,
    workspace,
    wsPort: 0,
  });
  assert.ok(started);
  daemon = started;
  base = `http://127.0.0.1:${daemon.port}`;
});

after(async () => {
  await daemon.close().catch(() => null);
  rmSync(dir, { force: true, recursive: true });
});

const MODERN = "2026-07-28";
const meta = {
  "io.modelcontextprotocol/clientCapabilities": {},
  "io.modelcontextprotocol/clientInfo": { name: "skills-test", version: "0" },
  "io.modelcontextprotocol/protocolVersion": MODERN,
};

const rpc = async (
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1
): Promise<Record<string, unknown>> => {
  const name = params.name ?? params.uri;
  const res = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id,
      jsonrpc: "2.0",
      method,
      params: { ...params, _meta: meta },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": method,
      "mcp-protocol-version": MODERN,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
    },
    method: "POST",
  });
  assert.equal(res.status, 200);
  return (await res.json()) as Record<string, unknown>;
};

const sha256 = (text: string): string =>
  `sha256:${createHash("sha256").update(Buffer.from(text, "utf-8")).digest("hex")}`;

test("server/discover advertises the skills and events extensions on 2026-07-28", async () => {
  const initialize = await fetch(`${base}/mcp`, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "skills-test", version: "0" },
        protocolVersion: "2025-11-25",
      },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    method: "POST",
  });
  const legacy = (await initialize.json()) as {
    result: {
      capabilities: { extensions: Record<string, unknown> };
      instructions?: string;
    };
  };
  assert.deepEqual(legacy.result.capabilities.extensions, {
    "io.modelcontextprotocol/skills": { directoryRead: true },
  });
  assert.match(String(legacy.result.instructions), /aseprite-codemode/u);

  const discover = await rpc("server/discover", {});
  const result = discover.result as {
    capabilities: { extensions: Record<string, unknown> };
    supportedVersions: string[];
  };
  assert.deepEqual(result.capabilities.extensions, {
    "io.modelcontextprotocol/skills": { directoryRead: true },
    "io.modelcontextprotocol/events": {},
  });
  assert.deepEqual(result.supportedVersions, ["2026-07-28"]);
});

test("skills/list lists the skill with complete SHA-256 manifests and valid frontmatter", async () => {
  assert.ok(SKILL_DESCRIPTION.length <= 1024);
  const response = await rpc("skills/list", {});
  const result = response.result as {
    resultType: string;
    skills: {
      uri: string;
      frontmatter: { name: string; description: string };
      resources: { uri: string; digest: string; size: number }[];
    }[];
  };
  assert.equal(result.resultType, "complete");
  assert.equal(result.skills.length, 1);
  const [skill] = result.skills;
  assert.equal(skill?.uri, SKILL_URI);
  assert.deepEqual(skill?.frontmatter, {
    description: SKILL_DESCRIPTION,
    name: "aseprite-codemode",
  });
  assert.equal(skill?.resources[0]?.uri, SKILL_URI);
  assert.equal(skill?.resources.length, TOPIC_ORDER.length + 1);
  for (const topic of TOPIC_ORDER) {
    assert.ok(
      skill?.resources.some(
        (entry) =>
          entry.uri ===
          `skill://aseprite/aseprite-codemode/references/${topic}.md`
      ),
      topic
    );
  }
});

test("skills/get returns one skill and rejects unknown URIs with -32602", async () => {
  const response = await rpc("skills/get", { uri: SKILL_URI });
  const result = response.result as {
    resultType: string;
    skill: { uri: string; resources: unknown[] };
  };
  assert.equal(result.resultType, "complete");
  assert.equal(result.skill.uri, SKILL_URI);
  assert.ok(result.skill.resources.length > 1);

  const missing = await rpc("skills/get", {
    uri: "skill://aseprite/nope/SKILL.md",
  });
  assert.equal((missing.error as { code: number }).code, -32_602);
  const reference = await rpc("skills/get", {
    uri: "skill://aseprite/aseprite-codemode/references/maps.md",
  });
  assert.equal((reference.error as { code: number }).code, -32_602);
});

test("skills/list and resources/directory/read reject cursors they never issued", async () => {
  const list = await rpc("skills/list", { cursor: "page-2" });
  assert.equal((list.error as { code: number }).code, -32_602);
  const directory = await rpc("resources/directory/read", {
    cursor: "page-2",
    uri: "skill://aseprite/aseprite-codemode",
  });
  assert.equal((directory.error as { code: number }).code, -32_602);
});

test("resources/list and resources/read serve exact bytes matching digest and size", async () => {
  const manifest = await rpc("skills/list", {});
  const { skills } = manifest.result as {
    skills: {
      frontmatter: Record<string, unknown>;
      resources: { uri: string; digest: string; size: number }[];
    }[];
  };
  const [skill] = skills;
  assert.ok(skill);

  const list = await rpc("resources/list", {});
  const { resources } = list.result as {
    resources: {
      uri: string;
      name: string;
      description?: string;
      mimeType: string;
      size: number;
    }[];
  };
  const skillResource = resources.find(
    (resource) => resource.uri === SKILL_URI
  );
  assert.deepEqual(
    {
      description: skillResource?.description,
      mimeType: skillResource?.mimeType,
      name: skillResource?.name,
      size: skillResource?.size,
    },
    {
      description: SKILL_DESCRIPTION,
      mimeType: "text/markdown",
      name: "aseprite-codemode",
      size: skill.resources.find((entry) => entry.uri === SKILL_URI)?.size,
    }
  );
  assert.equal(resources.length, 1);

  await Promise.all(
    skill.resources.map(async (entry) => {
      const read = await rpc("resources/read", { uri: entry.uri });
      const { contents } = read.result as {
        resultType: string;
        contents: { uri: string; mimeType: string; text: string }[];
      };
      assert.equal(contents.length, 1);
      const [content] = contents;
      assert.equal(content?.uri, entry.uri);
      assert.equal(content?.mimeType, "text/markdown");
      const text = content?.text ?? "";
      assert.equal(Buffer.byteLength(text, "utf-8"), entry.size, entry.uri);
      assert.equal(sha256(text), entry.digest, entry.uri);
      assert.match(entry.digest, /^sha256:[0-9a-f]{64}$/u);
    })
  );

  const skillRead = await rpc("resources/read", { uri: SKILL_URI });
  const skillText = (skillRead.result as { contents: { text: string }[] })
    .contents[0]?.text;
  assert.ok(skillText?.startsWith("---\nname: aseprite-codemode\n"));
  // The entry's frontmatter must equal the served SKILL.md frontmatter (plain `key: value` lines).
  const block = /^---\n(?<yaml>[\s\S]*?)\n---\n/u.exec(skillText ?? "")?.groups
    ?.yaml;
  const served = Object.fromEntries(
    (block ?? "").split("\n").map((line) => {
      const colon = line.indexOf(": ");
      return [line.slice(0, colon), line.slice(colon + 2)];
    })
  );
  assert.deepEqual(served, skill.frontmatter);
  assert.match(skillText ?? "", /references\/maps\.md/u);

  await Promise.all(
    TOPIC_ORDER.map(async (topic) => {
      const read = await rpc("resources/read", {
        uri: `skill://aseprite/aseprite-codemode/references/${topic}.md`,
      });
      const text = (read.result as { contents: { text: string }[] }).contents[0]
        ?.text;
      assert.equal(text, help(topic), topic);
      assert.equal(text, TOPICS[topic], topic);
    })
  );

  const unknown = await rpc("resources/read", {
    uri: "skill://aseprite/aseprite-codemode/references/nope.md",
  });
  assert.equal((unknown.error as { code: number }).code, -32_602);
});

test("resources/directory/read lists direct children and marks subdirectories", async () => {
  const root = await rpc("resources/directory/read", {
    uri: "skill://aseprite/aseprite-codemode",
  });
  const rootResources = (
    root.result as {
      resources: {
        uri: string;
        name: string;
        mimeType: string;
        size?: number;
      }[];
    }
  ).resources;
  assert.ok(
    rootResources.some(
      (resource) =>
        resource.uri === SKILL_URI &&
        resource.name === "SKILL.md" &&
        resource.mimeType === "text/markdown"
    )
  );
  assert.ok(
    rootResources.some(
      (resource) =>
        resource.uri === "skill://aseprite/aseprite-codemode/references" &&
        resource.mimeType === "inode/directory"
    )
  );

  const references = await rpc("resources/directory/read", {
    uri: "skill://aseprite/aseprite-codemode/references",
  });
  const referenceResources = (
    references.result as {
      resources: { uri: string; name: string; mimeType: string }[];
    }
  ).resources;
  assert.deepEqual(
    referenceResources.map((resource) => resource.name),
    TOPIC_ORDER.toSorted().map((topic) => `${topic}.md`)
  );
  assert.ok(
    referenceResources.every(
      (resource) => resource.mimeType === "text/markdown"
    )
  );

  await Promise.all(
    [
      "skill://aseprite/aseprite-codemode/references/nope",
      SKILL_URI,
      "skill://other",
    ].map(async (uri) => {
      const missing = await rpc("resources/directory/read", { uri });
      assert.equal((missing.error as { code: number }).code, -32_602, uri);
    })
  );
});

test("help(topic) still works as the fallback for all references", () => {
  assert.match(help(), /maps/u);
  for (const topic of TOPIC_ORDER) {
    assert.equal(help(topic), TOPICS[topic]);
    assert.ok(help(topic).length > 100, topic);
  }
});
