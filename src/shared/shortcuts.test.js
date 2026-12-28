const {
  SHORTCUTS,
  parseAccelerator,
  eventMatchesAccelerator,
  acceleratorsCollide,
  getShortcutById,
  getDefaultAccelerator,
  getAliasAccelerators,
} = require('./shortcuts');

const PLATFORMS = ['darwin', 'win32', 'linux'];

const keyEvent = (overrides = {}) => ({
  key: 'a',
  code: 'KeyA',
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  metaKey: false,
  ...overrides,
});

describe('shortcut registry', () => {
  test('ids are unique and entries carry the required fields', () => {
    const ids = SHORTCUTS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const entry of SHORTCUTS) {
      expect(typeof entry.id).toBe('string');
      expect(entry.description.length).toBeGreaterThan(0);
      expect(['menu', 'renderer', 'both']).toContain(entry.context);
      expect(typeof entry.category).toBe('string');
      expect(typeof entry.editable).toBe('boolean');
    }
  });

  test('every default accelerator parses on every platform', () => {
    for (const entry of SHORTCUTS) {
      for (const platform of PLATFORMS) {
        const accelerator = getDefaultAccelerator(entry, platform);
        expect(accelerator).toBeTruthy();
        expect(parseAccelerator(accelerator, platform)).not.toBeNull();
      }
    }
  });

  test('every alias accelerator parses on its platforms', () => {
    for (const entry of SHORTCUTS) {
      for (const platform of PLATFORMS) {
        for (const alias of getAliasAccelerators(entry, platform)) {
          expect(parseAccelerator(alias, platform)).not.toBeNull();
        }
      }
    }
  });

  test('getShortcutById resolves known ids and rejects unknown ones', () => {
    expect(getShortcutById('tab.new')?.description).toBe('New Tab');
    expect(getShortcutById('nope')).toBeNull();
  });

  test('platform-map defaults resolve per platform with `other` fallback', () => {
    expect(getDefaultAccelerator('history.showAll', 'darwin')).toBe('Cmd+Y');
    expect(getDefaultAccelerator('history.showAll', 'win32')).toBe('Ctrl+H');
    expect(getDefaultAccelerator('history.showAll', 'linux')).toBe('Ctrl+H');
  });

  // #277: Settings > Shortcuts was the one section on the page whose row
  // labels were Title Case, because they are the registry's `description` —
  // the same strings the application menu shows, where Title Case is the
  // macOS convention. `settingsLabel` is the sentence-case label for the
  // Settings row; `description` stays exactly as it was, so the menu,
  // docs/features.md and the docs↔registry guard below are unaffected.
  describe('settings labels are sentence case (#277)', () => {
    // Title Case → sentence case: first word untouched, the rest lowercased.
    const sentenceCased = (description) =>
      description
        .split(' ')
        .map((word, index) => (index === 0 ? word : word.toLowerCase()))
        .join(' ');

    // Entries whose Settings label legitimately keeps an inner capital (a
    // product or protocol name), and only with a proper noun to point at:
    // Agent is the product name of Freedom Agent, not a generic noun; Tor is
    // the Tor network's name (#473).
    const PROPER_NOUNS = new Set(['view.toggleAgent', 'window.newTor']);

    const settingsLabelOf = (entry) => entry.settingsLabel || entry.description;

    test('every row label is the sentence-case form of its menu label', () => {
      const drift = SHORTCUTS.filter(
        (entry) =>
          !PROPER_NOUNS.has(entry.id) && settingsLabelOf(entry) !== sentenceCased(entry.description)
      ).map((entry) => ({ id: entry.id, label: settingsLabelOf(entry) }));
      expect(drift).toEqual([]);
    });

    test('a label only differs from the menu string by case', () => {
      for (const entry of SHORTCUTS) {
        expect(settingsLabelOf(entry).toLowerCase()).toBe(entry.description.toLowerCase());
      }
    });

    test('an entry already in sentence case needs no second string', () => {
      // `Downloads` is one word, so the fallback is the whole mechanism for it.
      const bare = SHORTCUTS.filter((entry) => !entry.settingsLabel);
      expect(bare.map((entry) => entry.id)).toEqual(['downloads.show']);
      expect(settingsLabelOf(getShortcutById('downloads.show'))).toBe('Downloads');
    });

    test('the menu strings are untouched — they are what the docs guard tracks', () => {
      expect(getShortcutById('tab.new').description).toBe('New Tab');
      expect(getShortcutById('tab.new').settingsLabel).toBe('New tab');
      expect(getShortcutById('page.zoomReset').description).toBe('Actual Size');
      expect(getShortcutById('page.zoomReset').settingsLabel).toBe('Actual size');
    });
  });

  test('aliases filter by platform', () => {
    expect(getAliasAccelerators('tab.close', 'win32')).toEqual(['Ctrl+F4']);
    expect(getAliasAccelerators('tab.close', 'linux')).toEqual(['Ctrl+F4']);
    // F5 reloads on Windows and Linux; macOS leaves it alone (#1585).
    expect(getAliasAccelerators('page.reload', 'win32')).toEqual(['F5']);
    expect(getAliasAccelerators('page.reload', 'linux')).toEqual(['F5']);
    expect(getAliasAccelerators('page.reload', 'darwin')).toEqual([]);

    // A remap to F5 made before it reloaded is dropped there, with a notice,
    // and kept on macOS, where F5 stays free.
    for (const platform of ['win32', 'linux']) {
      const drops = [];
      expect(
        sanitizeOverrides({ 'view.toggleSidebar': 'F5' }, platform, {
          onDrop: (drop) => drops.push(drop),
        })
      ).toEqual({});
      expect(drops).toEqual([
        expect.objectContaining({
          id: 'view.toggleSidebar',
          conflict: expect.objectContaining({ id: 'page.reload', fixed: true }),
        }),
      ]);
    }
    expect(sanitizeOverrides({ 'view.toggleSidebar': 'F5' }, 'darwin')).toEqual({
      'view.toggleSidebar': 'F5',
    });
    expect(getAliasAccelerators('tab.close', 'darwin')).toEqual([]);
    expect(getAliasAccelerators('tab.next', 'darwin')).toEqual(['Ctrl+Tab', 'Cmd+Shift+]']);
    expect(getAliasAccelerators('tab.next', 'linux')).toEqual(['Ctrl+Tab']);
  });
});

