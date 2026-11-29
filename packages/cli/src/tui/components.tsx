import React, { createContext, useContext, useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import type { TodoItem } from '@shell-ai/core';

import { DiffResult, diffLines } from './diff.js';
import { EditorState } from './editor.js';
import {
  formatDuration,
  formatTokens,
  shortPath,
  summarizeTool,
  tailLines,
  truncateEnd,
  truncateMiddle,
  visibleStreamText,
} from './format.js';
import { renderMarkdown } from './markdown.js';
import { ApprovalView, ToolView, TranscriptItem } from './store.js';
import { Breakpoint, Glyphs, Theme, breakpointFor } from './theme.js';
import type { CompletionState } from './controller.js';

// ── context ─────────────────────────────────────────────────────────────

export interface Ui {
  theme: Theme;
  glyphs: Glyphs;
  width: number;
  bp: Breakpoint;
  cwd: string;
  version: string;
  reducedMotion: boolean;
}

export const UiContext = createContext<Ui | null>(null);

export function useUi(): Ui {
  const ui = useContext(UiContext);
  if (!ui) throw new Error('UiContext missing');
  return ui;
}

export function makeUi(partial: Omit<Ui, 'bp'>): Ui {
  return { ...partial, bp: breakpointFor(partial.width) };
}

/** Color prop helper: undefined when colors are off. */
const c = (theme: Theme, color: string) => (theme.mono || !color ? undefined : color);

// ── small pieces ────────────────────────────────────────────────────────

export function Spinner({ color }: { color?: string }) {
  const { glyphs, reducedMotion } = useUi();
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (reducedMotion) return;
    const timer = setInterval(() => setFrame(f => (f + 1) % glyphs.spinner.length), 80);
    return () => clearInterval(timer);
  }, [glyphs, reducedMotion]);
  return <Text color={color}>{reducedMotion ? glyphs.bullet : glyphs.spinner[frame]}</Text>;
}

function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => tick(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  return <Text>{formatDuration(Math.max(0, Date.now() - since))}</Text>;
}

function Markdown({ text, indent = 2 }: { text: string; indent?: number }) {
  const { width } = useUi();
  return <Text>{renderMarkdown(text, width - indent - 1)}</Text>;
}

// ── banner ──────────────────────────────────────────────────────────────

const LOGO = [
  '  ▄▀▀ █ █ █▀▀ █   █      ▄▀▄ █',
  '  ▀▀▄ █▀█ █▀▀ █   █   ▀▀ █▀█ █',
  '  ▄▄▀ ▀ ▀ ▀▀▀ ▀▀▀ ▀▀▀    ▀ ▀ ▀',
];

export function Banner({ model }: { model: string }) {
  const { theme, glyphs, bp, cwd, version, width } = useUi();
  const unicodeLogo = glyphs.prompt === '›';
  return (
    <Box flexDirection="column" marginBottom={1}>
      {bp !== 'xs' && unicodeLogo && (
        <Box flexDirection="column">
          {LOGO.map((line, i) => (
            <Text key={i} color={c(theme, theme.accent)} bold>
              {line}
            </Text>
          ))}
        </Box>
      )}
      <Text>
        <Text color={c(theme, theme.accent)} bold>
          {bp === 'xs' || !unicodeLogo ? 'Shell AI ' : '  '}
        </Text>
        <Text color={c(theme, theme.muted)}>
          v{version} {glyphs.bullet} {model} {glyphs.bullet}{' '}
          {truncateMiddle(cwd, Math.max(10, width - model.length - 20))}
        </Text>
      </Text>
      <Text color={c(theme, theme.muted)}>
        {bp === 'xs'
          ? '  /help · @file · !cmd'
          : '  /help for commands · @ to attach files · ! to run a command · Shift+Tab to change mode'}
      </Text>
    </Box>
  );
}

// ── transcript items ────────────────────────────────────────────────────

