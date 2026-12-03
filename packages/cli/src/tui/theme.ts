import * as os from 'os';

/**
 * Design tokens: semantic colors, glyphs and breakpoints. Components use these names,
 * never raw colors or symbols, so themes and ASCII mode work everywhere.
 */

export type Breakpoint = 'xs' | 'sm' | 'md' | 'lg';

export function breakpointFor(columns: number): Breakpoint {
  if (columns < 60) return 'xs';
  if (columns < 100) return 'sm';
  if (columns < 140) return 'md';
  return 'lg';
}

export interface Theme {
  name: string;
  accent: string;
  muted: string;
  text: string;
  user: string;
  success: string;
  warning: string;
  danger: string;
  info: string;
  /** Tool names in the transcript (Read, Run, Edit…), so tool calls stand apart from replies. */
  tool: string;
  diffAdd: string;
  diffDel: string;
  border: string;
  /** Set when colors are disabled (NO_COLOR). */
  mono: boolean;
}

const DARK: Theme = {
  name: 'dark',
  accent: 'cyan',
  muted: 'gray',
  // Primary text uses the terminal's own foreground, so no theme can hide it.
  text: '',
  user: 'blueBright',
  success: 'green',
  warning: 'yellow',
  danger: 'red',
  info: 'blue',
  tool: 'magentaBright',
  diffAdd: 'green',
  diffDel: 'red',
  border: 'gray',
  mono: false,
};

const LIGHT: Theme = {
  ...DARK,
  name: 'light',
  accent: 'blue',
  user: 'blue',
  tool: 'magenta',
  muted: 'gray',
};

const HIGH_CONTRAST: Theme = {
  ...DARK,
  name: 'high-contrast',
  accent: 'cyanBright',
  muted: 'white',
  user: 'yellowBright',
  success: 'greenBright',
  danger: 'redBright',
  border: 'white',
};

const MONO: Theme = {
  ...DARK,
  name: 'mono',
  accent: '',
  muted: '',
  text: '',
  user: '',
  success: '',
  warning: '',
  danger: '',
  info: '',
  tool: '',
  diffAdd: '',
  diffDel: '',
  border: '',
  mono: true,
};

export function resolveTheme(name?: string, env: NodeJS.ProcessEnv = process.env): Theme {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return MONO;
  switch (name) {
    case 'light':
      return LIGHT;
    case 'high-contrast':
      return HIGH_CONTRAST;
    case 'mono':
      return MONO;
    default:
      return DARK;
  }
}

export interface Glyphs {
  prompt: string;
  user: string;
  assistant: string;
  tool: string;
  ok: string;
  fail: string;
  denied: string;
  warn: string;
  info: string;
  cursorBar: string;
  gutter: string;
  todo: string;
  todoActive: string;
  todoDone: string;
  arrow: string;
  ellipsis: string;
  bullet: string;
  spinner: string[];
}

const UNICODE: Glyphs = {
  prompt: '›',
  user: '❯',
  assistant: '◆',
  tool: '●',
  ok: '✓',
  fail: '✗',
  denied: '⊘',
  // Not ⚠ or ℹ: many fonts draw those as colored emoji with a different width.
  warn: '▲',
  info: '•',
  cursorBar: '▍',
  gutter: '│',
  todo: '○',
  todoActive: '◐',
  todoDone: '✓',
  arrow: '→',
  ellipsis: '…',
  bullet: '·',
  spinner: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'],
};

const ASCII: Glyphs = {
  prompt: '>',
  user: '>',
  assistant: '*',
  tool: '+',
  ok: 'ok',
  fail: 'x',
  denied: '-',
  warn: '!',
  info: 'i',
  cursorBar: '|',
  gutter: '|',
  todo: '[ ]',
  todoActive: '[~]',
  todoDone: '[x]',
  arrow: '->',
  ellipsis: '...',
  bullet: '-',
  spinner: ['-', '\\', '|', '/'],
};

/**
 * Unicode symbols unless turned off (--ascii, SHELL_AI_ASCII=1, TERM=dumb) or on a
 * Windows older than 10. Every Windows 10+ console draws the symbols used here (box
 * drawing, arrows, check marks), whichever terminal hosts it.
 */
export function useUnicode(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  release: string = os.release()
): boolean {
  if (env.SHELL_AI_ASCII === '1' || env.TERM === 'dumb') return false;
  if (platform !== 'win32') return true;
  return Number.parseInt(release.split('.')[0], 10) >= 10;
}

export function resolveGlyphs(unicode = useUnicode()): Glyphs {
  return unicode ? UNICODE : ASCII;
}
