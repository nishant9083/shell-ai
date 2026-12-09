import { ProviderMessage } from '../provider/types.js';

/**
 * Helpers for keeping long sessions inside the context window.
 *
 * Stage 1 (free): replace large tool outputs from older turns with a short note.
 * Stage 2 (one model call): summarize older turns into a state snapshot and keep the
 * most recent turns verbatim.
 */

const PRUNE_MIN_CHARS = 400;

function turnStarts(messages: ProviderMessage[]): number[] {
  return messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
}

/** Index where the last `keep` turns begin (0 if there are fewer turns). */
export function recentTurnsStart(messages: ProviderMessage[], keep: number): number {
  if (keep <= 0) return messages.length;
  const starts = turnStarts(messages);
  return starts.length > keep ? starts[starts.length - keep] : 0;
}

function prunedNote(message: Extract<ProviderMessage, { role: 'tool' }>): string {
  if (message.images?.length)
    return `[Earlier image from ${message.toolName} removed to save context. Run the tool again if you need to see it.]`;
  return `[Earlier output of ${message.toolName} removed to save context (${message.content.length} characters). Run the tool again if you need it.]`;
}

/**
 * Replace large tool outputs before index `before` with a short note.
 * Returns the new messages and how many were pruned.
 */
export function pruneToolOutputs(
  messages: ProviderMessage[],
  before: number
): { messages: ProviderMessage[]; pruned: number } {
  let pruned = 0;
  const result = messages.map((m, i) => {
    if (i >= before || m.role !== 'tool') return m;
    if (m.content.length < PRUNE_MIN_CHARS && !m.images?.length) return m;
    if (m.content.startsWith('[Earlier ')) return m;
    pruned++;
    return { role: m.role, toolCallId: m.toolCallId, toolName: m.toolName, content: prunedNote(m) };
  });
  return { messages: result, pruned };
}

/** Plain-text transcript of messages for the summarizer. */
export function renderTranscript(messages: ProviderMessage[], maxPerMessage = 1500): string {
  const clip = (s: string) =>
    s.length > maxPerMessage ? `${s.slice(0, maxPerMessage)} …[truncated]` : s;
  return messages
    .map(m => {
      switch (m.role) {
        case 'user':
          return `USER: ${clip(m.content)}`;
        case 'assistant': {
          const calls = m.toolCalls
            ?.map(c => `${c.name}(${clip(JSON.stringify(c.arguments))})`)
            .join(', ');
          return `ASSISTANT: ${clip(m.content)}${calls ? `\n  [called: ${calls}]` : ''}`;
        }
        case 'tool':
          return `TOOL RESULT (${m.toolName}): ${clip(m.content)}${m.images?.length ? ' [image]' : ''}`;
        default:
          return `SYSTEM: ${clip(m.content)}`;
      }
    })
    .join('\n\n');
}

/** Pull the <state_snapshot> out of the summarizer's reply (or use the whole reply). */
export function extractSnapshot(text: string): string {
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/<scratchpad>[\s\S]*?<\/scratchpad>/g, '');
  const match = cleaned.match(/<state_snapshot>[\s\S]*?<\/state_snapshot>/);
  return (match ? match[0] : cleaned).trim();
}

export const SUMMARY_TAG = 'conversation_summary';

/** Messages that stand in for the summarized part of the conversation. */
export function summaryMessages(snapshot: string): ProviderMessage[] {
  return [
    {
      role: 'user',
      content: `<${SUMMARY_TAG}>\nThe earlier part of this conversation was summarized to save context:\n\n${snapshot}\n</${SUMMARY_TAG}>`,
    },
    {
      role: 'assistant',
      content: 'Understood. I will continue from this summary.',
    },
  ];
}
