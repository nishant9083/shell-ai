import React from 'react';
import { render } from 'ink';
import { ConfigManager, MCPManager, logger } from '@shell-ai/core';

import { AgentAdapter } from '../cli/agent-adapter.js';

import { App } from './App.js';
import { TuiController } from './controller.js';
import { resolveGlyphs, resolveTheme } from './theme.js';

export interface StartTuiOptions {
  configManager: ConfigManager;
  mcpManager: MCPManager;
  version: string;
  resume?: string;
  appendSystemPrompt?: string;
  theme?: string;
  ascii?: boolean;
}

const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';
const SHOW_CURSOR = '\x1b[?25h';
const HIDE_CURSOR = '\x1b[?25l';

/** Start the interactive terminal UI. Resolves when the user quits. */
export async function startTui(options: StartTuiOptions): Promise<void> {
  const adapter = new AgentAdapter({
    configManager: options.configManager,
    resume: options.resume,
    appendSystemPrompt: options.appendSystemPrompt,
  });
  const stdout = process.stdout;
  const interactive = stdout.isTTY;

  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>(resolve => (resolveDone = resolve));
  let exiting = false;

  const restoreTerminal = () => {
    if (interactive) stdout.write(BRACKETED_PASTE_OFF + SHOW_CURSOR);
  };

  const controller = new TuiController({
    adapter,
    configManager: options.configManager,
    mcpManager: options.mcpManager,
    onExit: () => {
      if (exiting) return;
      exiting = true;
      instance.unmount();
    },
    onClearScreen: () => {
      if (interactive) stdout.write('\x1b[2J\x1b[3J\x1b[H');
    },
  });

  const resumed = adapter.getResumedMessageCount();
  if (resumed > 0) {
    controller.dispatch({
      type: 'notice',
      tone: 'success',
      text: `Resumed session ${adapter.getSessionId()} (${resumed} messages). The agent remembers that conversation.`,
    });
  }

  if (interactive) stdout.write(BRACKETED_PASTE_ON + HIDE_CURSOR);
  process.once('exit', restoreTerminal);

  const instance = render(
    <App
      controller={controller}
      theme={resolveTheme(options.theme)}
      glyphs={resolveGlyphs(options.ascii === true ? false : undefined)}
      version={options.version}
      cwd={process.cwd()}
    />,
    { exitOnCtrlC: false, patchConsole: true }
  );

  instance.waitUntilExit().then(async () => {
    restoreTerminal();
    await adapter.shutdown();
    await options.mcpManager.shutdown().catch(() => undefined);
    logger.info('Session ended', 'cli', { session: adapter.getSessionId() });
    await logger.close();
    resolveDone();
  });

  return done;
}
