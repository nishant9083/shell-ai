import { ShellInfo } from '../../context/environment.js';
import { AgentTool } from '../tool.js';

import { CheckpointStore } from './checkpoints.js';
import { FileStateTracker } from './file-state.js';
import { createFileTools } from './file-tools.js';
import { createSearchTools } from './search-tools.js';
import { ShellManager, createShellTools } from './shell.js';
import { TodoList, createTodoTools } from './todo-tools.js';
import { createWebFetchTool } from './web-fetch.js';

export * from './checkpoints.js';
export * from './file-state.js';
export * from './file-tools.js';
export * from './fs-utils.js';
export * from './search-tools.js';
export * from './shell.js';
export * from './todo-tools.js';
export * from './web-fetch.js';

/** Names of the built-in tools, in the order they are offered to the model. */
export const CORE_TOOL_NAMES = [
  'read_file',
  'write_file',
  'edit_file',
  'multi_edit',
  'list_dir',
  'glob',
  'grep',
  'shell',
  'shell_output',
  'shell_kill',
  'todo_write',
  'web_fetch',
] as const;

export interface CoreToolServices {
  files: FileStateTracker;
  checkpoints: CheckpointStore;
  shells: ShellManager;
  todos: TodoList;
}

export interface CoreToolOptions {
  shells: ShellInfo[];
  /** Environment variables added to every shell command. */
  env?: Record<string, string>;
  /** Where to persist checkpoints (optional). */
  checkpointFile?: string;
}

/** Build the built-in tools and the services they share for one session. */
export function createCoreTools(options: CoreToolOptions): {
  tools: AgentTool[];
  services: CoreToolServices;
} {
  const services: CoreToolServices = {
    files: new FileStateTracker(),
    checkpoints: new CheckpointStore(options.checkpointFile),
    shells: new ShellManager({ shells: options.shells, env: options.env }),
    todos: new TodoList(),
  };
  const tools = [
    ...createFileTools(services, options.env?.SHELL_AI_TMPDIR),
    ...createSearchTools(),
    ...createShellTools(services.shells),
    ...createTodoTools(services.todos),
    createWebFetchTool(),
  ];
  return { tools, services };
}
