/**
 * Run the eval suite against a model.
 *
 *   npm run eval -- --model qwen3:8b
 *   npm run eval -- --url http://gpu-box:11434 --model qwen3.5:9b --tasks fix-subtraction,rename-across-files
 *   npm run eval -- --provider openai-compat --url http://localhost:1234 --model local-model --repeat 3
 *
 * Results are written to packages/evals/results/<date>-<model>.{json,md}.
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { AppConfig, createProvider } from '@shell-ai/core';

import { runTask, summarize, summaryMarkdown, TaskResult } from './runner.js';
import { TASKS } from './tasks.js';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : fallback;
}

async function main(): Promise<void> {
  const model = arg('model');
  if (!model) {
    console.error(
      'Usage: npm run eval -- --model <name> [--url <server>] [--provider ollama|openai-compat] [--tasks a,b] [--repeat n] [--ctx 16384] [--keep] [--no-think]'
    );
    console.error(`Tasks: ${TASKS.map(t => t.id).join(', ')}`);
    process.exit(1);
  }
  const config = {
    ollamaUrl: arg('url', process.env.SHELL_AI_OLLAMA_URL ?? 'http://localhost:11434')!,
    provider: arg('provider', 'ollama') as AppConfig['provider'],
  } as AppConfig;
  const provider = createProvider(config);
  const only = arg('tasks')
    ?.split(',')
    .map(s => s.trim());
  const tasks = only ? TASKS.filter(t => only.includes(t.id)) : TASKS;
  const repeat = Number(arg('repeat', '1'));
  const contextWindow = Number(arg('ctx', '16384'));
  const keep = process.argv.includes('--keep');
  const think = !process.argv.includes('--no-think');

  console.log(`Evaluating ${model} on ${tasks.length} tasks × ${repeat} (${config.ollamaUrl})\n`);
  const results: TaskResult[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const task of tasks) {
      process.stdout.write(`${task.id} … `);
      const result = await runTask(task, { provider, model, contextWindow, keep, think });
      results.push(result);
      console.log(
        `${result.status.toUpperCase()} (${(result.durationMs / 1000).toFixed(1)}s, ${result.toolCalls} tools)${result.reason ? ` - ${result.reason.split('\n')[0].slice(0, 100)}` : ''}`
      );
    }
  }

  const summary = summarize(model, results);
  const markdown = summaryMarkdown(summary);
  const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const base = `${summary.date.slice(0, 10)}-${model.replace(/[^\w.-]+/g, '_')}`;
  fs.writeFileSync(path.join(outDir, `${base}.json`), JSON.stringify(summary, null, 2));
  fs.writeFileSync(path.join(outDir, `${base}.md`), markdown);
  console.log(`\n${markdown}\nSaved to ${path.join(outDir, base)}.{json,md}`);
  process.exit(summary.passed === summary.scored ? 0 : 1);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
