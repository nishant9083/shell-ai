import * as fs from 'fs';
import * as path from 'path';

import {
  projectDataDir,
  projectRoot,
  readJsonFile,
  shellAIHome,
  writeFileAtomic,
} from '../store/paths.js';
import { MCPAuthConfig } from '../types/index.js';

/**
 * MCP server configuration.
 *
 * Accepts the standard format used by most MCP clients:
 *   { "mcpServers": { "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
 *                                 "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
 *                     "docs":   { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer ${TOKEN}" } } } }
 * and the v1 Shell AI format ({ "servers": [ { name, command: { program, args }, http, sse } ] }).
 *
 * Files: ~/.shell-ai/mcp.json (user), and in the project <root>/.mcp.json and
 * <root>/.shell-ai/mcp.json. Project servers can run arbitrary commands, so they are only
 * started after the user trusts them (/mcp trust).
 */

export type MCPTransport = 'stdio' | 'http' | 'sse';
export type MCPScope = 'user' | 'project';

export interface MCPServerSpec {
  name: string;
  transport: MCPTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  auth?: MCPAuthConfig;
  enabled: boolean;
  /** Only expose these tools (by MCP tool name). */
  includeTools?: string[];
  excludeTools?: string[];
  timeoutMs?: number;
  scope: MCPScope;
  /** File the server was defined in. */
  source: string;
}

/** Raw server entry in the standard format. */
export interface StandardServerEntry {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  type?: string;
  transport?: string;
  headers?: Record<string, string>;
  auth?: MCPAuthConfig;
  disabled?: boolean;
  enabled?: boolean;
  includeTools?: string[];
  excludeTools?: string[];
  timeout?: number;
}

/** Expand ${VAR} and ${VAR:-default} from the environment. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_m, name: string, fallback?: string) => {
      const v = env[name];
      return v !== undefined && v !== '' ? v : (fallback ?? '');
    }
  );
}

function expandRecord(record: Record<string, string> | undefined, env: NodeJS.ProcessEnv) {
  if (!record) return undefined;
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, expandEnv(String(v), env)]));
}

/** Convert one standard-format entry into a server spec. */
export function fromStandard(
  name: string,
  entry: StandardServerEntry,
  scope: MCPScope,
  source: string,
  env: NodeJS.ProcessEnv = process.env
): MCPServerSpec {
  const declared = (entry.type ?? entry.transport ?? '').toLowerCase();
  const transport: MCPTransport = entry.command ? 'stdio' : declared === 'sse' ? 'sse' : 'http';
  return {
    name,
    transport,
    command: entry.command ? expandEnv(entry.command, env) : undefined,
    args: entry.args?.map(a => expandEnv(String(a), env)),
    env: expandRecord(entry.env, env),
    cwd: entry.cwd ? expandEnv(entry.cwd, env) : undefined,
    url: entry.url ? expandEnv(entry.url, env) : undefined,
    headers: expandRecord(entry.headers, env),
    auth: entry.auth,
    enabled: entry.disabled !== true && entry.enabled !== false,
    includeTools: entry.includeTools,
    excludeTools: entry.excludeTools,
    timeoutMs: entry.timeout,
    scope,
    source,
  };
}

/** Convert a v1 Shell AI entry (servers: [...]) into a server spec. */
function fromLegacy(
  entry: any,
  scope: MCPScope,
  source: string,
  env: NodeJS.ProcessEnv
): MCPServerSpec | undefined {
  if (!entry || typeof entry.name !== 'string') return undefined;
  if (entry.command?.program) {
    return fromStandard(
      entry.name,
      {
        command: entry.command.program,
        args: entry.command.args,
        env: entry.command.env,
        cwd: entry.command.cwd,
        enabled: entry.enabled,
        includeTools: entry.includeTools,
        excludeTools: entry.excludeTools,
        timeout: entry.timeout,
      },
      scope,
      source,
      env
    );
  }
  const remote = entry.http ?? entry.sse;
  if (remote?.url) {
    return fromStandard(
      entry.name,
      {
        url: remote.url,
        headers: remote.headers,
        auth: remote.auth,
        type: entry.sse ? 'sse' : 'http',
        enabled: entry.enabled,
        includeTools: entry.includeTools,
        excludeTools: entry.excludeTools,
        timeout: entry.timeout,
      },
      scope,
      source,
      env
    );
  }
  return undefined;
}

