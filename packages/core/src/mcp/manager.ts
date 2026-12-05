import { z } from 'zod';

import { JSONSchema } from '../provider/types.js';
import { AgentTool, ToolResult, defineTool, fail, ok, truncateOutput } from '../tools/tool.js';
import { MCPAuthConfig } from '../types/index.js';
import { logger } from '../utils/logger.js';

import { MCPServerSpec, isTrusted, loadMCPServers, trustServer } from './config.js';

/** The subset of the MCP client API Shell AI uses (lets tests inject fakes). */
export interface MCPClientLike {
  listTools(): Promise<{ tools: MCPToolInfo[] }>;
  callTool(
    params: { name: string; arguments?: Record<string, unknown> },
    resultSchema?: unknown,
    options?: { signal?: AbortSignal; timeout?: number }
  ): Promise<any>;
  listResources?(): Promise<{ resources: MCPResourceInfo[] }>;
  readResource?(params: { uri: string }): Promise<{ contents: any[] }>;
  listPrompts?(): Promise<{ prompts: MCPPromptInfo[] }>;
  getPrompt?(params: {
    name: string;
    arguments?: Record<string, string>;
  }): Promise<{ messages: any[] }>;
  getServerCapabilities?(): { tools?: unknown; resources?: unknown; prompts?: unknown } | undefined;
  setNotificationHandler?(schema: unknown, handler: () => void | Promise<void>): void;
  close(): Promise<void>;
  onclose?: () => void;
}

export interface MCPToolInfo {
  name: string;
  description?: string;
  inputSchema?: JSONSchema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; title?: string };
}

