import { Provider } from '../provider/types.js';
import { AgentTool } from '../tools/tool.js';
import { logger } from '../utils/logger.js';

/**
 * Auto mode's reviewer: a model reads a tool call that would otherwise need the user's
 * approval and decides whether it is routine (run it) or risky (ask the user). It never
 * denies on its own, and any failure (error, timeout, unclear answer) means "ask".
 */

export interface ReviewRequest {
  tool: AgentTool;
  input: Record<string, unknown>;
  /** One-line description of the call, as shown in the approval dialog. */
  description: string;
  /** What the user asked for in this turn (for a subagent, the task it was given). */
  task: string;
  cwd: string;
}

export interface ReviewVerdict {
  allow: boolean;
  reason: string;
}

export type ToolCallReviewer = (
  request: ReviewRequest,
  signal?: AbortSignal
) => Promise<ReviewVerdict>;

export interface AutoReviewerOptions {
  provider: Provider;
  /** Model that reviews (e.g. the fast model); read on every review. */
  model: () => string;
  timeoutMs?: number;
}

const REVIEW_PROMPT = `You review tool calls for a coding agent working in a user's project. The call below needs approval. Decide whether to run it without asking the user.

Answer "allow" for routine development work that fits the user's request, such as:
- running tests, builds, linters, formatters, type checkers or the project's own scripts
- read-only commands and inspection (ls, cat, git status, git diff, git log, which, --version)
- installing dependencies the project declares, or that the user's request needs
- creating or editing files inside the project
- local git operations that are easy to undo (git add, git commit, git switch, git stash)
- fetching documentation or package information from the web

Answer "ask" when the call could do harm or goes beyond the request, such as:
- deleting or overwriting files outside the project, or many files at once
- git push, force operations, rewriting history, or publishing packages or releases
- changing system settings, global installs, services, the registry, or files in the home folder
- reading or sending secrets, credentials, SSH keys or tokens, or uploading data to the network
- downloading and running scripts (curl | sh), or running code from an unknown source
- stopping processes or programs the agent did not start
- anything the user's request does not call for, or anything you are unsure about

Reply with one line of JSON and nothing else: {"decision": "allow" or "ask", "reason": "<a few words>"}`;

const MAX_CACHED = 200;
const MAX_INPUT_CHARS = 4000;

/** Pull the verdict out of a model reply; undefined when there is none. */
export function parseVerdict(text: string): ReviewVerdict | undefined {
  const match = text.match(/\{[\s\S]*?\}/);
  if (!match) return undefined;
  try {
    const data = JSON.parse(match[0]) as { decision?: unknown; reason?: unknown };
    const decision = String(data.decision ?? '').toLowerCase();
    if (decision !== 'allow' && decision !== 'ask') return undefined;
    return {
      allow: decision === 'allow',
      reason: typeof data.reason === 'string' && data.reason.trim() ? data.reason.trim() : decision,
    };
  } catch {
    return undefined;
  }
}

export function createAutoReviewer(options: AutoReviewerOptions): ToolCallReviewer {
  // Calls already judged routine in this session are not reviewed again.
  const allowed = new Set<string>();
  const timeoutMs = options.timeoutMs ?? 30_000;

  return async (request, signal) => {
    const input = JSON.stringify(request.input).slice(0, MAX_INPUT_CHARS);
    const key = `${request.tool.name}\u0000${input}`;
    if (allowed.has(key)) return { allow: true, reason: 'reviewed earlier in this session' };

    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const user = [
      `User's request: ${request.task.trim().slice(0, MAX_INPUT_CHARS) || '(none)'}`,
      `Working directory: ${request.cwd}`,
      `Tool: ${request.tool.name} (${request.tool.kind})`,
      `Call: ${request.description}`,
      `Arguments: ${input}`,
    ].join('\n');
    let text = '';
    try {
      for await (const chunk of options.provider.chat({
        model: options.model(),
        messages: [
          { role: 'system', content: REVIEW_PROMPT },
          { role: 'user', content: user },
        ],
        options: { temperature: 0, maxTokens: 200 },
        think: false,
        signal: combined,
      })) {
        if (chunk.type === 'text') text += chunk.text;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn('Auto-review failed; asking the user', 'permissions', error);
      return { allow: false, reason: 'the reviewer did not answer' };
    }
    const verdict = parseVerdict(text);
    if (!verdict) {
      logger.warn('Auto-review gave no clear answer; asking the user', 'permissions', { text });
      return { allow: false, reason: 'the reviewer gave no clear answer' };
    }
    if (verdict.allow) {
      if (allowed.size >= MAX_CACHED) allowed.delete(allowed.values().next().value as string);
      allowed.add(key);
    }
    return verdict;
  };
}
