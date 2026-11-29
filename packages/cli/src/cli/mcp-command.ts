import chalk from 'chalk';
import { Command } from 'commander';
import {
  MCPScope,
  StandardServerEntry,
  addMCPServer,
  isTrusted,
  loadMCPServers,
  removeMCPServer,
} from '@shell-ai/core';

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parsePairs(items: string[], separator: RegExp, what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of items) {
    const match = item.match(separator);
    if (!match || match.index === undefined) throw new Error(`Invalid ${what} "${item}"`);
    out[item.slice(0, match.index).trim()] = item.slice(match.index + match[0].length).trim();
  }
  return out;
}

/**
 * `sai mcp …`: manage MCP servers from the command line.
 *
 *   sai mcp add github -e GITHUB_TOKEN=\${GITHUB_TOKEN} -- npx -y @modelcontextprotocol/server-github
 *   sai mcp add docs https://example.com/mcp --header "Authorization: Bearer \${TOKEN}"
 *   sai mcp list
 *   sai mcp remove github
 */
export function registerMcpCommand(program: Command): void {
  const mcp = program.command('mcp').description('Manage MCP servers');

  mcp
    .command('list')
    .description('List configured MCP servers')
    .action(() => {
      const servers = loadMCPServers();
      if (servers.length === 0) {
        console.log(
          'No MCP servers configured. Add one with `shell-ai mcp add <name> -- <command>`.'
        );
        return;
      }
      for (const s of servers) {
        const target = s.transport === 'stdio' ? [s.command, ...(s.args ?? [])].join(' ') : s.url;
        const flags = [
          s.scope,
          s.transport,
          s.enabled ? '' : 'disabled',
          s.scope === 'project' && !isTrusted(s) ? 'untrusted' : '',
        ].filter(Boolean);
        console.log(
          `${chalk.bold(s.name)}  ${chalk.gray(flags.join(', '))}\n  ${target}\n  ${chalk.gray(s.source)}`
        );
      }
    });

  mcp
    .command('get <name>')
    .description('Show one server’s configuration')
    .action((name: string) => {
      const server = loadMCPServers().find(s => s.name === name);
      if (!server) {
        console.error(`No MCP server named ${name}`);
        process.exitCode = 1;
        return;
      }
      // Hide secrets: show env and header names only.
      const shown = {
        ...server,
        env: server.env ? Object.keys(server.env) : undefined,
        headers: server.headers ? Object.keys(server.headers) : undefined,
        auth: server.auth ? server.auth.type : undefined,
      };
      console.log(JSON.stringify(shown, null, 2));
    });

  mcp
    .command('add <name> [commandOrUrl] [args...]')
    .description('Add a server: a command (stdio) after --, or an http(s) URL')
    .option(
      '-s, --scope <scope>',
      'user (all projects) or project (this repo, shared via .mcp.json)',
      'user'
    )
    .option('-t, --transport <type>', 'stdio, http or sse (inferred when omitted)')
    .option(
      '-e, --env <KEY=VALUE>',
      'Environment variable for a stdio server (repeatable)',
      collect,
      []
    )
    .option(
      '-H, --header <Name: value>',
      'HTTP header for a remote server (repeatable)',
      collect,
      []
    )
    .action((name: string, commandOrUrl: string | undefined, args: string[], options: any) => {
      if (!commandOrUrl) {
        console.error(
          'Give a command after "--" (e.g. -- npx -y @modelcontextprotocol/server-github) or a URL.'
        );
        process.exitCode = 1;
        return;
      }
      if (!['user', 'project'].includes(options.scope)) {
        console.error('--scope must be user or project');
        process.exitCode = 1;
        return;
      }
      let entry: StandardServerEntry;
      try {
        const isUrl = /^https?:\/\//i.test(commandOrUrl);
        if (isUrl || options.transport === 'http' || options.transport === 'sse') {
          entry = {
            url: commandOrUrl,
            ...(options.transport === 'sse' ? { type: 'sse' } : {}),
            ...(options.header.length
              ? { headers: parsePairs(options.header, /:\s*/, 'header') }
              : {}),
          };
        } else {
          entry = {
            command: commandOrUrl,
            args,
            ...(options.env.length
              ? { env: parsePairs(options.env, /=/, 'environment variable') }
              : {}),
          };
        }
      } catch (error) {
        console.error((error as Error).message);
        process.exitCode = 1;
        return;
      }
      const file = addMCPServer(name, entry, options.scope as MCPScope);
      console.log(`Added MCP server ${chalk.bold(name)} to ${file}`);
      if (options.scope === 'project') {
        console.log(
          'Project servers must be trusted before they start: run /mcp trust in Shell AI.'
        );
      }
    });

  mcp
    .command('remove <name>')
    .description('Remove a server')
    .option('-s, --scope <scope>', 'user or project', 'user')
    .action((name: string, options: any) => {
      const file = removeMCPServer(name, options.scope as MCPScope);
      if (!file) {
        console.error(`No ${options.scope} MCP server named ${name}`);
        process.exitCode = 1;
        return;
      }
      console.log(`Removed ${name} from ${file}`);
    });
}
