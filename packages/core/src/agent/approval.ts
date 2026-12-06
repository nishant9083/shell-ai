/**
 * Human-readable descriptions of tool calls for approval prompts. Whether a call needs
 * approval is decided by the PermissionEngine.
 */

const PREVIEW_LINES = 20;
const PREVIEW_CHARS = 2000;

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
    case 'shell': {
      const where = [
        input.shell ? `shell: ${String(input.shell)}` : undefined,
        input.workdir ? `in ${String(input.workdir)}` : undefined,
        input.run_in_background ? 'in the background' : undefined,
      ].filter(Boolean);
      const why = input.description ? `\n  (${String(input.description)})` : '';
      return `Run command${where.length ? ` (${where.join(', ')})` : ''}:\n  ${String(input.command ?? '')}${why}`;
    }
    case 'write_file': {
      const content = String(input.content ?? '');
      return `Write file ${String(input.path ?? '')} (${content.split('\n').length} lines):\n${preview(content, '+ ')}`;
    }
    case 'edit_file': {
      const all = input.replace_all ? ' (all occurrences)' : '';
      return `Edit ${String(input.path ?? '')}${all}:\n${preview(input.old_string, '- ')}\n${preview(input.new_string, '+ ')}`;
    }
    case 'multi_edit': {
      const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [];
      const body = edits
        .slice(0, 5)
        .map(
          (e, i) =>
            `  Change ${i + 1}:\n${preview(e.old_string, '  - ')}\n${preview(e.new_string, '  + ')}`
        )
        .join('\n');
      const more = edits.length > 5 ? `\n  … and ${edits.length - 5} more changes` : '';
      return `Edit ${String(input.path ?? '')} (${edits.length} changes):\n${body}${more}`;
    }
    case 'web_fetch':
      return `Fetch ${String(input.url ?? '')}`;
    default:
      return `Call ${toolName} with:\n${preview(input)}`;
  }
}