function UserLine({ text }: { text: string }) {
  const { theme, glyphs } = useUi();
  const lines = text.split('\n');
  const shown =
    lines.length > 8 ? [...lines.slice(0, 6), `… ${lines.length - 6} more lines`] : lines;
  return (
    <Box marginTop={1}>
      <Text color={c(theme, theme.user)} bold>
        {glyphs.user}{' '}
      </Text>
      <Box flexDirection="column" flexShrink={1}>
        {shown.map((line, i) => (
          <Text key={i} color={c(theme, theme.user)}>
            {line || ' '}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

function AssistantBlock({
  text,
  thinking,
  showThinking,
}: {
  text: string;
  thinking?: string;
  showThinking: boolean;
}) {
  const { theme, glyphs } = useUi();
  return (
    <Box flexDirection="column" marginTop={1}>
      {showThinking && thinking && (
        <Box marginBottom={1} paddingLeft={2}>
          <Text color={c(theme, theme.muted)} italic>
            {tailLines(thinking, 12).join('\n')}
          </Text>
        </Box>
      )}
      <Box>
        <Text color={c(theme, theme.accent)}>{glyphs.assistant} </Text>
        <Box flexDirection="column" flexShrink={1}>
          <Markdown text={text} />
        </Box>
      </Box>
    </Box>
  );
}

export function DiffView({ diff, maxLines }: { diff: DiffResult; maxLines: number }) {
  const { theme, bp, width } = useUi();
  const numbers = bp !== 'xs';
  const lines = diff.hunks.flatMap((h, i) => [
    ...(i > 0 ? [{ type: 'sep' as const, text: '' }] : []),
    ...h.lines,
  ]);
  const shown = lines.slice(0, maxLines);
  const numWidth = String(
    Math.max(...lines.map(l => ('newNo' in l ? (l.newNo ?? l.oldNo ?? 0) : 0)), 1)
  ).length;
  return (
    <Box flexDirection="column">
      {shown.map((line, i) => {
        if (line.type === 'sep') {
          return (
            <Text key={i} color={c(theme, theme.muted)}>
              {'  ⋮'}
            </Text>
          );
        }
        const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ';
        const color =
          line.type === 'add' ? theme.diffAdd : line.type === 'del' ? theme.diffDel : theme.muted;
        const no = numbers
          ? `${String((line.type === 'del' ? line.oldNo : line.newNo) ?? '').padStart(numWidth)} `
          : '';
        return (
          <Text key={i} color={c(theme, color)} wrap="truncate-end">
            {truncateEnd(`${no}${sign} ${line.text}`, width - 6)}
          </Text>
        );
      })}
      {lines.length > shown.length && (
        <Text color={c(theme, theme.muted)}>
          {'  '}… {lines.length - shown.length} more lines (Ctrl+O to expand)
        </Text>
      )}
    </Box>
  );
}

function toolMeta(tool: ToolView): string {
  const parts: string[] = [];
  const display = tool.display as Record<string, any> | undefined;
  if (
    tool.name === 'shell' &&
    display &&
    typeof display.exitCode === 'number' &&
    display.exitCode !== 0
  ) {
    parts.push(`exit ${display.exitCode}`);
  }
  if (tool.name === 'read_file' && display?.lines) parts.push(`${display.lines} lines`);
  if ((tool.name === 'grep' && display?.matches) || (tool.name === 'glob' && display?.count)) {
    const n = display.matches ?? display.count;
    parts.push(`${n} result${n === 1 ? '' : 's'}`);
  }
  if (tool.durationMs !== undefined && tool.durationMs >= 100)
    parts.push(formatDuration(tool.durationMs));
  return parts.join(' · ');
}

/**
 * Tool output. Compact mode draws a gutter; verbose mode (Ctrl+O) draws a bordered box
 * so long output is clearly separated from the conversation.
 */
function OutputBlock({
  lines,
  verbose,
  total,
  from = 'end',
  color,
}: {
  lines: string[];
  verbose: boolean;
  /** Total line count when `lines` is a slice, for the "n more lines" note. */
  total?: number;
  from?: 'start' | 'end';
  color?: string;
}) {
  const { theme, glyphs, width } = useUi();
  const unicode = glyphs.gutter === '│';
  const tone = c(theme, color ?? theme.muted);
  const hidden = total !== undefined ? total - lines.length : 0;
  const note =
    hidden > 0
      ? `${glyphs.ellipsis} ${hidden} ${from === 'end' ? 'earlier' : 'more'} line${hidden === 1 ? '' : 's'}${verbose ? '' : ' (Ctrl+O to expand)'}`
      : '';
  if (!verbose) {
    return (
      <Box flexDirection="column" paddingLeft={2}>
        {from === 'end' && note && (
          <Text color={c(theme, theme.muted)}>{`${glyphs.gutter} ${note}`}</Text>
        )}
        {lines.map((l, i) => (
          <Text key={i} color={tone} wrap="truncate-end">
            {glyphs.gutter} {truncateEnd(l, width - 6)}
          </Text>
        ))}
        {from === 'start' && note && (
          <Text color={c(theme, theme.muted)}>{`${glyphs.gutter} ${note}`}</Text>
        )}
      </Box>
    );
  }
  return (
    <Box
      flexDirection="column"
      marginLeft={2}
      width={Math.max(20, width - 2)}
      paddingX={1}
      borderStyle={unicode ? 'round' : 'classic'}
      borderColor={c(theme, theme.border)}
    >
      {from === 'end' && note && <Text color={c(theme, theme.muted)}>{note}</Text>}
      {lines.map((l, i) => (
        <Text key={i} color={tone} wrap="truncate-end">
          {truncateEnd(l, Math.max(10, width - 8)) || ' '}
        </Text>
      ))}
      {from === 'start' && note && <Text color={c(theme, theme.muted)}>{note}</Text>}
    </Box>
  );
}

function allLines(text: string): string[] {
  const lines = text.replace(/\r/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines;
}

export function ToolCard({ tool, verbose }: { tool: ToolView; verbose: boolean }) {
  const { theme, glyphs, width, cwd, bp } = useUi();
  const { verb, target } = summarizeTool(tool.name, tool.input, cwd);
  const statusGlyph =
    tool.status === 'ok'
      ? glyphs.tool
      : tool.status === 'denied'
        ? glyphs.denied
        : tool.status === 'error'
          ? glyphs.fail
          : null;
  const statusColor =
    tool.status === 'ok'
      ? theme.success
      : tool.status === 'denied'
        ? theme.warning
        : tool.status === 'error'
          ? theme.danger
          : theme.accent;
  const meta = bp === 'xs' ? '' : toolMeta(tool);
  const targetWidth = Math.max(10, width - verb.length - meta.length - 8);
  const display = tool.display as
    | { before?: string | null; after?: string; path?: string }
    | undefined;

  let body: React.ReactNode = null;
  if (tool.status === 'running') {
    const lines = tailLines(tool.output, verbose ? 15 : 5);
    if (lines.length) body = <OutputBlock lines={lines} verbose={verbose} />;
  } else if (tool.status === 'denied' || (tool.status === 'error' && tool.name !== 'shell')) {
    body = (
      <Box paddingLeft={2}>
        <Text color={c(theme, tool.status === 'denied' ? theme.warning : theme.danger)} wrap="wrap">
          {glyphs.gutter} {tool.reason ?? (tool.status === 'denied' ? 'Denied' : 'Failed')}
        </Text>
      </Box>
    );
  } else if (
    display &&
    typeof display.after === 'string' &&
    (tool.name === 'edit_file' || tool.name === 'multi_edit' || tool.name === 'write_file')
  ) {
    const diff = diffLines(display.before ?? '', display.after);
    const stats =
      display.before === null ? `new file, ${diff.added} lines` : `+${diff.added} −${diff.removed}`;
    body = verbose ? (
      <Box
        flexDirection="column"
        marginLeft={2}
        width={Math.max(20, width - 2)}
        paddingX={1}
        borderStyle={glyphs.gutter === '│' ? 'round' : 'classic'}
        borderColor={c(theme, theme.border)}
      >
        <Text color={c(theme, theme.muted)}>{stats}</Text>
        <DiffView diff={diff} maxLines={200} />
      </Box>
    ) : (
      <Box flexDirection="column" paddingLeft={2}>
        <Text color={c(theme, theme.muted)}>
          {glyphs.gutter} {stats}
        </Text>
        <DiffView diff={diff} maxLines={10} />
      </Box>
    );
  } else if (tool.name === 'shell' && tool.result) {
    const all = allLines(tool.result.replace(/^Exit code:[^\n]*\n?/, ''));
    if (all.length && !(all.length === 1 && all[0] === '(no output)')) {
      const lines = all.slice(-(verbose ? 60 : 4));
      body = <OutputBlock lines={lines} total={all.length} verbose={verbose} />;
    }
  } else if (verbose && tool.result) {
    const all = allLines(tool.result);
    body = <OutputBlock lines={all.slice(0, 60)} total={all.length} from="start" verbose />;
  }

  return (
    <Box flexDirection="column" marginTop={1}>
      <Box>
        <Box width={2} flexShrink={0}>
          {statusGlyph ? (
            <Text color={c(theme, statusColor)}>{statusGlyph}</Text>
          ) : (
            <Spinner color={c(theme, theme.accent)} />
          )}
        </Box>
        <Text bold>{verb} </Text>
        <Text color={c(theme, theme.text)} wrap="truncate-end">
          {tool.name === 'shell' || tool.name === 'web_fetch'
            ? truncateEnd(target, targetWidth)
            : truncateMiddle(target, targetWidth)}
        </Text>
        {meta && (
          <Text color={c(theme, theme.muted)}>
            {' '}
            {glyphs.bullet} {meta}
          </Text>
        )}
      </Box>
      {body}
    </Box>
  );
}

function Notice({ text, tone, markdown }: { text: string; tone: string; markdown?: boolean }) {
  const { theme, glyphs } = useUi();
  const color =
    tone === 'error'
      ? theme.danger
      : tone === 'warn'
        ? theme.warning
        : tone === 'success'
          ? theme.success
          : theme.muted;
  const glyph =
    tone === 'error'
      ? glyphs.fail
      : tone === 'warn'
        ? glyphs.warn
        : tone === 'success'
          ? glyphs.ok
          : glyphs.info;
  return (
    <Box marginTop={1}>
      <Text color={c(theme, color)}>{glyph} </Text>
      <Box flexShrink={1} flexDirection="column">
        {markdown ? (
          <Markdown text={text} />
        ) : (
          <Text color={c(theme, tone === 'info' ? theme.text : color)}>{text}</Text>
        )}
      </Box>
    </Box>
  );
}

function ErrorCard({ message, hint }: { message: string; hint?: string }) {
  const { theme, glyphs } = useUi();
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={c(theme, theme.danger)}>
        {glyphs.fail} {message}
      </Text>
      {hint && (
        <Text color={c(theme, theme.muted)}>
          {'  '}
          {hint}
        </Text>
      )}
    </Box>
  );
}

export function TranscriptRow({
  item,
  model,
  verbose,
  showThinking,
}: {
  item: TranscriptItem;
  model: string;
  verbose: boolean;
  showThinking: boolean;
}) {
  switch (item.kind) {
    case 'banner':
      return <Banner model={model} />;
    case 'user':
      return <UserLine text={item.text} />;
    case 'assistant':
      return (
        <AssistantBlock text={item.text} thinking={item.thinking} showThinking={showThinking} />
      );
    case 'tool':
      return <ToolCard tool={item.tool} verbose={verbose} />;
    case 'notice':
      return <Notice text={item.text} tone={item.tone} markdown={item.markdown} />;
    case 'error':
      return <ErrorCard message={item.message} hint={item.hint} />;
    default:
      return null;
  }
}

// ── live region ─────────────────────────────────────────────────────────

export function TodoPanel({ items }: { items: TodoItem[] }) {
  const { theme, glyphs, width } = useUi();
  if (items.length === 0) return null;
  const done = items.filter(i => i.status === 'completed').length;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={c(theme, theme.muted)}>
        Plan {done}/{items.length}
      </Text>
      {items.map((item, i) => {
        const glyph =
          item.status === 'completed'
            ? glyphs.todoDone
            : item.status === 'in_progress'
              ? glyphs.todoActive
              : glyphs.todo;
        const color =
          item.status === 'completed'
            ? theme.muted
            : item.status === 'in_progress'
              ? theme.accent
              : theme.text;
        return (
          <Text
            key={i}
            color={c(theme, color)}
            strikethrough={item.status === 'completed'}
            bold={item.status === 'in_progress'}
          >
            {'  '}
            {glyph} {truncateEnd(item.content, width - 8)}
          </Text>
        );
      })}
    </Box>
  );
}

export function LiveRegion(props: {
  busy: boolean;
  streaming: string;
  thinking: string;
  running: ToolView[];
  status?: string;
  turnStartedAt?: number;
  verbose: boolean;
  showThinking: boolean;
  rows: number;
}) {
  const { theme, glyphs, width } = useUi();
  if (!props.busy) return null;
  const text = visibleStreamText(props.streaming);
  // Keep the live region short so the prompt stays visible; full text lands in scrollback.
  const maxLines = Math.max(4, Math.floor(props.rows * 0.4));
  const rendered = text ? renderMarkdown(text, width - 3).split('\n') : [];
  const visible = rendered.slice(-maxLines);
  const lastThought = tailLines(props.thinking, props.showThinking ? 6 : 1);
  const label =
    props.status ??
    (props.running.length
      ? 'Working'
      : text
        ? 'Writing'
        : props.thinking
          ? 'Thinking'
          : 'Thinking');

  return (
    <Box flexDirection="column">
      {props.running.map(tool => (
        <ToolCard key={tool.id} tool={tool} verbose={props.verbose} />
      ))}
      {visible.length > 0 && (
        <Box marginTop={1}>
          <Text color={c(theme, theme.accent)}>{glyphs.assistant} </Text>
          <Text>
            {visible.join('\n')}
            <Text color={c(theme, theme.accent)}>{glyphs.cursorBar}</Text>
          </Text>
        </Box>
      )}
      {!text && props.thinking && lastThought.length > 0 && (
        <Box marginTop={1} paddingLeft={2}>
          <Text color={c(theme, theme.muted)} italic wrap="truncate-end">
            {lastThought.map(l => truncateEnd(l, width - 6)).join('\n')}
          </Text>
        </Box>
      )}
      <Box marginTop={1}>
        <Spinner color={c(theme, theme.accent)} />
        <Text color={c(theme, theme.accent)}> {label}</Text>
        <Text color={c(theme, theme.muted)}>
          {' '}
          ({props.turnStartedAt ? <Elapsed since={props.turnStartedAt} /> : null} {glyphs.bullet}{' '}
          Esc to interrupt)
        </Text>
      </Box>
    </Box>
  );
}

// ── approval dialog ─────────────────────────────────────────────────────

export function ApprovalDialog(props: {
  approval: ApprovalView;
  options: { label: string; key: string }[];
  choice: number;
  feedback?: EditorState;
}) {
  const { theme, glyphs, width, cwd } = useUi();
  const { approval } = props;
  const { verb, target } = summarizeTool(approval.toolName, approval.input, cwd);
  const diff = approval.diff ? diffLines(approval.diff.before, approval.diff.after) : undefined;
  const command = approval.toolName === 'shell' ? String(approval.input.command ?? '') : undefined;
  const why =
    typeof approval.input.description === 'string' ? approval.input.description : undefined;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={c(theme, theme.warning)}
      paddingX={1}
      marginTop={1}
      width={width}
    >
      <Text bold color={c(theme, theme.warning)}>
        {verb === 'Run' || verb === 'Start'
          ? 'Run this command?'
          : `${verb} ${approval.toolName === 'web_fetch' ? '' : 'this file'}?`.replace('  ', ' ')}
      </Text>
      {command !== undefined ? (
        <Box flexDirection="column" marginY={1}>
          <Text color={c(theme, theme.text)}>{command}</Text>
          {why && <Text color={c(theme, theme.muted)}>{why}</Text>}
          {approval.input.shell !== undefined && (
            <Text color={c(theme, theme.muted)}>shell: {String(approval.input.shell)}</Text>
          )}
        </Box>
      ) : diff ? (
        <Box flexDirection="column" marginY={1}>
          <Text color={c(theme, theme.muted)}>
            {shortPath(approval.diff!.path, cwd)} {glyphs.bullet}{' '}
            {approval.diff!.before
              ? `+${diff.added} −${diff.removed}`
              : `new file, ${diff.added} lines`}
          </Text>
          <DiffView diff={diff} maxLines={16} />
        </Box>
      ) : (
        <Box marginY={1}>
          <Text>{truncateEnd(target, width * 3) || approval.description}</Text>
        </Box>
      )}
      {props.options.map((option, i) => {
        const selected = i === props.choice;
        return (
          <Text
            key={option.key}
            color={c(theme, selected ? theme.accent : theme.text)}
            bold={selected}
          >
            {selected ? `${glyphs.prompt} ` : '  '}
            {i + 1}. {truncateEnd(option.label, width - 10)}
          </Text>
        );
      })}
      {props.feedback ? (
        <Box marginTop={1}>
          <Text color={c(theme, theme.accent)}>Tell the agent: </Text>
          <EditorText
            editor={props.feedback}
            placeholder="what should it do instead? (Enter to send, Esc to go back)"
          />
        </Box>
      ) : (
        <Text color={c(theme, theme.muted)}>
          y / a / n {glyphs.bullet} ↑↓ Enter {glyphs.bullet} Esc to deny
        </Text>
      )}
    </Box>
  );
}

// ── prompt ──────────────────────────────────────────────────────────────

function EditorText({ editor, placeholder }: { editor: EditorState; placeholder: string }) {
  const { theme } = useUi();
  if (!editor.value) {
    return (
      <Text>
        <Text inverse> </Text>
        <Text color={c(theme, theme.muted)}>{placeholder}</Text>
      </Text>
    );
  }
  const before = editor.value.slice(0, editor.cursor);
  const at = editor.value.slice(editor.cursor, editor.cursor + 1);
  const after = editor.value.slice(editor.cursor + 1);
  return (
    <Text wrap="wrap">
      {before}
      <Text inverse>{at === '\n' || at === '' ? ' ' : at}</Text>
      {at === '\n' ? '\n' : ''}
      {after}
    </Text>
  );
}

export function PromptBox({
  editor,
  busy,
  mode,
}: {
  editor: EditorState;
  busy: boolean;
  mode: string;
}) {
  const { theme, glyphs, width, bp } = useUi();
  const lineCount = editor.value.split('\n').length;
  // Very long pastes are summarized so the prompt never pushes everything off screen.
  const collapsed = lineCount > 14;
  const borderColor =
    mode === 'plan'
      ? theme.info
      : mode === 'bypass'
        ? theme.danger
        : busy
          ? theme.border
          : theme.accent;
  const placeholder = busy
    ? 'Type to queue a message…'
    : bp === 'xs'
      ? 'Ask anything…'
      : 'Ask anything, / for commands, @ to attach a file';
  return (
    <Box
      borderStyle="round"
      borderColor={c(theme, borderColor)}
      paddingX={1}
      width={width}
      marginTop={1}
    >
      <Text color={c(theme, theme.accent)} bold>
        {glyphs.prompt}{' '}
      </Text>
      <Box flexShrink={1} flexGrow={1}>
        {collapsed ? (
          <Text>
            <Text color={c(theme, theme.muted)}>[{lineCount} lines] </Text>
            {truncateEnd(editor.value.split('\n')[0], width - 20)}
            <Text inverse> </Text>
          </Text>
        ) : (
          <EditorText editor={editor} placeholder={placeholder} />
        )}
      </Box>
    </Box>
  );
}

export function CompletionList({ completion }: { completion: CompletionState }) {
  const { theme, glyphs, width } = useUi();
  const size = 8;
  const start = Math.min(
    Math.max(0, completion.selected - size + 1),
    Math.max(0, completion.items.length - size)
  );
  const visible = completion.items.slice(start, start + size);
  const labelWidth = Math.min(
    Math.max(...visible.map(i => i.label.length)) + 2,
    Math.floor(width * 0.5)
  );
  return (
    <Box flexDirection="column" paddingX={2}>
      {visible.map((item, i) => {
        const selected = start + i === completion.selected;
        return (
          <Box key={item.value + i}>
            <Text color={c(theme, selected ? theme.accent : theme.text)} bold={selected}>
              {selected ? glyphs.prompt : ' '}{' '}
              {truncateMiddle(item.label, labelWidth).padEnd(labelWidth)}
            </Text>
            {item.description && (
              <Text color={c(theme, theme.muted)} wrap="truncate-end">
                {truncateEnd(item.description, Math.max(0, width - labelWidth - 8))}
              </Text>
            )}
          </Box>
        );
      })}
      {completion.items.length > size && (
        <Text color={c(theme, theme.muted)}>
          {'  '}
          {completion.selected + 1}/{completion.items.length}
        </Text>
      )}
    </Box>
  );
}

const MODE_LABEL: Record<string, string> = {
  default: '',
  acceptEdits: 'accept edits',
  plan: 'plan mode',
  bypass: 'bypass permissions',
};

export function StatusLine(props: {
  model: string;
  mode: string;
  usage?: { contextUsed: number; contextWindow: number; tokensPerSecond?: number };
  branch?: string;
  hint?: string;
  queued: number;
}) {
  const { theme, glyphs, bp, width } = useUi();
  const pct = props.usage
    ? Math.round((props.usage.contextUsed / props.usage.contextWindow) * 100)
    : undefined;
  const ctxColor =
    pct === undefined
      ? theme.muted
      : pct >= 90
        ? theme.danger
        : pct >= 70
          ? theme.warning
          : theme.muted;

  const right: { text: string; color: string }[] = [{ text: props.model, color: theme.muted }];
  if (pct !== undefined) right.push({ text: `ctx ${pct}%`, color: ctxColor });
  if (bp === 'md' || bp === 'lg') {
    if (props.usage?.tokensPerSecond)
      right.push({ text: `${props.usage.tokensPerSecond.toFixed(0)} tok/s`, color: theme.muted });
    if (props.usage)
      right.push({
        text: `${formatTokens(props.usage.contextUsed)}/${formatTokens(props.usage.contextWindow)}`,
        color: theme.muted,
      });
  }
  if (bp !== 'xs' && props.branch) right.push({ text: props.branch, color: theme.muted });

  const modeLabel = MODE_LABEL[props.mode] ?? props.mode;
  const left = props.hint
    ? props.hint
    : modeLabel
      ? `${modeLabel} (shift+tab to cycle)`
      : props.queued
        ? `${props.queued} queued`
        : bp === 'xs'
          ? '? /help'
          : '/help · shift+tab mode · ctrl+o output';
  const leftColor = props.hint
    ? theme.warning
    : props.mode === 'plan'
      ? theme.info
      : props.mode === 'bypass'
        ? theme.danger
        : modeLabel
          ? theme.warning
          : theme.muted;
  const rightText = right.map(r => r.text).join(` ${glyphs.bullet} `);
  const leftMax = Math.max(0, width - rightText.length - 4);

  return (
    <Box justifyContent="space-between" width={width} paddingX={1}>
      <Text color={c(theme, leftColor)} wrap="truncate-end">
        {truncateEnd(left, leftMax)}
      </Text>
      <Text>
        {right.map((r, i) => (
          <Text key={i} color={c(theme, r.color)}>
            {i > 0 ? ` ${glyphs.bullet} ` : ''}
            {r.text}
          </Text>
        ))}
      </Text>
    </Box>
  );
}

// ── picker overlay ──────────────────────────────────────────────────────

export function PickerView(props: {
  title: string;
  items: {
    value: string;
    label: string;
    description?: string;
    badges?: string[];
    current?: boolean;
  }[];
  selected: number;
  filter: EditorState;
}) {
  const { theme, glyphs, width } = useUi();
  const size = 10;
  const start = Math.min(
    Math.max(0, props.selected - size + 1),
    Math.max(0, props.items.length - size)
  );
  const visible = props.items.slice(start, start + size);
  const labelWidth = Math.min(
    Math.max(12, ...visible.map(i => i.label.length + (i.current ? 2 : 0))) + 2,
    Math.floor(width * 0.45)
  );
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={c(theme, theme.accent)}
      paddingX={1}
      marginTop={1}
      width={width}
    >
      <Box justifyContent="space-between">
        <Text bold color={c(theme, theme.accent)}>
          {props.title}
        </Text>
        <Text color={c(theme, theme.muted)}>
          {props.items.length ? `${props.selected + 1}/${props.items.length}` : 'no matches'}
        </Text>
      </Box>
      <Box>
        <Text color={c(theme, theme.muted)}>Filter: </Text>
        <EditorText editor={props.filter} placeholder="type to filter" />
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {visible.map((item, i) => {
          const selected = start + i === props.selected;
          const label = `${item.label}${item.current ? ` ${glyphs.ok}` : ''}`;
          const extra = [item.description, item.badges?.length ? `[${item.badges.join(', ')}]` : '']
            .filter(Boolean)
            .join('  ');
          return (
            <Box key={item.value}>
              <Text color={c(theme, selected ? theme.accent : theme.text)} bold={selected}>
                {selected ? glyphs.prompt : ' '} {truncateEnd(label, labelWidth).padEnd(labelWidth)}
              </Text>
              <Text color={c(theme, theme.muted)} wrap="truncate-end">
                {truncateEnd(extra, Math.max(0, width - labelWidth - 8))}
              </Text>
            </Box>
          );
        })}
      </Box>
      <Text color={c(theme, theme.muted)}>
        ↑↓ move {glyphs.bullet} Enter select {glyphs.bullet} Esc cancel
      </Text>
    </Box>
  );
}

// ── log screen ──────────────────────────────────────────────────────────

export interface LogLine {
  timestamp: Date;
  level: string;
  source?: string;
  message: string;
}

export function LogScreen(props: {
  logs: LogLine[];
  filter: string;
  scroll: number;
  rows: number;
  file?: string | null;
}) {
  const { theme, glyphs, width } = useUi();
  const filtered =
    props.filter === 'all' ? props.logs : props.logs.filter(l => l.level === props.filter);
  const height = Math.max(5, props.rows - 8);
  const end = Math.max(0, filtered.length - props.scroll);
  const visible = filtered.slice(Math.max(0, end - height), end);
  const levelColor = (level: string) =>
    level === 'error'
      ? theme.danger
      : level === 'warn'
        ? theme.warning
        : level === 'debug'
          ? theme.muted
          : theme.info;
  const filters = ['all', 'info', 'warn', 'error'];
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={c(theme, theme.border)}
      paddingX={1}
      marginTop={1}
      width={width}
    >
      <Box justifyContent="space-between">
        <Text bold>Logs</Text>
        <Text>
          {filters.map((f, i) => (
            <Text
              key={f}
              color={c(theme, f === props.filter ? theme.accent : theme.muted)}
              bold={f === props.filter}
            >
              {i > 0 ? '  ' : ''}
              {i + 1} {f}
            </Text>
          ))}
        </Text>
      </Box>
      {visible.length === 0 ? (
        <Text color={c(theme, theme.muted)}>No entries.</Text>
      ) : (
        visible.map((l, i) => (
          <Text key={i} wrap="truncate-end">
            <Text color={c(theme, theme.muted)}>{l.timestamp.toISOString().slice(11, 19)} </Text>
            <Text color={c(theme, levelColor(l.level))}>{l.level.toUpperCase().padEnd(5)} </Text>
            {l.source ? <Text color={c(theme, theme.muted)}>[{l.source}] </Text> : null}
            {truncateEnd(l.message, width - 30)}
          </Text>
        ))
      )}
      <Text color={c(theme, theme.muted)}>
        {filtered.length} entries{props.scroll ? ` (scrolled ${props.scroll})` : ''} {glyphs.bullet}{' '}
        ↑↓ PgUp/PgDn scroll {glyphs.bullet} 1-4 filter {glyphs.bullet} c clear {glyphs.bullet} q/Esc
        close
        {props.file ? ` ${glyphs.bullet} ${truncateMiddle(props.file, 40)}` : ''}
      </Text>
    </Box>
  );
}
