/**
 * The hash-only warning over a tab (ledger-hash-only-notice.js; freedom-core
 * design 0016, Q23; LDG-3's PR 11): what it shows, the hashes as the
 * Ethereum app shows them, its report after two animation frames in a
 * visible window once the caution and both hashes are whole in view, its
 * Cancel (the LDG-3 plan's point 19), and its copy, which is the approvals
 * document's. The layout itself is the e2e's (ledger-hash-only-notice.spec.js).
 */

const kinds = require('../../approvals/approvals-kinds.js');

const ID = 'ab'.repeat(16);
const DOMAIN = '0x' + '1a'.repeat(31) + 'ef';
const STRUCT = '0x' + '2b'.repeat(31) + 'cd';
const NOTICE = { id: ID, site: 'https://dapp.example', domainSeparator: DOMAIN, structHash: STRUCT };

const IDS = [
  'ledger-hash-only-notice',
  'ledger-hash-only-content',
  'ledger-hash-only-caution',
  'ledger-hash-only-title',
  'ledger-hash-only-site',
  'ledger-hash-only-body',
  'ledger-hash-only-domain-label',
  'ledger-hash-only-domain',
  'ledger-hash-only-message-label',
  'ledger-hash-only-message',
  'ledger-hash-only-cancel',
];

// A box in the window, as layout would give it.
const rect = (top, height, left = 10, width = 440) => ({ top, bottom: top + height, left, right: left + width, width, height });

function element() {
  const listeners = {};
  return {
    hidden: true,
    disabled: false,
    textContent: '',
    laidOut: true,
    scrollTop: 0,
    box: rect(20, 20),
    overflow: 'visible',
    parentElement: null,
    listeners,
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
    removeEventListener: (type, fn) => {
      if (listeners[type] === fn) delete listeners[type];
    },
    click() {
      listeners.click?.();
    },
    checkVisibility() {
      return !this.hidden && this.laidOut;
    },
    getBoundingClientRect() {
      return this.box;
    },
    contains(other) {
      for (let at = other; at; at = at.parentElement) if (at === this) return true;
      return false;
    },
  };
}

