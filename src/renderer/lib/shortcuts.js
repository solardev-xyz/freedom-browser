/**
 * Keyboard Shortcut Registry + matcher (Renderer)
 *
 * ESM mirror of src/shared/shortcuts.js plus the renderer-side state that
 * keydown handlers resolve through. The shared file is CommonJS and cannot
 * be imported directly by the renderer (script type="module" context with
 * no Node require). Both implementations MUST stay in sync; drift is
 * guarded against by src/renderer/lib/shortcuts.test.js which asserts the
 * registries are identical and the matchers agree across a battery of
 * accelerator/event/platform combinations.
 *
 * Renderer usage:
 *   initShortcuts();                      // once, at chrome startup
 *   matchesShortcut(event, 'tab.new');    // inside keydown handlers
 *
 * matchesShortcut checks the shortcut's effective primary accelerator
 * (user override, else registry default — kept live via settings:updated)
 * plus its fixed aliases.
 */

// ── Registry (mirror of src/shared/shortcuts.js — keep in sync) ─────────

export const SHORTCUTS = [
  // Tabs
  {
    id: 'tab.new',
    description: 'New Tab',
    settingsLabel: 'New tab',
    defaultAccelerator: 'CmdOrCtrl+T',
    context: 'both',
    category: 'Tabs',
    editable: true,
  },
  {
    id: 'tab.close',
    description: 'Close Tab',
    settingsLabel: 'Close tab',
    defaultAccelerator: 'CmdOrCtrl+W',
    aliases: [{ accelerator: 'Ctrl+F4', platforms: ['win32', 'linux'] }],
    context: 'both',
    category: 'Tabs',
    editable: true,
    // Cmd/Ctrl+W is deep muscle memory and doubles as the close-window
    // gesture elsewhere in the OS — rebinding deserves a caution.
    warnOnEdit: true,
  },
  {
    id: 'tab.reopenClosed',
    description: 'Reopen Closed Tab',
    settingsLabel: 'Reopen closed tab',
    defaultAccelerator: 'CmdOrCtrl+Shift+T',
    context: 'both',
    category: 'Tabs',
    editable: true,
  },
  {
    id: 'tab.next',
    description: 'Next Tab',
    settingsLabel: 'Next tab',
    defaultAccelerator: 'Ctrl+PageDown',
    aliases: [{ accelerator: 'Ctrl+Tab' }, { accelerator: 'Cmd+Shift+]', platforms: ['darwin'] }],
    context: 'both',
    category: 'Tabs',
    editable: true,
  },
  {
    id: 'tab.previous',
    description: 'Previous Tab',
    settingsLabel: 'Previous tab',
    defaultAccelerator: 'Ctrl+PageUp',
    aliases: [
      { accelerator: 'Ctrl+Shift+Tab' },
      { accelerator: 'Cmd+Shift+[', platforms: ['darwin'] },
    ],
    context: 'both',
    category: 'Tabs',
    editable: true,
  },
  {
    id: 'tab.moveRight',
    description: 'Move Tab Right',
    settingsLabel: 'Move tab right',
    defaultAccelerator: 'Ctrl+Shift+PageDown',
    context: 'both',
    category: 'Tabs',
    editable: true,
  },
  {
    id: 'tab.moveLeft',
    description: 'Move Tab Left',
    settingsLabel: 'Move tab left',
    defaultAccelerator: 'Ctrl+Shift+PageUp',
    context: 'both',
    category: 'Tabs',
    editable: true,
  },
  // Select a tab by position, as in Chrome: Cmd/Ctrl+1…8 pick tab 1–8 (a
  // position past the last tab does nothing), Cmd/Ctrl+9 always picks the
  // last tab. Chrome on Linux also accepts Alt+1…9. The accelerator key is
  // the digit, and the matcher also accepts the physical Digit1…Digit9 key
  // code, so layouts whose digits sit behind Shift (French AZERTY, where the
  // unshifted keys type & é " ' …) still reach them without Shift, the same
  // way Chrome does (#717). No menu item — like Chrome, they are claimed in
  // the browser process before any page sees them (tab-switch-keys.js), with
  // a keydown fallback in the chrome renderer (tabs.js).
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((position) => ({
    id: `tab.select${position}`,
    description: `Select Tab ${position}`,
    settingsLabel: `Select tab ${position}`,
    defaultAccelerator: `CmdOrCtrl+${position}`,
    aliases: [{ accelerator: `Alt+${position}`, platforms: ['linux'] }],
    context: 'renderer',
    category: 'Tabs',
    editable: true,
  })),
  {
    id: 'tab.selectLast',
    description: 'Select Last Tab',
    settingsLabel: 'Select last tab',
    defaultAccelerator: 'CmdOrCtrl+9',
    aliases: [{ accelerator: 'Alt+9', platforms: ['linux'] }],
    context: 'renderer',
    category: 'Tabs',
    editable: true,
  },

  // Page
  {
    id: 'page.reload',
    description: 'Reload This Page',
    settingsLabel: 'Reload this page',
    defaultAccelerator: 'CmdOrCtrl+R',
    // F5 reloads in every Windows and Linux browser (#1585). Not on macOS,
    // where Chrome and Safari leave F5 alone and Cmd+R is the reload key.
    aliases: [{ accelerator: 'F5', platforms: ['win32', 'linux'] }],
    context: 'both',
    category: 'Page',
    editable: true,
  },
  {
    id: 'page.hardReload',
    description: 'Force Reload This Page',
    settingsLabel: 'Force reload this page',
    defaultAccelerator: 'CmdOrCtrl+Shift+R',
    context: 'both',
    category: 'Page',
    editable: true,
  },
  {
    id: 'page.findInPage',
    description: 'Find in Page',
    settingsLabel: 'Find in page',
    defaultAccelerator: 'CmdOrCtrl+F',
    context: 'both',
    category: 'Page',
    editable: true,
  },
  // Zoom acts on the active <webview>, not the chrome — hence custom View
  // items rather than Electron's zoomIn/zoomOut/resetZoom roles, which
  // step zoomLevel on the focused webContents and would bypass both this
  // registry and the hamburger menu's zoom readout.
  //
  // Zoom is the first binding to sit on punctuation that is not reachable
  // unshifted on every layout, so it carries the aliases mainstream
  // browsers bind (see the alias notes on each entry). Aliases are hidden
  // View-menu rows, so the visible menu still shows one row per action.
  {
    id: 'page.zoomIn',
    description: 'Zoom In',
    settingsLabel: 'Zoom in',
    defaultAccelerator: 'CmdOrCtrl+=',
    // `=` is a shifted key on many layouts (German, Spanish, Italian, Swiss
    // and the Nordic ones all put it on Shift+0 — French does not: there `=`
    // is unshifted and the *digits* are shifted, which `Digit0` already
    // covers), and
    // eventMatchesAccelerator demands an exact modifier match, so the bare
    // `CmdOrCtrl+=` binding can never fire there. `CmdOrCtrl+Shift+=` is
    // also the chord a US-layout user presses for a literal `+`. `Plus`
    // covers layouts where `+` is unshifted (Nordic), and `numadd` the
    // numeric keypad, which Electron treats as a distinct key.
    aliases: [
      { accelerator: 'CmdOrCtrl+Shift+=' },
      { accelerator: 'CmdOrCtrl+Plus' },
      { accelerator: 'CmdOrCtrl+numadd' },
    ],
    context: 'both',
    category: 'Page',
    editable: true,
  },
  {
    id: 'page.zoomOut',
    description: 'Zoom Out',
    settingsLabel: 'Zoom out',
    defaultAccelerator: 'CmdOrCtrl+-',
    // Keypad minus is a distinct key to Electron's accelerator parser, so
    // the main-row binding above does not cover it.
    aliases: [{ accelerator: 'CmdOrCtrl+numsub' }],
    context: 'both',
    category: 'Page',
    editable: true,
  },
  {
    id: 'page.zoomReset',
    description: 'Actual Size',
    settingsLabel: 'Actual size',
    defaultAccelerator: 'CmdOrCtrl+0',
    // Keypad zero, for the same reason as Zoom Out's keypad alias.
    aliases: [{ accelerator: 'CmdOrCtrl+num0' }],
    context: 'both',
    category: 'Page',
    editable: true,
  },

  // Navigation
  {
    id: 'view.focusAddressBar',
    description: 'Focus Address Bar',
    settingsLabel: 'Focus address bar',
    defaultAccelerator: 'CmdOrCtrl+L',
    context: 'both',
    category: 'Navigation',
    editable: true,
  },
  // Back/Forward follow Chrome's per-platform chords: Cmd+[ / Cmd+] on macOS,
  // Alt+Left / Alt+Right elsewhere. Menu-owned (History menu), like Show All
  // History below.
  {
    id: 'nav.back',
    description: 'Back',
    settingsLabel: 'Back',
    defaultAccelerator: { darwin: 'Cmd+[', other: 'Alt+Left' },
    context: 'menu',
    category: 'Navigation',
    editable: true,
  },
  {
    id: 'nav.forward',
    description: 'Forward',
    settingsLabel: 'Forward',
    defaultAccelerator: { darwin: 'Cmd+]', other: 'Alt+Right' },
    context: 'menu',
    category: 'Navigation',
    editable: true,
  },
  {
    id: 'history.showAll',
    description: 'Show All History',
    settingsLabel: 'Show all history',
    defaultAccelerator: { darwin: 'Cmd+Y', other: 'Ctrl+H' },
    context: 'menu',
    category: 'Navigation',
    editable: true,
  },
  {
    id: 'downloads.show',
    description: 'Downloads',
    defaultAccelerator: 'CmdOrCtrl+Shift+J',
    context: 'menu',
    category: 'Navigation',
    editable: true,
  },

  // Window
  {
    id: 'window.new',
    description: 'New Window',
    settingsLabel: 'New window',
    defaultAccelerator: 'CmdOrCtrl+N',
    context: 'menu',
    category: 'Window',
    editable: true,
  },
  {
    id: 'window.newPrivate',
    description: 'New Private Window',
    settingsLabel: 'New private window',
    defaultAccelerator: 'CmdOrCtrl+Shift+N',
    // 'both': enforced by the native menu accelerator AND by the renderer
    // keydown fallback (tabs.js, via matchesShortcut) — the fallback exists
    // for the Linux frameless / auto-hidden-menu-bar setups where the menu
    // accelerator never reaches the app. Mirror of src/shared/shortcuts.js.
    context: 'both',
    category: 'Window',
    editable: true,
  },
  {
    id: 'window.newTor',
    description: 'New Tor Window',
    settingsLabel: 'New Tor window',
    // Brave's keys for its own Tor window. Mirror of src/shared/shortcuts.js.
    defaultAccelerator: { darwin: 'Cmd+Alt+N', other: 'Alt+Shift+N' },
    context: 'both',
    category: 'Window',
    editable: true,
  },
  {
    id: 'view.fullscreen',
    description: 'Toggle Full Screen',
    settingsLabel: 'Toggle full screen',
    defaultAccelerator: 'F11',
    context: 'both',
    category: 'Window',
    editable: true,
  },
  {
    id: 'view.hideToolbars',
    description: 'Hide Toolbars',
    settingsLabel: 'Hide toolbars',
    // A menu accelerator takes its chord before the page sees it, and every
    // short chord is some web app's: this one is VS Code's Run and Debug in
    // vscode.dev/github.dev (and bookmark-all-tabs in Chrome and Firefox,
    // which Freedom does not have). Picked over Cmd/Ctrl+Shift+F (search in
    // files in web IDEs) and the four-key Cmd/Ctrl+Alt+Shift+F as the
    // trade-off; anyone it gets in the way of can remap it in Settings.
    defaultAccelerator: 'CmdOrCtrl+Shift+D',
    context: 'both',
    category: 'Window',
    editable: true,
  },
  {
    id: 'view.toggleBookmarksBar',
    description: 'Toggle Bookmarks Bar',
    settingsLabel: 'Toggle bookmarks bar',
    defaultAccelerator: 'CmdOrCtrl+Shift+B',
    context: 'menu',
    category: 'Window',
    editable: true,
  },
  {
    id: 'view.toggleSidebar',
    description: 'Toggle Wallet Sidebar',
    settingsLabel: 'Toggle wallet sidebar',
    defaultAccelerator: 'CmdOrCtrl+Shift+W',
    context: 'renderer',
    category: 'Window',
    editable: true,
  },
  {
    id: 'view.toggleAgent',
    description: 'Show Agent',
    settingsLabel: 'Show Agent',
    defaultAccelerator: 'CmdOrCtrl+K',
    // Enforced twice: the View menu accelerator covers a focused page, the
    // renderer keydown covers focus already in the chrome.
    context: 'both',
    category: 'Window',
    editable: true,
    requiresAi: true,
  },

  // Agent composer only: never intercept this chord in a page or another form.
  {
    id: 'agent.startDictation',
    description: 'Start Dictation',
    settingsLabel: 'Start dictation',
    defaultAccelerator: 'CmdOrCtrl+Enter',
    context: 'renderer',
    category: 'Agent',
    editable: true,
    requiresAi: true,
  },

  // Developer
  {
    id: 'devtools.toggle',
    description: 'Developer Tools',
    settingsLabel: 'Developer tools',
    defaultAccelerator: 'CmdOrCtrl+Alt+I',
    aliases: [{ accelerator: 'Ctrl+Shift+I' }, { accelerator: 'F12' }],
    context: 'both',
    category: 'Developer',
    // F12 / DevTools bindings are part of the reserved set — not remappable.
    editable: false,
  },
  {
    id: 'devtools.toggleApp',
    description: 'App Developer Tools',
    settingsLabel: 'App developer tools',
    defaultAccelerator: 'CmdOrCtrl+Shift+Alt+I',
    context: 'menu',
    category: 'Developer',
    // Dev-build-only menu entry; never shown as remappable and hidden
    // from the Shortcuts settings page in packaged builds.
    editable: false,
    devOnly: true,
  },
];

