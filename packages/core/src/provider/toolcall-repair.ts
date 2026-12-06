import { JSONSchema, ToolCallRequest, ToolSpec } from './types.js';

/**
 * Repairs for the ways small local models get tool calls wrong: JSON with trailing
 * commas or single quotes, calls written as text instead of native tool calls, slightly
 * wrong tool names, and arguments of the wrong type.
 */

/** Parse JSON leniently. Returns undefined when it cannot be recovered. */
export function parseLenientJSON(raw: string): unknown {
  let text = raw.trim();
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) text = fence[1].trim();
  const attempts = [
    text,
    text.replace(/,\s*([}\]])/g, '$1'),
    text
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, '$1"$2":')
      .replace(/'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_m, s: string) => JSON.stringify(s)),
  ];
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch {
      // try the next repair
    }
  }
  return undefined;
}

/** Normalize tool call arguments into an object, or explain why that failed. */
export function normalizeArguments(
  args: Record<string, unknown> | string
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (typeof args !== 'string') return { ok: true, value: args ?? {} };
  if (args.trim() === '') return { ok: true, value: {} };
  const parsed = parseLenientJSON(args);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return { ok: true, value: parsed as Record<string, unknown> };
  }
  return { ok: false, error: `Arguments are not a valid JSON object: ${args.slice(0, 200)}` };
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}

const canonical = (name: string) => name.toLowerCase().replace(/[\s_.]+/g, '-');

/** Map a possibly misspelled tool name onto a registered one. */
export function resolveToolName(name: string, available: string[]): string | undefined {
  if (available.includes(name)) return name;
  const target = canonical(name);
  const byCanonical = available.find(n => canonical(n) === target);
  if (byCanonical) return byCanonical;
  // Common inversions: read_file -> file-read
  const inverted = target.split('-').reverse().join('-');
  const byInversion = available.find(n => canonical(n) === inverted);
  if (byInversion) return byInversion;
  let best: { name: string; distance: number } | undefined;
  for (const candidate of available) {
    const distance = levenshtein(target, canonical(candidate));
    if (!best || distance < best.distance) best = { name: candidate, distance };
  }
  return best && best.distance <= 2 ? best.name : undefined;
}

/** Coerce argument values to the types the schema declares (e.g. "10" -> 10). */
export function coerceArguments(
  args: Record<string, unknown>,
  schema: JSONSchema
): Record<string, unknown> {
  const properties = (schema.properties ?? {}) as Record<string, { type?: string | string[] }>;
  const result: Record<string, unknown> = { ...args };
  for (const [key, value] of Object.entries(args)) {
    const declared = properties[key]?.type;
    const type = Array.isArray(declared) ? declared.find(t => t !== 'null') : declared;
    if (!type || value === null || value === undefined) continue;
    if (type === 'number' || type === 'integer') {
      if (typeof value === 'string' && value.trim() !== '' && !isNaN(Number(value))) {
        result[key] = Number(value);
      }
    } else if (type === 'boolean') {
      if (value === 'true') result[key] = true;
      else if (value === 'false') result[key] = false;
    } else if (type === 'array') {
      if (typeof value === 'string') {
        const parsed = parseLenientJSON(value);
        result[key] = Array.isArray(parsed) ? parsed : [value];
      }
    } else if (type === 'object') {
      if (typeof value === 'string') {
        const parsed = parseLenientJSON(value);
        if (parsed && typeof parsed === 'object') result[key] = parsed;
      }
    } else if (type === 'string' && typeof value !== 'string') {
      result[key] = typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
  }
  return result;
}

let textCallCounter = 0;

/**
 * Find tool calls a model wrote as text (models without native tool calling, or ones
 * that fall back to it). Recognizes `<tool_call>{...}</tool_call>` blocks and fenced
 * JSON objects of the form {"name": ..., "arguments": {...}}.
 */
export function extractTextToolCalls(
  text: string,
  toolNames: string[]
): { calls: ToolCallRequest[]; text: string } {
  const calls: ToolCallRequest[] = [];
  const patterns = [
    /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g,
    /```(?:json|tool_call)?\s*(\{[\s\S]*?\})\s*```/g,
  ];
  let remaining = text;
  for (const pattern of patterns) {
    remaining = remaining.replace(pattern, (match, body: string) => {
      const parsed = parseLenientJSON(body) as
        | {
            name?: string;
            tool?: string;
            arguments?: unknown;
            parameters?: unknown;
            args?: unknown;
          }
        | undefined;
      const rawName = parsed?.name ?? parsed?.tool;
      if (!parsed || typeof rawName !== 'string') return match;
      const name = resolveToolName(rawName, toolNames);
      if (!name) return match;
      const args = parsed.arguments ?? parsed.parameters ?? parsed.args ?? {};
      calls.push({
        id: `text_call_${Date.now().toString(36)}_${textCallCounter++}`,
        name,
        arguments: typeof args === 'string' ? args : ((args ?? {}) as Record<string, unknown>),
      });
      return '';
    });
  }
  return { calls, text: calls.length > 0 ? remaining.trim() : text };
}

/** System-prompt section teaching the text tool protocol to models without native tools. */
export function textToolProtocolPrompt(tools: ToolSpec[]): string {
  const list = tools
    .map(t => `- ${t.name}: ${t.description}\n  parameters: ${JSON.stringify(t.parameters)}`)
    .join('\n');
  return `# Tools
You can call tools. To call one, reply with exactly this block and nothing after it:
<tool_call>{"name": "<tool name>", "arguments": { ... }}</tool_call>
You may emit several blocks to call several tools. Wait for the results before continuing.

Available tools:
${list}`;
}
