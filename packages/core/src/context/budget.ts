import { ProviderMessage, ToolSpec } from '../provider/types.js';

/**
 * Token accounting and history trimming. Estimates use ~4 characters per token and are
 * recalibrated from the real prompt token counts the server reports.
 */

/**
 * Rough prompt cost of one image. It depends on the model and the image size (local
 * vision models use roughly 250 to 1500 tokens), so this errs on the high side.
 */
export const IMAGE_TOKENS = 1000;

export class TokenEstimator {
  private charsPerToken = 4;

  estimateText(text: string): number {
    return Math.ceil(text.length / this.charsPerToken);
  }

  estimateMessage(message: ProviderMessage): number {
    let chars = message.content.length;
    if (message.role === 'assistant') {
      chars += message.toolCalls ? JSON.stringify(message.toolCalls).length : 0;
    }
    const images = 'images' in message ? (message.images?.length ?? 0) : 0;
    return Math.ceil(chars / this.charsPerToken) + 4 + images * IMAGE_TOKENS;
  }

  estimateMessages(messages: ProviderMessage[]): number {
    return messages.reduce((sum, m) => sum + this.estimateMessage(m), 0);
  }

  estimateTools(tools: ToolSpec[]): number {
    return this.estimateText(JSON.stringify(tools));
  }

  /** Learn the real ratio from a request whose prompt token count the server reported. */
  calibrate(estimatedChars: number, actualTokens: number): void {
    if (actualTokens < 200 || estimatedChars <= 0) return;
    const observed = estimatedChars / actualTokens;
    if (observed > 1.5 && observed < 8) {
      this.charsPerToken = this.charsPerToken * 0.7 + observed * 0.3;
    }
  }

  getCharsPerToken(): number {
    return this.charsPerToken;
  }
}

/**
 * Drop the oldest whole turns until the history fits the budget. Cuts only where a user
 * message starts, so a tool call is never separated from its result. The latest turn is
 * always kept.
 */
export function trimToBudget(
  messages: ProviderMessage[],
  maxTokens: number,
  estimator: TokenEstimator
): ProviderMessage[] {
  const turnStarts = messages.flatMap((m, i) => (m.role === 'user' ? [i] : []));
  if (turnStarts.length === 0) return messages;

  let total = estimator.estimateMessages(messages);
  let start = 0;
  for (let t = 0; t < turnStarts.length - 1 && total > maxTokens; t++) {
    const next = turnStarts[t + 1];
    for (let i = start; i < next; i++) total -= estimator.estimateMessage(messages[i]);
    start = next;
  }
  return start === 0 ? messages : messages.slice(start);
}