// ── Accelerator parsing / matching (mirror — keep in sync) ──────────────

const MODIFIER_TOKENS = {
  ctrl: 'ctrl',
  control: 'ctrl',
  alt: 'alt',
  option: 'alt',
  shift: 'shift',
  cmd: 'meta',
  command: 'meta',
  meta: 'meta',
  super: 'meta',
};

// Numeric-keypad KeyboardEvent.code → Electron's own accelerator spelling
// for that key. The keypad is a separate physical key set as far as the
// accelerator parser is concerned: a `CmdOrCtrl+-` menu accelerator never
// fires for keypad minus, so bindings that want both carry a `num*` alias
// next to the main-row one.
const NUMPAD_CODE_KEYS = {
  NumpadAdd: 'numadd',
  NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult',
  NumpadDivide: 'numdiv',
  NumpadDecimal: 'numdec',
  Numpad0: 'num0',
  Numpad1: 'num1',
  Numpad2: 'num2',
  Numpad3: 'num3',
  Numpad4: 'num4',
  Numpad5: 'num5',
  Numpad6: 'num6',
  Numpad7: 'num7',
  Numpad8: 'num8',
  Numpad9: 'num9',
};

const KEY_ALIASES = {
  esc: 'Escape',
  escape: 'Escape',
  return: 'Enter',
  enter: 'Enter',
  space: 'Space',
  spacebar: 'Space',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'Up',
  arrowup: 'Up',
  down: 'Down',
  arrowdown: 'Down',
  left: 'Left',
  arrowleft: 'Left',
  right: 'Right',
  arrowright: 'Right',
  plus: 'Plus',
  // Keypad keys keep Electron's own spelling; listed here so canonicalKey
  // normalizes their case and isRecognizedKey accepts them.
  ...Object.fromEntries(Object.values(NUMPAD_CODE_KEYS).map((key) => [key, key])),
};