async function load() {
  jest.resetModules();
  const els = Object.fromEntries(IDS.map((id) => [id, element()]));
  // As the markup nests them: the caution and the hashes' rows in the
  // notice's scrolling part, in the notice, in the chrome's body.
  const body = element();
  const appBody = element();
  const classes = new Set();
  appBody.classList = { contains: (name) => classes.has(name) };
  appBody.parentElement = body;
  const notice = els['ledger-hash-only-notice'];
  notice.parentElement = appBody;
  notice.box = rect(8, 230, 10, 460);
  const content = els['ledger-hash-only-content'];
  content.parentElement = notice;
  content.overflow = 'auto';
  content.box = rect(18, 180, 22, 436);
  els['ledger-hash-only-caution'].box = rect(18, 18, 22, 436);
  for (const id of ['ledger-hash-only-domain', 'ledger-hash-only-message']) {
    const row = element();
    row.parentElement = content;
    els[id].parentElement = row;
  }
  els['ledger-hash-only-caution'].parentElement = content;
  els['ledger-hash-only-domain'].box = rect(55, 26, 22, 436);
  els['ledger-hash-only-message'].box = rect(100, 26, 22, 436);
  const cancel = els['ledger-hash-only-cancel'];
  cancel.parentElement = notice;
  cancel.box = rect(205, 26, 390, 60);
  // What the window hits at a point: the topmost of the notice's parts
  // there, unless the test lays something over it (`cover`).
  let cover = null;
  const PARTS = ['ledger-hash-only-cancel', 'ledger-hash-only-caution', 'ledger-hash-only-domain', 'ledger-hash-only-message'];
  const within = (box, x, y) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  const elementFromPoint = (x, y) => {
    const over = cover?.(x, y);
    if (over) return over;
    const part = PARTS.map((id) => els[id]).find((node) => within(node.box, x, y));
    return part ?? (within(notice.box, x, y) ? notice : body);
  };
  const layered = [];
  const frames = [];
  let listener = null;
  const winListeners = {};
  const docListeners = {};
  const api = {
    onHashOnlyNotice: jest.fn((fn) => {
      listener = fn;
    }),
    hashOnlyNoticeShown: jest.fn(),
    cancelHashOnlyNotice: jest.fn(),
  };
  global.document = {
    getElementById: (id) => els[id] ?? null,
    querySelector: (selector) => (selector === '.app-body' ? appBody : null),
    body,
    visibilityState: 'visible',
    elementFromPoint,
    // The top layer: what the test opens there (`layer`).
    querySelectorAll: (selector) => (selector === ':popover-open, dialog:modal' ? [...layered] : []),
    addEventListener: (type, fn) => {
      docListeners[type] = fn;
    },
    removeEventListener: (type, fn) => {
      if (docListeners[type] === fn) delete docListeners[type];
    },
  };
  global.window = {
    ledger: api,
    innerWidth: 480,
    innerHeight: 275,
    getComputedStyle: (node) => ({ overflowX: node.overflow, overflowY: node.overflow }),
    addEventListener: (type, fn) => {
      winListeners[type] = fn;
    },
    removeEventListener: (type, fn) => {
      if (winListeners[type] === fn) delete winListeners[type];
    },
    requestAnimationFrame: (fn) => {
      frames.push(fn);
      return frames.length;
    },
    cancelAnimationFrame: (handle) => {
      frames[handle - 1] = null;
    },
  };
  const mod = await import('./ledger-hash-only-notice.js');
  expect(mod.initLedgerHashOnlyNotice()).toBe(true);
  // Runs the frames requested so far, one turn of painting.
  const paint = () => {
    const due = frames.splice(0, frames.length);
    for (const fn of due) fn?.();
  };
  return {
    mod,
    els,
    api,
    paint,
    send: (message) => listener(message),
    panel: (shown) => (shown ? classes.add('approvals-panel-shown') : classes.delete('approvals-panel-shown')),
    cover: (fn) => {
      cover = fn;
    },
    layer: (node) => {
      layered.length = 0;
      if (node) layered.push(node);
    },
    winListeners,
    docListeners,
  };
}

afterEach(() => {
  delete global.window;
  delete global.document;
});

