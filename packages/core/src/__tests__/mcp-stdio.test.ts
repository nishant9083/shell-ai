import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

import fs from 'fs-extra';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MCPManager } from '../mcp/manager.js';

/** A real MCP server over stdio, built with the official SDK, to test the full connection path. */
const repoRoot = path.resolve(__dirname, '../../../..');
const mod = (p: string) => pathToFileURL(path.join(repoRoot, 'node_modules', p)).href;

const SERVER = `
import { McpServer } from '${mod('@modelcontextprotocol/sdk/dist/esm/server/mcp.js')}';
import { StdioServerTransport } from '${mod('@modelcontextprotocol/sdk/dist/esm/server/stdio.js')}';
import { z } from '${mod('zod/index.js')}';

const server = new McpServer({ name: 'test-server', version: '1.0.0' });
server.tool('echo', 'Echo text back', { text: z.string() }, async ({ text }) => ({
  content: [{ type: 'text', text: 'echo: ' + text + ' (' + (process.env.GREETING ?? 'no env') + ')' }],
}));
server.tool('fail', 'Always fails', {}, async () => ({ content: [{ type: 'text', text: 'it broke' }], isError: true }));
server.resource('notes', 'notes://today', async uri => ({ contents: [{ uri: uri.href, text: 'buy milk' }] }));
server.prompt('summarize', 'Summarize a topic', { topic: z.string() }, ({ topic }) => ({
  messages: [{ role: 'user', content: { type: 'text', text: 'Summarize ' + topic } }],
}));
await server.connect(new StdioServerTransport());
`;

let dir: string;
let manager: MCPManager;

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp-stdio-'));
  const script = path.join(dir, 'server.mjs');
  fs.writeFileSync(script, SERVER);
  manager = new MCPManager({
    servers: [
      {
        name: 'local',
        transport: 'stdio',
        command: process.execPath,
        args: [script],
        env: { GREETING: 'hello from env' },
        enabled: true,
        scope: 'user',
        source: 'test',
      },
    ],
  });
  await manager.initialize();
}, 30000);

afterAll(async () => {
  await manager.shutdown();
  await fs.remove(dir);
});

describe('MCP over stdio (real server)', () => {
  const ctx = () => ({ signal: new AbortController().signal, cwd: dir });

  it('connects and lists tools, resources and prompts', () => {
    const connection = manager.getConnections()[0];
    expect(connection.error).toBeUndefined();
    expect(connection).toMatchObject({ serverName: 'local', status: 'connected' });
    expect(connection.tools.map(t => t.name).sort()).toEqual(['echo', 'fail']);
    expect(connection.resources.map(r => r.uri)).toEqual(['notes://today']);
    expect(connection.prompts.map(p => p.name)).toEqual(['summarize']);
  });

  it('calls tools with the configured environment', async () => {
    const echo = manager.getAgentTools().find(t => t.name === 'mcp__local__echo')!;
    expect(echo.parameters).toMatchObject({ properties: { text: { type: 'string' } } });
    expect(await echo.run({ text: 'hi' }, ctx())).toMatchObject({ ok: true, content: 'echo: hi (hello from env)' });
    const failing = manager.getAgentTools().find(t => t.name === 'mcp__local__fail')!;
    expect(await failing.run({}, ctx())).toMatchObject({ ok: false, error: 'it broke' });
  });

  it('reads resources and renders prompts', async () => {
    const read = manager.getAgentTools().find(t => t.name === 'mcp_read_resource')!;
    expect((await read.run({ server: 'local', uri: 'notes://today' }, ctx())).content).toBe('buy milk');
    expect(await manager.getPromptText('local', 'summarize', ['rust', 'traits'])).toBe('Summarize rust traits');
  });
});
