import { z } from 'zod';

import { AgentTool, TodoItem, defineTool, fail, ok } from '../tool.js';

/** The agent's working checklist for multi-step tasks. */
export class TodoList {
  items: TodoItem[] = [];
}

const MARK: Record<TodoItem['status'], string> = {
  pending: '[ ]',
  in_progress: '[~]',
  completed: '[x]',
};

export function formatTodos(items: TodoItem[]): string {
  return items.map(i => `${MARK[i.status]} ${i.content}`).join('\n');
}

export function createTodoTools(list: TodoList): AgentTool[] {
  const todoWrite = defineTool({
    name: 'todo_write',
    kind: 'meta',
    description:
      'Create or update your task checklist for work with 3 or more steps. Send the full list every time. ' +
      'Keep exactly one item in_progress while working, and mark items completed as soon as they are done. Skip this for simple one-step requests.',
    schema: z.object({
      todos: z
        .array(
          z.object({
            content: z.string().min(1).describe('The task, in imperative form'),
            status: z.enum(['pending', 'in_progress', 'completed']),
          })
        )
        .describe('The complete, updated list'),
    }),
    async run({ todos }, ctx) {
      if (todos.filter(t => t.status === 'in_progress').length > 1) {
        return fail('Only one item can be in_progress at a time.');
      }
      list.items = todos;
      ctx.emit?.({ type: 'todos', items: todos });
      const done = todos.filter(t => t.status === 'completed').length;
      return ok(`Checklist updated (${done}/${todos.length} done):\n${formatTodos(todos)}`, {
        todos,
      });
    },
  });
  return [todoWrite];
}