describe('the notice over a tab', () => {
  test('shows the copy, the site and the two hashes as the device shows them; reported after two frames', async () => {
    const { els, api, paint, send } = await load();
    expect(els['ledger-hash-only-caution'].textContent).toBe('Ledger shows only hashes: check both');
    expect(els['ledger-hash-only-title'].textContent).toBe("This Ledger can't show the request's details");
    expect(els['ledger-hash-only-body'].textContent).toBe(
      'It will show only two hashes, not what you are signing. Check that they match the hashes shown here, ' +
        'and approve on the Ledger only if you trust this request.'
    );
    expect(els['ledger-hash-only-domain-label'].textContent).toBe('Domain hash');
    expect(els['ledger-hash-only-message-label'].textContent).toBe('Message hash');
    send(NOTICE);
    expect(els['ledger-hash-only-notice'].hidden).toBe(false);
    expect(els['ledger-hash-only-site'].textContent).toBe('From https://dapp.example');
    expect(els['ledger-hash-only-site'].hidden).toBe(false);
    expect(els['ledger-hash-only-domain'].textContent).toBe('0x' + '1A'.repeat(31) + 'EF');
    expect(els['ledger-hash-only-message'].textContent).toBe('0x' + '2B'.repeat(31) + 'CD');
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    paint();
    expect(api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
  });

  test('a hidden window, or a notice with no box, is not reported', async () => {
    const hidden = await load();
    global.document.visibilityState = 'hidden';
    hidden.send(NOTICE);
    hidden.paint();
    hidden.paint();
    expect(hidden.api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    const boxless = await load();
    boxless.els['ledger-hash-only-notice'].laidOut = false;
    boxless.send(NOTICE);
    boxless.paint();
    boxless.paint();
    expect(boxless.api.hashOnlyNoticeShown).not.toHaveBeenCalled();
  });

  test('a hash below the window is not reported; a resize that brings it into view is', async () => {
    const { els, api, paint, send, winListeners } = await load();
    els['ledger-hash-only-message'].box = rect(260, 26, 22, 436);
    send(NOTICE);
    paint();
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    expect(typeof winListeners.resize).toBe('function');
    els['ledger-hash-only-message'].box = rect(100, 26, 22, 436);
    winListeners.resize();
    expect(api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
    // Reported once: it stops looking.
    expect(winListeners.resize).toBeUndefined();
  });

  test("a hash cut off by the notice's scrolling part is not reported, though it is in the window; scrolled into it, it is", async () => {
    const { els, api, paint, send } = await load();
    // The part ends at 198: the second hash runs past it.
    els['ledger-hash-only-message'].box = rect(190, 26, 22, 436);
    send(NOTICE);
    paint();
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    els['ledger-hash-only-message'].box = rect(160, 26, 22, 436);
    els['ledger-hash-only-content'].listeners.scroll();
    expect(api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
  });

  test("while main's panel shows at the right edge, a hash under its column is not reported", async () => {
    const { els, api, paint, send, panel } = await load();
    panel(true);
    send(NOTICE);
    paint();
    paint();
    // 22 + 436 runs past 480 - 320.
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    const narrow = await load();
    narrow.panel(true);
    for (const id of ['ledger-hash-only-notice', 'ledger-hash-only-content', 'ledger-hash-only-caution', 'ledger-hash-only-domain', 'ledger-hash-only-message']) {
      const box = narrow.els[id].box;
      narrow.els[id].box = rect(box.top, box.height, 12, 136);
    }
    narrow.els['ledger-hash-only-cancel'].box = rect(205, 26, 88, 60);
    narrow.send(NOTICE);
    narrow.paint();
    narrow.paint();
    expect(narrow.api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
  });

  test('something over a hash or over Cancel, or a modal dialog that leaves the notice inert: no report until it goes', async () => {
    const { els, api, paint, send, cover, docListeners } = await load();
    const dialog = element();
    // A dialog across the middle of the window, over the hashes.
    cover((x, y) => (y > 50 && y < 150 ? dialog : null));
    send(NOTICE);
    paint();
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    // The dialog closes: its close event (caught on the way down) looks again.
    cover(null);
    expect(typeof docListeners.close).toBe('function');
    docListeners.close();
    expect(api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
    expect(docListeners.close).toBeUndefined();

    // Over Cancel alone, near one corner: still no report.
    const shelf = await load();
    const footer = element();
    const box = shelf.els['ledger-hash-only-cancel'].box;
    shelf.cover((x, y) => (x > box.right - 5 && y > box.bottom - 5 ? footer : null));
    shelf.send(NOTICE);
    shelf.paint();
    shelf.paint();
    expect(shelf.api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    // A transition that ends with it gone looks again.
    shelf.cover(null);
    shelf.docListeners.transitionend();
    expect(shelf.api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
  });

  test('an open popover over part of a hash, missing every sample point, is not reported; once it closes, it is', async () => {
    const { api, paint, send, layer, docListeners } = await load();
    // Over the middle of the second hash's second line: not its centre, nor
    // any corner.
    const menu = element();
    menu.box = rect(115, 8, 150, 100);
    layer(menu);
    send(NOTICE);
    paint();
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    layer(null);
    docListeners.toggle();
    expect(api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
  });

  test('Cancel out of the window is not reported', async () => {
    const { els, api, paint, send } = await load();
    els['ledger-hash-only-cancel'].box = rect(262, 26, 390, 60);
    send(NOTICE);
    paint();
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
  });

  test('a hidden window looks again when it shows; a notice taken down stops looking', async () => {
    const { api, paint, send, docListeners, winListeners } = await load();
    global.document.visibilityState = 'hidden';
    send(NOTICE);
    paint();
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
    global.document.visibilityState = 'visible';
    docListeners.visibilitychange();
    expect(api.hashOnlyNoticeShown).toHaveBeenCalledWith(ID);
    const gone = await load();
    global.document.visibilityState = 'hidden';
    gone.send(NOTICE);
    gone.paint();
    gone.paint();
    gone.send({ id: ID, closed: true });
    expect(gone.winListeners.resize).toBeUndefined();
    expect(gone.docListeners.visibilitychange).toBeUndefined();
    expect(winListeners.resize).toBeUndefined();
  });

  test('taken down when main says the operation ended, before it painted: no report', async () => {
    const { els, api, paint, send } = await load();
    send(NOTICE);
    paint();
    send({ id: 'cd'.repeat(16), closed: true });
    expect(els['ledger-hash-only-notice'].hidden).toBe(false);
    send({ id: ID, closed: true });
    expect(els['ledger-hash-only-notice'].hidden).toBe(true);
    expect(els['ledger-hash-only-domain'].textContent).toBe('');
    paint();
    expect(api.hashOnlyNoticeShown).not.toHaveBeenCalled();
  });

  test("its Cancel (point 19) cancels the request it shows, once", async () => {
    const { els, api, send } = await load();
    els['ledger-hash-only-cancel'].click();
    expect(api.cancelHashOnlyNotice).not.toHaveBeenCalled();
    send(NOTICE);
    els['ledger-hash-only-cancel'].click();
    expect(api.cancelHashOnlyNotice).toHaveBeenCalledWith(ID);
    expect(els['ledger-hash-only-cancel'].disabled).toBe(true);
  });

  test('a message off its shape shows nothing', async () => {
    const { mod, els, send } = await load();
    for (const bad of [
      null,
      [],
      { ...NOTICE, id: 'AB'.repeat(16) },
      { ...NOTICE, id: 'ab' },
      { ...NOTICE, domainSeparator: DOMAIN.toUpperCase() },
      { ...NOTICE, structHash: '0x12' },
      { ...NOTICE, domainSeparator: 7 },
    ]) {
      expect(mod.checkNotice(bad)).toBeNull();
      send(bad);
    }
    expect(els['ledger-hash-only-notice'].hidden).toBe(true);
    expect(mod.checkNotice({ ...NOTICE, site: null })).toMatchObject({ site: null, closed: false });
  });

  test("its copy and hash format are the approvals document's", async () => {
    const { mod } = await load();
    expect(mod.HASH_ONLY_COPY).toEqual(kinds.HASH_ONLY_COPY);
    expect(mod.deviceHash(DOMAIN)).toBe(kinds.deviceHash(DOMAIN));
  });
});

describe("the approvals document's hash-only message", () => {
  const HANDLE = 'f'.repeat(64);
  test('checked: a warning to show, or one to take down; anything else is nothing', () => {
    const shown = { handle: HANDLE, warning: 3, domainSeparator: DOMAIN, structHash: STRUCT };
    expect(kinds.checkHashOnly(shown)).toEqual(shown);
    expect(kinds.checkHashOnly({ handle: HANDLE, warning: null })).toEqual({ handle: HANDLE, warning: null });
    for (const bad of [
      null,
      { ...shown, handle: 'F'.repeat(64) },
      { ...shown, warning: 0 },
      { ...shown, warning: '3' },
      { ...shown, domainSeparator: DOMAIN.toUpperCase() },
      { ...shown, structHash: undefined },
      { ...shown, extra: 1 },
      { handle: HANDLE, warning: null, extra: 1 },
    ]) {
      expect(kinds.checkHashOnly(bad)).toBeNull();
    }
    expect(kinds.deviceHash(DOMAIN)).toBe('0x' + '1A'.repeat(31) + 'EF');
  });
});
