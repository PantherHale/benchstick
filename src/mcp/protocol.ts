/**
 * Minimal Model Context Protocol server over stdio: JSON-RPC 2.0, one JSON
 * message per line (the MCP stdio transport). No SDK: Benchstick keeps zero
 * runtime dependencies, and the subset a tools-only server needs is small:
 *
 *   client -> server  initialize, notifications/initialized, ping,
 *                     tools/list, tools/call, notifications/cancelled
 *   server -> client  elicitation/create (ask the human to confirm), and the
 *                     responses to the client's requests
 *
 * Anything else gets JSON-RPC "method not found". Version negotiation: if the
 * client asks for a protocol version we know, we answer with it; otherwise we
 * answer with our latest and the client decides whether to continue.
 *
 * Nothing here touches the network: it reads lines from an input stream and
 * writes lines to an output callback. Logs go to stderr, never stdout (stdout
 * is the protocol channel).
 */
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL_VERSION = PROTOCOL_VERSIONS[0];

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;

export type JsonRpcId = string | number;

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
}

export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface ElicitResult {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

export interface ToolContext {
  signal: AbortSignal;
  /** Ask the human through the client (MCP elicitation). null when the client does not support it. */
  elicit: ((message: string, requestedSchema: Record<string, unknown>) => Promise<ElicitResult>) | null;
}

export interface ToolHandler {
  definition: ToolDefinition;
  call: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>;
}

/** Thrown by a handler for bad arguments: reported as a tool error the model can read and fix. */
export class ToolInputError extends Error {}

export interface ServerInfo {
  name: string;
  title: string;
  version: string;
  instructions: string;
}

export function textResult(text: string, structured?: Record<string, unknown>, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(structured && { structuredContent: structured }), ...(isError && { isError: true }) };
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isId = (x: unknown): x is JsonRpcId => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x));

export class McpServer {
  private readonly tools = new Map<string, ToolHandler>();
  private readonly running = new Map<string, AbortController>();
  private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private clientElicits = false;
  private initialized = false;
  readonly ready: Promise<void>;
  private markReady: () => void = () => {};

  private readonly info: ServerInfo;
  private readonly send: (line: string) => void;
  private readonly log: (s: string) => void;

  constructor(info: ServerInfo, handlers: readonly ToolHandler[], send: (line: string) => void, log: (s: string) => void = () => {}) {
    this.info = info;
    this.send = send;
    this.log = log;
    for (const h of handlers) this.tools.set(h.definition.name, h);
    this.ready = new Promise((r) => (this.markReady = r));
  }

  private write(msg: Record<string, unknown>): void {
    this.send(JSON.stringify({ jsonrpc: '2.0', ...msg }));
  }

