/**
 * Synthetic "scripts" for the terminal replay checks: small, hand-made PTY
 * output standing in for what the AI CLIs send. No real session data is used.
 * Each script says what it imitates; `expect` holds the lines and replies
 * written out by hand, for when the shipped xterm and the reference xterm
 * are wrong in the same way.
 */

export type Step =
  | { note: string; data: string }
  /** The terminal is resized between two writes (after the first is parsed). */
  | { note: string; cols: number; rows: number };

export interface Expect {
  /** Viewport rows (0 = top of the screen at the end), trailing blanks trimmed. */
  rows?: Record<number, string>;
  /** Lines that must exist somewhere in the buffer (scrollback included). */
  somewhere?: string[];
  /** Same, only when the CSI 3J stripper is in front of xterm. */
  somewhereGuarded?: string[];
  /** Lines that must NOT exist anywhere when output goes straight to xterm. */
  goneRaw?: string[];
  /** Text that must not appear in any line: sequences leaking out as text. */
  never?: string[];
  /** Replies xterm must have sent (each at least once, as one string). */
  replies?: string[];
  titles?: string[];
  type?: 'normal' | 'alternate';
  /** [x, y] of the cursor in the viewport. */
  cursor?: [number, number];
  /** Whether the cursor is shown at the end (the guard must not lose a show). */
  cursorVisible?: boolean;
  /** `[row, col, 0xRRGGBB]` of 24-bit foreground / background cells (viewport). */
  fg?: Array<[number, number, number]>;
  bg?: Array<[number, number, number]>;
  /** `[row, col, uri]` of OSC 8 link cells (viewport). */
  links?: Array<[number, number, string]>;
  /** DECSCUSR `0 q` turns blinking on in xterm; the cursor guard (blink off, as
   *  the app's default) must keep it off. */
  blinkGuarded?: boolean;
}

export interface Script {
  name: string;
  /** What real output this stands for. */
  mimics: string;
  cols: number;
  rows: number;
  /** The filters the matching tab type puts in front of xterm. */
  guards: { strip3J: boolean; holdShow: boolean };
  steps: Step[];
  expect: Expect;
}

const ESC = '\x1b';
const CSI = `${ESC}[`;
const ST = `${ESC}\\`;
const osc = (body: string, end = '\x07'): string => `${ESC}]${body}${end}`;
const at = (row: number, col: number): string => `${CSI}${row};${col}H`;

const sync = (body: string): string => `${CSI}?2026h${body}${CSI}?2026l`;

// ─── start-up queries ────────────────────────────────────────────────────

const claudeStartup: Script = {
  name: 'claude-startup',
  mimics: 'claude at start: DA1, XTVERSION and kitty keyboard queries, with its first screen in the same write',
  cols: 40,
  rows: 10,
  guards: { strip3J: false, holdShow: false },
  steps: [
    {
      note: 'queries, then the welcome box',
      data:
        `${CSI}c${CSI}>q${CSI}?u${CSI}?2004h${CSI}?25l`
        + '╭──────────────────────────────╮\r\n'
        + '│ ✻ Welcome to Claude Code!    │\r\n'
        + '│   /help for help             │\r\n'
        + '╰──────────────────────────────╯\r\n'
        + `\r\n> 안녕하세요${CSI}?25h`,
    },
    { note: 'more output after the screen', data: '\r\n? for shortcuts' },
  ],
  expect: {
    rows: {
      0: '╭──────────────────────────────╮',
      1: '│ ✻ Welcome to Claude Code!    │',
      2: '│   /help for help             │',
      3: '╰──────────────────────────────╯',
      5: '> 안녕하세요',
      6: '? for shortcuts',
    },
    replies: [`${CSI}?1;2c`],
    cursorVisible: true,
    never: ['>q', '?u', '[?', '[c'],
  },
};

const agyStartup: Script = {
  name: 'agy-startup',
  mimics: 'agy at start: synchronized-output and grapheme-cluster mode queries (DECRQM), background colour query (OSC 11), kitty keyboard query',
  cols: 40,
  rows: 10,
  guards: { strip3J: false, holdShow: true },
  steps: [
    {
      note: 'queries, then the banner',
      data:
        `${CSI}?2026$p${CSI}?2027$p${osc('11;?')}${CSI}?u`
        + 'agy ready\r\n'
        + `${CSI}38;2;110;160;255m│${CSI}0m type a message${CSI}K\r\n`
        + 'model: gemini  /  ~/proj',
    },
  ],
  expect: {
    rows: { 0: 'agy ready', 1: '│ type a message', 2: 'model: gemini  /  ~/proj' },
    replies: [`${CSI}?2026;2$y`, `${CSI}?2027;0$y`],
    fg: [[1, 0, 0x6ea0ff]],
    never: ['2026', '2027', ']11', '?u'],
  },
};

