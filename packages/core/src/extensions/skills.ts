import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

import { z } from 'zod';

import { projectRoot, readJsonFile, shellAIHome } from '../store/paths.js';
import { AgentTool, defineTool, fail, ok } from '../tools/tool.js';
import { logger } from '../utils/logger.js';

import { parseFrontmatter } from './commands.js';

/**
 * Skills: folders of instructions (and optional scripts or reference files) that the agent
 * loads only when a task needs them. Only each skill's name and description sit in the
 * system prompt; the agent calls the `skill` tool to read the full SKILL.md.
 *
 *   .shell-ai/skills/release/SKILL.md      (project)
 *   ~/.shell-ai/skills/pdf-forms/SKILL.md  (user)
 *   <@shell-ai/core>/skills/troubleshoot/   (built in, shipped with the package)
 *
 * A user or project skill with the same name replaces a built-in one.
 *
 *   ---
 *   name: release
 *   description: How to cut a release of this project (versioning, changelog, tags)
 *   ---
 *   1. Run `npm run version -- <patch|minor|major>` …
 */

export interface Skill {
  name: string;
  description: string;
  dir: string;
  file: string;
  scope: SkillScope;
}

export type SkillScope = 'builtin' | 'user' | 'project';

/**
 * Skills shipped with the package, in <package root>/skills. This module sits at
 * src/extensions/ in development and tests and at dist/src/extensions/ once built, and the
 * build also copies package.json into dist/, so find the root by the package's name.
 */
export function builtinSkillsDir(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const manifest = readJsonFile<{ name?: string }>(path.join(dir, 'package.json'), {});
    if (manifest.name === '@shell-ai/core' && fs.existsSync(path.join(dir, 'skills')))
      return path.join(dir, 'skills');
    const parent = path.dirname(dir);
    if (parent === dir) return path.join(dir, 'skills');
    dir = parent;
  }
}

/** Skill folders in load order: later scopes replace earlier skills of the same name. */
export function skillDirs(cwd: string = process.cwd()): { dir: string; scope: SkillScope }[] {
  return [
    { dir: builtinSkillsDir(), scope: 'builtin' },
    { dir: path.join(shellAIHome(), 'skills'), scope: 'user' },
    { dir: path.join(projectRoot(cwd), '.shell-ai', 'skills'), scope: 'project' },
  ];
}

export function loadSkills(cwd: string = process.cwd()): Skill[] {
  const byName = new Map<string, Skill>();
  for (const { dir, scope } of skillDirs(cwd)) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillDir = path.join(dir, entry.name);
      const file = ['SKILL.md', 'skill.md']
        .map(f => path.join(skillDir, f))
        .find(f => fs.existsSync(f));
      if (!file) continue;
      try {
        const { data, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        const name = String(data.name ?? entry.name);
        byName.set(name, {
          name,
          description: String(data.description ?? body.trim().split('\n')[0] ?? ''),
          dir: skillDir,
          file,
          scope,
        });
      } catch (error) {
        logger.warn(`Could not load skill ${file}`, 'skills', error);
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** System prompt section listing available skills. */
export function skillsPromptSection(skills: Skill[]): string | undefined {
  if (skills.length === 0) return undefined;
  return `# Skills\nSpecialized instructions you can load with the \`skill\` tool when a task matches:\n${skills
    .map(s => `- ${s.name}: ${s.description}`)
    .join('\n')}`;
}

export function createSkillTool(skills: () => Skill[]): AgentTool {
  return defineTool({
    name: 'skill',
    kind: 'read',
    description:
      'Load the full instructions of a skill (listed in the system prompt under "Skills") before doing a task it covers.',
    schema: z.object({ name: z.string().describe('Skill name') }),
    async run({ name }) {
      const all = skills();
      const skill =
        all.find(s => s.name === name) ??
        all.find(s => s.name.toLowerCase() === name.toLowerCase());
      if (!skill)
        return fail(
          `No skill named "${name}". Available: ${all.map(s => s.name).join(', ') || 'none'}`
        );
      const { body } = parseFrontmatter(fs.readFileSync(skill.file, 'utf8'));
      const extras = fs
        .readdirSync(skill.dir)
        .filter(f => !/^skill\.md$/i.test(f))
        .map(f => path.join(skill.dir, f));
      const files = extras.length
        ? `\n\nFiles in this skill (read or run them as the instructions say):\n${extras.map(f => `- ${f}`).join('\n')}`
        : '';
      return ok(`# Skill: ${skill.name}\n\n${body.trim()}${files}`, { skill: skill.name });
    },
  });
}
