/**
 * Raw terminal input → key events.
 *
 * A single stdin chunk can hold several keys when the user types fast (or a whole paste),
 * so every chunk is split into individual keys here. Handling a chunk as one key is what
 * made the v1 prompt drop and reorder characters (issue #3).
 */

export type KeyName =
  | 'char'
  | 'paste'
  | 'return'
  | 'newline'
  | 'tab'
  | 'shift-tab'
  | 'backspace'
  | 'delete'
  | 'escape'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'home'
  | 'end'
  | 'pageup'
  | 'pagedown'
  | 'word-left'
  | 'word-right'
  | 'word-backspace'
  | 'word-delete'
  | 'ctrl';

export interface Key {
  name: KeyName;
  /** Text for `char` and `paste`; the letter for `ctrl` (e.g. "c" for Ctrl+C). */
  text?: string;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

/** CSI / SS3 sequences (after ESC) → keys. */
const SEQUENCES: Record<string, KeyName> = {
  '[A': 'up',
  '[B': 'down',
  '[C': 'right',
  '[D': 'left',
  OA: 'up',
  OB: 'down',
  OC: 'right',
  OD: 'left',
  '[H': 'home',
  '[F': 'end',
  OH: 'home',
  OF: 'end',
  '[1~': 'home',
  '[4~': 'end',
  '[7~': 'home',
  '[8~': 'end',
  '[3~': 'delete',
  '[5~': 'pageup',
  '[6~': 'pagedown',
  '[Z': 'shift-tab',
  // Ctrl/Alt + arrows (xterm modifiers: 3 = Alt, 5 = Ctrl)
  '[1;5D': 'word-left',
  '[1;5C': 'word-right',
  '[1;3D': 'word-left',
  '[1;3C': 'word-right',
  '[1;5H': 'home',
  '[1;5F': 'end',
  '[3;5~': 'word-delete',
  // Shift+Enter in terminals using the kitty/CSI-u protocol
  '[13;2u': 'newline',
  '[13;5u': 'newline',
};

/** Longest CSI sequence we try to match. */
const MAX_SEQ = 8;

export function parseKeys(data: string): Key[] {
  // Terminals without bracketed paste deliver a multi-line paste as raw text. A chunk with
  // text after a line break cannot be typed by hand, so treat it as a paste instead of
  // submitting halfway through.
  if (!data.includes('\x1b') && /[\r\n]./.test(data) && /[^\r\n]/.test(data)) {
    return [{ name: 'paste', text: data.replace(/\r\n?/g, '\n') }];
  }
  const keys: Key[] = [];
  let i = 0;
  let text = '';
  const flushText = () => {
    if (text) {
      // Typed characters arrive one key per char; multi-char text without paste
      // brackets is still treated as a paste so it is inserted in one step.
      for (const ch of Array.from(text)) keys.push({ name: 'char', text: ch });
      text = '';
    }
  };

  while (i < data.length) {
    // Bracketed paste: everything until the end marker is literal text.
    if (data.startsWith(PASTE_START, i)) {
      flushText();
      const end = data.indexOf(PASTE_END, i + PASTE_START.length);
      const body = data.slice(i + PASTE_START.length, end === -1 ? undefined : end);
      keys.push({ name: 'paste', text: body.replace(/\r\n?/g, '\n') });
      i = end === -1 ? data.length : end + PASTE_END.length;
      continue;
    }

    const ch = data[i];
    if (ch === '\x1b') {
      flushText();
      const rest = data.slice(i + 1, i + 1 + MAX_SEQ);
      // Match the longest known sequence.
      let matched = '';
      for (const seq of Object.keys(SEQUENCES)) {
        if (rest.startsWith(seq) && seq.length > matched.length) matched = seq;
      }
      if (matched) {
        keys.push({ name: SEQUENCES[matched] });
        i += 1 + matched.length;
        continue;
      }
      const next = data[i + 1];
      if (next === undefined) {
        keys.push({ name: 'escape' });
        i += 1;
        continue;
      }
      if (next === '\r' || next === '\n') {
        keys.push({ name: 'newline' }); // Alt+Enter
        i += 2;
        continue;
      }
      if (next === '\x7f' || next === '\b') {
        keys.push({ name: 'word-backspace' }); // Alt+Backspace
        i += 2;
        continue;
      }
      if (next === 'b' || next === 'B') {
        keys.push({ name: 'word-left' });
        i += 2;
        continue;
      }
      if (next === 'f' || next === 'F') {
        keys.push({ name: 'word-right' });
        i += 2;
        continue;
      }
      if (next === 'd') {
        keys.push({ name: 'word-delete' });
        i += 2;
        continue;
      }
      if (next === '[' || next === 'O') {
        // Unknown CSI/SS3 sequence: skip it rather than inserting garbage.
        let j = i + 2;
        while (j < data.length && !/[A-Za-z~]/.test(data[j])) j++;
        i = j + 1;
        continue;
      }
      keys.push({ name: 'escape' });
      i += 1;
      continue;
    }

    if (ch === '\r') {
      flushText();
      keys.push({ name: 'return' });
      i += data[i + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (ch === '\n') {
      flushText();
      keys.push({ name: 'newline' }); // Ctrl+J
      i += 1;
      continue;
    }
    if (ch === '\t') {
      flushText();
      keys.push({ name: 'tab' });
      i += 1;
      continue;
    }
    if (ch === '\x7f' || ch === '\b') {
      flushText();
      keys.push({ name: 'backspace' });
      i += 1;
      continue;
    }
    if (ch === '\x17') {
      flushText();
      keys.push({ name: 'word-backspace' }); // Ctrl+W
      i += 1;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 32) {
      flushText();
      keys.push({ name: 'ctrl', text: String.fromCharCode(code + 96) });
      i += 1;
      continue;
    }
    text += ch;
    i += 1;
  }
  flushText();
  return keys;
}