const codexStartup: Script = {
  name: 'codex-startup',
  mimics: 'codex at start (the 3.5.69 blank-tab incident): agy\'s queries plus OSC 10 colour query, cursor position report, and the DECRQM queries for bracketed paste, win32 input and ANSI mode 4',
  cols: 40,
  rows: 10,
  guards: { strip3J: true, holdShow: true },
  steps: [
    {
      note: 'modes switched on',
      data: `${CSI}?2004h${CSI}?1004h`,
    },
    {
      note: 'queries, then the first frame',
      data:
        `${CSI}?2026$p${CSI}?2027$p${osc('11;?')}${osc('10;?', ST)}${CSI}?u${CSI}6n`
        + `${CSI}?2004$p${CSI}?9001$p${CSI}4$p`
        + sync(`${CSI}?1049h${CSI}2J${at(1, 1)}codex${at(3, 1)}> Ask codex to do something${at(1, 6)}`),
    },
  ],
  expect: {
    rows: { 0: 'codex', 2: '> Ask codex to do something' },
    replies: [
      `${CSI}?2026;2$y`,
      `${CSI}?2027;0$y`,
      `${CSI}1;1R`,
      // The incident: this one threw in the 3.5.69 build and killed the tab.
      `${CSI}?2004;1$y`,
      `${CSI}?9001;0$y`,
      `${CSI}4;2$y`,
    ],
    type: 'alternate',
    never: ['2004', '9001', '$p', ']10'],
  },
};

// ─── drawing ─────────────────────────────────────────────────────────────

const syncRedraw: Script = {
  name: 'sync-redraw',
  mimics: 'codex/claude redrawing several lines of an inline frame inside synchronized output (CSI ?2026 h … l), twice',
  cols: 40,
  rows: 8,
  guards: { strip3J: true, holdShow: true },
  steps: [
    {
      note: 'frame 1',
      data: sync(
        `${CSI}?25l${at(1, 1)}${CSI}2K• Working (0s)`
        + `${at(2, 1)}${CSI}2K  └ reading files`
        + `${at(4, 1)}${CSI}2K› ${CSI}2mplan the change${CSI}22m${CSI}?25h`,
      ),
    },
    {
      note: 'frame 2 rewrites rows 1-2 and adds row 3',
      data: sync(
        `${CSI}?25l${at(1, 1)}${CSI}2K• Working (12s)`
        + `${at(2, 1)}${CSI}2K  └ editing ${CSI}1mmain.ts${CSI}22m`
        + `${at(3, 1)}${CSI}2K  └ running tests${at(4, 3)}${CSI}?25h`,
      ),
    },
  ],
  expect: {
    rows: { 0: '• Working (12s)', 1: '  └ editing main.ts', 2: '  └ running tests', 3: '› plan the change' },
    cursor: [2, 3],
    cursorVisible: true,
    never: ['2026', '[?'],
  },
};

const altScreen: Script = {
  name: 'alt-screen',
  mimics: 'a full-screen TUI entering and leaving the alternate screen (CSI ?1049 h/l) with a scroll region, between normal output',
  cols: 40,
  rows: 8,
  guards: { strip3J: false, holdShow: true },
  steps: [
    { note: 'normal screen', data: '$ ls\r\nREADME.md  src\r\n$ tui' },
    {
      note: 'alternate screen with a scroll region',
      data:
        `${CSI}?1049h${CSI}2J${at(1, 1)}ALT TITLE${CSI}2;7r${at(7, 1)}\r\nALT BODY 1\r\nALT BODY 2`
        + `${CSI}r${at(8, 1)}ALT FOOTER`,
    },
    // ConPTY style: show-cursor and the mode switch end one write (the guard
    // holds that tail back); the next write hides the cursor again.
    { note: 'leave the alternate screen after a show-cursor', data: `${CSI}?25h${CSI}?1049l` },
    { note: 'normal screen again', data: `${CSI}?25l\r\nafter tui\r\n$ ${CSI}?25h` },
  ],
  expect: {
    type: 'normal',
    cursorVisible: true,
    rows: { 0: '$ ls', 1: 'README.md  src', 2: '$ tui', 3: 'after tui', 4: '$ ' },
    never: ['ALT', '1049'],
  },
};

