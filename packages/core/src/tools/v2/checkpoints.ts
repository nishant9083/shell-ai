import * as fs from 'fs';
import * as path from 'path';

/**
 * One checkpoint per user turn, begun when the user's message is accepted. It records each
 * file as it was before its first change in that turn, by the agent or by any subagent it
 * started, so undoing the turn returns the files to their state just before the message.
 * Every turn has a checkpoint, even one that changed nothing, so the checkpoints stay in
 * step with the conversation's turns. Covers changes made through the file tools; changes
 * made by shell commands are not tracked.
 */

export interface FileSnapshot {
  path: string;
  /** Content before the first change in this turn; null when the file did not exist. */
  before: string | null;
}

export interface Checkpoint {
  turnId: string;
  createdAt: string;
  files: FileSnapshot[];
}

export interface RestoreResult {
  turnId: string;
  restored: string[];
  deleted: string[];
  failed: { path: string; error: string }[];
}

const MAX_CHECKPOINTS = 50;
const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;

export class CheckpointStore {
  private checkpoints: Checkpoint[] = [];

  constructor(private persistFile?: string) {
    if (persistFile) {
      try {
        this.checkpoints = JSON.parse(fs.readFileSync(persistFile, 'utf8')) as Checkpoint[];
      } catch {
        this.checkpoints = [];
      }
    }
  }

  private save(): void {
    if (!this.persistFile) return;
    try {
      fs.mkdirSync(path.dirname(this.persistFile), { recursive: true });
      fs.writeFileSync(this.persistFile, JSON.stringify(this.checkpoints), 'utf8');
    } catch {
      // checkpoints are best-effort
    }
  }

  /** Start the checkpoint for a user turn. Call it once per turn, before any tool runs. */
  begin(turnId: string): void {
    this.checkpointFor(turnId);
    this.save();
  }

  private checkpointFor(turnId: string): Checkpoint {
    let checkpoint = this.checkpoints.find(c => c.turnId === turnId);
    if (!checkpoint) {
      checkpoint = { turnId, createdAt: new Date().toISOString(), files: [] };
      this.checkpoints.push(checkpoint);
      if (this.checkpoints.length > MAX_CHECKPOINTS) this.checkpoints.shift();
    }
    return checkpoint;
  }

  /** Snapshot a file before it is changed. Only the first snapshot per turn is kept. */
  snapshot(turnId: string, file: string): void {
    const abs = path.resolve(file);
    const checkpoint = this.checkpointFor(turnId);
    if (checkpoint.files.some(f => f.path === abs)) return;
    let before: string | null = null;
    try {
      const stat = fs.statSync(abs);
      if (stat.size > MAX_SNAPSHOT_BYTES) return; // too large to keep
      before = fs.readFileSync(abs, 'utf8');
    } catch {
      before = null;
    }
    checkpoint.files.push({ path: abs, before });
    this.save();
  }

  list(): Checkpoint[] {
    return this.checkpoints.filter(c => c.files.length > 0);
  }

  /**
   * Undo the most recent turn: restore every file it changed to its state before the turn,
   * and remove its checkpoint. The result lists nothing when the turn changed no files.
   */
  undoLast(): RestoreResult | undefined {
    const checkpoint = this.checkpoints.at(-1);
    if (!checkpoint) return undefined;
    const result: RestoreResult = {
      turnId: checkpoint.turnId,
      restored: [],
      deleted: [],
      failed: [],
    };
    for (const snap of checkpoint.files) {
      try {
        if (snap.before === null) {
          if (fs.existsSync(snap.path)) fs.rmSync(snap.path);
          result.deleted.push(snap.path);
        } else {
          fs.mkdirSync(path.dirname(snap.path), { recursive: true });
          fs.writeFileSync(snap.path, snap.before, 'utf8');
          result.restored.push(snap.path);
        }
      } catch (error) {
        result.failed.push({
          path: snap.path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    this.checkpoints = this.checkpoints.filter(c => c !== checkpoint);
    this.save();
    return result;
  }
}