  private error(id: JsonRpcId | null, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  /** Send a request to the client and wait for its response. */
  request(method: string, params: Record<string, unknown>, timeoutMs = 10 * 60_000): Promise<unknown> {
    const id = `ys-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer from the client within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.write({ id, method, params });
    });
  }

  /** Handle one line from the client. Resolves when the message is fully handled. */
  async handleLine(line: string): Promise<void> {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      this.error(null, PARSE_ERROR, 'Parse error: each line must be one JSON-RPC message');
      return;
    }
    if (Array.isArray(msg)) {
      // JSON-RPC batch (allowed by MCP 2025-03-26 only). Answer each part.
      if (msg.length === 0) this.error(null, INVALID_REQUEST, 'Empty batch');
      await Promise.all(msg.map((m) => this.handleMessage(m)));
      return;
    }
    await this.handleMessage(msg);
  }

  private async handleMessage(msg: unknown): Promise<void> {
    if (!isObj(msg) || msg['jsonrpc'] !== '2.0') {
      this.error(isObj(msg) && isId(msg['id']) ? msg['id'] : null, INVALID_REQUEST, 'Invalid request: expected a JSON-RPC 2.0 object');
      return;
    }
    const method = msg['method'];
    const id = msg['id'];
    // A response to one of our requests.
    if (method === undefined && isId(id) && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(String(id));
      if (!p) return;
      this.pending.delete(String(id));
      if ('error' in msg) {
        const e = msg['error'];
        p.reject(new Error(isObj(e) && typeof e['message'] === 'string' ? e['message'] : 'client returned an error'));
      } else p.resolve(msg['result']);
      return;
    }
    if (typeof method !== 'string') {
      this.error(isId(id) ? id : null, INVALID_REQUEST, 'Invalid request: missing method');
      return;
    }
    const params = isObj(msg['params']) ? msg['params'] : {};
    const isNotification = id === undefined;
    if (isNotification) {
      this.notification(method, params);
      return;
    }
    if (!isId(id)) {
      this.error(null, INVALID_REQUEST, 'Invalid request: id must be a string or number');
      return;
    }
    try {
      const result = await this.dispatch(id, method, params);
      if (result === undefined) return;
      this.write({ id, result });
    } catch (e) {
      if (e instanceof RpcError) this.error(id, e.code, e.message);
      else {
        this.log(`internal error in ${method}: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
        this.error(id, INTERNAL_ERROR, e instanceof Error ? e.message : 'Internal error');
      }
    }
  }

  private notification(method: string, params: Record<string, unknown>): void {
    if (method === 'notifications/initialized') {
      this.markReady();
      return;
    }
    if (method === 'notifications/cancelled') {
      const rid = params['requestId'];
      if (isId(rid)) this.running.get(String(rid))?.abort();
    }
    // Other notifications (progress, roots/list_changed, ...) are ignored.
  }

  private async dispatch(id: JsonRpcId, method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
    if (method === 'initialize') {
      const asked = params['protocolVersion'];
      const version = typeof asked === 'string' && (PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      const caps = isObj(params['capabilities']) ? params['capabilities'] : {};
      this.clientElicits = isObj(caps['elicitation']);
      this.initialized = true;
      return {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: this.info.name, title: this.info.title, version: this.info.version },
        instructions: this.info.instructions,
      };
    }
    if (method === 'ping') return {};
    if (!this.initialized) throw new RpcError(INVALID_REQUEST, `"${method}" before initialize`);
    if (method === 'tools/list') return { tools: [...this.tools.values()].map((t) => t.definition) };
    if (method === 'tools/call') {
      const name = params['name'];
      const tool = typeof name === 'string' ? this.tools.get(name) : undefined;
      if (!tool) throw new RpcError(INVALID_PARAMS, `Unknown tool: ${String(name)}`);
      const args = params['arguments'] === undefined ? {} : params['arguments'];
      if (!isObj(args)) throw new RpcError(INVALID_PARAMS, 'tools/call arguments must be an object');
      const ac = new AbortController();
      this.running.set(String(id), ac);
      try {
        const ctx: ToolContext = {
          signal: ac.signal,
          elicit: this.clientElicits
            ? async (message, requestedSchema) => {
                const r = await this.request('elicitation/create', { message, requestedSchema });
                const action = isObj(r) ? r['action'] : undefined;
                if (action !== 'accept' && action !== 'decline' && action !== 'cancel') return { action: 'cancel' };
                const content = isObj(r) && isObj(r['content']) ? r['content'] : undefined;
                return { action, ...(content && { content }) };
              }
            : null,
        };
        try {
          return (await tool.call(args, ctx)) as unknown as Record<string, unknown>;
        } catch (e) {
          // Tool failures go back as a tool result with isError, so the model can read them.
          const text = e instanceof Error ? e.message : String(e);
          if (!(e instanceof ToolInputError)) this.log(`${tool.definition.name} failed: ${text}\n`);
          return textResult(text, undefined, true) as unknown as Record<string, unknown>;
        }
      } finally {
        this.running.delete(String(id));
      }
    }
    throw new RpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Serve on a readable stream (stdin). Messages are handled concurrently so a long tool call can still receive elicitation answers. */
export function serveStream(server: McpServer, input: Readable): Promise<void> {
  const rl = createInterface({ input, crlfDelay: Infinity });
  const inflight = new Set<Promise<void>>();
  rl.on('line', (line) => {
    const p = server.handleLine(line).finally(() => inflight.delete(p));
    inflight.add(p);
  });
  return new Promise((resolve) => {
    rl.on('close', () => {
      void Promise.allSettled([...inflight]).then(() => resolve());
    });
  });
}
