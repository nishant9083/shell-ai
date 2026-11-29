#!/usr/bin/env node

import { stdout } from 'process';

import { logger } from '@shell-ai/core';

import { main } from './src/cli/index.js';

/** Put the terminal back to normal (cursor visible, bracketed paste off). */
function restoreTerminal(): void {
  if (stdout.isTTY) stdout.write('\x1b[?2004l\x1b[?25h');
}

function fatal(label: string, error: unknown): void {
  restoreTerminal();
  logger.error(label, 'process', error);
  const file = logger.getLogFilePath();
  console.error(`\n${label}: ${error instanceof Error ? error.message : String(error)}`);
  if (file) console.error(`Details were written to ${file}`);
  void logger.close().finally(() => process.exit(1));
}

process.on('uncaughtException', error => fatal('Unexpected error', error));
process.on('unhandledRejection', reason => fatal('Unhandled promise rejection', reason));
process.on('exit', restoreTerminal);

// No global SIGINT → exit handler: in the interactive UI, Ctrl+C is a key handled by the
// UI (interrupt, clear, or exit on a second press), and headless mode installs its own.

main().catch(error => fatal('Fatal error', error));
