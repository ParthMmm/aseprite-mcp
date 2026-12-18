// JSON-RPC error carrying an MCP error code and optional typed data payload.
export class RpcError extends Error {
  code: number;
  data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}
