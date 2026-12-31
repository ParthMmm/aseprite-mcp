export interface McpReply {
  result?: {
    content?: {
      type?: string;
      text?: string;
      data?: string;
      mimeType?: string;
    }[];
    skills?: unknown[];
    tools?: { name: string }[];
    supportedVersions?: string[];
    protocolVersion?: string;
    [key: string]: unknown;
  };
  error?: { code: number; message: string; data?: unknown };
  [key: string]: unknown;
}

/** Reads one JSON-RPC answer from an MCP HTTP body, whether it is JSON or an SSE frame. */
export const readMcp = (text: string): McpReply => {
  const trimmed = text.trim();
  if (trimmed === "") {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      const found = parsed.find(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          ("result" in item || "error" in item)
      ) as McpReply | undefined;
      return found ?? {};
    }
    return parsed as McpReply;
  } catch {
    // An SSE stream: take the last JSON-RPC message with a result or error.
  }
  let last: McpReply = {};
  for (const line of trimmed.split("\n")) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const value = line.slice(5);
    const data = value.startsWith(" ") ? value.slice(1) : value;
    try {
      const parsed = JSON.parse(data) as McpReply;
      if ("result" in parsed || "error" in parsed) {
        last = parsed;
      }
    } catch {
      // Another kind of data line.
    }
  }
  return last;
};
