import { minimatch } from 'minimatch';

import { AgentTool } from '../tools/tool.js';

/**
 * Permission policy. Decisions are made by the agent loop before a tool runs; the model
 * never sees or controls them.
 *
 * Order: built-in deny-list → deny rules → mode → allow rules → kind defaults.
 */

export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypass';

export const PERMISSION_MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypass'];

export type PermissionDecision =
  | { behavior: 'allow'; reason: string }
  | { behavior: 'deny'; reason: string }
  | { behavior: 'ask'; reason: string; suggestedRule: string };

export interface PermissionRule {
  /** Glob on the tool name, e.g. `shell-exec` or `mcp-github-*`. */
  tool: string;
  /** Optional glob on the tool's primary argument (command, path, …). */
  pattern?: string;
}

export interface PermissionConfig {
  mode?: PermissionMode;
  allow?: string[];
  deny?: string[];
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

function ruleMatches(rule: PermissionRule, tool: AgentTool, input: Record<string, unknown>) {
  if (!minimatch(tool.name, rule.tool)) return false;
  if (!rule.pattern) return true;
  const arg = primaryArgument(tool.name, input);
  return minimatch(arg, rule.pattern, { dot: true, nocase: process.platform === 'win32' });
}

/** A rule that would allow this call and similar ones, offered as "don't ask again". */
export function suggestRule(tool: AgentTool, input: Record<string, unknown>): string {
  if (tool.kind === 'exec' && typeof input.command === 'string') {
    const words = input.command.trim().split(/\s+/);
    const prefix = words.slice(0, Math.min(2, words.length)).join(' ');
    return formatRule({ tool: tool.name, pattern: `${prefix}*` });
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

  constructor(config: PermissionConfig = {}) {
    this.mode = config.mode ?? 'default';
    this.allow = (config.allow ?? []).map(parseRule);
    this.deny = (config.deny ?? []).map(parseRule);
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
  }

  /** Allow calls matching this rule for the rest of the session. */
  allowForSession(rule: string): void {
    this.sessionAllow.push(parseRule(rule));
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
    if (tool.kind === 'read' || tool.kind === 'meta') {
      return { behavior: 'allow', reason: 'read-only' };
    }
    if (this.mode === 'acceptEdits' && tool.kind === 'write') {
      return { behavior: 'allow', reason: 'acceptEdits mode' };
    }
    return {
      behavior: 'ask',
      reason: `${tool.kind} tool`,
      suggestedRule: suggestRule(tool, input),
    };
  }
}
