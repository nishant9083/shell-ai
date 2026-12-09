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
  /** Terminal height; the live region must stay shorter than this. */
  rows: number;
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

export function makeUi(partial: Omit<Ui, 'bp' | 'rows'> & { rows?: number }): Ui {
  return { ...partial, rows: partial.rows ?? 24, bp: breakpointFor(partial.width) };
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

const MODE_DESCRIPTION: Record<string, string> = {
  manual: 'asks before edits and commands',
  auto: 'edits run; routine commands are approved by a reviewer',
  plan: 'read-only; proposes a plan first',
  bypass: 'nothing asks (use with care)',
};

/** Path for display: ~ for the home folder. */
function homePath(p: string): string {
  const home = process.env.USERPROFILE || process.env.HOME;
  return home && p.toLowerCase().startsWith(home.toLowerCase()) ? `~${p.slice(home.length)}` : p;
}

/**
 * Welcome card: who is running (model), where (project and branch) and how carefully
 * (permission mode). Narrow terminals get the same facts without the frame.
 */
export function Banner({ model, mode, branch }: { model: string; mode: string; branch?: string }) {
  const { theme, glyphs, bp, cwd, version, width } = useUi();
  const unicode = glyphs.prompt === '›';
  const cardWidth = Math.min(width, 78);
  const inner = cardWidth - 4;
  const labelWidth = 9;
  const valueWidth = Math.max(10, inner - labelWidth);
  const where = homePath(cwd);
  const branchText = branch ? ` ${glyphs.bullet} ${branch}` : '';
  const project = truncateMiddle(where, Math.max(10, valueWidth - branchText.length)) + branchText;
  const modeColor =
    mode === 'plan'
      ? theme.info
      : mode === 'bypass'
        ? theme.danger
        : mode === 'manual'
          ? theme.text
          : theme.accent;
  const rows: { label: string; value: React.ReactNode }[] = [
    { label: 'Model', value: <Text bold>{truncateEnd(model || '(none)', valueWidth)}</Text> },
    { label: 'Project', value: <Text>{project}</Text> },
    {
      label: 'Mode',
      value: (
        <Text>
          <Text color={c(theme, modeColor)} bold>
            {mode}
          </Text>
          <Text color={c(theme, theme.muted)}>
            {' '}
            {glyphs.bullet}{' '}
            {truncateEnd(MODE_DESCRIPTION[mode] ?? '', valueWidth - mode.length - 3)}
          </Text>
        </Text>
      ),
    },
  ];
  const facts = rows.map(r => (
    <Box key={r.label}>
      <Box width={labelWidth} flexShrink={0}>
        <Text color={c(theme, theme.muted)}>{r.label}</Text>
      </Box>
      {r.value}
    </Box>
  ));
  const hints = `/help commands ${glyphs.bullet} @ attach ${glyphs.bullet} ! shell ${glyphs.bullet} shift+tab mode`;

  if (bp === 'xs') {
    return (
      <Box flexDirection="column">
        <Text>
          <Text color={c(theme, theme.accent)} bold>
            {glyphs.assistant} Shell AI
          </Text>
          <Text color={c(theme, theme.muted)}> v{version}</Text>
        </Text>
        {facts}
      </Box>
    );
  }

  const title = (
    <Box flexDirection="column" justifyContent="center">
      <Text>
        <Text color={c(theme, theme.accent)} bold>
          Shell AI
        </Text>
        <Text color={c(theme, theme.muted)}> v{version}</Text>
      </Text>
      <Text color={c(theme, theme.muted)}>Local coding agent</Text>
    </Box>
  );
  return (
    <Box
      flexDirection="column"
      width={cardWidth}
      borderStyle={unicode ? 'round' : 'classic'}
      borderColor={c(theme, theme.border)}
      paddingX={1}
    >
      {unicode && bp !== 'sm' ? (
        <Box>
          <Box flexDirection="column" marginRight={3}>
            {LOGO.map((line, i) => (
              <Text key={i} color={c(theme, theme.accent)} bold>
                {line.trimStart()}
              </Text>
            ))}
          </Box>
          {title}
        </Box>
      ) : (
        <Text>
          <Text color={c(theme, theme.accent)} bold>
            {glyphs.assistant} Shell AI
          </Text>
          <Text color={c(theme, theme.muted)}> v{version}</Text>
        </Text>
      )}
      <Box flexDirection="column" marginTop={1}>
        {facts}
      </Box>
      <Box marginTop={1}>
        <Text color={c(theme, theme.muted)} wrap="truncate-end">
          {hints}
        </Text>
      </Box>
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
          // The marker carries the color; the text stays in the terminal's own color.
          <Text key={i} bold={i === 0 && shown.length === 1}>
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
  if (tool.autoApproved) parts.push('auto-approved');
  if (tool.name === 'read_file' && display?.lines) parts.push(`${display.lines} lines`);
  if (tool.name === 'read_file' && display?.image)
    parts.push(`image, ${Math.max(1, Math.round((display.bytes ?? 0) / 1024))} KB`);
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

export function ToolCard({
  tool,
  verbose,
  liveLines,
}: {
  tool: ToolView;
  verbose: boolean;
  /** For a running tool in the live region: exactly how many output lines to show. */
  liveLines?: number;
}) {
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
  const targetWidth = Math.max(10, width - verb.length - meta.length - 10);
  const display = tool.display as
    | { before?: string | null; after?: string; path?: string }
    | undefined;

  let body: React.ReactNode = null;
  if (tool.status === 'running') {
    // Live output always uses the compact gutter: its height must be predictable.
    const lines = liveLines === 0 ? [] : tailLines(tool.output, liveLines ?? (verbose ? 15 : 5));
    if (lines.length) body = <OutputBlock lines={lines} verbose={false} />;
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
        {/* Drawn as a call, Verb(target), in the tool colour, so it never reads as prose. */}
        <Text bold color={c(theme, theme.tool)}>
          {verb}
        </Text>
        {target ? (
          <Text wrap="truncate-end">
            <Text color={c(theme, theme.muted)}>(</Text>
            <Text color={c(theme, theme.text)}>
              {tool.name === 'shell' || tool.name === 'web_fetch'
                ? truncateEnd(target, targetWidth)
                : truncateMiddle(target, targetWidth)}
            </Text>
            <Text color={c(theme, theme.muted)}>)</Text>
          </Text>
        ) : null}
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
  if (tone === 'tip') {
    // Quiet one-liner directly under the welcome card.
    return (
      <Box paddingLeft={1}>
        <Text color={c(theme, theme.accent)}>{glyphs.prompt} </Text>
        <Text color={c(theme, theme.muted)}>{text}</Text>
      </Box>
    );
  }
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

/** Quiet line after a turn: how long it took, how many tool calls, output tokens. */
export function TurnSummary({ ms, tools, tokens }: { ms: number; tools: number; tokens: number }) {
  const { theme, glyphs } = useUi();
  // Whole seconds read better for a turn than tenths ("42s", not "42.0s").
  const parts = [ms >= 10_000 && ms < 60_000 ? `${Math.round(ms / 1000)}s` : formatDuration(ms)];
  if (tools > 0) parts.push(`${tools} tool call${tools === 1 ? '' : 's'}`);
  if (tokens > 0) parts.push(`${formatTokens(tokens)} tokens`);
  return (
    <Box paddingLeft={2}>
      <Text color={c(theme, theme.muted)}>
        {glyphs.ok} {parts.join(` ${glyphs.bullet} `)}
      </Text>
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
  mode = 'auto',
  branch,
  verbose,
  showThinking,
}: {
  item: TranscriptItem;
  model: string;
  mode?: string;
  branch?: string;
  verbose: boolean;
  showThinking: boolean;
}) {
  switch (item.kind) {
    case 'banner':
      return <Banner model={model} mode={mode} branch={branch} />;
    case 'turn-summary':
      return <TurnSummary ms={item.ms} tools={item.tools} tokens={item.tokens} />;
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
  const { theme, glyphs, width, rows } = useUi();
  if (items.length === 0) return null;
  const done = items.filter(i => i.status === 'completed').length;
  // Long plans show a window around the current step.
  const max = Math.max(3, Math.min(8, Math.floor(rows / 5)));
  const current = Math.max(
    0,
    items.findIndex(i => i.status !== 'completed')
  );
  const start = Math.max(0, Math.min(current - 1, items.length - max));
  const shown = items.slice(start, start + max);
  const hidden = items.length - shown.length;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={c(theme, theme.muted)}>
        Plan {done}/{items.length}
        {hidden > 0 ? ` (${hidden} more not shown)` : ''}
      </Text>
      {shown.map((item, i) => {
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

export interface LivePlan {
  /** Output lines for each running tool shown (tools beyond the list are summarized). */
  toolLines: number[];
  /** Show "+N more running" for tools that did not fit. */
  moreLine: boolean;
  textLines: number;
  thinkingLines: number;
  spinner: boolean;
  spinnerMargin: boolean;
}

/**
 * Split the live region's line budget. The live region is redrawn on every frame; if it
 * ever reaches the terminal height, Ink clears the screen and reprints the whole
 * transcript each frame, which makes the terminal shake and scrollback jump. So every
 * part gets an exact line count and the total never exceeds `maxHeight`.
 *
 * Costs: a tool card is 2 lines (margin + header) plus its output; the text and thinking
 * blocks are 1 margin line plus their lines; the spinner is 1 line plus a margin.
 */
export function planLiveRegion(input: {
  maxHeight: number;
  rows: number;
  /** Wanted output lines per running tool. */
  tools: number[];
  textLines: number;
  thinkingLines: number;
}): LivePlan {
  let budget = Math.floor(input.maxHeight);
  const plan: LivePlan = {
    toolLines: [],
    moreLine: false,
    textLines: 0,
    thinkingLines: 0,
    spinner: false,
    spinnerMargin: false,
  };
  if (budget < 1) return plan;
  plan.spinner = true;
  budget -= 1;
  if (budget >= 1) {
    plan.spinnerMargin = true;
    budget -= 1;
  }

  // Tool headers first (each 2 lines); a summary line covers any that do not fit.
  const wantText = input.textLines > 0 || input.thinkingLines > 0;
  let headers = Math.min(input.tools.length, Math.floor(budget / 2));
  if (headers < input.tools.length) {
    // Leave one line for "+N more running".
    if (budget - headers * 2 < 1) headers = Math.max(0, headers - 1);
    if (budget - headers * 2 >= 1) {
      plan.moreLine = true;
      budget -= 1;
    }
  }
  budget -= headers * 2;

  // Text keeps up to 40% of the screen; tool output shares what is left with it.
  const textCap = Math.max(1, Math.floor(input.rows * 0.4));
  const textWant = input.textLines > 0 ? Math.min(input.textLines, textCap) : 0;
  const thinkWant = input.textLines > 0 ? 0 : input.thinkingLines;
  // Text is guaranteed about half of what is left; tools get the rest first, then
  // text takes anything they did not need.
  const reserve =
    wantText && budget >= 2
      ? Math.min(
          budget,
          1 + Math.min(Math.max(textWant, thinkWant), Math.max(3, Math.floor(budget / 2)))
        )
      : 0;
  let forTools = Math.max(0, budget - reserve);
  for (let i = 0; i < headers; i++) {
    const share = Math.floor(forTools / (headers - i));
    const n = Math.min(input.tools[i], share);
    plan.toolLines.push(n);
    forTools -= n;
    budget -= n;
  }

  if (budget >= 2 && textWant > 0) {
    plan.textLines = Math.min(textWant, budget - 1);
    budget -= plan.textLines + 1;
  } else if (budget >= 2 && thinkWant > 0) {
    plan.thinkingLines = Math.min(thinkWant, budget - 1);
    budget -= plan.thinkingLines + 1;
  }
  return plan;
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
  /** Lines this region may use; see planLiveRegion. */
  maxHeight?: number;
}) {
  const { theme, glyphs, width } = useUi();
  if (!props.busy) return null;
  const text = visibleStreamText(props.streaming);
  const rendered = text ? renderMarkdown(text, width - 3).split('\n') : [];
  const plan = planLiveRegion({
    maxHeight: props.maxHeight ?? props.rows - 8,
    rows: props.rows,
    tools: props.running.map(t => tailLines(t.output, props.verbose ? 15 : 5).length),
    textLines: rendered.length,
    thinkingLines: text ? 0 : tailLines(props.thinking, props.showThinking ? 6 : 1).length,
  });
  if (!plan.spinner) return null;
  const visible = plan.textLines > 0 ? rendered.slice(-plan.textLines) : [];
  const lastThought = plan.thinkingLines > 0 ? tailLines(props.thinking, plan.thinkingLines) : [];
  const shownTools = props.running.slice(0, plan.toolLines.length);
  const hiddenTools = props.running.length - shownTools.length;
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
      {shownTools.map((tool, i) => (
        <ToolCard key={tool.id} tool={tool} verbose={props.verbose} liveLines={plan.toolLines[i]} />
      ))}
      {hiddenTools > 0 && plan.moreLine && (
        <Text color={c(theme, theme.muted)}>
          {'  '}+{hiddenTools} more running
        </Text>
      )}
      {visible.length > 0 && (
        <Box marginTop={1}>
          <Text color={c(theme, theme.accent)}>{glyphs.assistant} </Text>
          <Box flexDirection="column" flexShrink={1}>
            {visible.map((line, i) => (
              // One Text per line, truncated: a wrapped line would break the height budget.
              <Text key={i} wrap="truncate-end">
                {line || ' '}
                {i === visible.length - 1 && (
                  <Text color={c(theme, theme.accent)}>{glyphs.cursorBar}</Text>
                )}
              </Text>
            ))}
          </Box>
        </Box>
      )}
      {lastThought.length > 0 && (
        <Box marginTop={1} paddingLeft={2} flexDirection="column">
          {lastThought.map((l, i) => (
            <Text key={i} color={c(theme, theme.muted)} italic wrap="truncate-end">
              {truncateEnd(l, width - 6) || ' '}
            </Text>
          ))}
        </Box>
      )}
      <Box marginTop={plan.spinnerMargin ? 1 : 0}>
        <Text wrap="truncate-end">
          <Spinner color={c(theme, theme.accent)} />
          <Text color={c(theme, theme.accent)}> {label}</Text>
          <Text color={c(theme, theme.muted)}>
            {' '}
            ({props.turnStartedAt ? <Elapsed since={props.turnStartedAt} /> : null} {glyphs.bullet}{' '}
            Esc to interrupt)
          </Text>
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
  const { theme, glyphs, width, cwd, rows } = useUi();
  const { approval } = props;
  const { verb, target } = summarizeTool(approval.toolName, approval.input, cwd);
  const diff = approval.diff ? diffLines(approval.diff.before, approval.diff.after) : undefined;
  const command = approval.toolName === 'shell' ? String(approval.input.command ?? '') : undefined;
  const why =
    typeof approval.input.description === 'string' ? approval.input.description : undefined;

  return (
    <Box
      flexDirection="column"
      borderStyle={glyphs.gutter === '│' ? 'round' : 'classic'}
      borderColor={c(theme, theme.warning)}
      paddingX={1}
      marginTop={1}
      width={width}
    >
      <Text bold color={c(theme, theme.warning)}>
        {approval.agent ? `${approval.agent}: ` : ''}
        {verb === 'Run' || verb === 'Start'
          ? 'Run this command?'
          : `${verb} ${approval.toolName === 'web_fetch' ? '' : 'this file'}?`.replace('  ', ' ')}
      </Text>
      {approval.note && <Text color={c(theme, theme.muted)}>{approval.note}</Text>}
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
          <DiffView diff={diff} maxLines={Math.max(3, Math.min(16, rows - 18))} />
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
  const { theme, glyphs, width, bp, rows } = useUi();
  const logical = editor.value.split('\n');
  const lineCount = logical.length;
  // Very long pastes are summarized so the prompt never pushes everything off screen.
  // Count wrapped lines: one long pasted line can fill the terminal by itself.
  const inner = Math.max(10, width - 6);
  const screenLines = logical.reduce((n, l) => n + Math.max(1, Math.ceil(l.length / inner)), 0);
  const collapsed = screenLines > Math.max(3, Math.min(14, Math.floor(rows / 3)));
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
      borderStyle={glyphs.gutter === '│' ? 'round' : 'classic'}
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
            <Text color={c(theme, theme.muted)}>
              [{lineCount > 1 ? `${lineCount} lines` : `${editor.value.length} chars`}]{' '}
            </Text>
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
  manual: 'manual',
  auto: 'auto mode',
  plan: 'plan mode',
  bypass: 'bypass permissions',
};

/** A small bar showing how full the context window is: ━━━━──── */
export function contextGauge(pct: number, cells = 8): { filled: string; empty: string } {
  const n = Math.max(0, Math.min(cells, Math.round((pct / 100) * cells)));
  return { filled: '━'.repeat(n), empty: '─'.repeat(cells - n) };
}

export function StatusLine(props: {
  model: string;
  mode: string;
  usage?: { contextUsed: number; contextWindow: number; tokensPerSecond?: number };
  /** Shown as "16k ctx" until the first reply reports usage. */
  contextWindow?: number;
  branch?: string;
  hint?: string;
  queued: number;
  /** The background subagent at work, e.g. "general-1: edit_file src/a.ts". */
  agent?: string;
}) {
  const { theme, glyphs, bp, width } = useUi();
  const unicode = glyphs.gutter === '│';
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
          : theme.accent;

  // Right: model · context · speed · branch, dropping detail as the terminal narrows.
  type Part = { key: string; node: React.ReactNode; length: number };
  const right: Part[] = [{ key: 'model', node: props.model, length: props.model.length }];
  if (pct !== undefined) {
    const gauge = contextGauge(pct);
    const label = `${pct}%`;
    right.push({
      key: 'ctx',
      length: (bp === 'xs' ? 0 : 9) + label.length + 4,
      node: (
        <>
          <Text>ctx </Text>
          {bp !== 'xs' && unicode && (
            <>
              <Text color={c(theme, ctxColor)}>{gauge.filled}</Text>
              <Text color={c(theme, theme.border)}>{gauge.empty}</Text>
              <Text> </Text>
            </>
          )}
          <Text color={c(theme, pct >= 70 ? ctxColor : theme.muted)}>{label}</Text>
        </>
      ),
    });
  } else if (props.contextWindow) {
    const text = `${formatTokens(props.contextWindow)} ctx`;
    right.push({ key: 'ctx', node: text, length: text.length });
  }
  if ((bp === 'md' || bp === 'lg') && props.usage?.tokensPerSecond) {
    const text = `${props.usage.tokensPerSecond.toFixed(0)} tok/s`;
    right.push({ key: 'speed', node: text, length: text.length });
  }
  if (bp !== 'xs' && props.branch) {
    right.push({ key: 'branch', node: props.branch, length: props.branch.length });
  }

  // Left: a transient hint, or the permission mode (always visible) and what to press.
  const modeColor =
    props.mode === 'plan'
      ? theme.info
      : props.mode === 'bypass'
        ? theme.danger
        : props.mode === 'auto'
          ? theme.accent
          : theme.muted;
  const separator = ` ${glyphs.bullet} `;
  const rightLength =
    right.reduce((n, r) => n + r.length, 0) + separator.length * (right.length - 1);
  const leftMax = Math.max(0, width - rightLength - 4);
  let left: React.ReactNode;
  if (props.hint) {
    left = <Text color={c(theme, theme.warning)}>{truncateEnd(props.hint, leftMax)}</Text>;
  } else {
    const mode = MODE_LABEL[props.mode] ?? props.mode;
    const extra = props.queued
      ? `${props.queued} queued`
      : props.agent
        ? props.agent
        : bp === 'xs'
          ? '/help'
          : `shift+tab to change${separator}/help`;
    const extraMax = Math.max(0, leftMax - mode.length - separator.length);
    left = (
      <Text>
        <Text color={c(theme, modeColor)} bold={props.mode !== 'manual'}>
          {truncateEnd(mode, leftMax)}
        </Text>
        {extraMax > 4 && (
          <Text color={c(theme, props.queued || props.agent ? theme.accent : theme.muted)}>
            {separator}
            {truncateEnd(extra, extraMax)}
          </Text>
        )}
      </Text>
    );
  }

  return (
    <Box justifyContent="space-between" width={width} paddingX={1}>
      {left}
      <Text color={c(theme, theme.muted)}>
        {right.map((r, i) => (
          <React.Fragment key={r.key}>
            {i > 0 ? separator : ''}
            {r.node}
          </React.Fragment>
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
      borderStyle={glyphs.gutter === '│' ? 'round' : 'classic'}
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
      borderStyle={glyphs.gutter === '│' ? 'round' : 'classic'}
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