export interface MCPResourceInfo {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface MCPPromptInfo {
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export type MCPStatus = 'connecting' | 'connected' | 'failed' | 'disabled' | 'untrusted';

export interface MCPConnectionInfo {
  serverName: string;
  status: MCPStatus;
  isConnected: boolean;
  scope: MCPServerSpec['scope'];
  transport: MCPServerSpec['transport'];
  tools: MCPToolInfo[];
  resources: MCPResourceInfo[];
  prompts: MCPPromptInfo[];
  error?: string;
  source: string;
}

interface Connection {
  spec: MCPServerSpec;
  status: MCPStatus;
  client?: MCPClientLike;
  tools: MCPToolInfo[];
  resources: MCPResourceInfo[];
  prompts: MCPPromptInfo[];
  error?: string;
}

export type MCPClientFactory = (spec: MCPServerSpec) => Promise<MCPClientLike>;

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TOOL_NAME = 64;

/** Tool names models accept: letters, digits, _ and -. */
export function sanitizeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'x';
}

export function mcpToolName(server: string, tool: string): string {
  return `mcp__${sanitizeName(server)}__${sanitizeName(tool)}`.slice(0, MAX_TOOL_NAME);
}

async function authHeaders(
  base: Record<string, string>,
  auth?: MCPAuthConfig
): Promise<Record<string, string>> {
  const headers = { ...base };
  if (!auth) return headers;
  switch (auth.type) {
    case 'bearer':
      if (auth.token) headers.Authorization = `Bearer ${auth.token}`;
      break;
    case 'basic':
      if (auth.username && auth.password) {
        headers.Authorization = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString('base64')}`;
      }
      break;
    case 'api_key':
      if (auth.apiKey) headers[auth.apiKeyHeader || 'X-API-Key'] = auth.apiKey;
      break;
    case 'oauth2':
      if (auth.clientId && auth.clientSecret && auth.tokenUrl) {
        const response = await fetch(auth.tokenUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: auth.clientId,
            client_secret: auth.clientSecret,
            ...(auth.scope ? { scope: auth.scope } : {}),
          }),
        });
        const token = ((await response.json()) as { access_token?: string }).access_token;
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      break;
    case 'custom':
      Object.assign(headers, auth.customHeaders ?? {});
      break;
  }
  return headers;
}

/** Connect to a real MCP server with the SDK. */
export const defaultClientFactory: MCPClientFactory = async spec => {
  // The SDK is loaded only when a server is configured, to keep startup fast.
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  let transport;
  if (spec.transport === 'stdio') {
    if (!spec.command) throw new Error('No command configured');
    const env = Object.fromEntries(
      Object.entries({ ...process.env, ...(spec.env ?? {}) }).filter(
        ([, v]) => typeof v === 'string'
      )
    ) as Record<string, string>;
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    transport = new StdioClientTransport({
      command: spec.command,
      args: spec.args ?? [],
      env,
      cwd: spec.cwd,
      stderr: 'pipe',
    });
  } else {
    if (!spec.url) throw new Error('No url configured');
    const headers = await authHeaders(spec.headers ?? {}, spec.auth);
    const { SSEClientTransport } = await import('@modelcontextprotocol/sdk/client/sse.js');
    const { StreamableHTTPClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/streamableHttp.js'
    );
    transport =
      spec.transport === 'sse'
        ? new SSEClientTransport(new URL(spec.url), { requestInit: { headers } })
        : new StreamableHTTPClientTransport(new URL(spec.url), { requestInit: { headers } });
  }
  // Loaded here, not at module top: a top-level await would stop require() of this package.
  const { default: packageJson } = await import('../../package.json', { with: { type: 'json' } });
  const client = new Client(
    { name: 'shell-ai', version: packageJson.version },
    { capabilities: {} }
  );
  await client.connect(transport);
  return client as unknown as MCPClientLike;
};

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    promise.then(
      v => {
        clearTimeout(timer);
        resolve(v);
      },
      e => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** Flatten MCP content blocks into text for the model. */
export function contentToText(content: any[] | undefined, structured?: unknown): string {
  const parts = (content ?? []).map(block => {
    switch (block?.type) {
      case 'text':
        return String(block.text ?? '');
      case 'image':
        return `[image: ${block.mimeType ?? 'unknown type'}]`;
      case 'audio':
        return `[audio: ${block.mimeType ?? 'unknown type'}]`;
      case 'resource':
        return block.resource?.text ?? `[resource: ${block.resource?.uri ?? ''}]`;
      case 'resource_link':
        return `[resource: ${block.uri ?? ''}${block.name ? ` (${block.name})` : ''}]`;
      default:
        return JSON.stringify(block);
    }
  });
  if (parts.length === 0 && structured !== undefined) return JSON.stringify(structured, null, 1);
  return parts.join('\n');
}

export interface MCPManagerOptions {
  cwd?: string;
  /** Servers to use instead of reading the config files. */
  servers?: MCPServerSpec[];
  clientFactory?: MCPClientFactory;
}

/** Connects to MCP servers and exposes their tools, resources and prompts. */
export class MCPManager {
  private connections = new Map<string, Connection>();
  private listeners = new Set<() => void>();
  private cwd: string;
  private factory: MCPClientFactory;
  private specs: MCPServerSpec[] | undefined;

  constructor(options: MCPManagerOptions = {}) {
    this.cwd = options.cwd ?? process.cwd();
    this.factory = options.clientFactory ?? defaultClientFactory;
    this.specs = options.servers;
  }

  /** Read the config and connect to every enabled, trusted server (in parallel). */
  async initialize(): Promise<boolean> {
    const specs = this.specs ?? loadMCPServers(this.cwd);
    for (const spec of specs) {
      const status: MCPStatus = !spec.enabled
        ? 'disabled'
        : isTrusted(spec, this.cwd)
          ? 'connecting'
          : 'untrusted';
      this.connections.set(spec.name, { spec, status, tools: [], resources: [], prompts: [] });
    }
    await Promise.all(
      [...this.connections.values()]
        .filter(c => c.status === 'connecting')
        .map(c => this.connect(c))
    );
    const connected = [...this.connections.values()].filter(c => c.status === 'connected').length;
    if (specs.length) logger.info(`Connected to ${connected}/${specs.length} MCP servers`, 'mcp');
    return true;
  }

  private async connect(conn: Connection): Promise<void> {
    const { spec } = conn;
    conn.status = 'connecting';
    conn.error = undefined;
    try {
      const client = await withTimeout(
        this.factory(spec),
        spec.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        `Connecting to ${spec.name}`
      );
      conn.client = client;
      client.onclose = () => {
        if (conn.status === 'connected') {
          conn.status = 'failed';
          conn.error = 'Connection closed';
          logger.warn(`MCP server ${spec.name} disconnected`, 'mcp');
          this.emit();
        }
      };
      await this.refresh(conn);
      conn.status = 'connected';
      const {
        PromptListChangedNotificationSchema,
        ResourceListChangedNotificationSchema,
        ToolListChangedNotificationSchema,
      } = await import('@modelcontextprotocol/sdk/types.js');
      client.setNotificationHandler?.(ToolListChangedNotificationSchema, async () => {
        await this.refresh(conn);
        this.emit();
      });
      client.setNotificationHandler?.(ResourceListChangedNotificationSchema, async () => {
        await this.refresh(conn);
        this.emit();
      });
      client.setNotificationHandler?.(PromptListChangedNotificationSchema, async () => {
        await this.refresh(conn);
        this.emit();
      });
      logger.info(
        `MCP server ${spec.name}: ${conn.tools.length} tools, ${conn.resources.length} resources, ${conn.prompts.length} prompts`,
        'mcp'
      );
    } catch (error) {
      conn.status = 'failed';
      conn.error = error instanceof Error ? error.message : String(error);
      logger.error(`Failed to connect to MCP server ${spec.name}`, 'mcp', error);
    }
  }

  private async refresh(conn: Connection): Promise<void> {
    const client = conn.client!;
    const caps = client.getServerCapabilities?.();
    const { includeTools, excludeTools } = conn.spec;
    const tools = (await client.listTools()).tools ?? [];
    conn.tools = tools.filter(
      t =>
        (!includeTools || includeTools.includes(t.name)) && !(excludeTools ?? []).includes(t.name)
    );
    conn.resources =
      caps?.resources !== undefined && client.listResources
        ? ((await client.listResources().catch(() => ({ resources: [] }))).resources ?? [])
        : [];
    conn.prompts =
      caps?.prompts !== undefined && client.listPrompts
        ? ((await client.listPrompts().catch(() => ({ prompts: [] }))).prompts ?? [])
        : [];
  }

  /** Be told when tools, resources or prompts change (e.g. a server sent list_changed). */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.listeners.forEach(l => l());
  }

  private async callWithReconnect(
    conn: Connection,
    call: (client: MCPClientLike) => Promise<any>
  ): Promise<any> {
    if (conn.status !== 'connected' || !conn.client) await this.connect(conn);
    if (!conn.client || conn.status !== 'connected')
      throw new Error(
        `MCP server ${conn.spec.name} is not connected: ${conn.error ?? 'unknown error'}`
      );
    try {
      return await call(conn.client);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/closed|not connected|ECONNRESET|EPIPE/i.test(message)) throw error;
      logger.warn(`Reconnecting to MCP server ${conn.spec.name}`, 'mcp');
      await this.connect(conn);
      if (!conn.client || conn.status !== 'connected') throw error;
      return call(conn.client);
    }
  }

  private toolFor(conn: Connection, info: MCPToolInfo): AgentTool {
    const schema: JSONSchema = { type: 'object', properties: {}, ...(info.inputSchema ?? {}) };
    delete schema.$schema;
    const required = (schema.required as string[] | undefined) ?? [];
    const server = conn.spec.name;
    return {
      name: mcpToolName(server, info.name),
      description: `[MCP ${server}] ${info.annotations?.title ? `${info.annotations.title}: ` : ''}${info.description ?? info.name}`,
      kind: info.annotations?.readOnlyHint ? 'read' : 'exec',
      parameters: schema,
      validate(input) {
        const missing = required.filter(key => input[key] === undefined);
        return missing.length
          ? { ok: false, issues: missing.map(k => `- ${k}: Required`).join('\n') }
          : { ok: true, value: input };
      },
      run: async (input, ctx): Promise<ToolResult> => {
        try {
          const result = await this.callWithReconnect(conn, client =>
            client.callTool({ name: info.name, arguments: input }, undefined, {
              signal: ctx.signal,
              timeout: conn.spec.timeoutMs ?? 120_000,
            })
          );
          const text = contentToText(result?.content, result?.structuredContent);
          if (result?.isError) return fail(text || 'The MCP tool reported an error');
          return { ok: true, content: truncateOutput(text || '(no output)'), display: result };
        } catch (error) {
          if (ctx.signal.aborted) throw error;
          return fail(error instanceof Error ? error.message : String(error));
        }
      },
    };
  }

  private resourceTools(): AgentTool[] {
    const withResources = [...this.connections.values()].filter(
      c => c.status === 'connected' && c.resources.length > 0
    );
    if (withResources.length === 0) return [];
    const servers = withResources.map(c => c.spec.name);
    return [
      defineTool({
        name: 'mcp_list_resources',
        kind: 'read',
        description: `List resources (documents, data) offered by MCP servers: ${servers.join(', ')}.`,
        schema: z.object({ server: z.string().optional().describe('Only this server') }),
        run: async ({ server }) => {
          const lines = withResources
            .filter(c => !server || c.spec.name === server)
            .flatMap(c =>
              c.resources.map(
                r =>
                  `${c.spec.name}  ${r.uri}${r.name ? `  ${r.name}` : ''}${r.description ? ` — ${r.description}` : ''}`
              )
            );
          return ok(lines.length ? lines.join('\n') : 'No resources.');
        },
      }),
      defineTool({
        name: 'mcp_read_resource',
        kind: 'read',
        description: 'Read a resource from an MCP server by URI (see mcp_list_resources).',
        schema: z.object({ server: z.string(), uri: z.string() }),
        run: async ({ server, uri }) => {
          const conn = this.connections.get(server);
          if (!conn || !conn.client?.readResource)
            return fail(`Unknown MCP server ${server} or it has no resources.`);
          const result = await this.callWithReconnect(conn, client =>
            client.readResource!({ uri })
          );
          const text = (result.contents ?? [])
            .map(
              (c: any) =>
                c.text ??
                (c.blob
                  ? `[binary ${c.mimeType ?? ''}, ${String(c.blob).length} base64 chars]`
                  : '')
            )
            .join('\n');
          return ok(text || '(empty)');
        },
      }),
    ];
  }

  /** All MCP tools for the agent. */
  getAgentTools(): AgentTool[] {
    const tools: AgentTool[] = [];
    for (const conn of this.connections.values()) {
      if (conn.status !== 'connected') continue;
      for (const info of conn.tools) tools.push(this.toolFor(conn, info));
    }
    return [...tools, ...this.resourceTools()];
  }

  /** Prompts offered by connected servers (shown as slash commands). */
  getPrompts(): { server: string; prompt: MCPPromptInfo; command: string }[] {
    return [...this.connections.values()]
      .filter(c => c.status === 'connected')
      .flatMap(c =>
        c.prompts.map(p => ({
          server: c.spec.name,
          prompt: p,
          command: `mcp__${sanitizeName(c.spec.name)}__${sanitizeName(p.name)}`,
        }))
      );
  }

  /** Render a server prompt to text. Positional args fill the prompt's arguments in order. */
  async getPromptText(server: string, name: string, args: string[]): Promise<string> {
    const conn = this.connections.get(server);
    const info = conn?.prompts.find(p => p.name === name);
    if (!conn || !info || !conn.client?.getPrompt)
      throw new Error(`Unknown prompt ${server}/${name}`);
    const named: Record<string, string> = {};
    (info.arguments ?? []).forEach((a, i) => {
      if (i < args.length)
        named[a.name] = i === info.arguments!.length - 1 ? args.slice(i).join(' ') : args[i];
    });
    const missing = (info.arguments ?? []).filter(a => a.required && !(a.name in named));
    if (missing.length)
      throw new Error(`Missing arguments: ${missing.map(a => a.name).join(', ')}`);
    const result = await this.callWithReconnect(conn, client =>
      client.getPrompt!({ name, arguments: named })
    );
    return (result.messages ?? [])
      .map((m: any) => contentToText(Array.isArray(m.content) ? m.content : [m.content]))
      .join('\n\n');
  }

  getConnections(): MCPConnectionInfo[] {
    return [...this.connections.values()].map(c => ({
      serverName: c.spec.name,
      status: c.status,
      isConnected: c.status === 'connected',
      scope: c.spec.scope,
      transport: c.spec.transport,
      tools: c.tools,
      resources: c.resources,
      prompts: c.prompts,
      error: c.error,
      source: c.spec.source,
    }));
  }

  /** Trust a project server (or all untrusted ones) and connect. */
  async trust(name: string): Promise<string[]> {
    const targets = [...this.connections.values()].filter(
      c => c.status === 'untrusted' && (name === 'all' || c.spec.name === name)
    );
    for (const conn of targets) {
      trustServer(conn.spec, this.cwd);
      await this.connect(conn);
    }
    if (targets.length) this.emit();
    return targets.map(c => c.spec.name);
  }

  /** Reconnect a server (or all). */
  async reconnect(name = 'all'): Promise<void> {
    const targets = [...this.connections.values()].filter(
      c =>
        (name === 'all' || c.spec.name === name) &&
        c.status !== 'disabled' &&
        c.status !== 'untrusted'
    );
    for (const conn of targets) {
      await conn.client?.close().catch(() => undefined);
      await this.connect(conn);
    }
    this.emit();
  }

  async shutdown(): Promise<void> {
    await Promise.all(
      [...this.connections.values()].map(async c => {
        if (c.client) await c.client.close().catch(() => undefined);
        if (c.status === 'connected') c.status = 'failed';
      })
    );
  }
}