describe('select tab by position (#717)', () => {
  const { findConflict: conflictOf, formatAccelerator: format } = require('./shortcuts');
  const SELECT_IDS = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `tab.select${n}`);
  const ALL_IDS = [...SELECT_IDS, 'tab.selectLast'];
  const primaryKey = { linux: 'ctrlKey', win32: 'ctrlKey', darwin: 'metaKey' };
  const matchingIds = (event, platform) =>
    SHORTCUTS.filter((entry) =>
      [getDefaultAccelerator(entry, platform), ...getAliasAccelerators(entry, platform)].some(
        (accelerator) => eventMatchesAccelerator(event, accelerator, platform)
      )
    ).map((entry) => entry.id);

  test('registers tab.select1…8 and tab.selectLast as remappable Tabs entries', () => {
    ALL_IDS.forEach((id) => {
      const entry = getShortcutById(id);
      expect(entry).toMatchObject({ category: 'Tabs', editable: true, context: 'renderer' });
    });
    SELECT_IDS.forEach((id, index) => {
      const n = index + 1;
      expect(getShortcutById(id)).toMatchObject({
        description: `Select Tab ${n}`,
        settingsLabel: `Select tab ${n}`,
        defaultAccelerator: `CmdOrCtrl+${n}`,
      });
    });
    expect(getShortcutById('tab.selectLast')).toMatchObject({
      description: 'Select Last Tab',
      settingsLabel: 'Select last tab',
      defaultAccelerator: 'CmdOrCtrl+9',
    });
    // Listed with the other tab shortcuts, in position order.
    const tabIds = SHORTCUTS.filter((entry) => entry.category === 'Tabs').map((entry) => entry.id);
    expect(tabIds.slice(-ALL_IDS.length)).toEqual(ALL_IDS);
  });

  test('Alt+1…9 are fixed aliases on Linux only', () => {
    ALL_IDS.forEach((id, index) => {
      expect(getAliasAccelerators(id, 'linux')).toEqual([`Alt+${index + 1}`]);
      expect(getAliasAccelerators(id, 'win32')).toEqual([]);
      expect(getAliasAccelerators(id, 'darwin')).toEqual([]);
    });
    expect(format(getDefaultAccelerator('tab.select3', 'darwin'), 'darwin')).toBe('⌘3');
    expect(format(getDefaultAccelerator('tab.selectLast', 'win32'), 'win32')).toBe('Ctrl+9');
  });

  test('each press selects exactly one position, by the physical digit key', () => {
    for (const platform of PLATFORMS) {
      for (let n = 1; n <= 9; n += 1) {
        const us = keyEvent({ key: String(n), code: `Digit${n}`, [primaryKey[platform]]: true });
        expect(matchingIds(us, platform)).toEqual([ALL_IDS[n - 1]]);
      }
      // French AZERTY: the unshifted digit row types & é " ' ( - è _ ç.
      const azerty = { 1: '&', 2: 'é', 3: '"', 4: "'", 5: '(', 7: 'è', 8: '_', 9: 'ç' };
      for (const [n, key] of Object.entries(azerty)) {
        const press = keyEvent({ key, code: `Digit${n}`, [primaryKey[platform]]: true });
        expect(matchingIds(press, platform)).toEqual([ALL_IDS[n - 1]]);
      }
      // …but the `6` key types '-', which is Zoom Out's press too; the
      // dispatchers hand it to Zoom Out (tab-switch-keys.js, tabs.js).
      const azerty6 = keyEvent({ key: '-', code: 'Digit6', [primaryKey[platform]]: true });
      expect(matchingIds(azerty6, platform)).toEqual(['tab.select6', 'page.zoomOut']);
      // Czech: the unshifted digit row types + ě š č ř ž ý á í. Only the `1`
      // key's `+` is also another binding — Zoom In's fixed `Plus` alias,
      // which does not outrank Select Tab 1 (tab-switch-keys.js, tabs.js).
      const czech = { 2: 'ě', 3: 'š', 4: 'č', 5: 'ř', 6: 'ž', 7: 'ý', 8: 'á', 9: 'í' };
      for (const [n, key] of Object.entries(czech)) {
        const press = keyEvent({ key, code: `Digit${n}`, [primaryKey[platform]]: true });
        expect(matchingIds(press, platform)).toEqual([ALL_IDS[n - 1]]);
      }
      const czech1 = keyEvent({ key: '+', code: 'Digit1', [primaryKey[platform]]: true });
      expect(matchingIds(czech1, platform)).toEqual(['tab.select1', 'page.zoomIn']);
    }
    // Alt+digit on Linux, nowhere else.
    const alt4 = keyEvent({ key: '4', code: 'Digit4', altKey: true });
    expect(matchingIds(alt4, 'linux')).toEqual(['tab.select4']);
    expect(matchingIds(alt4, 'win32')).toEqual([]);
  });

  test('get conflict checks like every other entry', () => {
    // Another shortcut cannot take Ctrl+2 or the Linux Alt+2 alias…
    expect(conflictOf('tab.new', 'Ctrl+2', {}, 'linux')).toMatchObject({
      id: 'tab.select2',
      fixed: false,
    });
    expect(conflictOf('tab.new', 'Alt+2', {}, 'linux')).toMatchObject({
      id: 'tab.select2',
      fixed: true,
    });
    // …and a select entry cannot take another's binding.
    expect(conflictOf('tab.select1', 'Ctrl+T', {}, 'linux')).toMatchObject({ id: 'tab.new' });
    expect(conflictOf('tab.select1', 'Ctrl+Alt+1', {}, 'linux')).toBeNull();
  });
});

describe('parseAccelerator', () => {
  test('resolves CmdOrCtrl to meta on macOS and ctrl elsewhere', () => {
    expect(parseAccelerator('CmdOrCtrl+T', 'darwin')).toEqual({
      key: 't',
      ctrl: false,
      alt: false,
      shift: false,
      meta: true,
    });
    expect(parseAccelerator('CmdOrCtrl+T', 'linux')).toEqual({
      key: 't',
      ctrl: true,
      alt: false,
      shift: false,
      meta: false,
    });
    expect(parseAccelerator('CommandOrControl+T', 'win32').ctrl).toBe(true);
  });

  test('parses multi-modifier combos and named keys', () => {
    expect(parseAccelerator('Ctrl+Shift+PageDown', 'linux')).toEqual({
      key: 'PageDown',
      ctrl: true,
      alt: false,
      shift: true,
      meta: false,
    });
    expect(parseAccelerator('Cmd+Alt+I', 'darwin')).toEqual({
      key: 'i',
      ctrl: false,
      alt: true,
      shift: false,
      meta: true,
    });
    expect(parseAccelerator('F11', 'win32')).toEqual({
      key: 'F11',
      ctrl: false,
      alt: false,
      shift: false,
      meta: false,
    });
  });

  test('rejects malformed accelerators', () => {
    expect(parseAccelerator('', 'linux')).toBeNull();
    expect(parseAccelerator('Ctrl+', 'linux')).toBeNull();
    expect(parseAccelerator('Ctrl+K+J', 'linux')).toBeNull();
    expect(parseAccelerator('Ctrl+Shift', 'linux')).toBeNull();
    expect(parseAccelerator(null, 'linux')).toBeNull();
  });
});