const CODE_BASE_KEYS = {
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Semicolon: ';',
  Quote: "'",
  Backquote: '`',
  Backslash: '\\',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
};

export function canonicalKey(rawKey) {
  if (rawKey === undefined || rawKey === null || rawKey === '') return null;
  const raw = String(rawKey);
  if (raw.length === 1) {
    if (raw === ' ') return 'Space';
    if (raw === '+') return 'Plus';
    return raw.toLowerCase();
  }
  const lower = raw.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^f([1-9]|1\d|2[0-4])$/.test(lower)) return lower.toUpperCase();
  // Unknown named key (media keys, etc.) — keep as-is so it still compares
  // consistently between accelerator strings and KeyboardEvent.key.
  return raw;
}

export function parseAccelerator(accelerator, platform) {
  if (typeof accelerator !== 'string' || accelerator.length === 0) return null;
  const parts = accelerator.split('+');
  const parsed = { key: null, ctrl: false, alt: false, shift: false, meta: false };

  for (const part of parts) {
    if (part === '') return null;
    const token = part.toLowerCase();
    if (token === 'cmdorctrl' || token === 'commandorcontrol') {
      if (platform === 'darwin') parsed.meta = true;
      else parsed.ctrl = true;
      continue;
    }
    if (MODIFIER_TOKENS[token]) {
      parsed[MODIFIER_TOKENS[token]] = true;
      continue;
    }
    if (parsed.key !== null) return null; // two non-modifier keys
    parsed.key = canonicalKey(part);
  }

  if (!parsed.key) return null;
  return parsed;
}

