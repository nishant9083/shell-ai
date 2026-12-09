import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Tracks which files the agent has read and their state at that time, so edits are
 * refused when the agent has not seen the file or the file changed since (for example
 * because the user edited it).
 */
export class FileStateTracker {
  private seen = new Map<string, { mtimeMs: number; hash: string }>();
  private agents = new Map<string, FileStateTracker>();

  /**
   * The tracker for one agent. Each subagent has its own, so a file it read and another
   * agent then changed counts as "modified since you last read it" for it too. The main
   * agent (no id) uses this tracker.
   */
  forAgent(agentId?: string): FileStateTracker {
    if (!agentId) return this;
    let tracker = this.agents.get(agentId);
    if (!tracker) this.agents.set(agentId, (tracker = new FileStateTracker()));
    return tracker;
  }

  /** Forget a subagent's reads, e.g. when the subagent is discarded. */
  dropAgent(agentId: string): void {
    this.agents.delete(agentId);
  }

  private key(file: string): string {
    const abs = path.resolve(file);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  }

  private static hash(content: Buffer | string): string {
    return createHash('sha1').update(content).digest('hex');
  }

  /** Record the current on-disk state of a file the agent has read or written. */
  record(file: string): void {
    try {
      const stat = fs.statSync(file);
      this.seen.set(this.key(file), {
        mtimeMs: stat.mtimeMs,
        hash: FileStateTracker.hash(fs.readFileSync(file)),
      });
    } catch {
      this.seen.delete(this.key(file));
    }
  }

  forget(file: string): void {
    this.seen.delete(this.key(file));
  }

  /**
   * Files the agent has read whose content changed on disk since (e.g. edited by the user
   * or a formatter). Each change is reported once; the agent then needs to re-read them.
   */
  changedSinceRead(): string[] {
    const changed: string[] = [];
    for (const [key, state] of this.seen) {
      try {
        const stat = fs.statSync(key);
        if (stat.mtimeMs === state.mtimeMs) continue;
        const hash = FileStateTracker.hash(fs.readFileSync(key));
        if (hash === state.hash) {
          state.mtimeMs = stat.mtimeMs;
          continue;
        }
        changed.push(key);
        this.seen.delete(key);
      } catch {
        changed.push(key);
        this.seen.delete(key);
      }
    }
    return changed;
  }

  /**
   * Check that an existing file may be modified. Returns an error message for the model,
   * or undefined when it is safe.
   */
  checkWritable(file: string): string | undefined {
    if (!fs.existsSync(file)) return undefined;
    const state = this.seen.get(this.key(file));
    if (!state) {
      return `You have not read ${file} yet. Read it first so your change is based on its current content.`;
    }
    const stat = fs.statSync(file);
    if (stat.mtimeMs !== state.mtimeMs) {
      const hash = FileStateTracker.hash(fs.readFileSync(file));
      if (hash !== state.hash) {
        return `${file} was modified since you last read it (possibly by the user). Read it again before changing it.`;
      }
      state.mtimeMs = stat.mtimeMs;
    }
    return undefined;
  }
}
