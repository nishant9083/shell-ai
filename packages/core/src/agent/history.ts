import { BaseMessage, HumanMessage } from '@langchain/core/messages';

/** Rough token estimate (≈4 chars per token) until real token counts are wired in. */
export function estimateTokens(message: BaseMessage): number {
  const content =
    typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
  const toolCalls =
    'tool_calls' in message && Array.isArray((message as { tool_calls?: unknown[] }).tool_calls)
      ? JSON.stringify((message as { tool_calls?: unknown[] }).tool_calls)
      : '';
  return Math.ceil((content.length + toolCalls.length) / 4) + 4;
}

/**
 * Drop the oldest whole turns until the history fits the token budget.
 *
 * Cuts only at user-message boundaries so an assistant tool call is never separated
 * from its tool results (which models reject or misread). The most recent turn is
 * always kept, even if it alone exceeds the budget.
 */
export function trimHistory(messages: BaseMessage[], maxTokens: number): BaseMessage[] {
  const turnStarts: number[] = [];
  messages.forEach((msg, i) => {
    if (msg instanceof HumanMessage) turnStarts.push(i);
  });
  if (turnStarts.length === 0) return messages;

  let total = messages.reduce((sum, msg) => sum + estimateTokens(msg), 0);
  let start = 0;
  for (let t = 0; t < turnStarts.length - 1 && total > maxTokens; t++) {
    const next = turnStarts[t + 1];
    for (let i = start; i < next; i++) total -= estimateTokens(messages[i]);
    start = next;
  }
  return start === 0 ? messages : messages.slice(start);
}
