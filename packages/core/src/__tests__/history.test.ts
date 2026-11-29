import { describe, expect, it } from 'vitest';
import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';

import { trimHistory } from '../agent/history.js';

const big = (n: number) => 'x'.repeat(n * 4);

describe('trimHistory', () => {
  it('returns history unchanged when it fits', () => {
    const msgs = [new HumanMessage('hi'), new AIMessage('hello')];
    expect(trimHistory(msgs, 1000)).toEqual(msgs);
  });

  it('drops the oldest whole turns first', () => {
    const msgs = [
      new HumanMessage(big(500)),
      new AIMessage(big(500)),
      new HumanMessage('second'),
      new AIMessage('reply'),
    ];
    const trimmed = trimHistory(msgs, 100);
    expect(trimmed).toHaveLength(2);
    expect(trimmed[0].content).toBe('second');
  });

  it('never separates a tool call from its result', () => {
    const msgs = [
      new HumanMessage(big(300)),
      new AIMessage({
        content: '',
        tool_calls: [{ id: 'c1', name: 'file-read', args: { path: 'a' } }],
      }),
      new ToolMessage({ tool_call_id: 'c1', name: 'file-read', content: big(300) }),
      new HumanMessage('next'),
    ];
    const trimmed = trimHistory(msgs, 50);
    expect(trimmed[0]).toBeInstanceOf(HumanMessage);
    expect(trimmed.some(m => m instanceof ToolMessage)).toBe(false);
  });

  it('keeps the latest turn even when it exceeds the budget', () => {
    const msgs = [new HumanMessage('old'), new HumanMessage(big(1000))];
    const trimmed = trimHistory(msgs, 10);
    expect(trimmed).toHaveLength(1);
  });
});
