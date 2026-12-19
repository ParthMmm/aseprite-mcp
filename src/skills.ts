// MCP Skills (SEP-2640, io.modelcontextprotocol/skills): one skill built from the execute help topics.
import { createHash } from "node:crypto";

import { DESCRIPTION, TOPIC_ORDER, TOPICS, help } from "./help.ts";
import { RpcError } from "./rpc.ts";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";
export const SKILLS_CAPABILITY = { directoryRead: true } as const;
export const SKILL_NAME = "aseprite-codemode";
export const SKILL_DESCRIPTION =
  "Use the execute tool to draw and animate pixel art in the user's running Aseprite with JavaScript programs. Includes the program API summary, workflow rules and references for maps, animation, layers, critique, lint, views, conflicts, files, export, lib and palette.";
const SKILL_NAMESPACE = "skill://aseprite";
const SKILL_ROOT_URI = `${SKILL_NAMESPACE}/${SKILL_NAME}`;
const REFERENCES_URI = `${SKILL_ROOT_URI}/references`;
export const SKILL_URI = `${SKILL_ROOT_URI}/SKILL.md`;
export const SKILL_REFERENCES_URI = REFERENCES_URI;
export const SKILL_NAMESPACE_URI = SKILL_NAMESPACE;
export const SKILL_TTL_MS = 300_000;
const CACHE_SCOPE = "public";
const MARKDOWN = "text/markdown";
const DIRECTORY = "inode/directory";

export interface SkillFrontmatter {
  name: string;
  description: string;
}

export interface SkillManifestEntry {
  uri: string;
  digest: string;
  size: number;
}

export interface SkillEntry {
  uri: string;
  frontmatter: SkillFrontmatter;
  resources: SkillManifestEntry[];
}

export interface ResourceMetadata {
  uri: string;
  name: string;
  description?: string;
  mimeType: string;
  size?: number;
}

interface SkillFile {
  uri: string;
  name: string;
  description?: string;
  mimeType: string;
  text: string;
  digest: string;
  size: number;
}

const SHA256 = /^sha256:[0-9a-f]{64}$/u;

const digestOf = (text: string): { digest: string; size: number } => {
  const bytes = Buffer.from(text, "utf-8");
  return {
    digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    size: bytes.length,
  };
};

const SKILL_FRONTMATTER: SkillFrontmatter = {
  description: SKILL_DESCRIPTION,
  name: SKILL_NAME,
};

const referenceTitle = (topic: string): string => {
  const first = TOPICS[topic as keyof typeof TOPICS]?.split("\n")[0]?.trim();
  return first && first.length > 0 ? first : topic;
};

const skillMarkdown = (): string => {
  const frontmatter = `---\nname: ${SKILL_FRONTMATTER.name}\ndescription: ${SKILL_FRONTMATTER.description}\n---\n`;
  const index = TOPIC_ORDER.map(
    (topic) => `- [${topic}](references/${topic}.md): ${referenceTitle(topic)}`
  ).join("\n");
  const body = `
# Aseprite codemode

Use this skill when drawing or editing pixel art in the user's running Aseprite through the \`execute\` tool.

## Core workflow

1. Send one JavaScript program per \`execute\` call. Coordinates and frames are 0-based, with (0,0) at the top left.
2. Pick the active sprite with \`sprite()\`, or create one with \`sprite({ new: [w, h] })\`.
3. Draw with \`map\`, \`rect\`, \`ellipse\`, \`fill\`, \`line\`, \`px\`, \`copy\` and \`shift\`; do not write per-pixel loops.
4. Check the result with \`s.view(...)\` and \`s.lint(...)\`, then fix only what is wrong.
5. Return when done. Touched sprites commit as one undo step; a throw or timeout commits nothing.

## Program API and rules

${DESCRIPTION}

## References

Read a reference only when its topic is needed. Each file contains the same text as \`help(topic)\` inside \`execute\`, which remains the fallback for clients without MCP Skills support.

${index}
`;
  return frontmatter + body;
};

const buildFiles = (): SkillFile[] => {
  const files: SkillFile[] = [];
  const skillText = skillMarkdown();
  files.push({
    ...digestOf(skillText),
    description: SKILL_DESCRIPTION,
    mimeType: MARKDOWN,
    name: SKILL_NAME,
    text: skillText,
    uri: SKILL_URI,
  });
  for (const topic of TOPIC_ORDER) {
    const text = help(topic);
    files.push({
      ...digestOf(text),
      mimeType: MARKDOWN,
      name: `${topic}.md`,
      text,
      uri: `${REFERENCES_URI}/${topic}.md`,
    });
  }
  return files;
};