describe('eventMatchesAccelerator', () => {
  test('maps CmdOrCtrl per platform', () => {
    const cmdT = keyEvent({ key: 't', code: 'KeyT', metaKey: true });
    const ctrlT = keyEvent({ key: 't', code: 'KeyT', ctrlKey: true });

    expect(eventMatchesAccelerator(cmdT, 'CmdOrCtrl+T', 'darwin')).toBe(true);
    expect(eventMatchesAccelerator(ctrlT, 'CmdOrCtrl+T', 'darwin')).toBe(false);
    expect(eventMatchesAccelerator(ctrlT, 'CmdOrCtrl+T', 'linux')).toBe(true);
    expect(eventMatchesAccelerator(cmdT, 'CmdOrCtrl+T', 'win32')).toBe(false);
  });

  test('is strict about extra modifiers (Cmd+Shift+W is not Cmd+W)', () => {
    const cmdShiftW = keyEvent({ key: 'W', code: 'KeyW', metaKey: true, shiftKey: true });
    expect(eventMatchesAccelerator(cmdShiftW, 'CmdOrCtrl+W', 'darwin')).toBe(false);
    expect(eventMatchesAccelerator(cmdShiftW, 'CmdOrCtrl+Shift+W', 'darwin')).toBe(true);

    const ctrlAltT = keyEvent({ key: 't', code: 'KeyT', ctrlKey: true, altKey: true });
    expect(eventMatchesAccelerator(ctrlAltT, 'CmdOrCtrl+T', 'linux')).toBe(false);
  });

  test('matches letters case-insensitively (Shift produces uppercase keys)', () => {
    const upper = keyEvent({ key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
    expect(eventMatchesAccelerator(upper, 'Ctrl+Shift+T', 'linux')).toBe(true);
  });

  test('matches named keys and function keys', () => {
    expect(
      eventMatchesAccelerator(
        keyEvent({ key: 'Tab', code: 'Tab', ctrlKey: true }),
        'Ctrl+Tab',
        'linux'
      )
    ).toBe(true);
    expect(eventMatchesAccelerator(keyEvent({ key: 'F11', code: 'F11' }), 'F11', 'win32')).toBe(
      true
    );
    expect(
      eventMatchesAccelerator(
        keyEvent({ key: 'PageDown', code: 'PageDown', ctrlKey: true, shiftKey: true }),
        'Ctrl+Shift+PageDown',
        'darwin'
      )
    ).toBe(true);
  });

  test('matches shifted punctuation via the physical key code', () => {
    // On layouts where Shift+] produces '}', the physical code still says
    // BracketRight — Cmd+Shift+] must match either representation.
    const shifted = keyEvent({
      key: '}',
      code: 'BracketRight',
      metaKey: true,
      shiftKey: true,
    });
    const unshifted = keyEvent({
      key: ']',
      code: 'BracketRight',
      metaKey: true,
      shiftKey: true,
    });
    expect(eventMatchesAccelerator(shifted, 'Cmd+Shift+]', 'darwin')).toBe(true);
    expect(eventMatchesAccelerator(unshifted, 'Cmd+Shift+]', 'darwin')).toBe(true);
  });

  test('a bare modifier keydown matches nothing', () => {
    const bareShift = keyEvent({ key: 'Shift', code: 'ShiftLeft', shiftKey: true });
    expect(eventMatchesAccelerator(bareShift, 'Shift+T', 'linux')).toBe(false);
  });

  test('handles missing code gracefully (synthetic events)', () => {
    const noCode = { key: 'f', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    expect(eventMatchesAccelerator(noCode, 'CmdOrCtrl+F', 'darwin')).toBe(true);
  });
});

const {
  normalizeAccelerator,
  acceleratorFromEvent,
  validateBinding,
  getEffectiveAccelerator,
  findConflict,
  sanitizeOverrides,
  formatAccelerator,
} = require('./shortcuts');

describe('normalizeAccelerator', () => {
  test('produces a canonical modifier order and key casing', () => {
    expect(normalizeAccelerator('Shift+Ctrl+u', 'linux')).toBe('Ctrl+Shift+U');
    expect(normalizeAccelerator('CmdOrCtrl+T', 'darwin')).toBe('Cmd+T');
    expect(normalizeAccelerator('CmdOrCtrl+T', 'win32')).toBe('Ctrl+T');
    expect(normalizeAccelerator('Ctrl+PageDown', 'linux')).toBe('Ctrl+PageDown');
    expect(normalizeAccelerator('nonsense+', 'linux')).toBeNull();
  });

  test('equates spellings of the same combo', () => {
    expect(normalizeAccelerator('Command+Shift+t', 'darwin')).toBe(
      normalizeAccelerator('CmdOrCtrl+Shift+T', 'darwin')
    );
  });
});

describe('acceleratorFromEvent (recording)', () => {
  test('builds a normalized accelerator from a keydown', () => {
    expect(
      acceleratorFromEvent(
        { key: 'u', code: 'KeyU', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false },
        'linux'
      )
    ).toBe('Ctrl+Shift+U');
    expect(
      acceleratorFromEvent(
        { key: 'k', code: 'KeyK', metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        'darwin'
      )
    ).toBe('Cmd+K');
  });

  test('waits while only modifiers are held', () => {
    expect(
      acceleratorFromEvent({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }, 'linux')
    ).toBeNull();
    expect(
      acceleratorFromEvent({ key: 'Meta', code: 'MetaLeft', metaKey: true }, 'darwin')
    ).toBeNull();
  });

  test('prefers the physical key for shifted punctuation', () => {
    expect(
      acceleratorFromEvent(
        { key: '}', code: 'BracketRight', ctrlKey: true, shiftKey: true },
        'linux'
      )
    ).toBe('Ctrl+Shift+]');
  });

  test('records function keys without modifiers', () => {
    expect(acceleratorFromEvent({ key: 'F6', code: 'F6' }, 'win32')).toBe('F6');
  });
});

describe('validateBinding', () => {
  test('rejects key names Electron accelerators silently ignore', () => {
    // Dead keys / media keys / unmapped codes pass through canonicalKey
    // unchanged; Menu accepts and silently ignores such accelerators, so a
    // stored binding would look bound but never fire.
    for (const accel of ['Ctrl+Dead', 'Ctrl+AudioVolumeUp', 'Ctrl+IntlBackslash']) {
      expect(validateBinding('tab.new', accel, 'linux')).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
    // Known named keys and function keys stay bindable.
    expect(validateBinding('tab.new', 'Ctrl+PageDown', 'linux').ok).toBe(true);
    expect(validateBinding('tab.new', 'Ctrl+Up', 'linux').ok).toBe(true);
  });

  test('rejects Escape with or without modifiers, matching the recorder', () => {
    // The recorder cancels on Escape regardless of held modifiers, so no
    // Escape combo may validate through any other path either.
    for (const accel of ['Escape', 'Ctrl+Escape', 'Alt+Escape']) {
      expect(validateBinding('tab.new', accel, 'linux').ok).toBe(false);
    }
  });

  test('rejects reserved combos (quit, edit roles, F12)', () => {
    expect(validateBinding('tab.new', 'CmdOrCtrl+Q', 'darwin')).toEqual({
      ok: false,
      reason: 'reserved',
    });
    expect(validateBinding('tab.new', 'Cmd+C', 'darwin').reason).toBe('reserved');
    expect(validateBinding('tab.new', 'Ctrl+V', 'linux').reason).toBe('reserved');
    expect(validateBinding('tab.new', 'F12', 'win32').reason).toBe('reserved');
  });

  test('rejects bare characters for every scope — renderer-only included', () => {
    expect(validateBinding('tab.new', 'K', 'linux')).toEqual({
      ok: false,
      reason: 'needs-modifier',
    });
    expect(validateBinding('downloads.show', 'Shift+K', 'linux').reason).toBe('needs-modifier');
    // Renderer-only shortcuts listen globally too — bare W must not pass.
    expect(validateBinding('view.toggleSidebar', 'W', 'linux')).toEqual({
      ok: false,
      reason: 'needs-modifier',
    });
    expect(validateBinding('view.toggleSidebar', 'Shift+W', 'darwin').reason).toBe(
      'needs-modifier'
    );
    // Function keys are fine without modifiers…
    expect(validateBinding('tab.new', 'F6', 'linux').ok).toBe(true);
    expect(validateBinding('view.toggleSidebar', 'F5', 'win32').ok).toBe(true);
    // …and real modifiers make characters fine.
    expect(validateBinding('tab.new', 'Alt+K', 'linux').ok).toBe(true);
    expect(validateBinding('view.toggleSidebar', 'Ctrl+Shift+W', 'linux').ok).toBe(true);
  });

  test('rejects modifier-less named editing/navigation keys for every scope', () => {
    const namedKeys = [
      'Enter',
      'Space',
      'Backspace',
      'Delete',
      'Tab',
      'Up',
      'Down',
      'Left',
      'Right',
      'Home',
      'End',
      'PageUp',
      'PageDown',
      'Insert',
    ];
    for (const id of ['tab.new', 'downloads.show', 'view.toggleSidebar']) {
      for (const key of namedKeys) {
        expect(validateBinding(id, key, 'linux')).toEqual({
          ok: false,
          reason: 'needs-modifier',
        });
      }
    }
    // Shift alone is not a real modifier…
    expect(validateBinding('view.toggleSidebar', 'Shift+Enter', 'linux').reason).toBe(
      'needs-modifier'
    );
    // …Escape is the universal cancel/dismiss key, not bindable at all now
    // (the recorder cancels on it, so validation rejects it outright)…
    expect(validateBinding('tab.new', 'Escape', 'linux').reason).toBe('invalid');
    // …but a real modifier makes named keys fine.
    expect(validateBinding('tab.new', 'Ctrl+Enter', 'linux').ok).toBe(true);
    expect(validateBinding('view.toggleSidebar', 'Alt+Delete', 'darwin').ok).toBe(true);
  });

  test('rejects non-editable and unknown shortcuts', () => {
    expect(validateBinding('devtools.toggle', 'Ctrl+Shift+U', 'linux').reason).toBe('not-editable');
    expect(validateBinding('nope', 'Ctrl+U', 'linux').reason).toBe('unknown-shortcut');
    expect(validateBinding('tab.new', 'garbage+', 'linux').reason).toBe('invalid');
  });
});

describe('override resolution', () => {
  test('effective accelerator is override ?? default', () => {
    expect(getEffectiveAccelerator('tab.new', { 'tab.new': 'Ctrl+Shift+U' }, 'linux')).toBe(
      'Ctrl+Shift+U'
    );
    expect(getEffectiveAccelerator('tab.new', {}, 'linux')).toBe('CmdOrCtrl+T');
    expect(getEffectiveAccelerator('tab.new', null, 'darwin')).toBe('CmdOrCtrl+T');
    // Unparsable overrides are ignored, not propagated.
    expect(getEffectiveAccelerator('tab.new', { 'tab.new': '+bad+' }, 'linux')).toBe('CmdOrCtrl+T');
  });

  test('sanitizeOverrides drops junk and keeps valid remaps normalized', () => {
    const cleaned = sanitizeOverrides(
      {
        'tab.new': 'Shift+Ctrl+u', // valid → normalized
        'tab.close': 'CmdOrCtrl+W', // no-op (equals default) → dropped
        'devtools.toggle': 'Ctrl+U', // not editable → dropped
        'page.reload': 'F12', // reserved → dropped
        unknown: 'Ctrl+U', // unknown id → dropped
        'page.findInPage': 42, // not a string → dropped
        'tab.next': 'bad+', // unparsable → dropped
        'view.toggleSidebar': 'W', // bare character → dropped
        'page.hardReload': 'Enter', // bare editing key → dropped
      },
      'linux'
    );
    expect(cleaned).toEqual({ 'tab.new': 'Ctrl+Shift+U' });

    expect(sanitizeOverrides(null, 'linux')).toEqual({});
    expect(sanitizeOverrides([], 'linux')).toEqual({});
    expect(sanitizeOverrides('junk', 'linux')).toEqual({});
  });

  // A remap is recorded against the registry of the release that recorded
  // it. When a later release binds that chord to a new default (the zoom
  // entries took CmdOrCtrl+0 / += / +- , all free before), the stored
  // override is still "valid" on its own terms and both bindings then fire
  // on one press. sanitizeOverrides applies the same rule the interactive
  // remap path does: a taken chord is refused, so the override reverts.
  describe('conflict pruning of stored overrides', () => {
    // Every registry entry a single keypress would fire, primaries and fixed
    // aliases alike — more than one means the double-fire bug is back.
    const matchingIds = (event, overrides, platform = 'linux') =>
      SHORTCUTS.filter((entry) =>
        [
          getEffectiveAccelerator(entry, overrides, platform),
          ...getAliasAccelerators(entry, platform),
        ].some((accelerator) => eventMatchesAccelerator(event, accelerator, platform))
      ).map((entry) => entry.id);

    test('drops an override that a newer default has since claimed', () => {
      const drops = [];
      const cleaned = sanitizeOverrides({ 'view.focusAddressBar': 'Ctrl+0' }, 'linux', {
        onDrop: (drop) => drops.push(drop),
      });
      expect(cleaned).toEqual({});
      expect(drops).toEqual([
        {
          id: 'view.focusAddressBar',
          accelerator: 'Ctrl+0',
          // fixed: keypad 0 with NumLock on reports { key: '0', code:
          // 'Numpad0' }, which also matches the Ctrl+num0 alias (#205).
          conflict: { id: 'page.zoomReset', settingsLabel: 'Actual size', fixed: true },
        },
      ]);
      // The other two chords this PR's zoom entries took, same story.
      expect(sanitizeOverrides({ 'view.focusAddressBar': 'Ctrl+=' }, 'linux')).toEqual({});
      expect(sanitizeOverrides({ 'view.focusAddressBar': 'Ctrl+-' }, 'linux')).toEqual({});
      expect(sanitizeOverrides({ 'view.focusAddressBar': 'Cmd+0' }, 'darwin')).toEqual({});
    });

    test('drops an override sitting on another entry’s fixed alias', () => {
      const drops = [];
      // CmdOrCtrl+Plus and CmdOrCtrl+numadd are Zoom In aliases: fixed, so
      // the interactive path cannot even swap them away.
      const cleaned = sanitizeOverrides({ 'tab.new': 'Ctrl+Plus' }, 'linux', {
        onDrop: (drop) => drops.push(drop),
      });
      expect(cleaned).toEqual({});
      expect(drops[0].conflict).toEqual({
        id: 'page.zoomIn',
        settingsLabel: 'Zoom in',
        fixed: true,
      });
      expect(sanitizeOverrides({ 'tab.new': 'Ctrl+numadd' }, 'linux')).toEqual({});
    });

    test('keeps free remaps and legitimate swap pairs untouched', () => {
      const drops = [];
      const cleaned = sanitizeOverrides(
        {
          'tab.new': 'Ctrl+Shift+U', // free chord
          'page.reload': 'CmdOrCtrl+F', // swapped with…
          'page.findInPage': 'CmdOrCtrl+R', // …its partner
        },
        'linux',
        { onDrop: (drop) => drops.push(drop) }
      );
      expect(cleaned).toEqual({
        'tab.new': 'Ctrl+Shift+U',
        'page.reload': 'Ctrl+F',
        'page.findInPage': 'Ctrl+R',
      });
      expect(drops).toEqual([]);
      // An override on an entry whose old chord was freed by another
      // override is fine too: conflicts are judged on effective bindings.
      expect(
        sanitizeOverrides({ 'page.reload': 'Ctrl+Shift+U', 'tab.new': 'Ctrl+R' }, 'linux')
      ).toEqual({ 'page.reload': 'Ctrl+Shift+U', 'tab.new': 'Ctrl+R' });
    });

    test('two overrides colliding only with each other lose exactly one side', () => {
      // Only reachable by hand-editing the file — the UI refuses it. Walked
      // in registry order, so the outcome does not depend on JSON key order.
      const forward = sanitizeOverrides(
        { 'tab.new': 'Ctrl+Shift+U', 'tab.close': 'Ctrl+Shift+U' },
        'linux'
      );
      const reversed = sanitizeOverrides(
        { 'tab.close': 'Ctrl+Shift+U', 'tab.new': 'Ctrl+Shift+U' },
        'linux'
      );
      expect(forward).toEqual({ 'tab.close': 'Ctrl+Shift+U' });
      expect(reversed).toEqual(forward);
    });

    test('a pre-PR Ctrl+0 remap cannot leave two handlers on one press', () => {
      // The user-visible symptom: one Ctrl+0 press focusing the address bar
      // *and* resetting zoom, because two window keydown fallbacks matched.
      const platform = 'linux';
      const event = keyEvent({ key: '0', code: 'Digit0', ctrlKey: true });

      // Stored as-is (what the app did before this fix): two actions fire.
      expect(matchingIds(event, { 'view.focusAddressBar': 'Ctrl+0' })).toEqual([
        'page.zoomReset',
        'view.focusAddressBar',
      ]);
      // Loaded through sanitizeOverrides: exactly one.
      expect(
        matchingIds(event, sanitizeOverrides({ 'view.focusAddressBar': 'Ctrl+0' }, platform))
      ).toEqual(['page.zoomReset']);
    });

    test('a revert cascading onto an earlier-registry override drops that one too', () => {
      // Interactively legal before the zoom defaults existed: remap
      // view.focusAddressBar (registry 13) onto the then-free Ctrl+0, then
      // tab.new (registry 0) onto the Ctrl+L it freed. Dropping the first
      // hands Ctrl+L back, so a single pass — which checked tab.new before
      // the drop — would leave two handlers on one Ctrl+L press.
      const drops = [];
      const cleaned = sanitizeOverrides(
        { 'tab.new': 'Ctrl+L', 'view.focusAddressBar': 'Ctrl+0' },
        'linux',
        { onDrop: (drop) => drops.push(drop) }
      );
      expect(cleaned).toEqual({});
      expect(drops).toEqual([
        {
          id: 'view.focusAddressBar',
          accelerator: 'Ctrl+0',
          // fixed: keypad 0 with NumLock on reports { key: '0', code:
          // 'Numpad0' }, which also matches the Ctrl+num0 alias (#205).
          conflict: { id: 'page.zoomReset', settingsLabel: 'Actual size', fixed: true },
        },
        {
          id: 'tab.new',
          accelerator: 'Ctrl+L',
          conflict: {
            id: 'view.focusAddressBar',
            settingsLabel: 'Focus address bar',
            fixed: false,
          },
        },
      ]);
      // Exactly one action left on the freed chord.
      expect(matchingIds(keyEvent({ key: 'l', code: 'KeyL', ctrlKey: true }), cleaned)).toEqual([
        'view.focusAddressBar',
      ]);
      // Registry order, not JSON key order, decides — the other key order
      // gives the identical result.
      expect(
        sanitizeOverrides({ 'view.focusAddressBar': 'Ctrl+0', 'tab.new': 'Ctrl+L' }, 'linux')
      ).toEqual(cleaned);
    });

    test('the mirror direction (collider later in the registry) also settles', () => {
      // page.reload (7) drops and reverts to Ctrl+R, which view.focusAddressBar
      // (13) was remapped onto — the ordering the single pass already handled.
      const drops = [];
      const cleaned = sanitizeOverrides(
        { 'page.reload': 'Ctrl+0', 'view.focusAddressBar': 'Ctrl+R' },
        'linux',
        { onDrop: (drop) => drops.push(drop) }
      );
      expect(cleaned).toEqual({});
      expect(drops.map((drop) => drop.id)).toEqual(['page.reload', 'view.focusAddressBar']);
      expect(matchingIds(keyEvent({ key: 'r', code: 'KeyR', ctrlKey: true }), cleaned)).toEqual([
        'page.reload',
      ]);
      expect(
        sanitizeOverrides({ 'view.focusAddressBar': 'Ctrl+R', 'page.reload': 'Ctrl+0' }, 'linux')
      ).toEqual(cleaned);
    });

    test('a three-entry cascade runs to a fixpoint', () => {
      // Each drop frees a default the next-earlier entry sits on:
      // view.focusAddressBar (13) → Ctrl+L → page.reload (7) → Ctrl+R →
      // tab.new (0). Three registry walks are needed, one per link.
      const drops = [];
      const cleaned = sanitizeOverrides(
        {
          'tab.new': 'Ctrl+R',
          'page.reload': 'Ctrl+L',
          'view.focusAddressBar': 'Ctrl+0',
        },
        'linux',
        { onDrop: (drop) => drops.push(drop) }
      );
      expect(cleaned).toEqual({});
      expect(drops.map((drop) => drop.id)).toEqual([
        'view.focusAddressBar',
        'page.reload',
        'tab.new',
      ]);
      for (const [event, id] of [
        [keyEvent({ key: '0', code: 'Digit0', ctrlKey: true }), 'page.zoomReset'],
        [keyEvent({ key: 'l', code: 'KeyL', ctrlKey: true }), 'view.focusAddressBar'],
        [keyEvent({ key: 'r', code: 'KeyR', ctrlKey: true }), 'page.reload'],
        [keyEvent({ key: 't', code: 'KeyT', ctrlKey: true }), 'tab.new'],
      ]) {
        expect(matchingIds(event, cleaned)).toEqual([id]);
      }
      // Same result from the reversed JSON key order.
      expect(
        sanitizeOverrides(
          {
            'view.focusAddressBar': 'Ctrl+0',
            'page.reload': 'Ctrl+L',
            'tab.new': 'Ctrl+R',
          },
          'linux'
        )
      ).toEqual(cleaned);
    });
  });
});

describe('findConflict', () => {
  test('detects collisions with effective primaries', () => {
    expect(findConflict('tab.new', 'CmdOrCtrl+W', {}, 'darwin')).toEqual({
      id: 'tab.close',
      settingsLabel: 'Close tab',
      fixed: false,
    });
    // Overrides shift what conflicts: tab.close remapped away frees Cmd+W.
    expect(findConflict('tab.new', 'Cmd+W', { 'tab.close': 'Cmd+Shift+X' }, 'darwin')).toBeNull();
  });

  test('collisions with fixed aliases and non-editable entries are fixed', () => {
    expect(findConflict('tab.new', 'Ctrl+Tab', {}, 'linux')).toEqual({
      id: 'tab.next',
      settingsLabel: 'Next tab',
      fixed: true,
    });
    expect(findConflict('tab.new', 'Ctrl+Alt+I', {}, 'linux')).toEqual({
      id: 'devtools.toggle',
      settingsLabel: 'Developer tools',
      fixed: true,
    });
    // Ctrl+F4 alias only exists on win/linux.
    expect(findConflict('tab.new', 'Ctrl+F4', {}, 'darwin')).toBeNull();
  });

  test('no conflict for a free combo or with itself', () => {
    expect(findConflict('tab.new', 'Ctrl+Shift+U', {}, 'linux')).toBeNull();
    expect(findConflict('tab.new', 'CmdOrCtrl+T', {}, 'linux')).toBeNull();
  });

  test('equates CmdOrCtrl defaults with concrete recorded combos', () => {
    expect(findConflict('tab.close', 'Cmd+T', {}, 'darwin')?.id).toBe('tab.new');
    expect(findConflict('tab.close', 'Ctrl+T', {}, 'win32')?.id).toBe('tab.new');
    expect(findConflict('tab.close', 'Ctrl+T', {}, 'darwin')).toBeNull();
  });

  test('AI shortcuts claim no chord while AI is off', () => {
    const { sanitizeOverrides, isShortcutActive } = require('./shortcuts');
    expect(SHORTCUTS.filter((entry) => entry.requiresAi).map((entry) => entry.id)).toEqual([
      'view.toggleAgent',
      'agent.startDictation',
    ]);
    expect(isShortcutActive('view.toggleAgent', { aiEnabled: false })).toBe(false);
    expect(isShortcutActive('view.toggleAgent')).toBe(true);
    expect(isShortcutActive('tab.new', { aiEnabled: false })).toBe(true);

    expect(findConflict('tab.new', 'Ctrl+K', {}, 'linux')?.id).toBe('view.toggleAgent');
    expect(findConflict('tab.new', 'Ctrl+K', {}, 'linux', { aiEnabled: false })).toBeNull();
    expect(findConflict('tab.new', 'Ctrl+Enter', {}, 'linux', { aiEnabled: false })).toBeNull();

    // Off: both survive, the AI remap untouched for when AI is back.
    const both = { 'tab.new': 'Ctrl+Shift+Y', 'view.toggleAgent': 'Ctrl+Shift+Y' };
    expect(sanitizeOverrides(both, 'linux', { aiEnabled: false })).toEqual(both);
    // On: the same pair cannot both fire on one press.
    expect(sanitizeOverrides(both, 'linux')).toEqual({ 'view.toggleAgent': 'Ctrl+Shift+Y' });
  });
});

describe('docs/features.md keyboard shortcut list', () => {
  const fs = require('fs');
  const path = require('path');

  // The "Keyboard Shortcuts" bullet in docs/features.md is a hand-written
  // mirror of the registry, so it drifts silently (it once advertised four
  // zoom/print bindings the app has never implemented). Pin both directions:
  // nothing documented that the registry does not bind, and nothing
  // user-facing in the registry left undocumented.
  const DOC_PATH = path.join(__dirname, '..', '..', 'docs', 'features.md');
  const DOC_PLATFORMS = ['darwin', 'win32'];

  // Bullet lines of the shortcut list: `- ` + backticked accelerators joined
  // by ` / `, then `: Description`. Only the part before the colon is read,
  // so prose in the description never looks like a binding.
  const docAccelerators = () => {
    const source = fs.readFileSync(DOC_PATH, 'utf-8');
    const lines = source.split('\n');
    const start = lines.findIndex((line) => line.startsWith('- **Keyboard Shortcuts**'));
    expect(start).toBeGreaterThan(-1);

    const found = [];
    for (const line of lines.slice(start + 1)) {
      if (!line.startsWith('  - ')) break; // end of the nested list
      const bindings = line.slice(4).split(':')[0];
      const tokens = bindings.match(/`([^`]+)`/g) || [];
      found.push(...tokens.map((token) => token.slice(1, -1)));
    }
    expect(found.length).toBeGreaterThan(0);
    return found;
  };

  const registryAccelerators = (platform) => {
    const set = new Set();
    for (const entry of SHORTCUTS) {
      if (entry.devOnly) continue;
      const def = getDefaultAccelerator(entry, platform);
      if (def) set.add(normalizeAccelerator(def, platform));
      for (const alias of getAliasAccelerators(entry, platform)) {
        set.add(normalizeAccelerator(alias, platform));
      }
    }
    return set;
  };

  test('every documented binding exists in the registry', () => {
    const registry = Object.fromEntries(
      DOC_PLATFORMS.map((platform) => [platform, registryAccelerators(platform)])
    );

    for (const accelerator of docAccelerators()) {
      const matched = DOC_PLATFORMS.some((platform) =>
        registry[platform].has(normalizeAccelerator(accelerator, platform))
      );
      // A failure here means the docs promise a binding nothing implements.
      expect({ accelerator, matched }).toEqual({ accelerator, matched: true });
    }
  });

  test('every user-facing registry default is documented', () => {
    const documented = Object.fromEntries(
      DOC_PLATFORMS.map((platform) => [
        platform,
        new Set(docAccelerators().map((acc) => normalizeAccelerator(acc, platform))),
      ])
    );

    for (const entry of SHORTCUTS) {
      if (entry.devOnly) continue;
      const documentedSomewhere = DOC_PLATFORMS.some((platform) =>
        documented[platform].has(
          normalizeAccelerator(getDefaultAccelerator(entry, platform), platform)
        )
      );
      expect({ id: entry.id, documented: documentedSomewhere }).toEqual({
        id: entry.id,
        documented: true,
      });
    }
  });
});

describe('hamburger menu shortcut hints', () => {
  const fs = require('fs');
  const path = require('path');

  // src/renderer/index.html hard-codes the hint text next to each hamburger
  // menu item. A hint for a binding the app never registers is a lie the
  // user can see (Print advertised Cmd/Ctrl+P for a shortcut that does not
  // exist, which is where docs/features.md got it from). Pin every hint to
  // the registry.
  test('every data-shortcut hint is a real registry binding', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf-8');
    // `data-shortcut-other` is the hint shown off macOS (menus.js), so it only
    // has to resolve there.
    const hints = [...html.matchAll(/data-shortcut(-other)?="([^"]+)"/g)].map((m) => ({
      hint: m[2],
      offMacOnly: Boolean(m[1]),
    }));
    expect(hints.length).toBeGreaterThan(0);

    for (const platform of ['darwin', 'win32']) {
      const registry = new Set();
      for (const entry of SHORTCUTS) {
        const def = getDefaultAccelerator(entry, platform);
        if (def) registry.add(normalizeAccelerator(def, platform));
        for (const alias of getAliasAccelerators(entry, platform)) {
          registry.add(normalizeAccelerator(alias, platform));
        }
      }
      for (const { hint, offMacOnly } of hints) {
        const normalized = normalizeAccelerator(hint, platform);
        // A hint may be platform-specific (Cmd+Y is macOS-only), so it only
        // has to resolve on the platform whose modifier it names.
        const appliesHere =
          platform === 'darwin' ? !offMacOnly && !/^Ctrl\+/.test(hint) : !/^Cmd\+/.test(hint);
        if (!appliesHere) continue;
        expect({ hint, platform, known: registry.has(normalized) }).toEqual({
          hint,
          platform,
          known: true,
        });
      }
    }
  });
});

describe('formatAccelerator', () => {
  test('renders mac-style glyphs on darwin', () => {
    expect(formatAccelerator('CmdOrCtrl+Shift+K', 'darwin')).toBe('⇧⌘K');
    expect(formatAccelerator('Cmd+Alt+I', 'darwin')).toBe('⌥⌘I');
    expect(formatAccelerator('Ctrl+PageDown', 'darwin')).toBe('⌃PageDown');
    expect(formatAccelerator('F11', 'darwin')).toBe('F11');
  });

  test('renders Ctrl-style text elsewhere', () => {
    expect(formatAccelerator('CmdOrCtrl+Shift+K', 'linux')).toBe('Ctrl+Shift+K');
    expect(formatAccelerator('Ctrl+Tab', 'win32')).toBe('Ctrl+Tab');
    expect(formatAccelerator('F11', 'win32')).toBe('F11');
    expect(formatAccelerator('', 'win32')).toBe('');
  });

  test('labels keypad keys the way keyboards do, not with Electron key codes', () => {
    expect(formatAccelerator('CmdOrCtrl+numadd', 'win32')).toBe('Ctrl+Num +');
    expect(formatAccelerator('CmdOrCtrl+numsub', 'linux')).toBe('Ctrl+Num -');
    expect(formatAccelerator('CmdOrCtrl+num0', 'darwin')).toBe('⌘Num 0');
    expect(formatAccelerator('CmdOrCtrl+Plus', 'win32')).toBe('Ctrl++');
  });
});

describe('zoom binding reachability across layouts and the keypad', () => {
  // Regression cover for the alias set on page.zoom*: `=` is a shifted key on
  // several common layouts, and eventMatchesAccelerator is deliberately strict
  // about modifiers, so the bare `CmdOrCtrl+=` default can never fire there.
  // The keypad is a separate physical key set for the same reason.
  const bindings = (id, platform) => [
    getDefaultAccelerator(id, platform),
    ...getAliasAccelerators(id, platform),
  ];
  const fires = (event, id, platform) =>
    bindings(id, platform).some((accelerator) =>
      eventMatchesAccelerator(event, accelerator, platform)
    );

  // German layout: `=` is Shift+0, so the browser reports key '=' with
  // shiftKey true on the physical Digit0 key.
  const germanEquals = (modifier) =>
    keyEvent({ key: '=', code: 'Digit0', shiftKey: true, ...modifier });
  // US layout: the same chord types a literal '+'.
  const usPlus = (modifier) => keyEvent({ key: '+', code: 'Equal', shiftKey: true, ...modifier });

  test('the primary CmdOrCtrl+= binding alone cannot fire on a shifted-= layout', () => {
    // The gap the aliases exist to close — assert it directly so a future
    // change that drops them fails here rather than silently regressing.
    expect(eventMatchesAccelerator(germanEquals({ ctrlKey: true }), 'CmdOrCtrl+=', 'linux')).toBe(
      false
    );
    expect(eventMatchesAccelerator(usPlus({ ctrlKey: true }), 'CmdOrCtrl+=', 'win32')).toBe(false);
  });

  test('zoom in fires for a shifted = on every platform', () => {
    expect(fires(germanEquals({ ctrlKey: true }), 'page.zoomIn', 'linux')).toBe(true);
    expect(fires(germanEquals({ ctrlKey: true }), 'page.zoomIn', 'win32')).toBe(true);
    expect(fires(germanEquals({ metaKey: true }), 'page.zoomIn', 'darwin')).toBe(true);
    expect(fires(usPlus({ ctrlKey: true }), 'page.zoomIn', 'win32')).toBe(true);
    expect(fires(usPlus({ metaKey: true }), 'page.zoomIn', 'darwin')).toBe(true);
  });

  test('a shifted = without the Cmd/Ctrl modifier still zooms nothing', () => {
    expect(fires(germanEquals(), 'page.zoomIn', 'linux')).toBe(false);
    expect(fires(germanEquals({ altKey: true, ctrlKey: true }), 'page.zoomIn', 'linux')).toBe(
      false
    );
  });

  test('the keypad drives all three zoom actions', () => {
    const cases = [
      ['page.zoomIn', { key: '+', code: 'NumpadAdd' }],
      ['page.zoomOut', { key: '-', code: 'NumpadSubtract' }],
      ['page.zoomReset', { key: '0', code: 'Numpad0' }],
    ];
    for (const [id, key] of cases) {
      expect(fires(keyEvent({ ...key, ctrlKey: true }), id, 'linux')).toBe(true);
      expect(fires(keyEvent({ ...key, metaKey: true }), id, 'darwin')).toBe(true);
    }
    // NumLock off relabels the keypad keys; the physical code still matches.
    expect(
      fires(keyEvent({ key: 'Insert', code: 'Numpad0', ctrlKey: true }), 'page.zoomReset', 'linux')
    ).toBe(true);
  });

  test('the keypad aliases do not collide with the main-row bindings', () => {
    for (const platform of PLATFORMS) {
      expect(normalizeAccelerator('CmdOrCtrl+numsub', platform)).not.toBe(
        normalizeAccelerator('CmdOrCtrl+-', platform)
      );
      expect(findConflict('page.zoomOut', 'CmdOrCtrl+numsub', {}, platform)).toBeNull();
      // …but they are real registry bindings, so nothing else may take them.
      expect(findConflict('tab.new', 'CmdOrCtrl+numsub', {}, platform)).toEqual({
        id: 'page.zoomOut',
        settingsLabel: 'Zoom out',
        fixed: true,
      });
    }
  });

  test('a Nordic Ctrl++ matches zoom in and zoom out, so handler order decides', () => {
    // Swedish/Norwegian/Danish/Finnish put `+` unshifted on the key the US
    // layout uses for `-`, so Ctrl+`+` reports { key: '+', code: 'Minus' }:
    // it matches page.zoomIn through the `CmdOrCtrl+Plus` alias *and*
    // page.zoomOut through the `-` its physical code implies. Nothing here
    // can tell them apart — the dispatcher does, by checking zoom in first
    // (menus.js, pinned by menus.test.js). Documented here so the ambiguity
    // is visible from the registry side too.
    const nordicPlus = keyEvent({ key: '+', code: 'Minus', ctrlKey: true });
    expect(fires(nordicPlus, 'page.zoomIn', 'linux')).toBe(true);
    expect(fires(nordicPlus, 'page.zoomOut', 'linux')).toBe(true);
    expect(fires(nordicPlus, 'page.zoomReset', 'linux')).toBe(false);
  });

  test('aliases survive a user remap of the primary binding', () => {
    const overrides = { 'page.zoomIn': 'Ctrl+Shift+U' };
    expect(getEffectiveAccelerator('page.zoomIn', overrides, 'linux')).toBe('Ctrl+Shift+U');
    expect(getAliasAccelerators('page.zoomIn', 'linux')).toEqual([
      'CmdOrCtrl+Shift+=',
      'CmdOrCtrl+Plus',
      'CmdOrCtrl+numadd',
    ]);
  });
});

describe('conflicts are judged per keypress, like the matcher (#205)', () => {
  // Every registry entry a single keypress would fire, primaries and fixed
  // aliases alike.
  const matchingIds = (event, overrides, platform) =>
    SHORTCUTS.filter((entry) =>
      [
        getEffectiveAccelerator(entry, overrides, platform),
        ...getAliasAccelerators(entry, platform),
      ].some((accelerator) => eventMatchesAccelerator(event, accelerator, platform))
    ).map((entry) => entry.id);

  const primary = { linux: 'ctrlKey', win32: 'ctrlKey', darwin: 'metaKey' };
  // German: Shift+Digit0 types '=', so the browser reports key '='.
  const germanShift0 = (platform) =>
    keyEvent({ key: '=', code: 'Digit0', shiftKey: true, [primary[platform]]: true });

  test('the German press really does match both string-distinct bindings', () => {
    // The premise of the bug, asserted against the matcher itself.
    for (const platform of PLATFORMS) {
      const mod = platform === 'darwin' ? 'Cmd' : 'Ctrl';
      expect(eventMatchesAccelerator(germanShift0(platform), `${mod}+Shift+0`, platform)).toBe(
        true
      );
      expect(eventMatchesAccelerator(germanShift0(platform), 'CmdOrCtrl+Shift+=', platform)).toBe(
        true
      );
      expect(acceleratorsCollide(`${mod}+Shift+0`, 'CmdOrCtrl+Shift+=', platform)).toBe(true);
      expect(acceleratorsCollide('CmdOrCtrl+Shift+=', `${mod}+Shift+0`, platform)).toBe(true);
    }
  });

  test('acceleratorsCollide keeps modifiers and Shift level strict', () => {
    // Same keys, different modifiers: no single press matches both.
    expect(acceleratorsCollide('Ctrl+Shift+0', 'Ctrl+Alt+Shift+=', 'linux')).toBe(false);
    // Unshifted Digit0 types '0' (German/US) or 'à' (French) — never '='.
    expect(acceleratorsCollide('Ctrl+0', 'Ctrl+=', 'linux')).toBe(false);
    // Identical after normalization.
    expect(acceleratorsCollide('CmdOrCtrl+T', 'Ctrl+T', 'linux')).toBe(true);
    expect(acceleratorsCollide('CmdOrCtrl+T', 'Ctrl+T', 'darwin')).toBe(false);
    // Unrelated keys.
    expect(acceleratorsCollide('Ctrl+Shift+U', 'Ctrl+Shift+Y', 'linux')).toBe(false);
    expect(acceleratorsCollide('Ctrl+Shift+U', 'garbage++', 'linux')).toBe(false);
  });

  test('other layout swaps the matcher accepts are modelled too', () => {
    // French AZERTY: KeyA types 'q', KeyM types ','.
    expect(
      eventMatchesAccelerator(
        keyEvent({ key: 'q', code: 'KeyA', ctrlKey: true }),
        'Ctrl+Q',
        'linux'
      )
    ).toBe(true);
    expect(
      eventMatchesAccelerator(
        keyEvent({ key: 'q', code: 'KeyA', ctrlKey: true }),
        'Ctrl+A',
        'linux'
      )
    ).toBe(true);
    expect(acceleratorsCollide('Ctrl+Q', 'Ctrl+A', 'linux')).toBe(true);
    expect(acceleratorsCollide('Ctrl+M', 'Ctrl+,', 'linux')).toBe(true);
    // German QWERTZ swaps Y and Z, and only German types 'ß' on Minus —
    // pins that the German table itself is present, not just a layout
    // that shares its Shift+0 = '='.
    expect(acceleratorsCollide('Ctrl+ß', 'Ctrl+-', 'linux')).toBe(true);
    expect(acceleratorsCollide('Ctrl+Y', 'Ctrl+Z', 'linux')).toBe(true);
    // Keypad with NumLock on/off.
    expect(acceleratorsCollide('Ctrl+0', 'Ctrl+num0', 'linux')).toBe(true);
    expect(acceleratorsCollide('Ctrl+Insert', 'Ctrl+num0', 'linux')).toBe(true);
  });

  test('findConflict refuses the German chord as a fixed Zoom In collision', () => {
    for (const platform of PLATFORMS) {
      const mod = platform === 'darwin' ? 'Cmd' : 'Ctrl';
      expect(findConflict('view.focusAddressBar', `${mod}+Shift+0`, {}, platform)).toEqual({
        id: 'page.zoomIn',
        settingsLabel: 'Zoom in',
        fixed: true,
      });
    }
  });

  test('sanitizeOverrides drops a stored German-colliding override', () => {
    for (const platform of PLATFORMS) {
      const mod = platform === 'darwin' ? 'Cmd' : 'Ctrl';
      const stored = { 'view.focusAddressBar': `${mod}+Shift+0` };
      // Before: one press, two actions — the bug.
      expect(matchingIds(germanShift0(platform), stored, platform)).toEqual([
        'page.zoomIn',
        'view.focusAddressBar',
      ]);
      const drops = [];
      const cleaned = sanitizeOverrides(stored, platform, { onDrop: (d) => drops.push(d) });
      expect(cleaned).toEqual({});
      expect(drops).toEqual([
        {
          id: 'view.focusAddressBar',
          accelerator: normalizeAccelerator(`${mod}+Shift+0`, platform),
          conflict: { id: 'page.zoomIn', settingsLabel: 'Zoom in', fixed: true },
        },
      ]);
      // After: the press fires exactly one action.
      expect(matchingIds(germanShift0(platform), cleaned, platform)).toEqual(['page.zoomIn']);
    }
  });

  test('a swap is only offered when exactly one swappable binding collides', () => {
    // Keypad minus: Zoom Out's main-row default (swappable) and its fixed
    // numsub alias both fire on it — swapping could not clear the alias.
    expect(findConflict('tab.new', 'Ctrl+numsub', {}, 'linux')).toMatchObject({
      id: 'page.zoomOut',
      fixed: true,
    });
    // Two editable primaries on one German press (Ctrl+Shift+7 types '/'):
    // one swap hands only one of them a new chord.
    const overrides = { 'tab.new': 'Ctrl+Shift+7', 'page.reload': 'Ctrl+Shift+/' };
    expect(findConflict('page.findInPage', 'Ctrl+Shift+7', overrides, 'linux')).toMatchObject({
      id: 'tab.new',
      fixed: true,
    });
    // A single swappable collision stays swappable.
    expect(
      findConflict('page.findInPage', 'Ctrl+Shift+7', { 'tab.new': 'Ctrl+Shift+7' }, 'linux')
    ).toMatchObject({ id: 'tab.new', fixed: false });
  });

  test('no swap is offered when the handed-over binding collides with the new one', () => {
    // tab.new sits on Ctrl+Alt+Shift+0; recording Ctrl+Alt+Shift+= hits only
    // Reopen Closed Tab's Ctrl+Alt+Shift+Plus (US Shift+= types '+'). A swap
    // would give Reopen Closed Tab Ctrl+Alt+Shift+0 — one German press with
    // the new Ctrl+Alt+Shift+= — so sanitizeOverrides would then drop the
    // user's own new remap. Report it as not swappable instead.
    const overrides = {
      'tab.new': 'Ctrl+Alt+Shift+0',
      'tab.reopenClosed': 'Ctrl+Alt+Shift+Plus',
    };
    expect(sanitizeOverrides(overrides, 'linux')).toEqual(overrides);
    expect(findConflict('tab.new', 'Ctrl+Alt+Shift+=', overrides, 'linux')).toEqual({
      id: 'tab.reopenClosed',
      settingsLabel: 'Reopen closed tab',
      fixed: true,
    });
    // The premise: applying that swap anyway loses the new remap.
    expect(
      sanitizeOverrides(
        { 'tab.reopenClosed': 'Ctrl+Alt+Shift+0', 'tab.new': 'Ctrl+Alt+Shift+=' },
        'linux'
      )
    ).not.toHaveProperty('tab.new');
    // Control: from an unrelated previous binding the same swap stands.
    const plain = { 'tab.new': 'Ctrl+Alt+Shift+U', 'tab.reopenClosed': 'Ctrl+Alt+Shift+Plus' };
    expect(findConflict('tab.new', 'Ctrl+Alt+Shift+=', plain, 'linux')).toMatchObject({
      id: 'tab.reopenClosed',
      fixed: false,
    });
    const swapped = { 'tab.reopenClosed': 'Ctrl+Alt+Shift+U', 'tab.new': 'Ctrl+Alt+Shift+=' };
    expect(sanitizeOverrides(swapped, 'linux')).toEqual(swapped);
  });

  test('the registry ships exactly the known built-in collisions', () => {
    // Collisions between two entries' own defaults/aliases are resolved by
    // dispatch order, and findConflict lets an entry return to its default
    // over one. Pin the list so a new default that silently shares a press
    // with an existing binding fails here instead of double-firing.
    for (const platform of PLATFORMS) {
      const bindings = SHORTCUTS.flatMap((entry) =>
        [getDefaultAccelerator(entry, platform), ...getAliasAccelerators(entry, platform)].map(
          (accelerator) => [entry.id, accelerator]
        )
      );
      const collisions = [];
      for (let i = 0; i < bindings.length; i += 1) {
        for (let j = i + 1; j < bindings.length; j += 1) {
          const [idA, a] = bindings[i];
          const [idB, b] = bindings[j];
          if (idA !== idB && acceleratorsCollide(a, b, platform)) {
            collisions.push(`${idA} ${a} ~ ${idB} ${b}`);
          }
        }
      }
      // The Nordic Ctrl++ press (key '+', code 'Minus'); see the zoom
      // reachability tests above. On macOS, also the German-layout Cmd++
      // press (key '+', code 'BracketRight') against Forward's Cmd+] (#584).
      // Forward is menu-only, so no renderer keydown matcher compares the
      // two; macOS menus match key equivalents on the typed character ('+'
      // here), so that press should reach Zoom In alone. Not probed on a real
      // Mac (2026-10); Chrome binds the same two chords on macOS.
      // And the French AZERTY Cmd/Ctrl+6 press (key '-', code 'Digit6')
      // against Zoom Out's `-` (#717): the digit row is shifted there, so the
      // tab-select bindings match on the physical Digit6 code while Zoom Out
      // matches the typed '-'. Zoom Out keeps that press — a select-tab
      // binding stands down whenever the press also matches another shortcut
      // (tab-switch-keys.js and the tabs.js keydown fallback, both pinned in
      // their own tests) — since `6` is the only main-row `-` on AZERTY.
      // tab-switch-keys.js also sends Zoom Out's message itself, since from
      // a focused page the menu's Ctrl+- never fires for that key.
      // The Czech Ctrl+1 press (key '+', code 'Digit1') against Zoom In's
      // `Plus` alias: Select Tab 1 keeps it, since only another entry's own
      // binding outranks a select-tab binding, and Zoom In keeps `=` on Czech.
      // And the Czech Ctrl+= press (key '=', code 'Minus'): Zoom In's `=` on
      // the US `-` position, the same shape as the Nordic `+`; the zoom
      // keydown chain (menus.js) tries Zoom In first.
      const expected = [
        'tab.select1 CmdOrCtrl+1 ~ page.zoomIn CmdOrCtrl+Plus',
        'tab.select6 CmdOrCtrl+6 ~ page.zoomOut CmdOrCtrl+-',
        'page.zoomIn CmdOrCtrl+= ~ page.zoomOut CmdOrCtrl+-',
        'page.zoomIn CmdOrCtrl+Plus ~ page.zoomOut CmdOrCtrl+-',
      ];
      if (platform === 'darwin') expected.push('page.zoomIn CmdOrCtrl+Plus ~ nav.forward Cmd+]');
      expect(collisions).toEqual(expected);
    }
  });
});