/** Parse an MCP config object in either format. */
export function parseMCPConfig(
  raw: unknown,
  scope: MCPScope,
  source: string,
  env: NodeJS.ProcessEnv = process.env
): MCPServerSpec[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as { mcpServers?: Record<string, StandardServerEntry>; servers?: unknown[] };
  const specs: MCPServerSpec[] = [];
  for (const [name, entry] of Object.entries(obj.mcpServers ?? {})) {
    if (entry && typeof entry === 'object')
      specs.push(fromStandard(name, entry, scope, source, env));
  }
  for (const entry of Array.isArray(obj.servers) ? obj.servers : []) {
    const spec = fromLegacy(entry, scope, source, env);
    if (spec) specs.push(spec);
  }
  return specs;
}

export function userMCPConfigPath(): string {
  return path.join(shellAIHome(), 'mcp.json');
}

export function projectMCPConfigPaths(cwd: string = process.cwd()): string[] {
  const root = projectRoot(cwd);
  return [path.join(root, '.mcp.json'), path.join(root, '.shell-ai', 'mcp.json')];
}

/** All configured servers. Project entries override user entries with the same name. */
export function loadMCPServers(
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env
): MCPServerSpec[] {
  const byName = new Map<string, MCPServerSpec>();
  const files: [string, MCPScope][] = [
    [userMCPConfigPath(), 'user'],
    ...projectMCPConfigPaths(cwd).map(p => [p, 'project'] as [string, MCPScope]),
  ];
  for (const [file, scope] of files) {
    if (!fs.existsSync(file)) continue;
    const raw = readJsonFile<unknown>(file, null);
    for (const spec of parseMCPConfig(raw, scope, file, env)) byName.set(spec.name, spec);
  }
  return [...byName.values()];
}

// ── trust for project servers ─────────────────────────────────────────────

function trustFile(cwd: string): string {
  return path.join(projectDataDir(cwd), 'mcp-trust.json');
}

/** Fingerprint of what a server would run, so changing the command requires trust again. */
export function serverFingerprint(spec: MCPServerSpec): string {
  return JSON.stringify([spec.transport, spec.command, spec.args, spec.url]);
}

export function isTrusted(spec: MCPServerSpec, cwd: string = process.cwd()): boolean {
  if (spec.scope === 'user') return true;
  const trusted = readJsonFile<Record<string, string>>(trustFile(cwd), {});
  return trusted[spec.name] === serverFingerprint(spec);
}

export function trustServer(spec: MCPServerSpec, cwd: string = process.cwd()): void {
  const file = trustFile(cwd);
  const trusted = readJsonFile<Record<string, string>>(file, {});
  trusted[spec.name] = serverFingerprint(spec);
  writeFileAtomic(file, JSON.stringify(trusted, null, 2));
}

// ── editing the config (sai mcp add/remove) ───────────────────────────────

function configPathFor(scope: MCPScope, cwd: string): string {
  return scope === 'user' ? userMCPConfigPath() : projectMCPConfigPaths(cwd)[0];
}

/** Add or replace a server in the standard format. */
export function addMCPServer(
  name: string,
  entry: StandardServerEntry,
  scope: MCPScope = 'user',
  cwd: string = process.cwd()
): string {
  const file = configPathFor(scope, cwd);
  const raw = readJsonFile<Record<string, any>>(file, {});
  raw.mcpServers = { ...(raw.mcpServers ?? {}), [name]: entry };
  writeFileAtomic(file, JSON.stringify(raw, null, 2));
  return file;
}

/** Remove a server from the given scope. Returns the file it was removed from, if any. */
export function removeMCPServer(
  name: string,
  scope: MCPScope = 'user',
  cwd: string = process.cwd()
): string | undefined {
  const file = configPathFor(scope, cwd);
  const raw = readJsonFile<Record<string, any>>(file, {});
  let removed = false;
  if (raw.mcpServers && name in raw.mcpServers) {
    delete raw.mcpServers[name];
    removed = true;
  }
  if (Array.isArray(raw.servers)) {
    const before = raw.servers.length;
    raw.servers = raw.servers.filter((s: any) => s?.name !== name);
    removed ||= raw.servers.length !== before;
  }
  if (!removed) return undefined;
  writeFileAtomic(file, JSON.stringify(raw, null, 2));
  return file;
}