const FILES = buildFiles();
const FILE_BY_URI = new Map(FILES.map((file) => [file.uri, file]));

const manifestEntry = (file: SkillFile): SkillManifestEntry => ({
  digest: file.digest,
  size: file.size,
  uri: file.uri,
});

const resourceMetadata = (file: SkillFile): ResourceMetadata => ({
  ...(file.description !== undefined && { description: file.description }),
  mimeType: file.mimeType,
  name: file.name,
  size: file.size,
  uri: file.uri,
});

const skillEntry = (): SkillEntry => ({
  frontmatter: { ...SKILL_FRONTMATTER },
  resources: FILES.map(manifestEntry),
  uri: SKILL_URI,
});

const paramsObject = (params: unknown): Record<string, unknown> => {
  if (params === undefined || params === null) {
    return {};
  }
  if (typeof params !== "object" || Array.isArray(params)) {
    throw new RpcError(-32_602, "params must be an object.");
  }
  return params as Record<string, unknown>;
};

const uriParam = (params: unknown): string => {
  const { uri } = paramsObject(params);
  if (typeof uri !== "string") {
    throw new RpcError(-32_602, "params.uri must be a string.");
  }
  return uri;
};

const withCache = <T extends Record<string, unknown>>(
  result: T
): T & { resultType: "complete"; ttlMs: number; cacheScope: string } => ({
  ...result,
  cacheScope: CACHE_SCOPE,
  resultType: "complete",
  ttlMs: SKILL_TTL_MS,
});

// Every list fits one page and no nextCursor is ever issued, so any cursor is unknown.
const rejectCursor = (params: unknown): void => {
  if (paramsObject(params).cursor !== undefined) {
    throw new RpcError(-32_602, "Unknown cursor.");
  }
};

export const listSkills = (
  params?: unknown
): ReturnType<typeof withCache<{ skills: SkillEntry[] }>> => {
  rejectCursor(params);
  return withCache({ skills: [skillEntry()] });
};

export const getSkill = (
  params: unknown
): ReturnType<typeof withCache<{ skill: SkillEntry }>> => {
  const uri = uriParam(params);
  if (uri !== SKILL_URI) {
    throw new RpcError(-32_602, `Unknown skill: ${uri}`, { uri });
  }
  return withCache({ skill: skillEntry() });
};

export const listSkillResources = (): ReturnType<
  typeof withCache<{ resources: ResourceMetadata[] }>
> => withCache({ resources: FILES.map(resourceMetadata) });

export const readSkillResource = (
  params: unknown
): ReturnType<
  typeof withCache<{
    contents: { uri: string; mimeType: string; text: string }[];
  }>
> => {
  const uri = uriParam(params);
  const file = FILE_BY_URI.get(uri);
  if (!file) {
    throw new RpcError(-32_602, `Unknown resource: ${uri}`, { uri });
  }
  return withCache({
    contents: [{ mimeType: file.mimeType, text: file.text, uri: file.uri }],
  });
};

const directoryChildren = (uri: string): ResourceMetadata[] | null => {
  if (uri === SKILL_NAMESPACE) {
    return [{ mimeType: DIRECTORY, name: SKILL_NAME, uri: SKILL_ROOT_URI }];
  }
  if (uri === SKILL_ROOT_URI) {
    const skill = FILE_BY_URI.get(SKILL_URI);
    return [
      ...(skill ? [resourceMetadata(skill)] : []),
      { mimeType: DIRECTORY, name: "references", uri: REFERENCES_URI },
    ];
  }
  if (uri === REFERENCES_URI) {
    return FILES.filter((file) => file.uri !== SKILL_URI).map(resourceMetadata);
  }
  return null;
};

export const readSkillDirectory = (
  params: unknown
): ReturnType<typeof withCache<{ resources: ResourceMetadata[] }>> => {
  const uri = uriParam(params);
  rejectCursor(params);
  const resources = directoryChildren(uri);
  if (!resources) {
    throw new RpcError(-32_602, `Unknown directory: ${uri}`, { uri });
  }
  return withCache({ resources });
};

export const isSkillDigest = (digest: string): boolean => SHA256.test(digest);
