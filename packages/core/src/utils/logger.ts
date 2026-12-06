// Logger service for Shell AI.
// Keeps an in-memory ring buffer for the UI log viewer and, once enabled, appends
// structured JSON lines to ~/.shell-ai/logs/<date>.jsonl. Secrets are redacted before
// anything is stored. Core code must log through here, never through console.*.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface LogEntry {
  level: LogLevel;
  message: string;
  timestamp: Date;
  source?: string;
  details?: any;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const RETENTION_DAYS = 7;
const SECRET_KEY = /(token|secret|password|passwd|api[-_]?key|authorization|cookie|credential)/i;
const SECRET_VALUE: RegExp[] = [
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, // OpenAI-style keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, // JWTs
];

export function redactString(text: string): string {
  return SECRET_VALUE.reduce((acc, pattern) => acc.replace(pattern, '[REDACTED]'), text);
}

/** Deep-copy a value with secret-looking fields and strings redacted. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[…]';
  if (typeof value === 'string') return redactString(value);
  if (value instanceof Error) {
    const err = value as Error & { code?: unknown; cause?: unknown };
    return {
      name: err.name,
      message: redactString(err.message),
      code: err.code,
      stack: err.stack ? redactString(err.stack.split('\n').slice(0, 8).join('\n')) : undefined,
      cause: err.cause !== undefined ? redact(err.cause, depth + 1) : undefined,
    };
  }
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redact(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      // Numbers and booleans are never secrets (e.g. promptTokens, maxTokens).
      const secret = SECRET_KEY.test(key) && v && typeof v !== 'number' && typeof v !== 'boolean';
      out[key] = secret ? '[REDACTED]' : redact(v, depth + 1);
    }
    return out;
  }
  return value;
}

function parseLevel(value: string | undefined): LogLevel | undefined {
  const v = value?.toLowerCase();
  return v && v in LEVEL_ORDER ? (v as LogLevel) : undefined;
}

export class Logger {
  private static instance: Logger;
  private logs: LogEntry[] = [];
  private maxLogs = 1000;
  private listeners: ((logs: LogEntry[]) => void)[] = [];
  private level: LogLevel = parseLevel(process.env.SHELL_AI_LOG_LEVEL) ?? 'info';
  private context: Record<string, unknown> = {};
  private stream: fs.WriteStream | null = null;
  private filePath: string | null = null;

  private constructor() {}

  static getInstance(): Logger {
    if (!Logger.instance) {
      Logger.instance = new Logger();
    }
    return Logger.instance;
  }

  /**
   * Start writing logs to `<dir>/<YYYY-MM-DD>.jsonl` and remove files older than the
   * retention period. Safe to call more than once.
   */
  enableFileLogging(dir = path.join(os.homedir(), '.shell-ai', 'logs')): string | null {
    if (this.stream) return this.filePath;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.pruneOldLogs(dir);
      this.filePath = path.join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
      this.stream = fs.createWriteStream(this.filePath, { flags: 'a' });
      this.stream.on('error', () => {
        this.stream = null;
      });
      return this.filePath;
    } catch {
      return null;
    }
  }

  private pruneOldLogs(dir: string): void {
    const cutoff = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      try {
        if (fs.statSync(file).mtimeMs < cutoff) fs.unlinkSync(file);
      } catch {
        // ignore files we cannot inspect or remove
      }
    }
  }

  getLogFilePath(): string | null {
    return this.filePath;
  }

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  getLevel(): LogLevel {
    return this.level;
  }

  /** Fields added to every entry written to the log file (e.g. sessionId). */
  setContext(fields: Record<string, unknown>): void {
    this.context = { ...this.context, ...fields };
  }

  addListener(listener: (logs: LogEntry[]) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index > -1) {
        this.listeners.splice(index, 1);
      }
    };
  }

  private notify(): void {
    this.listeners.forEach(listener => listener([...this.logs]));
  }

  private addLog(level: LogLevel, message: string, source?: string, details?: any): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;

    const safeMessage = redactString(message);
    const safeDetails = details === undefined ? undefined : redact(details);
    const entry: LogEntry = {
      level,
      message: safeMessage,
      timestamp: new Date(),
      source,
      details: safeDetails,
    };

    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs = this.logs.slice(-this.maxLogs);
    }

    if (this.stream) {
      const line = JSON.stringify({
        ts: entry.timestamp.toISOString(),
        level,
        component: source,
        msg: safeMessage,
        ...this.context,
        data: safeDetails,
      });
      this.stream.write(`${line}\n`);
    }

    this.notify();
  }

  info(message: string, source?: string, details?: any): void {
    this.addLog('info', message, source, details);
  }

  warn(message: string, source?: string, details?: any): void {
    this.addLog('warn', message, source, details);
  }

  error(message: string, source?: string, details?: any): void {
    this.addLog('error', message, source, details);
  }

  debug(message: string, source?: string, details?: any): void {
    this.addLog('debug', message, source, details);
  }

  getLogs(): LogEntry[] {
    return [...this.logs];
  }

  clear(): void {
    this.logs = [];
    this.notify();
  }

  getLogsByLevel(level: LogEntry['level']): LogEntry[] {
    return this.logs.filter(log => log.level === level);
  }

  getErrorCount(): number {
    return this.logs.filter(log => log.level === 'error').length;
  }

  getWarningCount(): number {
    return this.logs.filter(log => log.level === 'warn').length;
  }

  hasRecentErrors(timeWindowMs = 60000): boolean {
    const now = new Date();
    return this.logs.some(
      log => log.level === 'error' && now.getTime() - log.timestamp.getTime() < timeWindowMs
    );
  }

  /** Flush and close the log file. */
  close(): Promise<void> {
    return new Promise(resolve => {
      if (!this.stream) return resolve();
      this.stream.end(() => resolve());
      this.stream = null;
    });
  }
}

// Export singleton instance
export const logger = Logger.getInstance();
