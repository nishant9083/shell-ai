import * as path from 'path';

import { minimatch } from 'minimatch';

import { AgentTool } from '../tools/tool.js';

/**
 * Permission policy. Decisions are made by the agent loop before a tool runs; the model
 * never sees or controls them.
 *
 * Order: built-in deny-list → deny rules → mode → allow rules → kind defaults.
 *
 * Modes:
 * - manual: ask before every edit, command and network call.
 * - auto (default): edits inside the project run without asking; any other call that would
 *   ask is first given to a reviewer model (see auto-review.ts), which lets routine calls
 *   through and leaves risky ones for the user.
 * - plan: read-only.
 * - bypass: nothing asks. The built-in deny-list and deny rules still apply.
 */

export type PermissionMode = 'manual' | 'auto' | 'plan' | 'bypass';

export const PERMISSION_MODES: PermissionMode[] = ['manual', 'auto', 'plan', 'bypass'];

export const DEFAULT_PERMISSION_MODE: PermissionMode = 'auto';

/** Names used before 2.0: `default` is now `manual`, `acceptEdits` became `auto`. */
const LEGACY_MODES: Record<string, PermissionMode> = { default: 'manual', acceptEdits: 'auto' };

/** A mode name, current or legacy, as a mode; undefined when it is not one. */
export function normalizePermissionMode(value: unknown): PermissionMode | undefined {
  if (typeof value !== 'string') return undefined;
  if ((PERMISSION_MODES as string[]).includes(value)) return value as PermissionMode;
  return LEGACY_MODES[value];
}

export type PermissionDecision =
  | { behavior: 'allow'; reason: string }
  | { behavior: 'deny'; reason: string }
  | {
      behavior: 'ask';
      reason: string;
      suggestedRule: string;
      /** Auto mode: a reviewer model may allow this call before the user is asked. */
      review?: boolean;
    };

export interface PermissionRule {
  /** Glob on the tool name, e.g. `shell-exec` or `mcp-github-*`. */
  tool: string;
  /** Optional glob on the tool's primary argument (command, path, …). */
  pattern?: string;
}

export interface PermissionConfig {
  /** Current or legacy mode name; defaults to auto. */
  mode?: PermissionMode | string;
  allow?: string[];
  deny?: string[];
  /** Directories the agent may write to without asking (e.g. its temp folder). */
  trustedDirs?: string[];
  /** The project folder: in auto mode, writes inside it run without asking. */
  projectDir?: string;
}

/** Commands that are refused outright, in any mode. */
// Command position: start of input or after a separator, optionally behind sudo.
const CMD = String.raw`(?:^|[;&|]\s*|\$\(\s*)(?:sudo\s+)?`;
const DESTRUCTIVE_COMMANDS: RegExp[] = [
  new RegExp(
    CMD +
      String.raw`rm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)[a-z]*\s+(?:\/|~|\$HOME|\/\*|[a-z]:\\?)(?:\s|$)`,
    'i'
  ),
  new RegExp(CMD + String.raw`mkfs(?:\.\w+)?\b`, 'i'),
  new RegExp(CMD + String.raw`dd\s+[^|;&]*\bof=\/dev\/(?:sd|nvme|hd|disk)`, 'i'),
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, // fork bomb
  new RegExp(CMD + String.raw`format(?:\.com)?\s+[a-z]:`, 'i'),
  new RegExp(CMD + String.raw`Remove-Item\b.*-Recurse.*\s[a-z]:\\?\s*$`, 'i'),
  new RegExp(CMD + String.raw`(?:shutdown|reboot|halt|poweroff)\b`, 'i'),
  new RegExp(CMD + String.raw`chmod\s+-R\s+777\s+\/(?:\s|$)`, 'i'),
  />\s*\/dev\/(?:sd|nvme|hd)[a-z0-9]*/i,
];

/** Parse `tool(pattern)` or `tool` into a rule. */
export function parseRule(spec: string): PermissionRule {
  const match = spec.trim().match(/^([^()]+?)(?:\((.*)\))?$/);
  if (!match) return { tool: spec.trim() };
  return { tool: match[1].trim(), pattern: match[2]?.trim() || undefined };
}

export function formatRule(rule: PermissionRule): string {
  return rule.pattern ? `${rule.tool}(${rule.pattern})` : rule.tool;
}

/** The argument a rule pattern is matched against. */
export function primaryArgument(toolName: string, input: Record<string, unknown>): string {
  if (typeof input.command === 'string') return input.command;
  if (typeof input.path === 'string') return input.path;
  if (typeof input.directory === 'string') return input.directory;
  if (Array.isArray(input.files)) return (input.files as string[]).join(' ');
  if (typeof input.url === 'string') return input.url;
  if (typeof input.query === 'string') return input.query;
  return toolName;
}

