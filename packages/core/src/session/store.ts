import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { ProviderMessage } from '../provider/types.js';
import { projectDataDir, readJsonFile, writeFileAtomic } from '../store/paths.js';
import { logger } from '../utils/logger.js';

/**
 * Session persistence: one append-only JSONL transcript per session under
 * ~/.shell-ai/projects/<project>/sessions/, plus an index for listing.
 *
 * Records:
 *   {"type":"message","message":{…}}   appended as turns complete
 *   {"type":"reset","messages":[…]}    history replaced (compaction, /clear)
 * Replaying the records rebuilds the exact history.
 */

export interface SessionMeta {
  id: string;
  title: string;
  cwd: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

type SessionRecord =
  | { type: 'message'; message: ProviderMessage }
  | { type: 'reset'; messages: ProviderMessage[] };

const INDEX_FILE = 'index.json';
const MAX_INDEXED = 200;

function titleFrom(messages: ProviderMessage[]): string | undefined {
  const first = messages.find(
    m => m.role === 'user' && !m.content.startsWith('<conversation_summary>')
  );
  if (!first) return undefined;
  // Drop any attached <memory> block before using the text as a title.
  const text = first.content
    .replace(/^<memory>[\s\S]*?<\/memory>\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

/**
 * Images are left out of saved transcripts: they are large, and a resumed session can
 * open the file again. A note in their place says what was there.
 */
function withoutImages(message: ProviderMessage): ProviderMessage {
  if ((message.role !== 'user' && message.role !== 'tool') || !message.images?.length)
    return message;
  const { images, ...rest } = message;
  const note = `[${images.length === 1 ? 'An image was' : `${images.length} images were`} shown here; not kept in the saved session.]`;
  return { ...rest, content: `${message.content}\n${note}` };
}

export class Session {
  constructor(
    private store: SessionStore,
    readonly meta: SessionMeta,
    private file: string
  ) {}

  get id(): string {
    return this.meta.id;
  }

  private write(record: SessionRecord): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (error) {
      logger.error('Failed to write session transcript', 'session', error);
    }
  }

  /** Record messages added to the history. */
  append(messages: ProviderMessage[]): void {
    for (const message of messages)
      this.write({ type: 'message', message: withoutImages(message) });
    this.meta.messageCount += messages.length;
    this.touch(messages);
  }

  /** Record that the history was replaced (e.g. by compaction). */
  reset(messages: ProviderMessage[]): void {
    this.write({ type: 'reset', messages: messages.map(withoutImages) });
    this.meta.messageCount = messages.length;
    this.touch(messages);
  }

  setModel(model: string): void {
    this.meta.model = model;
  }

  private touch(messages: ProviderMessage[]): void {
    this.meta.updatedAt = new Date().toISOString();
    if (this.meta.title === 'New session') this.meta.title = titleFrom(messages) ?? this.meta.title;
    this.store.updateIndex(this.meta);
  }
}

export class SessionStore {
  readonly dir: string;

  constructor(dir: string = path.join(projectDataDir(process.cwd()), 'sessions')) {
    this.dir = dir;
  }

  private fileFor(id: string): string {
    return path.join(this.dir, `${id}.jsonl`);
  }

  create(model: string, cwd: string = process.cwd()): Session {
    const now = new Date().toISOString();
    const id = `${now.slice(0, 10).replace(/-/g, '')}-${randomUUID().slice(0, 6)}`;
    const meta: SessionMeta = {
      id,
      title: 'New session',
      cwd,
      model,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
    };
    return new Session(this, meta, this.fileFor(id));
  }

  list(): SessionMeta[] {
    return readJsonFile<SessionMeta[]>(path.join(this.dir, INDEX_FILE), [])
      .filter(m => m.messageCount > 0)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  latest(): SessionMeta | undefined {
    return this.list()[0];
  }

  /** Find a session by id or unique id prefix. */
  find(idOrPrefix: string): SessionMeta | undefined {
    const all = this.list();
    return all.find(m => m.id === idOrPrefix) ?? all.filter(m => m.id.startsWith(idOrPrefix)).at(0);
  }

  /** Rebuild a session's history by replaying its transcript. */
  load(id: string): { session: Session; messages: ProviderMessage[] } | undefined {
    const meta = this.find(id);
    if (!meta) return undefined;
    let messages: ProviderMessage[] = [];
    try {
      for (const line of fs.readFileSync(this.fileFor(meta.id), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let record: SessionRecord;
        try {
          record = JSON.parse(line) as SessionRecord;
        } catch {
          continue; // a torn final line after a crash
        }
        if (record.type === 'message') messages.push(record.message);
        else if (record.type === 'reset') messages = [...record.messages];
      }
    } catch (error) {
      logger.error(`Failed to read session ${meta.id}`, 'session', error);
      return undefined;
    }
    return { session: new Session(this, { ...meta }, this.fileFor(meta.id)), messages };
  }

  updateIndex(meta: SessionMeta): void {
    const indexFile = path.join(this.dir, INDEX_FILE);
    const index = readJsonFile<SessionMeta[]>(indexFile, []).filter(m => m.id !== meta.id);
    index.unshift({ ...meta });
    try {
      writeFileAtomic(indexFile, JSON.stringify(index.slice(0, MAX_INDEXED), null, 2));
    } catch (error) {
      logger.error('Failed to update session index', 'session', error);
    }
  }
}
