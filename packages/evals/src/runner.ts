import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  Agent,
  PermissionEngine,
  Provider,
  agentCommandEnv,
  buildSystemPrompt,
  createCoreTools,
  getEnvironmentInfo,
  selectProfile,
  which,
} from '@shell-ai/core';

import { EvalTask } from './tasks.js';

export type TaskStatus = 'pass' | 'fail' | 'error' | 'skipped';

export interface TaskResult {
  id: string;
  title: string;
  status: TaskStatus;
  /** Why it failed or was skipped. */
  reason?: string;
  durationMs: number;
  modelCalls: number;
  toolCalls: number;
  toolErrors: number;
  promptTokens: number;
  completionTokens: number;
  answer?: string;
}

export interface RunOptions {
  provider: Provider;
  model: string;
  contextWindow?: number;
  maxTokens?: number;
  think?: boolean;
  /** Keep workspaces of failed tasks for inspection. */
  keep?: boolean;
  /** Called for agent progress (tool names), for live output. */
  onProgress?: (line: string) => void;
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

/** Run the check script (kept outside the workspace) with the workspace as cwd. */
function runCheck(task: EvalTask, workspace: string): { ok: boolean; output: string } {
  if (!task.check) return { ok: true, output: '' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sai-eval-check-'));
  const script = path.join(dir, 'check.cjs');
  fs.writeFileSync(script, task.check);
  try {
    const out = execFileSync(process.execPath, [script], {
      cwd: workspace,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 60_000,
    });
    return { ok: true, output: out };
  } catch (error) {
    const e = error as { stderr?: string; stdout?: string; message: string };
    return { ok: false, output: (e.stderr || e.stdout || e.message).trim().slice(0, 500) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function checkAnswer(task: EvalTask, answer: string): string | undefined {
  for (const expected of task.answer ?? []) {
    const ok =
      typeof expected === 'string'
        ? answer.toLowerCase().includes(expected.toLowerCase())
        : expected.test(answer);
    if (!ok) return `answer does not contain ${String(expected)}`;
  }
  return undefined;
}

export async function runTask(task: EvalTask, options: RunOptions): Promise<TaskResult> {
  const result: TaskResult = {
    id: task.id,
    title: task.title,
    status: 'pass',
    durationMs: 0,
    modelCalls: 0,
    toolCalls: 0,
    toolErrors: 0,
    promptTokens: 0,
    completionTokens: 0,
  };
  const missing = (task.requires ?? []).filter(cmd => !which(cmd));
  if (missing.length)
    return { ...result, status: 'skipped', reason: `needs ${missing.join(', ')}` };

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), `sai-eval-${task.id}-`));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sai-eval-scratch-'));
  fs.mkdirSync(path.join(workspace, '.git'));
  writeFiles(workspace, task.files);

  const env = getEnvironmentInfo(workspace, { tempDir: scratch });
  const { tools, services } = createCoreTools({
    shells: env.shells ?? [],
    env: agentCommandEnv(scratch),
  });
  const contextWindow = options.contextWindow ?? 16384;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), task.timeoutMs ?? 300_000);

  try {
    const info = await options.provider.getModelInfo(options.model);
    const agent = new Agent({
      provider: options.provider,
      model: options.model,
      tools,
      permissions: new PermissionEngine({ mode: 'bypass', trustedDirs: [scratch] }),
      systemPrompt: buildSystemPrompt({
        profile: selectProfile(info, contextWindow),
        tools,
        env,
        mode: 'bypass',
        instructions: [],
      }),
      contextWindow,
      maxTokens: options.maxTokens ?? 4096,
      think: options.think ?? true,
      maxSteps: 30,
      cwd: () => workspace,
      requestApproval: async () => ({ decision: 'allow_once' }),
    });

    let answer = '';
    let endReason = 'complete';
    for await (const event of agent.run(task.prompt, controller.signal)) {
      switch (event.type) {
        case 'usage':
          result.modelCalls++;
          result.promptTokens += event.usage.promptTokens;
          result.completionTokens += event.usage.completionTokens;
          break;
        case 'tool_start':
          options.onProgress?.(`  ${event.name}`);
          break;
        case 'tool_end':
          result.toolCalls++;
          if (!event.result.ok) result.toolErrors++;
          break;
        case 'assistant_message':
          answer = event.text;
          break;
        case 'error':
          result.reason = event.error.message;
          break;
        case 'done':
          endReason = event.reason;
          break;
      }
    }
    result.answer = answer;
    if (endReason === 'cancelled') {
      result.status = 'fail';
      result.reason = 'timed out';
    } else if (endReason === 'error') {
      result.status = 'error';
    } else {
      const answerProblem = checkAnswer(task, answer);
      const check = runCheck(task, workspace);
      if (answerProblem) {
        result.status = 'fail';
        result.reason = answerProblem;
      } else if (!check.ok) {
        result.status = 'fail';
        result.reason = check.output || 'check failed';
      } else {
        result.reason = undefined;
      }
    }
  } catch (error) {
    result.status = 'error';
    result.reason = (error as Error).message;
  } finally {
    clearTimeout(timer);
    await services.shells.killAll();
    result.durationMs = Date.now() - started;
    if (!(options.keep && result.status !== 'pass'))
      fs.rmSync(workspace, { recursive: true, force: true });
    else result.reason = `${result.reason ?? ''} (workspace kept: ${workspace})`;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  return result;
}

export interface SuiteSummary {
  model: string;
  date: string;
  results: TaskResult[];
  passed: number;
  scored: number;
  passRate: number;
  avgDurationMs: number;
  totalTokens: number;
  toolErrorRate: number;
}

export function summarize(model: string, results: TaskResult[]): SuiteSummary {
  const scored = results.filter(r => r.status !== 'skipped');
  const passed = scored.filter(r => r.status === 'pass').length;
  const toolCalls = scored.reduce((n, r) => n + r.toolCalls, 0);
  return {
    model,
    date: new Date().toISOString(),
    results,
    passed,
    scored: scored.length,
    passRate: scored.length ? passed / scored.length : 0,
    avgDurationMs: scored.length ? scored.reduce((n, r) => n + r.durationMs, 0) / scored.length : 0,
    totalTokens: scored.reduce((n, r) => n + r.promptTokens + r.completionTokens, 0),
    toolErrorRate: toolCalls ? scored.reduce((n, r) => n + r.toolErrors, 0) / toolCalls : 0,
  };
}

export function summaryMarkdown(summary: SuiteSummary): string {
  const rows = summary.results.map(
    r =>
      `| ${r.id} | ${r.status === 'pass' ? 'pass' : r.status} | ${(r.durationMs / 1000).toFixed(1)}s | ${r.modelCalls} | ${r.toolCalls}${r.toolErrors ? ` (${r.toolErrors} failed)` : ''} | ${r.promptTokens + r.completionTokens} | ${(r.reason ?? '').replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 80)} |`
  );
  return [
    `# Eval results: ${summary.model}`,
    '',
    `${summary.date} · **${summary.passed}/${summary.scored} passed (${Math.round(summary.passRate * 100)}%)** · avg ${(summary.avgDurationMs / 1000).toFixed(1)}s · ${summary.totalTokens.toLocaleString()} tokens · tool error rate ${Math.round(summary.toolErrorRate * 100)}%`,
    '',
    '| Task | Result | Time | Model calls | Tool calls | Tokens | Notes |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}