/** Wildcard match where `*` matches any characters (including / and \). */
export function wildcardMatch(text: string, pattern: string): boolean {
  const regex = new RegExp(
    `^${pattern
      .split('*')
      .map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
    's'
  );
  return regex.test(text.trim());
}

function ruleMatches(rule: PermissionRule, tool: AgentTool, input: Record<string, unknown>) {
  if (!minimatch(tool.name, rule.tool)) return false;
  if (!rule.pattern) return true;
  const arg = primaryArgument(tool.name, input);
  // Commands contain paths and flags, so `*` must match anything there; file paths keep
  // glob semantics (`src/**` vs `src/*`).
  if (typeof input.command === 'string') return wildcardMatch(arg, rule.pattern);
  return minimatch(arg, rule.pattern, { dot: true, nocase: process.platform === 'win32' });
}

/** A rule that would allow this call and similar ones, offered as "don't ask again". */
export function suggestRule(tool: AgentTool, input: Record<string, unknown>): string {
  if (tool.kind === 'exec' && typeof input.command === 'string') {
    const words = input.command.trim().split(/\s+/);
    const prefix = words.slice(0, Math.min(2, words.length)).join(' ');
    return formatRule({ tool: tool.name, pattern: `${prefix}*` });
  }
  if (tool.kind === 'network' && typeof input.url === 'string') {
    try {
      return formatRule({ tool: tool.name, pattern: `${new URL(input.url).origin}/**` });
    } catch {
      // fall through
    }
  }
  return formatRule({ tool: tool.name });
}

export function isDestructiveCommand(command: string): boolean {
  return DESTRUCTIVE_COMMANDS.some(pattern => pattern.test(command));
}

export class PermissionEngine {
  private mode: PermissionMode;
  private allow: PermissionRule[];
  private deny: PermissionRule[];
  private sessionAllow: PermissionRule[] = [];
  private trustedDirs: string[];
  private projectDir?: string;

  constructor(config: PermissionConfig = {}) {
    this.mode = normalizePermissionMode(config.mode) ?? DEFAULT_PERMISSION_MODE;
    this.projectDir = config.projectDir ? path.resolve(config.projectDir) : undefined;
    this.allow = (config.allow ?? []).map(parseRule);
    this.deny = (config.deny ?? []).map(parseRule);
    this.trustedDirs = (config.trustedDirs ?? []).map(d => path.resolve(d));
  }

  /** Allow writes inside this directory without asking. */
  addTrustedDir(dir: string): void {
    this.trustedDirs.push(path.resolve(dir));
  }

  private isWriteInside(dirs: string[], tool: AgentTool, input: Record<string, unknown>): boolean {
    if (tool.kind !== 'write' || typeof input.path !== 'string') return false;
    const target = path.resolve(input.path);
    return dirs.some(dir => {
      const rel = path.relative(dir, target);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode | string): void {
    this.mode = normalizePermissionMode(mode) ?? this.mode;
  }

  /** Allow calls matching this rule for the rest of the session. */
  allowForSession(rule: string): void {
    this.sessionAllow.push(parseRule(rule));
  }

  /** Add a persistent allow or deny rule (the caller saves it to the config). */
  addRule(kind: 'allow' | 'deny', rule: string): void {
    (kind === 'allow' ? this.allow : this.deny).push(parseRule(rule));
  }

  /** Replace the configured allow/deny rules (e.g. after the config file changed). */
  setRules(rules: { allow?: string[]; deny?: string[] }): void {
    this.allow = (rules.allow ?? []).map(parseRule);
    this.deny = (rules.deny ?? []).map(parseRule);
  }

  /** Remove a rule from any list. Returns true if one was removed. */
  removeRule(rule: string): boolean {
    const target = formatRule(parseRule(rule));
    let removed = false;
    for (const list of [this.allow, this.deny, this.sessionAllow]) {
      const index = list.findIndex(r => formatRule(r) === target);
      if (index >= 0) {
        list.splice(index, 1);
        removed = true;
      }
    }
    return removed;
  }

  getRules(): { allow: string[]; deny: string[]; session: string[]; trustedDirs: string[] } {
    return {
      allow: this.allow.map(formatRule),
      deny: this.deny.map(formatRule),
      session: this.sessionAllow.map(formatRule),
      trustedDirs: [...this.trustedDirs],
    };
  }

  check(tool: AgentTool, input: Record<string, unknown>): PermissionDecision {
    if (tool.kind === 'exec' && typeof input.command === 'string') {
      if (isDestructiveCommand(input.command)) {
        return { behavior: 'deny', reason: 'Blocked: this command is destructive.' };
      }
    }
    if (this.deny.some(rule => ruleMatches(rule, tool, input))) {
      return { behavior: 'deny', reason: 'Blocked by a deny rule in your settings.' };
    }
    if (this.mode === 'plan' && tool.kind !== 'read' && tool.kind !== 'meta') {
      return {
        behavior: 'deny',
        reason: 'Plan mode is read-only. Present the plan and wait for the user to approve it.',
      };
    }
    if (this.mode === 'bypass') return { behavior: 'allow', reason: 'bypass mode' };
    if ([...this.allow, ...this.sessionAllow].some(rule => ruleMatches(rule, tool, input))) {
      return { behavior: 'allow', reason: 'allowed by rule' };
    }
    if (this.isWriteInside(this.trustedDirs, tool, input)) {
      return { behavior: 'allow', reason: 'inside a trusted directory' };
    }
    if (tool.kind === 'read' || tool.kind === 'meta') {
      return { behavior: 'allow', reason: 'read-only' };
    }
    if (
      this.mode === 'auto' &&
      this.projectDir &&
      this.isWriteInside([this.projectDir], tool, input)
    ) {
      return { behavior: 'allow', reason: 'auto mode: edit inside the project' };
    }
    return {
      behavior: 'ask',
      reason: `${tool.kind} tool`,
      suggestedRule: suggestRule(tool, input),
      ...(this.mode === 'auto' ? { review: true } : {}),
    };
  }
}