export function eventKeyCandidates(event) {
  const candidates = new Set();
  const fromKey = canonicalKey(event?.key);
  if (fromKey && !['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'].includes(String(event.key))) {
    candidates.add(fromKey);
  }
  const code = event?.code;
  if (typeof code === 'string') {
    if (CODE_BASE_KEYS[code]) {
      candidates.add(CODE_BASE_KEYS[code]);
    } else if (/^Key[A-Z]$/.test(code)) {
      candidates.add(code.slice(3).toLowerCase());
    } else if (/^Digit\d$/.test(code)) {
      candidates.add(code.slice(5));
    } else if (NUMPAD_CODE_KEYS[code]) {
      candidates.add(NUMPAD_CODE_KEYS[code]);
    }
  }
  return candidates;
}

export function eventMatchesAccelerator(event, accelerator, platform) {
  const parsed = parseAccelerator(accelerator, platform);
  if (!parsed || !event) return false;

  if (Boolean(event.ctrlKey) !== parsed.ctrl) return false;
  if (Boolean(event.altKey) !== parsed.alt) return false;
  if (Boolean(event.shiftKey) !== parsed.shift) return false;
  if (Boolean(event.metaKey) !== parsed.meta) return false;

  return eventKeyCandidates(event).has(parsed.key);
}