const codexClearHistory: Script = {
  name: 'codex-clear-history',
  mimics: 'codex trimming its inline history: CSI 2J + CSI 3J, then a redraw of only the latest frame; the 3J stripper keeps scrollback',
  cols: 60,
  rows: 6,
  guards: { strip3J: true, holdShow: true },
  steps: [
    {
      note: '20 lines of history',
      data: Array.from({ length: 20 }, (_, i) => `history line ${String(i + 1).padStart(2, '0')}\r\n`).join(''),
    },
    {
      note: 'clear screen and scrollback, redraw the latest frame',
      data:
        sync(`${CSI}2J${CSI}3J${at(1, 1)}Earlier messages are available — press ctrl+t`
          + `${at(2, 1)}• latest answer${at(4, 1)}› next question`)
        + `${CSI}?25h`,
    },
  ],
  expect: {
    rows: { 0: 'Earlier messages are available — press ctrl+t', 1: '• latest answer', 3: '› next question' },
    cursorVisible: true,
    somewhereGuarded: ['history line 01', 'history line 12'],
    goneRaw: ['history line 01', 'history line 12'],
    never: ['3J', '2J'],
  },
};

const claudeSpinner: Script = {
  name: 'claude-spinner',
  mimics: 'claude\'s spinner: ~10 frames of hide cursor, move up with relative moves, rewrite the line in 24-bit colour, move back down, show cursor',
  cols: 50,
  rows: 8,
  guards: { strip3J: false, holdShow: false },
  steps: [
    {
      note: 'spinner line, blank line, composer',
      data: `✻ Thinking…\r\n\r\n╭────────────────────────────╮\r\n│ >                          │\r\n╰────────────────────────────╯${CSI}1A\r${CSI}4C`,
    },
    ...Array.from('✻✶✳✢·✢✳✶✻✶', (glyph, i): Step => ({
      note: `spinner frame ${i + 1}`,
      data:
        `${CSI}?25l${CSI}3A\r${CSI}2K${CSI}38;2;215;119;87m${glyph}${CSI}0m Thinking… (${i + 1}s · esc to interrupt)`
        + `${CSI}3B\r${CSI}4C${CSI}?25h`,
    })),
  ],
  expect: {
    rows: {
      0: '✶ Thinking… (10s · esc to interrupt)',
      2: '╭────────────────────────────╮',
      3: '│ >                          │',
      4: '╰────────────────────────────╯',
    },
    cursor: [4, 3],
    cursorVisible: true,
    fg: [[0, 0, 0xd77757]],
  },
};

const codexTwoFrameCycle: Script = {
  name: 'codex-two-frame-cycle',
  mimics: 'codex\'s thinking animation: frame A ends with show-cursor while the cursor sits on the status row, frame B moves it back to the composer (what CursorGuard holds back); DECSCUSR 0 each frame',
  cols: 40,
  rows: 8,
  guards: { strip3J: true, holdShow: true },
  steps: Array.from({ length: 6 }, (_, i): Step[] => [
    {
      note: `cycle ${i + 1}, frame A (cursor on the status row)`,
      data: sync(`${CSI}?25l${at(2, 1)}${CSI}2K${'·∙•◦'[i % 4]} Thinking (${i}s)${CSI}0 q${CSI}?25h`),
    },
    {
      note: `cycle ${i + 1}, frame B (cursor back on the composer)`,
      data: sync(`${CSI}?25l${at(4, 3)}${CSI}0 q${CSI}?25h`),
    },
  ]).flat(),
  expect: {
    rows: { 1: '∙ Thinking (5s)' },
    cursor: [2, 3],
    cursorVisible: true,
    blinkGuarded: false,
  },
};

// ─── text ────────────────────────────────────────────────────────────────

