import { z } from 'zod';

import { FACT_CATEGORIES, FactStore, getFactStore } from '../memory/facts.js';

import { defineEnvelopeTool } from './tool.js';

/**
 * Memory tools backed by the fact store. Tool names are unchanged from v1 so existing
 * `enabledTools` settings keep working.
 */
export class MemoryTool {
  constructor(private store: () => FactStore = getFactStore) {}

  MemoryAddTool = defineEnvelopeTool({
    kind: 'meta',
    name: 'memory_add',
    description:
      'Save a short, durable fact for future sessions: a user preference, a project convention, a useful command, or a gotcha. ' +
      'Use only for information that will matter again; never for secrets or one-off details.',
    schema: z.object({
      content: z.string().min(1).describe('The fact, in one or two sentences'),
      category: z.enum(FACT_CATEGORIES as [string, ...string[]]).default('note'),
      scope: z
        .enum(['project', 'user'])
        .default('project')
        .describe('"project" for facts about this codebase, "user" for personal preferences'),
    }),
    func: async ({ content, category, scope }) => {
      const result = this.store().add({
        content,
        category: category as any,
        scope: scope as any,
        source: 'agent',
      });
      if (!result.ok) return JSON.stringify({ success: false, error: result.error });
      return JSON.stringify({
        success: true,
        data: {
          id: result.fact.id,
          message: result.duplicate ? 'Updated an existing memory' : 'Saved',
        },
      });
    },
  });

  MemoryRetrieveTool = defineEnvelopeTool({
    kind: 'meta',
    name: 'memory_search',
    description: 'Search saved memories for facts relevant to a query.',
    schema: z.object({
      query: z.string().min(1).describe('What to look for'),
      limit: z.number().int().min(1).max(20).default(5),
    }),
    func: async ({ query, limit }) => {
      const facts = this.store().search(query, limit);
      return JSON.stringify({
        success: true,
        data: facts.map(f => ({
          id: f.id,
          category: f.category,
          scope: f.scope,
          content: f.content,
        })),
      });
    },
  });

  MemoryListTool = defineEnvelopeTool({
    kind: 'meta',
    name: 'memory_list',
    description: 'List saved memories.',
    schema: z.object({
      scope: z.enum(['project', 'user', 'all']).default('all'),
    }),
    func: async ({ scope }) => {
      const facts = this.store().list(scope === 'all' ? undefined : (scope as any));
      return JSON.stringify({
        success: true,
        data: facts.map(f => ({
          id: f.id,
          category: f.category,
          scope: f.scope,
          content: f.content,
        })),
      });
    },
  });

  MemoryDeleteTool = defineEnvelopeTool({
    kind: 'meta',
    name: 'memory_delete',
    description: 'Delete a saved memory by id (when it is wrong or outdated).',
    schema: z.object({ id: z.string().min(1) }),
    func: async ({ id }) => {
      const removed = this.store().remove(id);
      return JSON.stringify(
        removed
          ? { success: true, data: { message: `Deleted: ${removed.content}` } }
          : { success: false, error: `No memory with id ${id}` }
      );
    },
  });
}
