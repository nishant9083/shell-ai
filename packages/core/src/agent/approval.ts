/**
 * Approval policy for tool calls.
 *
 * Approval is enforced by the agent (see LangGraphAgent.wrapTool), never through a
 * model-visible tool argument, so the model cannot approve its own calls.
 */

const ALWAYS_CONFIRM = new Set(['shell-exec', 'file-write', 'file-edit']);
const PREVIEW_LINES = 20;
const PREVIEW_CHARS = 2000;

/**
 * Whether a tool call must be approved by the user before it runs.
 */
export function requiresApproval(toolName: string, input: Record<string, unknown> = {}): boolean {
  if (ALWAYS_CONFIRM.has(toolName)) return true;
  if (toolName === 'grep-replace') return input.dryRun !== true;
  return toolName.startsWith('mcp');
}

function preview(text: unknown, prefix = '  '): string {
  const str = typeof text === 'string' ? text : (JSON.stringify(text, null, 2) ?? '');
  const lines = str.slice(0, PREVIEW_CHARS).split('\n');
  const shown = lines.slice(0, PREVIEW_LINES).map(line => `${prefix}${line}`);
  const totalLines = str.split('\n').length;
  if (totalLines > shown.length || str.length > PREVIEW_CHARS) {
    shown.push(`${prefix}… (${totalLines} lines total)`);
  }
  return shown.join('\n');
}

/**
 * Human-readable description of a tool call, shown in the confirmation prompt.
 */
export function describeToolCall(toolName: string, input: Record<string, unknown> = {}): string {
  switch (toolName) {
    case 'shell-exec': {
      const cwd = input.workingDirectory ? `\n  in ${String(input.workingDirectory)}` : '';
      return `Run shell command:\n  ${String(input.command ?? '')}${cwd}`;
    }
    case 'file-write': {
      const content = String(input.content ?? '');
      return `Write file ${String(input.path ?? '')} (${content.split('\n').length} lines):\n${preview(content, '+ ')}`;
    }
    case 'file-edit': {
      const target = String(input.path ?? '');
      const op = String(input.operation ?? '');
      if (op === 'find-replace') {
        const mode = input.useRegex ? ' (regex)' : '';
        return `Edit ${target}: replace all occurrences${mode}\n${preview(input.searchPattern, '- ')}\n${preview(input.replaceWith, '+ ')}`;
      }
      const start = input.startLine as number | undefined;
      const end = (input.endLine as number | undefined) ?? start;
      const range = start !== undefined ? `lines ${start}${end !== start ? `-${end}` : ''}` : '';
      const body = input.content !== undefined ? `\n${preview(input.content, '+ ')}` : '';
      return `Edit ${target}: ${op} ${range}${body}`;
    }
    case 'grep-replace': {
      const where = Array.isArray(input.files)
        ? (input.files as string[]).join(', ')
        : `${String(input.directory ?? '')}${input.recursive ? ' (recursive)' : ''}`;
      return `Search and replace in ${where}\n${preview(input.pattern, '- ')}\n${preview(input.replacement, '+ ')}`;
    }
    default:
      return `Call ${toolName} with:\n${preview(input)}`;
  }
}
