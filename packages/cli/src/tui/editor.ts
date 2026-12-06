import { Key } from './keys.js';

/**
 * Prompt editor model: text plus cursor, updated synchronously by key events. Keeping
 * this pure (no React state in the middle) is what keeps fast typing correct.
 */
export interface EditorState {
  value: string;
  /** Cursor offset in UTF-16 code units, 0..value.length. */
  cursor: number;
  /** Text removed by the last kill command (Ctrl+U/K/W), for Ctrl+Y. */
  killed?: string;
}

export const EMPTY_EDITOR: EditorState = { value: '', cursor: 0 };

export type EditorAction = 'submit' | 'none' | 'history-prev' | 'history-next' | 'unhandled';

export interface EditorResult {
  state: EditorState;
  action: EditorAction;
}

/** Large pastes are kept as-is but summarized in the display. */
export const PASTE_SUMMARY_LINES = 12;

function lineStart(value: string, cursor: number): number {
  return value.lastIndexOf('\n', cursor - 1) + 1;
}

function lineEnd(value: string, cursor: number): number {
  const i = value.indexOf('\n', cursor);
  return i === -1 ? value.length : i;
}

function wordLeft(value: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && /\s/.test(value[i - 1])) i--;
  while (i > 0 && !/\s/.test(value[i - 1])) i--;
  return i;
}

function wordRight(value: string, cursor: number): number {
  let i = cursor;
  while (i < value.length && /\s/.test(value[i])) i++;
  while (i < value.length && !/\s/.test(value[i])) i++;
  return i;
}

/** Step over a whole surrogate pair so emoji are not split. */
function prevCharIndex(value: string, cursor: number): number {
  if (cursor <= 0) return 0;
  const code = value.charCodeAt(cursor - 1);
  return code >= 0xdc00 && code <= 0xdfff && cursor >= 2 ? cursor - 2 : cursor - 1;
}

function nextCharIndex(value: string, cursor: number): number {
  if (cursor >= value.length) return value.length;
  const code = value.charCodeAt(cursor);
  return code >= 0xd800 && code <= 0xdbff ? cursor + 2 : cursor + 1;
}

function insert(state: EditorState, text: string): EditorState {
  const value = state.value.slice(0, state.cursor) + text + state.value.slice(state.cursor);
  return { ...state, value, cursor: state.cursor + text.length };
}

function remove(state: EditorState, from: number, to: number, kill = false): EditorState {
  if (from === to) return state;
  const [a, b] = from < to ? [from, to] : [to, from];
  return {
    value: state.value.slice(0, a) + state.value.slice(b),
    cursor: a,
    killed: kill ? state.value.slice(a, b) : state.killed,
  };
}

/** Move the cursor vertically, keeping the column when possible. */
function moveVertical(state: EditorState, dir: -1 | 1): EditorState | null {
  const { value, cursor } = state;
  const start = lineStart(value, cursor);
  const column = cursor - start;
  if (dir === -1) {
    if (start === 0) return null;
    const prevStart = lineStart(value, start - 1);
    return { ...state, cursor: Math.min(prevStart + column, start - 1) };
  }
  const end = lineEnd(value, cursor);
  if (end === value.length) return null;
  const nextStart = end + 1;
  return { ...state, cursor: Math.min(nextStart + column, lineEnd(value, nextStart)) };
}

export function applyKey(state: EditorState, key: Key): EditorResult {
  const done = (s: EditorState, action: EditorAction = 'none'): EditorResult => ({
    state: s,
    action,
  });
  const { value, cursor } = state;

  switch (key.name) {
    case 'char':
      return done(insert(state, key.text ?? ''));
    case 'paste':
      return done(insert(state, (key.text ?? '').replace(/\t/g, '  ')));
    case 'newline':
      return done(insert(state, '\n'));
    case 'return':
      // A trailing backslash continues the prompt on a new line.
      if (cursor === value.length && value.endsWith('\\')) {
        return done({ ...state, value: `${value.slice(0, -1)}\n`, cursor: value.length });
      }
      return done(state, 'submit');
    case 'backspace':
      return done(remove(state, prevCharIndex(value, cursor), cursor));
    case 'delete':
      return done(remove(state, cursor, nextCharIndex(value, cursor)));
    case 'left':
      return done({ ...state, cursor: prevCharIndex(value, cursor) });
    case 'right':
      return done({ ...state, cursor: nextCharIndex(value, cursor) });
    case 'word-left':
      return done({ ...state, cursor: wordLeft(value, cursor) });
    case 'word-right':
      return done({ ...state, cursor: wordRight(value, cursor) });
    case 'word-backspace':
      return done(remove(state, wordLeft(value, cursor), cursor, true));
    case 'word-delete':
      return done(remove(state, cursor, wordRight(value, cursor), true));
    case 'home':
      return done({ ...state, cursor: lineStart(value, cursor) });
    case 'end':
      return done({ ...state, cursor: lineEnd(value, cursor) });
    case 'up': {
      const moved = moveVertical(state, -1);
      return moved ? done(moved) : done(state, 'history-prev');
    }
    case 'down': {
      const moved = moveVertical(state, 1);
      return moved ? done(moved) : done(state, 'history-next');
    }
    case 'ctrl':
      switch (key.text) {
        case 'a':
          return done({ ...state, cursor: lineStart(value, cursor) });
        case 'e':
          return done({ ...state, cursor: lineEnd(value, cursor) });
        case 'b':
          return done({ ...state, cursor: prevCharIndex(value, cursor) });
        case 'f':
          return done({ ...state, cursor: nextCharIndex(value, cursor) });
        case 'h':
          return done(remove(state, prevCharIndex(value, cursor), cursor));
        case 'u':
          return done(remove(state, lineStart(value, cursor), cursor, true));
        case 'k':
          return done(remove(state, cursor, lineEnd(value, cursor), true));
        case 'y':
          return done(state.killed ? insert(state, state.killed) : state);
        default:
          return done(state, 'unhandled');
      }
    default:
      return done(state, 'unhandled');
  }
}

/** Prompt history with a draft slot, like a shell. */
export class History {
  private entries: string[];
  private index: number;
  private draft = '';

  constructor(
    entries: string[] = [],
    private max = 200
  ) {
    this.entries = entries.slice(-max);
    this.index = this.entries.length;
  }

  push(entry: string): void {
    if (entry.trim() && this.entries[this.entries.length - 1] !== entry) {
      this.entries.push(entry);
      if (this.entries.length > this.max) this.entries.shift();
    }
    this.index = this.entries.length;
    this.draft = '';
  }

  prev(current: string): string | undefined {
    if (this.index === 0) return undefined;
    if (this.index === this.entries.length) this.draft = current;
    this.index--;
    return this.entries[this.index];
  }

  next(): string | undefined {
    if (this.index >= this.entries.length) return undefined;
    this.index++;
    return this.index === this.entries.length ? this.draft : this.entries[this.index];
  }

  all(): string[] {
    return [...this.entries];
  }
}