const wideText: Script = {
  name: 'wide-text',
  mimics: 'lines mixing Hangul, emoji, box-drawing and block characters, with wide characters at the right edge and an exactly full line',
  cols: 20,
  rows: 12,
  guards: { strip3J: false, holdShow: true },
  steps: [
    { note: 'mixed Hangul and ASCII', data: '한글과 English 혼합\r\n' },
    { note: 'a wide character that does not fit in the last column', data: 'abcdefghijklmnopqrs한글\r\n' },
    { note: 'an exactly full line, then more', data: '12345678901234567890Z\r\n' },
    { note: 'emoji and a combining accent', data: '😀 ok 🚀 done\r\ncafé résumé\r\n' },
    { note: 'box and block characters', data: '┌──────────────────┐\r\n│▀▄█ 상자 ░▒▓      │\r\n└──────────────────┘\r\n' },
  ],
  expect: {
    rows: {
      0: '한글과 English 혼합',
      1: 'abcdefghijklmnopqrs',
      2: '한글',
      3: '12345678901234567890',
      4: 'Z',
      5: '😀 ok 🚀 done',
      6: 'café résumé',
      7: '┌──────────────────┐',
      8: '│▀▄█ 상자 ░▒▓      │',
      9: '└──────────────────┘',
    },
  },
};

const colorsLinksTitle: Script = {
  name: 'colors-links-title',
  mimics: '24-bit colour (semicolon and colon forms), OSC 8 hyperlinks (ST and BEL ended, with an id), OSC 0/2 titles',
  cols: 50,
  rows: 6,
  guards: { strip3J: false, holdShow: true },
  steps: [
    {
      note: 'title, colours',
      data:
        `${osc('0;AI ✻ first title')}`
        + `${CSI}38;2;255;128;0mORANGE${CSI}0m `
        + `${CSI}48;2;10;20;30m${CSI}38;2;200;210;220mDARK${CSI}0m `
        + `${CSI}38:2::1:2:3mCOLON${CSI}0m ${CSI}1;4:3;38;5;196mBOLDCURLY${CSI}0m\r\n`,
    },
    {
      note: 'links',
      data:
        `${osc('8;;https://example.com/a', ST)}docs${osc('8;;', ST)} and `
        + `${osc('8;id=l1;https://example.com/b?x=1&y=2')}site${osc('8;;')} plain\r\n`,
    },
    { note: 'second title', data: osc('2;second title', ST) + 'done' },
  ],
  expect: {
    rows: { 0: 'ORANGE DARK COLON BOLDCURLY', 1: 'docs and site plain', 2: 'done' },
    titles: ['AI ✻ first title', 'second title'],
    fg: [[0, 0, 0xff8000], [0, 7, 0xc8d2dc], [0, 12, 0x010203]],
    bg: [[0, 7, 0x0a141e]],
    links: [[1, 0, 'https://example.com/a'], [1, 9, 'https://example.com/b?x=1&y=2']],
    never: [']8', ']0', ']2', 'https'],
  },
};

const resizeMidStream: Script = {
  name: 'resize-mid-stream',
  mimics: 'the pane being narrowed and widened while a TUI keeps drawing, once inside a synchronized-output block',
  cols: 40,
  rows: 8,
  guards: { strip3J: true, holdShow: true },
  steps: [
    {
      note: 'header and long lines at 40 columns',
      data:
        '== resize test ==\r\n'
        + 'this line is longer than thirty columns of text\r\n'
        + 'short line\r\n'
        + 'another quite long line that will wrap around twice, as a test\r\n',
    },
    { note: 'narrow to 30 columns', cols: 30, rows: 8 },
    { note: 'drawing at 30 columns', data: 'after narrowing\r\n' },
    { note: 'widen to 60 columns', cols: 60, rows: 8 },
    { note: 'start a synchronized block', data: `${CSI}?2026h${CSI}?25lbefore resize in block\r\n` },
    { note: 'resize inside the block', cols: 50, rows: 6 },
    { note: 'end of the block', data: `after resize in block\r\n${CSI}?25h${CSI}?2026l` },
  ],
  expect: {
    somewhere: ['== resize test ==', 'short line', 'after narrowing', 'before resize in block', 'after resize in block'],
    rows: { 4: 'after resize in block' },
  },
};

export const SCRIPTS: Script[] = [
  claudeStartup,
  agyStartup,
  codexStartup,
  syncRedraw,
  altScreen,
  codexClearHistory,
  claudeSpinner,
  codexTwoFrameCycle,
  wideText,
  colorsLinksTitle,
  resizeMidStream,
];