// The only keys safe to bind without a real modifier: function keys never
// type or edit text, so a bare binding cannot fire mid-typing. Everything
// else — printable characters and named editing/navigation keys (Enter,
// Space, Backspace, Delete, Tab, arrows, Home/End/Page keys, …) — needs
// Ctrl/Alt/Cmd. Escape is deliberately not allowlisted: it is the
// universal cancel/dismiss gesture inside dialogs and text fields.
const SAFE_BARE_KEY_RE = /^F([1-9]|1\d|2[0-4])$/;

/**
 * True when `accelerator` would fire while the user is typing if bound
 * as-is: no real modifier (Ctrl/Alt/Cmd — Shift alone does not count) and
 * a key outside the safe-bare allowlist. Applies to every action scope;
 * renderer-only shortcuts listen globally too.
 */
export function acceleratorNeedsModifier(accelerator, platform) {
  const parsed = parseAccelerator(accelerator, platform);
  if (!parsed) return false;
  if (parsed.ctrl || parsed.alt || parsed.meta) return false;
  return !SAFE_BARE_KEY_RE.test(parsed.key);
}

export function getShortcutById(id) {
  return SHORTCUTS.find((entry) => entry.id === id) || null;
}

export function getDefaultAccelerator(entryOrId, platform) {
  const entry = typeof entryOrId === 'string' ? getShortcutById(entryOrId) : entryOrId;
  if (!entry) return null;
  const def = entry.defaultAccelerator;
  if (typeof def === 'string') return def;
  if (def && typeof def === 'object') return def[platform] || def.other || null;
  return null;
}

export function getAliasAccelerators(entryOrId, platform) {
  const entry = typeof entryOrId === 'string' ? getShortcutById(entryOrId) : entryOrId;
  if (!entry || !Array.isArray(entry.aliases)) return [];
  return entry.aliases
    .filter((alias) => !alias.platforms || alias.platforms.includes(platform))
    .map((alias) => alias.accelerator);
}

// ── Display formatting (mirror of src/shared/shortcuts.js) ──────────────

const MAC_MODIFIER_GLYPHS = { ctrl: '⌃', alt: '⌥', shift: '⇧', meta: '⌘' };
const MAC_KEY_GLYPHS = {
  Left: '←',
  Right: '→',
  Up: '↑',
  Down: '↓',
  Enter: '↩',
  Backspace: '⌫',
  Delete: '⌦',
  Escape: '⎋',
  Tab: '⇥',
  Plus: '+',
};

// Electron's `num*` key codes read like internals in Settings > Shortcuts,
// so show them the way keyboards label them: 'Num +', 'Num 0', …
const NUMPAD_SYMBOLS = { add: '+', sub: '-', mult: '*', div: '/', dec: '.' };
function numpadKeyLabel(key) {
  const match = /^num(\d|add|sub|mult|div|dec)$/.exec(key);
  if (!match) return null;
  return `Num ${NUMPAD_SYMBOLS[match[1]] || match[1]}`;
}

/**
 * Human-readable binding: mac-style glyph run ('⌘⇧K') on darwin,
 * 'Ctrl+Shift+K' elsewhere. Returns '' for unparsable input.
 */
