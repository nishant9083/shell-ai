import * as readline from 'readline';

import chalk from 'chalk';
import { Ollama } from 'ollama';
import { AppConfig, createProvider } from '@shell-ai/core';

/** A small, tool-capable model that runs on most machines. */
export const RECOMMENDED_MODEL = 'qwen3:8b';

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve =>
    rl.question(question, answer => {
      rl.close();
      resolve(answer.trim());
    })
  );
}

function formatBytes(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(0)} MB`;
  return `${(n / 1e3).toFixed(0)} KB`;
}

/** Pull a model with a progress bar. Returns true on success. */
export async function pullModel(baseUrl: string, model: string): Promise<boolean> {
  const client = new Ollama({ host: baseUrl });
  try {
    const stream = await client.pull({ model, stream: true });
    let lastLine = '';
    for await (const part of stream) {
      let line = part.status;
      if (part.total && part.completed !== undefined) {
        const pct = Math.floor((part.completed / part.total) * 100);
        const width = 30;
        const filled = Math.round((pct / 100) * width);
        line = `${part.status.slice(0, 20).padEnd(20)} [${'#'.repeat(filled)}${'.'.repeat(width - filled)}] ${String(pct).padStart(3)}% ${formatBytes(part.completed)}/${formatBytes(part.total)}`;
      }
      if (line !== lastLine) {
        process.stdout.write(`\r${line.padEnd(lastLine.length)}`);
        lastLine = line;
      }
    }
    process.stdout.write('\n');
    return true;
  } catch (error) {
    process.stdout.write('\n');
    console.error(chalk.red(`Could not pull ${model}: ${(error as Error).message}`));
    return false;
  }
}

/**
 * Before starting: when the server is reachable but has no models, offer to download a
 * recommended one. Returns false when setup cannot continue.
 */
export async function ensureModelInstalled(config: AppConfig): Promise<boolean> {
  let models: string[];
  try {
    models = (await createProvider(config).listModels()).map(m => m.name);
  } catch {
    return true; // Connection problems are reported by ConfigManager.initialize().
  }
  if (models.length > 0) return true;

  if ((config.provider ?? 'ollama') !== 'ollama' || !process.stdin.isTTY) {
    console.error(
      chalk.yellow(
        'No models are installed on the server. Pull one first, e.g. `ollama pull qwen3:8b`.'
      )
    );
    return false;
  }

  console.log(chalk.cyan.bold('\nWelcome to Shell AI'));
  console.log(`No models are installed on ${config.ollamaUrl} yet.`);
  console.log(
    `Recommended: ${chalk.bold(RECOMMENDED_MODEL)} (about 5 GB, supports tool calling and thinking).`
  );
  const answer = await ask(`Model to download [${RECOMMENDED_MODEL}], or "n" to skip: `);
  if (/^n(o)?$/i.test(answer)) {
    console.log('Pull a model with `ollama pull <name>`, then start Shell AI again.');
    return false;
  }
  const model = answer || RECOMMENDED_MODEL;
  console.log(`Downloading ${model}…`);
  const ok = await pullModel(config.ollamaUrl, model);
  if (ok) console.log(chalk.green(`${model} is ready.\n`));
  return ok;
}
