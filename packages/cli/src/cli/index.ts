import { randomUUID } from 'crypto';

import { Command } from 'commander';
import {
  ConfigManager,
  MCPManager,
  PERMISSION_MODES,
  logger,
  normalizePermissionMode,
} from '@shell-ai/core';

import { ensureModelInstalled } from './onboarding.js';
import { registerMcpCommand } from './mcp-command.js';
import { AgentAdapter } from './agent-adapter.js';
import { OUTPUT_FORMATS, buildPrompt, readStdin, runHeadless } from './headless.js';

const packageJson = await import('../../package.json', {
  with: { type: 'json' },
});

const version = packageJson.default.version;

export async function main(): Promise<void> {
  try {
    const program = new Command();

    program
      .name('shell-ai')
      .description('Shell AI - A powerful AI assistant powered by Ollama')
      .version(version)
      .option('-u, --url <ollama url>', 'Set Ollama URL (or set SHELL_AI_OLLAMA_URL)')
      .option('-m, --model <model>', 'Use specific model')
      .option('-s, --system <prompt>', 'Set system prompt')
      .option('-t, --temperature <temp>', 'Set temperature (0-2)', parseFloat)
      .option('--max-tokens <tokens>', 'Set max tokens', parseInt)
      .option('--mode <mode>', `Permission mode: ${PERMISSION_MODES.join(', ')}`)
      .option('--theme <name>', 'Color theme: dark, light, high-contrast, mono')
      .option('--ascii', 'Use plain ASCII symbols (for terminals without Unicode)')
      .option('-c, --continue', 'Continue the most recent session in this project')
      .option('-r, --resume <id>', 'Resume a saved session by id (see /sessions)')
      .option('--append-system-prompt <text>', 'Append text to the system prompt for this session')
      .option('-p, --print <prompt>', 'Run one prompt non-interactively and print the result')
      .option('--max-turns <n>', 'With --print: stop after this many model calls', (v: string) =>
        parseInt(v, 10)
      )
      .option(
        '--output-format <format>',
        `Output for --print: ${OUTPUT_FORMATS.join(', ')}`,
        'text'
      )
      .option(
        '--allowed-tools <rules...>',
        'Allow tool calls matching these rules without asking, e.g. "shell(npm test*)"'
      )
      .action(chatAction);

    async function chatAction(options: any) {
      // Initialize core components
      const ollamaUrl = options.url ?? process.env.SHELL_AI_OLLAMA_URL;
      const configManager = new ConfigManager(ollamaUrl, options.model);
      // First run with an empty Ollama: offer to download a model instead of failing.
      if (!options.print && !(await ensureModelInstalled(configManager.getConfig()))) {
        process.exitCode = 1;
        return;
      }
      if (!(await configManager.initialize())) {
        return;
      }
      // Command-line flags apply to this session only; they never rewrite the config file.
      const sessionOnly = { persist: false };
      if (options.temperature !== undefined) {
        configManager.updateConfig({ temperature: options.temperature }, sessionOnly);
      }
      if (options.maxTokens !== undefined) {
        configManager.updateConfig({ maxTokens: options.maxTokens }, sessionOnly);
      }
      if (options.system !== undefined) {
        configManager.updateConfig({ systemPrompt: options.system }, sessionOnly);
      }
      if (options.mode !== undefined) {
        const mode = normalizePermissionMode(options.mode);
        if (!mode) {
          console.error(
            `Unknown --mode "${options.mode}". Use one of: ${PERMISSION_MODES.join(', ')}`
          );
          process.exitCode = 1;
          return;
        }
        const permissions = { ...configManager.getConfig().permissions, mode };
        configManager.updateConfig({ permissions }, sessionOnly);
      }
      if (options.allowedTools !== undefined) {
        const current = configManager.getConfig().permissions ?? {};
        const allow = [...(current.allow ?? []), ...(options.allowedTools as string[])];
        configManager.updateConfig({ permissions: { ...current, allow } }, sessionOnly);
      }
      if (options.print !== undefined && !OUTPUT_FORMATS.includes(options.outputFormat)) {
        console.error(
          `Unknown --output-format "${options.outputFormat}". Use one of: ${OUTPUT_FORMATS.join(', ')}`
        );
        process.exitCode = 1;
        return;
      }
      const config = configManager.getConfig();
      const resume: string | undefined =
        options.resume ?? (options.continue ? 'latest' : undefined);
      const logFile = logger.enableFileLogging();
      logger.setContext({ sessionId: randomUUID().slice(0, 8) });
      logger.info('Session started', 'cli', {
        version,
        model: config.currentModel,
        provider: config.provider ?? 'ollama',
        logFile,
      });
      if (options.print !== undefined) {
        const mcpManager = new MCPManager();
        await mcpManager.initialize();
        // Nobody can answer approval prompts here, so the adapter denies them.
        const adapter = new AgentAdapter({
          configManager,
          mcpManager,
          resume,
          appendSystemPrompt: options.appendSystemPrompt,
        });
        await adapter.getSystemPrompt(); // build the prompt before running the agent directly
        if (options.maxTurns) adapter.getAgent().updateOptions({ maxSteps: options.maxTurns });
        const controller = new AbortController();
        process.removeAllListeners('SIGINT');
        process.once('SIGINT', () => controller.abort());
        const prompt = buildPrompt(options.print, await readStdin());
        const result = await runHeadless(adapter.getAgent(), prompt, {
          format: options.outputFormat,
          signal: controller.signal,
          nextTurn: async () => {
            await adapter.getSubagents().waitForBackground();
            return adapter.takeNotificationTurn();
          },
        });
        await adapter.shutdown();
        await mcpManager.shutdown();
        await logger.close();
        process.exitCode = result.exitCode;
        return;
      }

      const mcpManager = new MCPManager();
      await mcpManager.initialize();

      if (!process.stdin.isTTY) {
        console.error(
          'The interactive UI needs a terminal. Use -p "<prompt>" for non-interactive use.'
        );
        process.exitCode = 1;
        return;
      }
      if (process.stdout.isTTY) {
        process.stdout.write('\x1B]0;Shell AI\x07');
        process.once('exit', () => process.stdout.write('\x1B]0;\x07'));
      }
      // Loaded only for interactive use: the UI (Ink, React, Markdown) is the slowest part to import.
      const { startTui } = await import('../tui/index.js');
      await startTui({
        configManager,
        mcpManager,
        version,
        resume,
        appendSystemPrompt: options.appendSystemPrompt,
        theme: options.theme,
        ascii: options.ascii,
      });
      process.exit(0);
    }

    // Options after a subcommand (e.g. "mcp add x -- npx -y …") belong to that subcommand.
    program.enablePositionalOptions();
    registerMcpCommand(program);
    await program.parseAsync(process.argv);
  } catch (error) {
    console.error(error);
  }
}