export function formatAccelerator(accelerator, platform) {
  const parsed = parseAccelerator(accelerator, platform);
  if (!parsed) return '';
  const key =
    numpadKeyLabel(parsed.key) || (parsed.key.length === 1 ? parsed.key.toUpperCase() : parsed.key);

  if (platform === 'darwin') {
    let out = '';
    if (parsed.ctrl) out += MAC_MODIFIER_GLYPHS.ctrl;
    if (parsed.alt) out += MAC_MODIFIER_GLYPHS.alt;
    if (parsed.shift) out += MAC_MODIFIER_GLYPHS.shift;
    if (parsed.meta) out += MAC_MODIFIER_GLYPHS.meta;
    return out + (MAC_KEY_GLYPHS[key] || key);
  }

  const parts = [];
  if (parsed.ctrl) parts.push('Ctrl');
  if (parsed.alt) parts.push('Alt');
  if (parsed.shift) parts.push('Shift');
  if (parsed.meta) parts.push('Super');
  parts.push(key === 'Plus' ? '+' : key);
  return parts.join('+');
}

// ── Renderer-side state ─────────────────────────────────────────────────

const detectPlatform = () => {
  const nav = globalThis.navigator;
  const probe = `${nav?.platform || ''} ${nav?.userAgent || ''}`.toLowerCase();
  if (probe.includes('mac')) return 'darwin';
  if (probe.includes('win')) return 'win32';
  return 'linux';
};

const state = {
  platform: null, // resolved lazily so tests can configure before first use
  overrides: {}, // shortcut id → accelerator string (user remaps)
};

const getPlatform = () => {
  if (!state.platform) state.platform = detectPlatform();
  return state.platform;
};

const applySettings = (settings) => {
  const raw = settings?.shortcutOverrides;
  state.overrides = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
};

/**
 * Configure the module explicitly (unit tests, or callers that already
 * know the platform). Any field may be omitted.
 */
export const configureShortcuts = ({ platform, overrides } = {}) => {
  if (platform) state.platform = platform;
  if (overrides !== undefined) applySettings({ shortcutOverrides: overrides });
};

/**
 * Load the current overrides and keep them live. Safe to call in
 * environments without electronAPI (overrides simply stay empty).
 */
export const initShortcuts = () => {
  window.electronAPI
    ?.getSettings?.()
    .then((settings) => applySettings(settings))
    .catch(() => {});
  // Preload re-dispatches main's settings:updated broadcast as a window
  // CustomEvent — remaps apply live, no restart needed.
  window.addEventListener?.('settings:updated', (event) => applySettings(event.detail));
};

/**
 * Effective primary accelerator for a shortcut: user override, else the
 * registry default for this platform.
 */
export const getEffectiveAccelerator = (id) => {
  const override = state.overrides[id];
  if (typeof override === 'string' && override) return override;
  return getDefaultAccelerator(id, getPlatform());
};

// True for events originating in editable UI — inputs, textareas, selects,
// contenteditable regions — where modifier-less bindings must never fire.
const isEditableEventTarget = (target) => {
  if (!target || typeof target !== 'object') return false;
  if (target.isContentEditable === true) return true;
  const tag = typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
  return tag === 'input' || tag === 'textarea' || tag === 'select';
};

/**
 * True when a keydown event matches the shortcut's effective primary
 * accelerator or one of its fixed aliases. Keydown handlers resolve every
 * shortcut through this so user remaps apply without a restart.
 *
 * Defense in depth: validation and sanitizeOverrides already reject
 * modifier-less typing/editing keys, but should one still reach the
 * renderer (stale store, out-of-band settings edit), it is ignored while
 * the user is typing in an editable target.
 */
export const matchesShortcut = (event, id) => matchesBinding(event, id, true);

/**
 * True when a keydown event matches the shortcut's own binding — the user's
 * remap, else the registry default — leaving its fixed aliases out. Used
 * where a press two entries share goes to the one it is the binding of
 * (Select Tab N vs. a zoom key on some layouts, tabs.js).
 */
export const matchesOwnBinding = (event, id) => matchesBinding(event, id, false);

const matchesBinding = (event, id, withAliases) => {
  const platform = getPlatform();
  const editable = isEditableEventTarget(event?.target);
  const matches = (accelerator) =>
    Boolean(accelerator) &&
    eventMatchesAccelerator(event, accelerator, platform) &&
    !(editable && acceleratorNeedsModifier(accelerator, platform));
  if (matches(getEffectiveAccelerator(id))) return true;
  return withAliases && getAliasAccelerators(id, platform).some(matches);
};
