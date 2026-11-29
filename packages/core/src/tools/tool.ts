import { DynamicStructuredTool } from '@langchain/core/tools';
import { ZodType } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';

import { JSONSchema, ToolSpec } from '../provider/types.js';

/**
 * Tool contract v2. Each tool declares what kind of effect it has, so permission modes
 * can be policies over kinds rather than lists of names.
 */
export type ToolKind = 'read' | 'write' | 'exec' | 'network' | 'meta';

export interface ToolContext {
  signal: AbortSignal;
  cwd: string;
}

export interface ToolResult {
  ok: boolean;
  /** Text returned to the model. */
  content: string;
  /** Optional structured data for the UI. */
  display?: unknown;
  error?: string;
}

export type ValidationResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; issues: string };

export interface AgentTool {
  name: string;
  description: string;
  kind: ToolKind;
  parameters: JSONSchema;
  validate(input: Record<string, unknown>): ValidationResult;
  run(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export function toToolSpec(tool: AgentTool): ToolSpec {
  return { name: tool.name, description: tool.description, parameters: tool.parameters };
}

/** Max characters of tool output returned to the model. */
export const MAX_TOOL_OUTPUT_CHARS = 30_000;

/** Keep the head and tail of long output, which is where the useful lines usually are. */
export function truncateOutput(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n\n… [${omitted} characters omitted] …\n\n${text.slice(-tail)}`;
}

const KIND_BY_NAME: Record<string, ToolKind> = {
  'file-read': 'read',
  'file-search': 'read',
  'file-grep': 'read',
  'search-file-content': 'read',
  'directory-list': 'read',
  'current-directory': 'read',
  'file-write': 'write',
  'file-edit': 'write',
  'grep-replace': 'write',
  'shell-exec': 'exec',
  'web-search': 'network',
  'wikipedia-search': 'network',
  'memory-add': 'meta',
  'memory-retrieve': 'meta',
  'memory-list': 'meta',
  'memory-delete': 'meta',
};

/** Kind for a registered tool name; unknown and MCP tools are treated as `exec`. */
export function inferToolKind(name: string): ToolKind {
  return KIND_BY_NAME[name] ?? 'exec';
}

function isZodSchema(schema: unknown): schema is ZodType {
  return !!schema && typeof (schema as ZodType).safeParse === 'function';
}

/** Flatten a JSON schema produced by zod-to-json-schema into what models expect. */
function cleanSchema(schema: JSONSchema): JSONSchema {
  const rest: JSONSchema = { ...schema };
  for (const key of ['$schema', 'definitions', 'additionalProperties']) delete rest[key];
  return { type: 'object', properties: {}, ...rest };
}

/** Normalize the {success, data, error} envelopes used by the v1 tools. */
export function normalizeToolOutput(output: unknown): ToolResult {
  let value: unknown = output;
  if (typeof output === 'string') {
    try {
      value = JSON.parse(output);
    } catch {
      return { ok: true, content: truncateOutput(output) };
    }
  }
  if (value && typeof value === 'object' && 'success' in value) {
    const envelope = value as { success: boolean; data?: unknown; error?: string };
    if (!envelope.success) {
      const detail = envelope.data !== undefined ? `\n${JSON.stringify(envelope.data)}` : '';
      const error = envelope.error ?? 'Tool failed';
      return { ok: false, error, content: truncateOutput(`Error: ${error}${detail}`) };
    }
    const data = envelope.data;
    const content = typeof data === 'string' ? data : JSON.stringify(data ?? {}, null, 1);
    return { ok: true, content: truncateOutput(content), display: data };
  }
  const content = typeof value === 'string' ? value : JSON.stringify(value);
  return { ok: true, content: truncateOutput(content ?? '') };
}

/**
 * Adapt a LangChain DynamicStructuredTool (the v1 tool format, also used for MCP tools)
 * to the v2 contract.
 */
export function fromLangChainTool(tool: DynamicStructuredTool, kind?: ToolKind): AgentTool {
  const schema = tool.schema as unknown;
  const zodSchema = isZodSchema(schema) ? schema : undefined;
  const parameters = zodSchema
    ? cleanSchema(zodToJsonSchema(zodSchema as any, { target: 'openApi3' }) as JSONSchema)
    : cleanSchema((schema ?? {}) as JSONSchema);
  const required = (parameters.required as string[] | undefined) ?? [];

  return {
    name: tool.name,
    description: tool.description,
    kind: kind ?? inferToolKind(tool.name),
    parameters,
    validate(input) {
      if (zodSchema) {
        const parsed = zodSchema.safeParse(input);
        if (parsed.success) return { ok: true, value: parsed.data as Record<string, unknown> };
        const issues = parsed.error.issues
          .map(issue => `- ${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('\n');
        return { ok: false, issues };
      }
      const missing = required.filter(key => input[key] === undefined);
      return missing.length > 0
        ? { ok: false, issues: missing.map(key => `- ${key}: Required`).join('\n') }
        : { ok: true, value: input };
    },
    async run(input) {
      try {
        const output = await tool.func(input as any);
        return normalizeToolOutput(output);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: message, content: `Error: ${message}` };
      }
    },
  };
}
