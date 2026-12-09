/**
 * Typed errors. Each carries a stable code, a user-facing message, a hint on what to do,
 * and whether retrying could help. The UI renders `message` + `hint`; logs record `code`
 * and `cause`.
 */

export type ErrorCode =
  | 'PROVIDER_UNAVAILABLE'
  | 'MODEL_NOT_FOUND'
  | 'CONTEXT_OVERFLOW'
  | 'PROVIDER_ERROR'
  | 'TOOL_VALIDATION'
  | 'TOOL_EXECUTION'
  | 'PERMISSION_DENIED'
  | 'USER_ABORT'
  | 'LOOP_DETECTED'
  | 'MAX_TURNS'
  | 'MCP_ERROR'
  | 'CONFIG_ERROR';

export interface ShellAIErrorOptions {
  hint?: string;
  retryable?: boolean;
  cause?: unknown;
}

export class ShellAIError extends Error {
  readonly code: ErrorCode;
  readonly hint?: string;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, options: ShellAIErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ShellAIError';
    this.code = code;
    this.hint = options.hint;
    this.retryable = options.retryable ?? false;
  }

  /** Message plus hint, for plain-text output. */
  toDisplayString(): string {
    return this.hint ? `${this.message}\n${this.hint}` : this.message;
  }
}

export class ProviderUnavailableError extends ShellAIError {
  constructor(url: string, cause?: unknown) {
    super('PROVIDER_UNAVAILABLE', `Cannot reach the model server at ${url}`, {
      hint: 'Check that Ollama is running (`ollama serve`) or pass --url / SHELL_AI_OLLAMA_URL.',
      retryable: true,
      cause,
    });
  }
}

export class ModelNotFoundError extends ShellAIError {
  constructor(model: string, cause?: unknown) {
    super('MODEL_NOT_FOUND', `Model "${model}" is not available on the server`, {
      hint: `Pull it with \`ollama pull ${model}\` or pick another model with /model.`,
      cause,
    });
  }
}

export class ContextOverflowError extends ShellAIError {
  constructor(cause?: unknown) {
    super('CONTEXT_OVERFLOW', 'The conversation no longer fits in the model context window', {
      hint: 'Use /compact or /clear, or raise contextWindow in ~/.shell-ai/config.json.',
      cause,
    });
  }
}

/** Whether a server error message says the prompt did not fit the model's context. */
export function isContextOverflowMessage(message: string): boolean {
  return /context (length|window)|maximum context|too many tokens|prompt is too long|exceeds? (the )?(model'?s? )?(context|n_ctx)|n_ctx/i.test(
    message
  );
}

export class UserAbortError extends ShellAIError {
  constructor() {
    super('USER_ABORT', 'Cancelled by user');
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof ShellAIError) return error.code === 'USER_ABORT';
  if (!(error instanceof Error)) return false;
  return error.name === 'AbortError' || error.message === 'Abort' || /aborted/i.test(error.message);
}

/** Wrap any thrown value as a ShellAIError, keeping typed errors as they are. */
export function toShellAIError(
  error: unknown,
  fallbackCode: ErrorCode = 'PROVIDER_ERROR'
): ShellAIError {
  if (error instanceof ShellAIError) return error;
  if (isAbortError(error)) return new UserAbortError();
  const message = error instanceof Error ? error.message : String(error);
  return new ShellAIError(fallbackCode, message, { cause: error });
}
