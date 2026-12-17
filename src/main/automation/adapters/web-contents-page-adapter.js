'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');
const { AutomationError, ERROR_CODES } = require('../contract/errors');
const { OwnedFrameObserver } = require('./owned-frame-observer');
const { NativeDialogs } = require('./native-dialogs');
const { VisualTargets } = require('./visual-targets');
const { PageTools } = require('./page-tools');
const { readPageMarkdown, markdownLinks } = require('./page-markdown');
const { holdSwipesForAutomation } = require('../../swipe-navigation');

const AUTOMATION_WORLD_ID = 1001;
const MAX_PAGE_TEXT_LENGTH = 12_000;
const MAX_SNAPSHOT_ELEMENTS = 250;
const MAX_RETAINED_REFERENCES = 1_000;
const MAX_SELECT_OPTIONS = 100;
const WAIT_POLL_INTERVAL_MS = 100;
const ELECTRON_KEY_CODES = Object.freeze({
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
});
const CHARACTER_KEYS = new Set(['Enter', 'Space']);
const UPLOAD_MARKER_ATTRIBUTE = 'data-freedom-agent-upload';
const SCROLL_SETTLE_QUIET_MS = 100;
const SCROLL_SETTLE_LIMIT_MS = 2_500;
// A resend is only worth sending with at least this long left to settle it.
const SCROLL_RESEND_MIN_SETTLE_MS = 1_000;
// Kept free of a frame action's connection budget for the checks around the wheel.
const FRAME_SCROLL_BUDGET_MARGIN_MS = 750;
// How old (by its own performance.now()) a document may get before a scroll
// stops waiting for its first paint, and how often the wait looks. See
// awaitFirstPaint.
const SCROLL_FIRST_PAINT_WAIT_MS = 1_500;
const SCROLL_FIRST_PAINT_POLL_MS = 25;
// How long a trusted key press or click waits for its last event to reach the
// page before it reports, and how often it looks. See inputProbe.
const INPUT_DELIVERY_LIMIT_MS = 2_000;
const INPUT_DELIVERY_POLL_MS = 15;

// Polls the scroll position after a wheel until it has moved and then stayed
// still for SCROLL_SETTLE_QUIET_MS, or SCROLL_SETTLE_LIMIT_MS have passed.
// Chromium can start applying a wheel well after it was sent, notably one
// sent soon after the previous scroll: measured on a Linux host (Oct 2026,
// Electron 44.3.0), a horizontal scroll right after a vertical one, or the
// reverse direction right after it, only started moving 600 ms to 1.1 s later.
// The previous "100 ms without change after 150 ms" rule called that
// `no_movement` (every time in hidden pages on Linux, intermittently on the
// macOS CI runner: runs 39683336216, 39798510287, 39865561125). A quiet
// period before any movement is therefore not "settled"; only a target that
// never moves (it blocks wheel input, or the wheel was lost) waits out the
// limit and reports `no_movement` with `settled: false`.
async function settleScroll(readScroll, before, limit = SCROLL_SETTLE_LIMIT_MS) {
  const started = Date.now();
  let changedAt = null;
  let after = before;
  while (Date.now() - started < limit) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const next = await readScroll();
    if (next.x !== after.x || next.y !== after.y) changedAt = Date.now();
    after = next;
    if (changedAt !== null && Date.now() - changedAt >= SCROLL_SETTLE_QUIET_MS) {
      return { after, settled: true };
    }
  }
  return { after, settled: false };
}

// Waits, before a scroll's first wheel, until the scroll target's document
// has presented its first frame.
//
// A wheel that arrives before that can be dispatched to the page as a DOM
// event and still scroll nothing (presumably the compositor has nothing
// committed to scroll yet). The wheel probe then (rightly) reports it
// delivered, so it is not resent, and the scroll ends as `no_movement`.
// Measured on macOS CI (Dec 2026, Electron 45.2.1, #1531): the adapter sent
// its first wheel about 60 ms after a hidden page's navigation started, and
// first paint came at 80-90 ms. On a Blacksmith M-series runner a nested
// iframe's scroll failed 8 of 12 times like this, and the e2e scroll tests 19
// of 30, against 1 of 30 on the slower GitHub runner. Most wheels sent before
// first paint still scrolled, but every one that did not was sent before it,
// and every wheel sent after it (60 across both runners) scrolled.
//
// `read()` returns the target document's `painted` (a `paint` performance
// entry exists) and `age` (its performance.now()). Some documents never
// report a paint: a hidden window under Linux xvfb has none even after
// seconds, and still scrolls. So the wait ends at whichever comes first:
// first paint, the document being SCROLL_FIRST_PAINT_WAIT_MS old (an
// already-old document never waits), or `deadline`. The slowest first paint
// measured on a cold app start was 788 ms (Blacksmith) and 632 ms (GitHub).
async function awaitFirstPaint(read, deadline = Infinity) {
  for (;;) {
    const state = await read();
    if (state.painted || state.age >= SCROLL_FIRST_PAINT_WAIT_MS) return state;
    const wait = Math.min(SCROLL_FIRST_PAINT_POLL_MS, SCROLL_FIRST_PAINT_WAIT_MS - state.age);
    if (Date.now() + wait > deadline) return state;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

// Runs in the automation world. Whether the scroll reference's document has
// presented a frame yet, and how old it is (see awaitFirstPaint).
function firstPaintState(ref) {
  const reference = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__?.refs?.get(ref);
  const target = reference?.frameWindow;
  if (!target) return { ok: false, reason: 'changed' };
  try {
    return {
      ok: true,
      painted: target.performance.getEntriesByType('paint').length > 0,
      age: target.performance.now(),
    };
  } catch {
    return { ok: false, reason: 'changed' };
  }
}

// Sends one wheel and settles it, and sends it once more only when the first
// one never reached the page at all.
//
// A wheel can be lost outright: on the macOS CI runner the first wheel on a
// freshly loaded hidden page has failed to move it within the whole limit
// (run 39881059597). An unchanged scroll position alone cannot tell that
// apart from a wheel the page received and consumed (a carousel, map or
// slider whose own wheel handler calls preventDefault() and acts), and
// resending in that case delivers the page action twice. So a passive,
// capture-phase listener in the automation world counts trusted wheel events
// reaching the target's document (`wheelProbe`), and the resend happens only
// when that count is still zero after the full limit, after the target and
// point are checked again.
//
// A wheel over a child frame (an embedded map or video inside the scroll
// target) is dispatched to that frame's document, not the target's, so the
// probe cannot see it (and cannot reach a cross-origin frame at all).
// inspectScrollReference therefore prefers a point that is not over a child
// frame; when every eligible point is, it flags the point `childFrame`, the
// caller passes `observable: false`, and an unmoved target is reported with
// `delivered: null` (unknown) and never resent. A recheck that only finds a
// child-frame point also skips the resend.
//
// Remaining limits: a page listener registered earlier on the same window
// that calls stopImmediatePropagation() hides the wheel from the probe (so
// it is treated as lost and resent once); and a wheel that is neither
// dispatched nor applied for the whole limit, then arrives late, can still
// land next to its resend. `attempts` reports how many wheels were sent and
// `delivered` whether the page received one (`null`: not observable).
//
// `deadline` (optional, a Date.now() value) bounds the whole operation: a
// frame action runs inside the frame observer's connection budget, which two
// full settle limits would overrun. The resend is skipped when too little of
// it is left, and its settle is shortened to what remains.
async function wheelScroll({
  before,
  point,
  observable = true,
  send,
  readScroll,
  probe,
  recheck,
  deadline = Infinity,
}) {
  const unchanged = (after) => after.x === before.x && after.y === before.y;
  const remaining = () => Math.min(SCROLL_SETTLE_LIMIT_MS, deadline - Date.now());
  const attempt = async (at) => {
    await probe('arm');
    await send(at);
    return settleScroll(readScroll, before, remaining());
  };
  try {
    let { after, settled } = await attempt(point);
    let attempts = 1;
    let delivered = !unchanged(after) || (await probe('read')).count > 0;
    // Over a child frame a zero count proves nothing: delivery is unknown.
    if (!delivered && !observable) return { after, settled, attempts, delivered: null };
    if (!delivered && remaining() >= SCROLL_RESEND_MIN_SETTLE_MS) {
      const next = await recheck();
      if (next && remaining() >= SCROLL_RESEND_MIN_SETTLE_MS) {
        ({ after, settled } = await attempt(next));
        attempts = 2;
        delivered = !unchanged(after) || (await probe('read')).count > 0;
      }
    }
    return { after, settled, attempts, delivered };
  } finally {
    await Promise.resolve()
      .then(() => probe('disarm'))
      .catch(() => {});
  }
}

// Runs in the automation world. Counts trusted wheel events that reach the
// scroll reference's document; passive, so it never delays or blocks a scroll.
function wheelProbe(ref, action) {
  const key = '__FREEDOM_AUTOMATION_WHEEL_PROBE__';
  const current = globalThis[key];
  if (action === 'read') {
    return current ? { ok: true, count: current.count } : { ok: false, reason: 'changed' };
  }
  if (current) {
    try {
      current.target.removeEventListener('wheel', current.listener, true);
    } catch {
      /* The probed document may already be gone. */
    }
    delete globalThis[key];
  }
  if (action !== 'arm') return { ok: true };
  const reference = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__?.refs?.get(ref);
  const target = reference?.frameWindow;
  if (!target) return { ok: false, reason: 'changed' };
  const probe = {
    target,
    count: 0,
    listener: (event) => {
      if (event.isTrusted) probe.count += 1;
    },
  };
  try {
    target.addEventListener('wheel', probe.listener, { capture: true, passive: true });
  } catch {
    return { ok: false, reason: 'changed' };
  }
  globalThis[key] = probe;
  return { ok: true };
}

// Runs in the automation world. Records which trusted input event types reach
// the reference's document, from a passive capture-phase listener that never
// delays or blocks them.
//
// webContents.sendInputEvent() only queues the input: it returns before the
// renderer has dispatched it, and the later executeJavaScript of the next
// observation travels on a different channel, so it can run first. On the
// macOS CI runner a browser_press of Enter reported ok and the snapshot right
// after it still read the page before the keydown handler ran, while a
// screenshot 10 ms later showed it had (issue #1347, run 45992071348). So a
// trusted press or click arms this probe before sending, then polls until the
// last event of the gesture (keyup, mouseup) has been dispatched. Any page
// handler for the earlier events has run by then, because Blink dispatches a
// gesture's events in order on the page's main thread.
function inputProbe(ref, action, types) {
  const key = '__FREEDOM_AUTOMATION_INPUT_PROBE__';
  const current = globalThis[key];
  const reference = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__?.refs?.get(ref);
  if (action === 'read') {
    if (!current) return { ok: false, reason: 'changed' };
    const element = reference?.element;
    let focused = false;
    try {
      focused = Boolean(element?.isConnected) && element.getRootNode().activeElement === element;
    } catch {
      /* The referenced document may already be gone. */
    }
    return { ok: true, seen: [...current.seen], focused };
  }
  if (current) {
    for (const type of current.types) {
      try {
        current.target.removeEventListener(type, current.listener, true);
      } catch {
        /* The probed document may already be gone. */
      }
    }
    delete globalThis[key];
  }
  if (action !== 'arm') return { ok: true };
  const target = reference?.frameWindow;
  if (!target) return { ok: false, reason: 'changed' };
  const probe = {
    target,
    types,
    seen: new Set(),
    listener: (event) => {
      if (event.isTrusted) probe.seen.add(event.type);
    },
  };
  try {
    for (const type of types)
      target.addEventListener(type, probe.listener, { capture: true, passive: true });
  } catch {
    return { ok: false, reason: 'changed' };
  }
  globalThis[key] = probe;
  return { ok: true };
}

function defaultReferenceIdFactory() {
  return `ref_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

function buildInvocation(fn, args, dependencies = []) {
  const declarations = dependencies
    .map((dependency) => `const ${dependency.name} = ${dependency.toString()};`)
    .join('');
  const invocation = `(${fn.toString()})(${args.map((value) => JSON.stringify(value)).join(',')})`;
  return declarations ? `(() => {${declarations}return ${invocation};})()` : invocation;
}

// Shared by observations and approval inspection. This is a bounded-purpose
// DOM name fallback, not a complete implementation of the accessible-name spec.
function readElementName(element) {
  const normalize = (value) =>
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  const labelledBy = element.getAttribute('aria-labelledby');
  if (labelledBy) {
    const root = element.getRootNode();
    const name = normalize(
      labelledBy
        .split(/\s+/)
        .map((id) => root.getElementById?.(id)?.textContent || '')
        .join(' ')
    );
    if (name) return name;
  }
  const ariaLabel = normalize(element.getAttribute('aria-label'));
  if (ariaLabel) return ariaLabel;
  // The browser resolves explicit, wrapping and multiple labels in tree order,
  // within the control's own document/shadow root.
  const associatedLabel = normalize(
    Array.from(element.labels || [], (label) => {
      const parts = [];
      const walker = label.ownerDocument.createTreeWalker(label, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        // A wrapping label must not absorb the labelled control's own subtree
        // (notably every option of a select or the contents of a textarea).
        if (!element.contains(node)) parts.push(node.textContent || '');
      }
      return parts.join('');
    }).join(' ')
  );
  if (associatedLabel) return associatedLabel;
  return normalize(
    element.getAttribute('alt') ||
      element.getAttribute('title') ||
      element.getAttribute('placeholder') ||
      element.innerText ||
      (element.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(element.type)
        ? element.value
        : '')
  );
}

function readScrollState(element) {
  const view = element.ownerDocument.defaultView;
  const style = view.getComputedStyle(element);
  const isViewport = element === element.ownerDocument.scrollingElement;
  const permits = (overflow) =>
    isViewport ? !['hidden', 'clip'].includes(overflow) : ['auto', 'scroll'].includes(overflow);
  const width = isViewport ? view.innerWidth : element.clientWidth;
  const height = isViewport ? view.innerHeight : element.clientHeight;
  const rangeX = Math.max(0, element.scrollWidth - element.clientWidth);
  const rangeY = Math.max(0, element.scrollHeight - element.clientHeight);
  const rtl = style.direction === 'rtl';
  return {
    x: element.scrollLeft,
    y: element.scrollTop,
    width,
    height,
    minX: rtl ? -rangeX : 0,
    maxX: rtl ? 0 : rangeX,
    maxY: rangeY,
    horizontal: permits(style.overflowX) && rangeX > 1,
    vertical: permits(style.overflowY) && rangeY > 1,
  };
}

// No scrolling/focusing during inspection. Only wheel points whose nearest
// scroll container is the requested reference are eligible; this avoids
// accidentally scrolling an inner list when the caller requested the page.
function inspectScrollReference(ref, direction, requirePoint = true) {
  const reference = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__?.refs?.get(ref);
  if (!reference) return { ok: false, reason: 'changed' };
  const { element, frameWindow } = reference;
  if (!reference.scrollTarget) return { ok: false, reason: 'not_interactable' };
  try {
    if (!element.isConnected || element.ownerDocument !== frameWindow.document) {
      return { ok: false, reason: 'changed' };
    }
    const scroll = readScrollState(element);
    if (!requirePoint) return { ok: true, scroll };
    const horizontal = ['left', 'right'].includes(direction);
    const axis = horizontal ? 'horizontal' : 'vertical';
    if (!scroll[axis]) return { ok: true, scroll, boundary: true };
    const coordinate = horizontal ? scroll.x : scroll.y;
    const minimum = horizontal ? scroll.minX : 0;
    const maximum = horizontal ? scroll.maxX : scroll.maxY;
    const forward = ['down', 'right'].includes(direction);
    if (forward ? coordinate >= maximum - 1 : coordinate <= minimum + 1) {
      return { ok: true, scroll, boundary: true };
    }
    const parentOf = (node) => node.parentElement || node.getRootNode()?.host;
    const deepestHit = (root, x, y) => {
      let hit = root.elementFromPoint(x, y);
      while (hit?.shadowRoot) {
        const nested = hit.shadowRoot.elementFromPoint(x, y);
        if (!nested || nested === hit) break;
        hit = nested;
      }
      return hit;
    };
    const isViewport = element === element.ownerDocument.scrollingElement;
    const rect = isViewport
      ? { left: 0, top: 0, right: frameWindow.innerWidth, bottom: frameWindow.innerHeight }
      : element.getBoundingClientRect();
    const left = Math.max(0, rect.left),
      top = Math.max(0, rect.top);
    const right = Math.min(frameWindow.innerWidth, rect.right);
    const bottom = Math.min(frameWindow.innerHeight, rect.bottom);
    if (right - left < 2 || bottom - top < 2) return { ok: false, reason: 'not_interactable' };
    let framedPoint = null;
    for (const fy of [0.5, 0.15, 0.85]) {
      for (const fx of [0.5, 0.15, 0.85]) {
        let x = Math.floor(left + (right - left) * fx);
        let y = Math.floor(top + (bottom - top) * fy);
        let hit = deepestHit(element.ownerDocument, x, y);
        // A wheel over a child frame is dispatched to that frame's document,
        // which the delivery probe cannot see (and, cross-origin, cannot reach).
        const overChildFrame = ['IFRAME', 'FRAME', 'EMBED', 'OBJECT'].includes(
          hit?.tagName?.toUpperCase()
        );
        let nearest = null;
        while (hit) {
          if (readScrollState(hit)[axis]) {
            nearest = hit;
            break;
          }
          hit = parentOf(hit);
        }
        if (nearest !== element) continue;
        let view = frameWindow;
        let usable = true;
        while (view !== window) {
          const frame = view.frameElement;
          if (!frame) return { ok: false, reason: 'changed' };
          // Coordinate conversion below supports ordinary same-origin frames.
          // Transformed frames require a different geometry path.
          for (let ancestor = frame; ancestor; ancestor = parentOf(ancestor)) {
            if (ancestor.ownerDocument.defaultView.getComputedStyle(ancestor).transform !== 'none')
              usable = false;
          }
          const frameRect = frame.getBoundingClientRect();
          x += frameRect.left + frame.clientLeft;
          y += frameRect.top + frame.clientTop;
          view = view.parent;
          if (deepestHit(view.document, x, y) !== frame) usable = false;
        }
        if (usable && x >= 0 && y >= 0 && x < view.innerWidth && y < view.innerHeight) {
          const found = { x: Math.round(x), y: Math.round(y) };
          if (!overChildFrame) return { ok: true, scroll, point: found };
          framedPoint ??= found;
        }
      }
    }
    // Only points over a child frame: still usable, but the wheel's delivery
    // cannot be observed there, so the caller must not resend it.
    if (framedPoint) return { ok: true, scroll, point: framedPoint, childFrame: true };
    return { ok: false, reason: 'not_interactable' };
  } catch {
    return { ok: false, reason: 'changed' };
  }
}

function readControlState(element, role) {
  const checkedRoles = new Set([
    'checkbox',
    'radio',
    'switch',
    'menuitemcheckbox',
    'menuitemradio',
    'option',
    'treeitem',
  ]);
  const selectedRoles = new Set([
    'option',
    'tab',
    'row',
    'gridcell',
    'columnheader',
    'rowheader',
    'treeitem',
  ]);
  const expandedRoles = new Set([
    'application',
    'button',
    'checkbox',
    'combobox',
    'gridcell',
    'link',
    'listbox',
    'menuitem',
    'row',
    'rowheader',
    'columnheader',
    'tab',
    'treeitem',
    'menuitemcheckbox',
    'menuitemradio',
    'switch',
  ]);
  const result = {};
  const ariaState = (attribute, mixed = false) => {
    const value = element.getAttribute(attribute)?.trim().toLowerCase();
    if (value === 'true' || value === 'false') return value === 'true';
    if (mixed && value === 'mixed') return 'mixed';
    return undefined;
  };
  const add = (key, value) => {
    if (value !== undefined) result[key] = value;
  };
  if (element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type)) {
    // Native state wins over conflicting ARIA markup.
    result.checked =
      element.type === 'checkbox' && element.indeterminate ? 'mixed' : element.checked;
  } else if (checkedRoles.has(role)) {
    const checked = ariaState('aria-checked', true);
    add(
      'checked',
      checked === 'mixed' && ['radio', 'menuitemradio', 'switch'].includes(role) ? false : checked
    );
  }
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(element.tagName)) {
    result.required = element.required === true;
    result.readOnly = element.readOnly === true;
    if (element.willValidate && element.validity) {
      result.valid = element.validity.valid;
      result.validation = ['valueMissing', 'typeMismatch', 'patternMismatch', 'tooLong',
        'tooShort', 'rangeUnderflow', 'rangeOverflow', 'stepMismatch', 'badInput', 'customError']
        .filter((key) => element.validity[key]);
    }
  }
  if (role === 'button') add('pressed', ariaState('aria-pressed', true));
  if (selectedRoles.has(role)) add('selected', ariaState('aria-selected'));
  if (expandedRoles.has(role)) add('expanded', ariaState('aria-expanded'));
  return result;
}

function collectPageSnapshot(
  maxTextLength,
  maxElements,
  maxRetainedReferences,
  maxSelectOptions,
  snapshotToken,
  { query = '', textQuery = '', elementOffset = 0, textOffset = 0 } = {}
) {
  const stateKey = '__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__';
  const state = globalThis[stateKey] || { refs: new Map() };
  globalThis[stateKey] = state;
  const normalize = (value) =>
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  let fieldsTruncated = false;
  const shorten = (value, limit = 2_000) => {
    const text = String(value || '');
    if (text.length <= limit) return text;
    fieldsTruncated = true;
    const end = /[\uD800-\uDBFF]/.test(text[limit - 1]) ? limit - 1 : limit;
    return text.slice(0, end);
  };
  const displayField = (key, value, limit) => {
    const text = String(value || '');
    return {
      [key]: shorten(text, limit),
      ...(text.length > (limit || 2_000) && { [`${key}Truncated`]: true }),
    };
  };
  // URL and option values are identities, not display text. Omit oversized
  // values rather than returning a shortened string that looks actionable.
  const exactField = (key, value, limit) => {
    if (value.length <= limit) return { [key]: value };
    fieldsTruncated = true;
    return { [`${key}Omitted`]: true };
  };
  const encodedSize = (value) => new TextEncoder().encode(JSON.stringify(value)).length;
  let elementBytes = 0;
  let elementBudgetReached = false;
  let frameBytes = 0;
  const addFrame = (frame) => {
    if (frameBytes + encodedSize(frame) > 32_000) {
      fieldsTruncated = true;
      frame = {
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        depth: frame.depth,
        accessible: frame.accessible,
        ...(frame.viewport && { viewport: frame.viewport }),
        metadataOmitted: true,
      };
    }
    frameBytes += encodedSize(frame);
    frames.push(frame);
  };
  const selectState = (element) => {
    const result = { multiple: element.multiple, ...exactField('value', element.value, 2_000), options: [] };
    let bytes = 0;
    for (let index = 0; index < Math.min(element.options.length, maxSelectOptions); index += 1) {
      const option = element.options[index];
      if (option.value.length > 2_000) {
        result.optionsTruncated = true;
        continue;
      }
      const entry = {
        value: option.value,
        ...displayField('label', normalize(option.label || option.textContent)),
        disabled: option.matches(':disabled'),
        selected: option.selected,
      };
      const size = encodedSize(entry);
      if (bytes + size > 8_000) {
        result.optionsTruncated = true;
        continue;
      }
      bytes += size;
      result.options.push(entry);
    }
    if (element.options.length > maxSelectOptions) result.optionsTruncated = true;
    if (result.optionsTruncated) fieldsTruncated = true;
    return result;
  };
  const styleCache = new WeakMap();
  const styleFor = (element) => {
    let style = styleCache.get(element);
    if (!style) {
      style = element.ownerDocument.defaultView.getComputedStyle(element);
      styleCache.set(element, style);
    }
    return style;
  };
  const visible = (element) => {
    const style = styleFor(element);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    return element.getClientRects().length > 0;
  };
  const implicitRole = (element) => {
    const tag = element.tagName.toLowerCase();
    if (tag === 'a' && element.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return element.multiple || element.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'dialog') return 'dialog';
    if (tag === 'input') {
      if (element.type === 'file') return 'button';
      if (['button', 'submit', 'reset'].includes(element.type)) return 'button';
      if (element.type === 'checkbox') return 'checkbox';
      if (element.type === 'radio') return 'radio';
      if (element.type === 'range') return 'slider';
      return 'textbox';
    }
    return element.isContentEditable ? 'textbox' : 'generic';
  };
  const semanticCandidateSelector =
    'a[href],button,input:not([type="hidden"]),select,textarea,dialog[open],[role],[contenteditable="true"],[tabindex]:not([tabindex="-1"])';
  const isExplicitClickTarget = (element) =>
    element.hasAttribute('onclick') || typeof element.onclick === 'function';
  const isPointerBoundary = (element) => {
    if (['HTML', 'BODY'].includes(element.tagName)) return false;
    if (styleFor(element).cursor !== 'pointer') return false;
    const parent = element.parentElement;
    // Cursor is inherited. Keep the outer boundary so a clickable card and
    // each of its text/icon descendants do not all become separate targets.
    return !parent || styleFor(parent).cursor !== 'pointer';
  };
  const elements = [];
  const dialogs = [];
  let dialogsTruncated = false;
  const frames = [];
  const pageText = [];
  const textSources = [];
  let collectedTextLength = 0;
  let candidateCount = 0;
  let visitedNodes = 0;
  let scanTruncated = false;
  let textCollectionTruncated = false;
  let remainingText = 1_000_000;
  const search = normalize(query).toLowerCase();

  const composedActiveElement = (frameDocument) => {
    let active = frameDocument.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  };

  const visitDocument = (frameWindow, parentFrameId, depth, frameElement) => {
    if (depth > 16 || frames.length >= 64 || visitedNodes >= 20_000) {
      scanTruncated = true;
      return;
    }
    const frameId = depth === 0 ? 'frame_main' : `frame_${snapshotToken}_${String(frames.length)}`;
    let frameDocument;
    try {
      frameDocument = frameWindow.document;
      void frameDocument.documentElement;
    } catch {
      addFrame({
        frameId,
        parentFrameId,
        depth,
        ...displayField('name', frameElement?.getAttribute('name') || ''),
        ...exactField('url', frameElement?.src || '', 8_192),
        accessible: false,
      });
      return;
    }

    const viewportRef = `${frameId}_${snapshotToken}_viewport`;
    const scrollingElement = frameDocument.scrollingElement;
    const viewport = scrollingElement
      ? { ref: viewportRef, ...readScrollState(scrollingElement) }
      : null;
    if (scrollingElement)
      state.refs.set(viewportRef, { element: scrollingElement, frameWindow, scrollTarget: true });
    addFrame({
      ...(viewport && { viewport }),
      frameId,
      parentFrameId,
      depth,
      ...displayField('name', frameElement?.getAttribute('name') || ''),
      ...exactField('url', frameWindow.location.href, 8_192),
      accessible: true,
    });
    // innerText retains the browser's rendered-text semantics. Its layout cost
    // is browser-owned; these limits bound retained text and our own traversal,
    // not a hard deadline for Chromium's layout work.
    const rawText = frameDocument.body?.innerText || '';
    if (rawText.length > remainingText) textCollectionTruncated = true;
    const text = normalize(rawText.slice(0, remainingText));
    remainingText = Math.max(0, remainingText - rawText.length);
    if (text) {
      const start = collectedTextLength + (pageText.length ? 1 : 0);
      pageText.push(text);
      textSources.push({ frameId, start, end: start + text.length });
      collectedTextLength = start + text.length;
    }

    const childFrames = [];
    const visitRoot = (root, shadowDepth = 0) => {
      if (shadowDepth > 16) {
        scanTruncated = true;
        return;
      }
      const shadowRoots = [];
      const walker = frameDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let element = walker.nextNode(); element; element = walker.nextNode()) {
        if (visitedNodes >= 20_000) {
          scanTruncated = true;
          break;
        }
        visitedNodes += 1;
        if (element.shadowRoot) shadowRoots.push(element.shadowRoot);
        if (element.matches('iframe,frame')) childFrames.push(element);
        if (
          element.matches('dialog[open],[role="dialog"],[role="alertdialog"]') &&
          visible(element)
        ) {
          if (dialogs.length < 16)
            dialogs.push({
              frameId,
              role: element.getAttribute('role') || 'dialog',
              name: readElementName(element).slice(0, 240),
              modal: element.matches(':modal') || element.getAttribute('aria-modal') === 'true',
            });
          else dialogsTruncated = true;
        }
        if (element === frameDocument.scrollingElement) continue;
        const scroll = readScrollState(element);
        const scrollable = scroll.horizontal || scroll.vertical;
        const semantic = element.matches(semanticCandidateSelector);
        const inferred =
          !semantic && (isExplicitClickTarget(element) || isPointerBoundary(element));
        if (!semantic && !inferred && !scrollable) continue;
        if (!visible(element)) continue;
        const name = readElementName(element);
        if (inferred && !name && !scrollable) continue;
        if (search && !name.toLowerCase().includes(search)) continue;
        candidateCount += 1;
        if (
          candidateCount <= elementOffset ||
          elements.length >= maxElements ||
          elementBudgetReached
        )
          continue;
        const role =
          element.getAttribute('role') ||
          (inferred ? 'button' : scrollable && !semantic ? 'region' : implicitRole(element));
        const ref = `${snapshotToken}_${String(elements.length)}`;
        const tag = element.tagName.toLowerCase();
        const inputType = normalize(element.getAttribute('type')).toLowerCase();
        const uploadsFile = tag === 'input' && inputType === 'file';
        const submitsForm =
          Boolean(element.form) &&
          ((tag === 'button' && (!inputType || inputType === 'submit')) ||
            (tag === 'input' && ['submit', 'image'].includes(inputType)));
        const downloadsFile =
          tag === 'a' && element.hasAttribute('href') && element.hasAttribute('download');
        const entry = {
          ref,
          frameId,
          ...displayField('role', role, 128),
          ...displayField('name', name),
          ...displayField('tag', tag, 128),
          ...(element.closest('dialog[open],[role="dialog"],[role="alertdialog"]') && {
            inDialog: true,
          }),
          ...(inferred && { inferred: true }),
          disabled:
            element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true',
          focused: element === composedActiveElement(frameDocument),
          editable:
            (!uploadsFile && element.matches('input:not([readonly]),textarea:not([readonly])')) ||
            element.isContentEditable,
          ...readControlState(element, role),
          ...(scrollable && { scrollable: scroll }),
          ...(scrollable && !semantic && !inferred && { scrollOnly: true }),
          ...(uploadsFile
            ? { effect: 'file_upload' }
            : downloadsFile
              ? { effect: 'file_download' }
              : submitsForm
                ? { effect: 'form_submission' }
                : {}),
          ...(uploadsFile && {
            accept: normalize(element.getAttribute('accept')).slice(0, 500),
            multiple: element.multiple === true,
          }),
          ...(tag === 'select' && selectState(element)),
        };
        const size = encodedSize(entry);
        if (elementBytes + size > 128_000) {
          elementBudgetReached = true;
          continue;
        }
        elementBytes += size;
        state.refs.set(ref, { element, frameWindow, scrollTarget: scrollable });
        elements.push(entry);
      }
      for (const shadowRoot of shadowRoots) {
        if (visitedNodes >= 20_000) {
          scanTruncated = true;
          break;
        }
        visitRoot(shadowRoot, shadowDepth + 1);
      }
    };

    visitRoot(frameDocument);

    for (const childFrame of childFrames) {
      const childWindow = childFrame.contentWindow;
      if (childWindow) visitDocument(childWindow, frameId, depth + 1, childFrame);
    }
  };

  visitDocument(window, null, 0, null);
  while (state.refs.size > maxRetainedReferences) {
    state.refs.delete(state.refs.keys().next().value);
  }

  const fullText = pageText.join(' ');
  // Offsets count UTF-16 code units, but emitted pages must not split a pair.
  let textStart = Math.min(textOffset, fullText.length);
  if (
    textStart > 0 &&
    /[\uDC00-\uDFFF]/.test(fullText[textStart] || '') &&
    /[\uD800-\uDBFF]/.test(fullText[textStart - 1])
  )
    textStart -= 1;
  let textMatch = null;
  let excerptLength = maxTextLength;
  if (textQuery) {
    // Escape literal text rather than allowing model-supplied regular expressions.
    // Unicode regexp indices stay in the original text, unlike lowercasing it
    // first (which can change the length of characters such as dotted I).
    const literal = normalize(textQuery).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let matchedSource;
    for (const source of textSources) {
      const from = Math.max(textStart, source.start);
      if (from >= source.end) continue;
      const match = new RegExp(literal, 'iu').exec(fullText.slice(from, source.end));
      if (!match) continue;
      const start = from + match.index;
      textMatch = { start, end: start + match[0].length, frameId: source.frameId };
      matchedSource = source;
      break;
    }
    if (textMatch) {
      textStart = Math.max(matchedSource.start, textMatch.start - 240);
      if (/[\uDC00-\uDFFF]/.test(fullText[textStart] || '') && textStart > 0) textStart -= 1;
      excerptLength = Math.min(matchedSource.end, textMatch.end + 240) - textStart;
    } else {
      excerptLength = 0;
    }
  }
  let textEnd = Math.min(textStart + excerptLength, fullText.length);
  if (
    textEnd < fullText.length &&
    /[\uDC00-\uDFFF]/.test(fullText[textEnd]) &&
    /[\uD800-\uDBFF]/.test(fullText[textEnd - 1])
  )
    textEnd -= 1;
  const moreElements = candidateCount > elementOffset + elements.length;
  const moreText = textEnd < fullText.length;

  return {
    ...exactField('url', window.location.href, 8_192),
    ...displayField('title', document.title),
    text: fullText.slice(textStart, textEnd),
    pageToolsAvailable: typeof document.modelContext?.getTools === 'function',
    frames,
    elements,
    dialogs,
    dialogsTruncated,
    elementOffset,
    textOffset: textStart,
    ...(query && { query }),
    ...(moreElements && { nextElementOffset: elementOffset + elements.length }),
    ...(!textQuery && moreText && { nextTextOffset: textEnd }),
    ...(textQuery && {
      textQuery,
      textMatch,
      ...(textMatch && textMatch.end < fullText.length && { nextMatchOffset: textMatch.end }),
    }),
    elementsTruncated: moreElements || scanTruncated,
    textTruncated: moreText || textCollectionTruncated || scanTruncated,
    scanTruncated,
    textCollectionTruncated,
    fieldsTruncated,
    truncated:
      moreElements ||
      moreText ||
      scanTruncated ||
      textCollectionTruncated ||
      fieldsTruncated ||
      dialogsTruncated,
  };
}

function inspectReferencedElement(ref, action) {
  const state = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__;
  const reference = state?.refs?.get(ref);
  if (!reference) return { ok: false, reason: 'changed' };
  const { element, frameWindow } = reference;
  try {
    if (!element.isConnected || element.ownerDocument !== frameWindow.document) {
      return { ok: false, reason: 'changed' };
    }
  } catch {
    return { ok: false, reason: 'changed' };
  }

  const style = frameWindow.getComputedStyle(element);
  const unavailable =
    style.display === 'none' ||
    style.visibility === 'hidden' ||
    style.opacity === '0' ||
    element.getClientRects().length === 0 ||
    element.matches(':disabled') ||
    element.getAttribute('aria-disabled') === 'true';
  if (unavailable) return { ok: false, reason: 'not_interactable' };

  if (action === 'verify_focus') {
    let active = element.ownerDocument.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active === element ? { ok: true } : { ok: false, reason: 'not_interactable' };
  }

  if (action === 'upload') {
    const tag = element.tagName.toLowerCase();
    const inputType = String(element.getAttribute('type') || '').toLowerCase();
    return tag === 'input' && inputType === 'file'
      ? { ok: true }
      : { ok: false, reason: 'not_interactable' };
  }

  if (action === 'click') {
    element.scrollIntoView({ block: 'center', inline: 'center' });
    let ancestorWindow = frameWindow;
    while (ancestorWindow !== window) {
      const ancestorFrame = ancestorWindow.frameElement;
      if (!ancestorFrame) return { ok: false, reason: 'changed' };
      ancestorFrame.scrollIntoView({ block: 'center', inline: 'center' });
      ancestorWindow = ancestorWindow.parent;
    }

    const rect = element.getBoundingClientRect();
    let x = rect.left + rect.width / 2;
    let y = rect.top + rect.height / 2;
    const deepElementFromPoint = (root, pointX, pointY) => {
      let hit = root.elementFromPoint(pointX, pointY);
      while (hit?.shadowRoot) {
        const nested = hit.shadowRoot.elementFromPoint(pointX, pointY);
        if (!nested || nested === hit) break;
        hit = nested;
      }
      return hit;
    };
    const hit = deepElementFromPoint(element.ownerDocument, x, y);
    if (!hit || (hit !== element && !element.contains(hit))) {
      return { ok: false, reason: 'not_interactable' };
    }

    let currentWindow = frameWindow;
    while (currentWindow !== window) {
      const currentFrame = currentWindow.frameElement;
      if (!currentFrame) return { ok: false, reason: 'changed' };
      for (
        let ancestor = currentFrame;
        ancestor;
        ancestor = ancestor.parentElement || ancestor.getRootNode()?.host
      ) {
        const style = currentWindow.parent.getComputedStyle(ancestor);
        if (
          ['transform', 'translate', 'rotate', 'scale', 'perspective'].some(
            (key) => style[key] && style[key] !== 'none'
          ) ||
          Number(style.zoom || 1) !== 1
        )
          return { ok: false, reason: 'not_interactable' };
      }
      const frameRect = currentFrame.getBoundingClientRect();
      x += frameRect.left + currentFrame.clientLeft;
      y += frameRect.top + currentFrame.clientTop;
      const parentDocument = currentWindow.parent.document;
      const parentHit = deepElementFromPoint(parentDocument, x, y);
      if (!parentHit || (parentHit !== currentFrame && !currentFrame.contains(parentHit))) {
        return { ok: false, reason: 'not_interactable' };
      }
      currentWindow = currentWindow.parent;
    }
    if (x < 0 || y < 0 || x >= currentWindow.innerWidth || y >= currentWindow.innerHeight) {
      return { ok: false, reason: 'not_interactable' };
    }
    return { ok: true, point: { x: Math.round(x), y: Math.round(y) } };
  }

  const editable =
    element.matches('input:not([readonly]),textarea:not([readonly])') || element.isContentEditable;
  if (action !== 'press' && !editable) return { ok: false, reason: 'not_interactable' };
  element.scrollIntoView({ block: 'center', inline: 'center' });
  element.focus();
  let active = element.ownerDocument.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  if (active !== element) {
    return { ok: false, reason: 'not_interactable' };
  }
  return { ok: true, contentEditable: element.isContentEditable };
}

async function describeReferencedElement(ref, action, key) {
  const state = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__;
  const reference = state?.refs?.get(ref);
  if (!reference) return { ok: false, reason: 'changed' };
  const { element, frameWindow } = reference;
  try {
    if (!element.isConnected || element.ownerDocument !== frameWindow.document) {
      return { ok: false, reason: 'changed' };
    }
  } catch {
    return { ok: false, reason: 'changed' };
  }

  const normalize = (value) =>
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim();
  const label = readElementName(element);
  const tag = element.tagName.toLowerCase();
  const inputType = normalize(element.getAttribute('type')).toLowerCase();
  const uploadsFile = action === 'upload' && tag === 'input' && inputType === 'file';
  const submitsForm =
    Boolean(element.form) &&
    ((tag === 'button' && (!inputType || inputType === 'submit')) ||
      (tag === 'input' && ['submit', 'image'].includes(inputType)));
  const activatesElement =
    action === 'click' ||
    action === 'download' ||
    (action === 'press' && ['Enter', 'Space'].includes(key));
  const downloadsFile =
    tag === 'a' &&
    element.hasAttribute('href') &&
    (element.hasAttribute('download') || action === 'download') &&
    activatesElement;
  const implicitlySubmitsForm =
    action === 'press' &&
    key === 'Enter' &&
    Boolean(element.form) &&
    tag === 'input' &&
    ![
      'button',
      'checkbox',
      'color',
      'file',
      'hidden',
      'image',
      'radio',
      'range',
      'reset',
      'submit',
    ].includes(inputType);
  const formSubmission = (submitsForm && activatesElement) || implicitlySubmitsForm;
  let actionLabel = label;
  let navigationTarget = '';
  let formPayloadFingerprint = '';
  if (action === 'select' && tag === 'select') {
    if (element.options.length > 1000 || Array.from(element.options).some(
      (option) => option.value.length > 2000 || option.label.length > 2000
    )) return { ok: false, reason: 'not_interactable' };
    const choices = JSON.stringify({ multiple: element.multiple, options: Array.from(element.options,
      (option) => [option.value, option.label, option.selected, option.matches(':disabled')]) });
    if (choices.length > 200000) return { ok: false, reason: 'not_interactable' };
    const digest = await frameWindow.crypto.subtle.digest('SHA-256', new frameWindow.TextEncoder().encode(choices));
    formPayloadFingerprint = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  if (tag === 'a' && element.hasAttribute('href') && activatesElement) {
    navigationTarget = element.href;
  } else if (formSubmission) {
    const defaultSubmitter = implicitlySubmitsForm
      ? Array.from(element.form.elements).find((candidate) => {
          const candidateTag = candidate.tagName?.toLowerCase();
          const candidateType = normalize(candidate.getAttribute?.('type')).toLowerCase();
          return (
            !candidate.disabled &&
            ((candidateTag === 'button' && (!candidateType || candidateType === 'submit')) ||
              (candidateTag === 'input' && ['submit', 'image'].includes(candidateType)))
          );
        })
      : element;
    if (implicitlySubmitsForm && defaultSubmitter) {
      actionLabel = normalize(
        defaultSubmitter.getAttribute('aria-label') ||
          defaultSubmitter.getAttribute('title') ||
          defaultSubmitter.innerText ||
          defaultSubmitter.value ||
          label
      );
    }
    navigationTarget = defaultSubmitter?.hasAttribute('formaction')
      ? defaultSubmitter.formAction
      : element.form.action;
    const formWindow = element.ownerDocument.defaultView;
    const formData = defaultSubmitter
      ? new formWindow.FormData(element.form, defaultSubmitter)
      : new formWindow.FormData(element.form);
    const entries = Array.from(formData.entries(), ([name, value]) => [
      name,
      typeof value === 'string'
        ? { kind: 'text', value }
        : {
            kind: 'file',
            name: value.name,
            size: value.size,
            type: value.type,
            lastModified: value.lastModified,
          },
    ]);
    const serializedPayload = JSON.stringify({
      action: navigationTarget,
      method: defaultSubmitter?.hasAttribute('formmethod')
        ? defaultSubmitter.formMethod
        : element.form.method,
      enctype: defaultSubmitter?.hasAttribute('formenctype')
        ? defaultSubmitter.formEnctype
        : element.form.enctype,
      target: defaultSubmitter?.hasAttribute('formtarget')
        ? defaultSubmitter.formTarget
        : element.form.target,
      entries,
    });
    const payloadDigest = await formWindow.crypto.subtle.digest(
      'SHA-256',
      new formWindow.TextEncoder().encode(serializedPayload)
    );
    formPayloadFingerprint = Array.from(new Uint8Array(payloadDigest), (byte) =>
      byte.toString(16).padStart(2, '0')
    ).join('');
  }
  return {
    ok: true,
    sensitiveInput: inputType === 'password' || /password|one-time-code/i.test(element.getAttribute('autocomplete') || ''),
    label: actionLabel,
    ...(uploadsFile
      ? { effect: 'file_upload' }
      : downloadsFile
        ? { effect: 'file_download' }
        : formSubmission
          ? { effect: 'form_submission' }
          : {}),
    ...(uploadsFile && {
      accept: normalize(element.getAttribute('accept')).slice(0, 500),
      multiple: element.multiple === true,
    }),
    ...(navigationTarget && { navigationTarget }),
    ...(formPayloadFingerprint && { formPayloadFingerprint }),
  };
}

async function describeFrameReference(ref, operation, key) {
  const reference = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__?.refs?.get(ref);
  if (!reference) return { ok: false, reason: 'changed' };
  const element = reference.element;
  if (element.tagName === 'INPUT' && element.type === 'file')
    return { ok: true, effect: 'file_upload', label: readElementName(element) };
  return describeReferencedElement(ref, operation.replace('browser_', ''), key);
}

function frameViewport() {
  return {
    ok:
      !window.visualViewport ||
      (visualViewport.scale === 1 &&
        visualViewport.offsetLeft === 0 &&
        visualViewport.offsetTop === 0),
    width: innerWidth,
    height: innerHeight,
  };
}

function markReferencedFileInput(ref, marker) {
  const inspected = inspectReferencedElement(ref, 'upload');
  if (!inspected.ok) return inspected;
  const element = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__.refs.get(ref).element;
  element.setAttribute('data-freedom-agent-upload', marker);
  return { ok: true };
}

function clearReferencedFileInputMarker(ref, marker) {
  const reference = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__?.refs?.get(ref);
  const element = reference?.element;
  if (element?.getAttribute('data-freedom-agent-upload') === marker) {
    element.removeAttribute('data-freedom-agent-upload');
  }
  return { ok: true };
}

function describeAttachedFile(ref) {
  const inspected = inspectReferencedElement(ref, 'upload');
  if (!inspected.ok) return inspected;
  const element = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__.refs.get(ref).element;
  const file = element.files?.[0];
  if (!file) return { ok: false, reason: 'selection_not_applied' };
  return {
    ok: true,
    filename: String(file.name || '').slice(0, 255),
    bytes: Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0,
    mimeType: String(file.type || '').slice(0, 200),
    fileCount: element.files.length,
  };
}

function selectOptionByValue(ref, value) {
  const inspected = inspectReferencedElement(ref, 'press');
  if (!inspected.ok) return inspected;
  const { element, frameWindow } =
    globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__.refs.get(ref);
  if (element.tagName.toLowerCase() !== 'select') return { ok: false, reason: 'unsupported_select' };
  if (element.options.length > 1000) return { ok: false, reason: 'unsupported_select' };
  const values = Array.isArray(value) ? value : [value];
  if (!element.multiple && values.length !== 1) return { ok: false, reason: 'unsupported_select' };
  const options = Array.from(element.options);
  // Reject ambiguous duplicate values and validate the entire change before mutation.
  if (values.some((entry) => options.filter((o) => o.value === entry).length !== 1))
    return { ok: false, reason: 'option_unavailable' };
  const selected = new Set(values);
  if (element.multiple && options.some((o) => o.matches(':disabled') && o.selected !== selected.has(o.value)))
    return { ok: false, reason: 'option_unavailable' };
  if (options.some((o) => selected.has(o.value) && o.matches(':disabled')))
    return { ok: false, reason: 'option_unavailable' };
  if (element.multiple) {
    const setter = Object.getOwnPropertyDescriptor(frameWindow.HTMLOptionElement.prototype, 'selected')?.set;
    if (!setter) return { ok: false, reason: 'unsupported_select' };
    for (const option of options) setter.call(option, selected.has(option.value));
  } else {
    const setter = Object.getOwnPropertyDescriptor(frameWindow.HTMLSelectElement.prototype, 'value')?.set;
    if (!setter) return { ok: false, reason: 'unsupported_select' };
    setter.call(element, values[0]);
  }
  element.dispatchEvent(new frameWindow.Event('input', { bubbles: true }));
  element.dispatchEvent(new frameWindow.Event('change', { bubbles: true }));
  const actual = Array.from(element.selectedOptions, (o) => o.value);
  return actual.length === values.length && actual.every((entry) => selected.has(entry))
    ? { ok: true, trusted: false }
    : { ok: false, reason: 'selection_not_applied' };
}

function prepareTextInsertion(ref, replace) {
  const inspected = inspectReferencedElement(ref, 'type');
  if (!inspected.ok) return inspected;
  const element = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__.refs.get(ref).element;
  if (replace && typeof element.select === 'function') {
    element.select();
  } else if (replace && element.isContentEditable) {
    const selection = element.ownerDocument.defaultView.getSelection();
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  } else if (!replace && typeof element.setSelectionRange === 'function') {
    const end = String(element.value || '').length;
    element.setSelectionRange(end, end);
  }
  return { ok: true };
}

function referencedElementMatchesState(ref, expectedState) {
  const reference = globalThis.__FREEDOM_AUTOMATION_ELEMENT_REFERENCES__?.refs?.get(ref);
  if (!reference) return { ok: false, reason: 'changed' };
  const { element, frameWindow } = reference;
  try {
    if (element.ownerDocument !== frameWindow.document) return { ok: false, reason: 'changed' };
    if (!element.isConnected) return { ok: true, matched: expectedState === 'hidden' };
    const style = frameWindow.getComputedStyle(element);
    const visible =
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      style.opacity !== '0' &&
      element.getClientRects().length > 0;
    if (expectedState === 'hidden') return { ok: true, matched: !visible };
    if (!visible) return { ok: true, matched: false };
    const disabled =
      element.matches(':disabled') || element.getAttribute('aria-disabled') === 'true';
    const role =
      element.getAttribute('role') ||
      {
        BUTTON: 'button',
        A: 'link',
        SELECT: element.multiple || element.size > 1 ? 'listbox' : 'combobox',
      }[element.tagName] ||
      'generic';
    const state = readControlState(element, role);
    return {
      ok: true,
      matched:
        {
          visible: true,
          enabled: !disabled,
          disabled,
          checked: state.checked === true,
          unchecked: state.checked === false,
          expanded: state.expanded === true,
          collapsed: state.expanded === false,
        }[expectedState] === true,
    };
  } catch {
    return { ok: false, reason: 'changed' };
  }
}

function pageContainsText(text) {
  const containsText = (frameWindow) => {
    try {
      if (String(frameWindow.document.body?.innerText || '').includes(text)) return true;
      for (const childFrame of frameWindow.document.querySelectorAll('iframe,frame')) {
        if (childFrame.contentWindow && containsText(childFrame.contentWindow)) return true;
      }
    } catch {
      return false;
    }
    return false;
  };
  return containsText(window);
}

class WebContentsPageAdapter extends EventEmitter {
  constructor(webContents, options = {}) {
    super();
    if (!webContents || typeof webContents.loadURL !== 'function') {
      throw new TypeError('WebContentsPageAdapter requires Electron WebContents');
    }
    this.webContents = webContents;
    this.kind = options.kind || 'unknown';
    this.navigationId = 0;
    this.documentId = `document_${crypto.randomUUID()}`;
    this.navigationInProgress = false;
    this.destroyed = false;
    this.referenceIdFactory = options.referenceIdFactory || defaultReferenceIdFactory;
    this.navigateHandler = options.navigate || null;
    this.stopLoadingHandler = options.stopLoading || null;
    this.references = new Map();
    this.activeWaits = new Set();
    this.nativeDialogs = new NativeDialogs(webContents);
    this.pageTools = new PageTools({
      evaluate: (fn, args) => this.#execute(fn, args, false),
      identity: () => `${this.documentId}:${this.navigationId}`,
      url: () => this.getState().url,
    });
    this.frameObserver = new OwnedFrameObserver(
      webContents,
      (snapshotOptions) =>
        buildInvocation(
          collectPageSnapshot,
          [
            MAX_PAGE_TEXT_LENGTH,
            MAX_SNAPSHOT_ELEMENTS,
            MAX_RETAINED_REFERENCES,
            MAX_SELECT_OPTIONS,
            this.referenceIdFactory(),
            snapshotOptions,
          ],
          [readElementName, readScrollState, readControlState]
        ),
      {
        describe: (ref, operation, key) =>
          buildInvocation(
            describeFrameReference,
            [ref, operation, key],
            [readElementName, describeReferencedElement]
          ),
        inspect: (ref, action) => buildInvocation(inspectReferencedElement, [ref, action]),
        prepareText: (ref, replace) =>
          buildInvocation(prepareTextInsertion, [ref, replace], [inspectReferencedElement]),
        scroll: (ref, direction, requirePoint) =>
          buildInvocation(
            inspectScrollReference,
            [ref, direction, requirePoint],
            [readScrollState]
          ),
        viewport: () => buildInvocation(frameViewport, []),
        wheelProbe: (ref, action) => buildInvocation(wheelProbe, [ref, action]),
        firstPaint: (ref) => buildInvocation(firstPaintState, [ref]),
        select: (ref, value) => buildInvocation(selectOptionByValue, [ref, value], [inspectReferencedElement]),
      },
      this.nativeDialogs
    );
    this.visualTargets = new VisualTargets({
      capture: async () => (await this.webContents.capturePage()).toPNG(),
      evaluate: (fn, args) => this.#execute(fn, args, false),
      identity: () => `${this.documentId}:${this.navigationId}`,
      zoom: () => this.webContents.getZoomFactor?.() || 1,
      dispatch: async (point) => {
        this.#assertAvailable();
        this.webContents.sendInputEvent({
          type: 'mouseDown',
          ...point,
          button: 'left',
          clickCount: 1,
        });
        this.webContents.sendInputEvent({
          type: 'mouseUp',
          ...point,
          button: 'left',
          clickCount: 1,
        });
      },
    });
    this.listeners = {
      'did-start-navigation': (_event, _url, isInPlace, isMainFrame) => {
        if (isInPlace === true) return;
        if (isMainFrame !== false) this.navigationInProgress = true;
        this.navigationId += 1;
        this.documentId = `document_${crypto.randomUUID()}`;
        this.pageTools.invalidate();
        this.#pruneReferences();
        if (isMainFrame !== false) this.emit('navigation-started', this.getState());
      },
      'did-navigate': () => {
        this.navigationInProgress = false;
        this.emit('navigation-committed', this.getState());
      },
      'did-navigate-in-page': (_event, _url, isMainFrame) => {
        this.navigationId += 1;
        this.documentId = `document_${crypto.randomUUID()}`;
        this.pageTools.invalidate(isMainFrame !== false);
        this.#pruneReferences();
        if (isMainFrame !== false) this.emit('navigation-committed', this.getState());
      },
      'did-stop-loading': () => {
        this.navigationInProgress = false;
        this.emit('navigation-finished', this.getState());
      },
      destroyed: () => {
        this.pageTools.invalidate();
        this.destroyed = true;
        this.#cancelWaits();
        this.references.clear();
        this.emit('destroyed');
      },
    };
    if (typeof webContents.on === 'function') {
      for (const [event, listener] of Object.entries(this.listeners)) {
        webContents.on(event, listener);
      }
    }
  }

  getState() {
    const unavailable = this.destroyed || this.webContents.isDestroyed?.() === true;
    return {
      kind: this.kind,
      url: unavailable ? '' : this.webContents.getURL?.() || '',
      title: unavailable ? '' : this.webContents.getTitle?.() || '',
      loading: unavailable ? false : this.webContents.isLoading?.() === true,
      navigationId: this.navigationId,
      available: !unavailable,
    };
  }

  async navigate(url) {
    this.#assertAvailable();
    try {
      if (this.navigateHandler) {
        await this.nativeDialogs.navigate(url, () => this.navigateHandler(url));
      } else {
        await this.nativeDialogs.navigate(url, () => this.webContents.loadURL(url));
      }
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      throw new AutomationError(ERROR_CODES.NAVIGATION_FAILED, `Navigation failed: ${url}`, {
        retryable: true,
        cause: error,
      });
    }
    return { url: this.webContents.getURL?.() || url };
  }

  async getDialog() {
    this.#assertAvailable();
    await this.nativeDialogs.start();
    return { dialog: this.nativeDialogs.current(), monitoring: true, pagePromptSupported: false };
  }

  inspectDialog(input) { return this.nativeDialogs.inspect(input); }

  handleDialog(input, execution) { return this.nativeDialogs.respond(input, execution); }

  async listFrames(authorizeFrame) {
    this.#assertAvailable();
    return this.frameObserver.list(authorizeFrame);
  }

  async readFrame(frameRef, options, authorizeFrame) {
    this.#assertAvailable();
    return this.frameObserver.read(frameRef, options, authorizeFrame);
  }

  isFrameReference(ref) {
    return this.frameObserver.isReference(ref);
  }

  async inspectFrameAction(ref, input, authorizeFrame) {
    this.#assertAvailable();
    return this.frameObserver.withReference(ref, authorizeFrame, (session) =>
      this.#frameDescription(session, input)
    );
  }

  async #frameDescription(session, input) {
    if (
      !['browser_click', 'browser_type', 'browser_press', 'browser_scroll', 'browser_select'].includes(
        input.operation
      )
    )
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'This interaction is not yet supported inside embedded frames'
      );
    if (session.reference.scrollOnly && input.operation !== 'browser_scroll')
      throw new AutomationError(
        ERROR_CODES.ELEMENT_NOT_INTERACTABLE,
        'This reference is only for scrolling'
      );
    let result;
    if (input.operation === 'browser_scroll') {
      result = await session.evaluate('scroll', [input.direction || 'down', false]);
      this.#assertActionResult(result);
      result = {
        label: `Scroll ${input.direction || 'down'} by ${input.pages ?? 1} viewport(s) in the observed page or container`,
      };
    } else {
      result = await session.evaluate('describe', [input.operation, input.key || '']);
      this.#assertActionResult(result);
      if (['file_upload', 'file_download'].includes(result.effect))
        throw new AutomationError(
          ERROR_CODES.CAPABILITY_UNAVAILABLE,
          'Use a task-owned top-level page and the dedicated file transfer tools for this control'
        );
    }
    return {
      label: (result.label || '').slice(0, 160),
      effect: result.effect || '',
      navigationTarget: result.navigationTarget || '',
      formPayloadFingerprint: result.formPayloadFingerprint || '',
      frameRef: session.frame.ref,
      origin: session.frame.origin,
    };
  }

  async frameAction(ref, input, execution = {}) {
    this.#assertAvailable();
    if (!execution.expectedFrameAction)
      throw new AutomationError(
        ERROR_CODES.POLICY_DENIED,
        'Frame interaction requires current action authorization'
      );
    return this.frameObserver.withReference(ref, execution.authorizeFrame, async (session) => {
      const zoom = this.webContents.getZoomFactor?.() || 1;
      const confirm = async () => {
        const current = await this.#frameDescription(session, input);
        for (const key of [
          'label',
          'effect',
          'navigationTarget',
          'formPayloadFingerprint',
          'frameRef',
          'origin',
        ])
          if (current[key] !== (execution.expectedFrameAction[key] || ''))
            throw this.#staleReferenceError();
        if ((this.webContents.getZoomFactor?.() || 1) !== zoom) throw this.#staleReferenceError();
        await session.assertCurrent();
      };
      const inspect = async (action) => {
        const result = await session.evaluate('inspect', [action]);
        this.#assertActionResult(result);
        return result;
      };
      const point = async (local, options) => {
        const viewport = await session.evaluate('viewport');
        this.#assertActionResult(viewport);
        return session.checkedInputPoint(local, viewport, options);
      };
      await confirm();
      this.#requireTrustedKeyInput();
      if (input.operation === 'browser_scroll') {
        const read = async (withPoint) => {
          const state = await session.evaluate('scroll', [input.direction, withPoint]);
          this.#assertActionResult(state);
          return state;
        };
        // Before any point is checked, so the checks stay next to the input.
        await awaitFirstPaint(
          async () => {
            const result = await session.evaluate('firstPaint');
            this.#assertActionResult(result);
            return result;
          },
          (session.deadline ?? Infinity) - FRAME_SCROLL_BUDGET_MARGIN_MS - SCROLL_SETTLE_LIMIT_MS
        );
        let state = await read(true);
        if (state.boundary)
          return {
            ref,
            direction: input.direction,
            moved: false,
            outcome: 'boundary',
            before: state.scroll,
            after: state.scroll,
          };
        await point(state.point, { prepare: true });
        state = await read(true);
        if (state.boundary)
          return {
            ref,
            direction: input.direction,
            moved: false,
            outcome: 'boundary',
            before: state.scroll,
            after: state.scroll,
          };
        const root = await point(state.point);
        await confirm();
        const before = state.scroll;
        const horizontal = ['left', 'right'].includes(input.direction);
        const forward = ['down', 'right'].includes(input.direction);
        const position = horizontal ? before.x : before.y;
        const remaining = forward
          ? (horizontal ? before.maxX : before.maxY) - position
          : position - (horizontal ? before.minX : 0);
        const distance = Math.max(
          1,
          Math.floor(
            Math.min(remaining, (input.pages ?? 1) * (horizontal ? before.width : before.height))
          )
        );
        const delta = (forward ? 1 : -1) * distance;
        const { after, settled, attempts, delivered } = await wheelScroll({
          before,
          deadline: (session.deadline ?? Infinity) - FRAME_SCROLL_BUDGET_MARGIN_MS,
          point: root,
          observable: !state.childFrame,
          send: (at) =>
            session.mouse({
              type: 'mouseWheel',
              ...at,
              deltaX: horizontal ? delta : 0,
              deltaY: horizontal ? 0 : delta,
            }),
          readScroll: async () => (await read(false)).scroll,
          probe: async (action) => {
            const result = await session.evaluate('wheelProbe', [action]);
            if (action !== 'disarm') this.#assertActionResult(result);
            return result;
          },
          recheck: async () => {
            const again = await read(true);
            if (again.boundary || again.childFrame) return null;
            const retryPoint = await point(again.point);
            await confirm();
            return retryPoint;
          },
        });
        const moved = after.x !== before.x || after.y !== before.y;
        return {
          ref,
          direction: input.direction,
          moved,
          outcome: moved ? 'moved' : 'no_movement',
          before,
          after,
          settled,
          attempts,
          delivered,
          deltaX: after.x - before.x,
          deltaY: after.y - before.y,
        };
      }
      if (input.operation === 'browser_select') {
        await point((await inspect('click')).point, { prepare: true });
        await confirm();
        const result = await session.evaluate('select', [input.values ?? input.value]);
        this.#assertSelectResult(result);
        return { selected: true, ref, trusted: false, ...(input.values ? { values: input.values } : { value: input.value }) };
      }
      if (input.operation === 'browser_click') {
        const prepared = await inspect('click');
        const root = await point(prepared.point, { prepare: true });
        await session.mouse({ type: 'mouseMoved', ...root });
        const confirmed = await inspect('click');
        const finalPoint = await point(confirmed.point);
        await confirm();
        await session.mouse({
          type: 'mousePressed',
          ...finalPoint,
          button: 'left',
          clickCount: 1,
        });
        await session.mouse({
          type: 'mouseReleased',
          ...finalPoint,
          button: 'left',
          clickCount: 1,
        });
        return { clicked: true, ref };
      }
      await session.emulateFocus();
      if (input.operation === 'browser_type') {
        this.#assertActionResult(await session.evaluate('prepareText', [input.replace !== false]));
      } else await inspect('press');
      const positioned = await inspect('click');
      await point(positioned.point, { prepare: true, requireFocus: true });
      await inspect('verify_focus');
      await confirm();
      // Recheck the full focus chain after descriptor evaluation, without refocusing.
      await point((await inspect('click')).point, { requireFocus: true });
      await inspect('verify_focus');
      if (input.operation === 'browser_type') {
        await session.insertText(input.text);
        return { typed: true, ref, characters: input.text.length };
      }
      const codes = {
        Enter: 13,
        Tab: 9,
        Escape: 27,
        ArrowUp: 38,
        ArrowDown: 40,
        ArrowLeft: 37,
        ArrowRight: 39,
        Home: 36,
        End: 35,
        PageUp: 33,
        PageDown: 34,
        Backspace: 8,
        Delete: 46,
        Space: 32,
      };
      const key = input.key === 'Space' ? ' ' : input.key;
      const params = { key, code: input.key, windowsVirtualKeyCode: codes[input.key] };
      await session.key({ type: 'rawKeyDown', ...params });
      if (CHARACTER_KEYS.has(input.key))
        await session.key({ type: 'char', ...params, text: input.key === 'Enter' ? '\r' : ' ' });
      await session.key({ type: 'keyUp', ...params });
      return { pressed: true, ref, key: input.key };
    });
  }

  async readMarkdown({ source = 'page', signal } = {}) {
    this.#assertAvailable();
    const navigationId = this.navigationId, documentId = this.documentId;
    const pageUrl = this.getState().url;
    const links = await this.#execute(markdownLinks, [], false);
    const isCurrent = () => !this.webContents.isDestroyed() && !this.navigationInProgress &&
      navigationId === this.navigationId && documentId === this.documentId && this.getState().url === pageUrl;
    if (!isCurrent()) throw this.#staleReferenceError();
    if (typeof this.webContents.session?.fetch !== 'function')
      throw new AutomationError(ERROR_CODES.CAPABILITY_UNAVAILABLE, 'Markdown reading is unavailable; use browser_snapshot');
    return readPageMarkdown({ pageUrl, links, kind: source, signal, isCurrent,
      fetch: (url, options) => this.webContents.session.fetch(url, options) });
  }

  async snapshot(options = {}) {
    this.#assertAvailable();
    const navigationId = this.navigationId;
    const documentId = this.documentId;
    if (
      (options.navigationId !== undefined && options.navigationId !== navigationId) ||
      (options.documentId !== undefined && options.documentId !== documentId)
    ) {
      throw this.#staleReferenceError();
    }
    const snapshotToken = this.referenceIdFactory();
    const snapshot = await this.#execute(
      collectPageSnapshot,
      [
        MAX_PAGE_TEXT_LENGTH,
        MAX_SNAPSHOT_ELEMENTS,
        MAX_RETAINED_REFERENCES,
        MAX_SELECT_OPTIONS,
        snapshotToken,
        options,
      ],
      false,
      [readElementName, readScrollState, readControlState]
    );
    if (!snapshot || !Array.isArray(snapshot.elements)) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'The page did not produce a semantic snapshot'
      );
    }
    if (navigationId !== this.navigationId) throw this.#staleReferenceError();

    const elements = snapshot.elements.map((publicNode) => {
      this.references.set(publicNode.ref, {
        navigationId,
        effect: publicNode.effect || '',
        scrollOnly: publicNode.scrollOnly === true,
      });
      return publicNode;
    });
    for (const frame of snapshot.frames || []) {
      if (frame.viewport?.ref)
        this.references.set(frame.viewport.ref, { navigationId, effect: '', scrollOnly: true });
    }
    this.#pruneReferences();
    return { ...snapshot, elements, navigationId, documentId };
  }

  async scroll(ref, { direction, pages = 1 }) {
    this.#assertAvailable();
    this.#requireReference(ref, true);
    this.#requireTrustedKeyInput();
    const navigationId = this.navigationId;
    const zoom = this.webContents.getZoomFactor?.() || 1;
    const inspect = async (requirePoint) => {
      const result = await this.#execute(
        inspectScrollReference,
        [ref, direction, requirePoint],
        false,
        [readScrollState]
      );
      this.#assertActionResult(result);
      if (navigationId !== this.navigationId) throw this.#staleReferenceError();
      return result;
    };
    // Before any point is checked, so the checks stay next to the input.
    await awaitFirstPaint(async () => {
      const result = await this.#execute(firstPaintState, [ref], false);
      this.#assertActionResult(result);
      if (navigationId !== this.navigationId) throw this.#staleReferenceError();
      return result;
    });
    const prepared = await inspect(true);
    const before = prepared.scroll;
    if (prepared.boundary)
      return { ref, direction, moved: false, outcome: 'boundary', before, after: before };
    // Resolve the point and position again immediately before input.
    const confirmed = await inspect(true);
    if (confirmed.boundary)
      return {
        ref,
        direction,
        moved: false,
        outcome: 'boundary',
        before: confirmed.scroll,
        after: confirmed.scroll,
      };
    const horizontal = ['left', 'right'].includes(direction);
    const forward = ['down', 'right'].includes(direction);
    const start = confirmed.scroll;
    const coordinate = horizontal ? start.x : start.y;
    const remaining = forward
      ? (horizontal ? start.maxX : start.maxY) - coordinate
      : coordinate - (horizontal ? start.minX : 0);
    const distance = Math.max(
      1,
      Math.floor(Math.min(remaining, pages * (horizontal ? start.width : start.height)))
    );
    const delta = (forward ? -1 : 1) * distance;
    // A wheel that ends at a container's edge must not read as a swipe
    // between pages in a desktop tab (see holdSwipesForAutomation).
    const releaseSwipes = holdSwipesForAutomation(this.webContents);
    let scrolled;
    try {
      scrolled = await wheelScroll({
        before: start,
        point: confirmed.point,
        observable: !confirmed.childFrame,
        send: (at) =>
          this.webContents.sendInputEvent({
            type: 'mouseWheel',
            ...at,
            deltaX: horizontal ? delta : 0,
            deltaY: horizontal ? 0 : delta,
            hasPreciseScrollingDeltas: true,
            canScroll: true,
          }),
        readScroll: async () => (await inspect(false)).scroll,
        probe: async (action) => {
          const result = await this.#execute(wheelProbe, [ref, action], false);
          if (action !== 'disarm') {
            this.#assertActionResult(result);
            if (navigationId !== this.navigationId) throw this.#staleReferenceError();
          }
          return result;
        },
        // Same checks as before the first wheel: the reference and document are
        // still current, the zoom is unchanged, and a fresh point still hits it.
        recheck: async () => {
          this.#requireReference(ref, true);
          const again = await inspect(true);
          if (again.boundary || again.childFrame) return null;
          if ((this.webContents.getZoomFactor?.() || 1) !== zoom) throw this.#staleReferenceError();
          return again.point;
        },
      });
    } finally {
      releaseSwipes();
    }
    const { after, settled, attempts, delivered } = scrolled;
    const moved = after.x !== start.x || after.y !== start.y;
    return {
      ref,
      direction,
      moved,
      outcome: moved ? 'moved' : 'no_movement',
      settled,
      attempts,
      delivered,
      before: start,
      after,
      deltaX: after.x - start.x,
      deltaY: after.y - start.y,
    };
  }

  async click(ref) {
    this.#assertAvailable();
    const reference = this.#requireReference(ref);
    if (reference.effect === 'file_download') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Use browser_download for file downloads so Freedom can track the artifact',
        { retryable: true }
      );
    }
    if (reference.effect === 'file_upload') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Use browser_upload for file inputs so Freedom can ask you to choose a file',
        { retryable: true }
      );
    }
    return this.#trustedClick(ref);
  }

  async download(ref) {
    this.#assertAvailable();
    this.#requireReference(ref);
    const described = await this.#execute(describeReferencedElement, [ref, 'download', ''], false, [
      readElementName,
    ]);
    this.#assertActionResult(described);
    if (described.effect !== 'file_download') {
      throw new AutomationError(
        ERROR_CODES.ELEMENT_NOT_INTERACTABLE,
        'This download control is not supported. Ask the user to download it manually; do not retry other controls.'
      );
    }
    return this.#trustedClick(ref);
  }

  async upload(ref, filePath) {
    this.#assertAvailable();
    const reference = this.#requireReference(ref);
    if (reference.effect !== 'file_upload') {
      throw new AutomationError(
        ERROR_CODES.ELEMENT_NOT_INTERACTABLE,
        'The referenced element is not a file input'
      );
    }
    if (typeof filePath !== 'string' || !filePath) {
      throw new AutomationError(ERROR_CODES.INVALID_ARGUMENT, 'A selected file is required');
    }
    const marker = crypto.randomUUID();
    const marked = await this.#execute(markReferencedFileInput, [ref, marker], true, [
      inspectReferencedElement,
    ]);
    this.#assertActionResult(marked);
    const debuggerApi = this.webContents.debugger;
    if (
      !debuggerApi ||
      typeof debuggerApi.attach !== 'function' ||
      typeof debuggerApi.sendCommand !== 'function'
    ) {
      await this.#execute(clearReferencedFileInputMarker, [ref, marker], false).catch(() => {});
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Native file attachment is unavailable for this page'
      );
    }
    let attachedDebugger = false;
    let searchId = '';
    try {
      if (debuggerApi.isAttached?.() && !this.nativeDialogs.ownsConnection()) {
        throw new AutomationError(
          ERROR_CODES.CAPABILITY_UNAVAILABLE,
          'Close the page debugger before attaching a file'
        );
      }
      if (!this.nativeDialogs.ownsConnection()) {
        debuggerApi.attach('1.3');
        attachedDebugger = true;
      }
      await debuggerApi.sendCommand('DOM.enable');
      // Prime the DOM domain without serializing the page tree into main.
      await debuggerApi.sendCommand('DOM.getDocument', { depth: 0, pierce: true });
      const search = await debuggerApi.sendCommand('DOM.performSearch', {
        query: `[${UPLOAD_MARKER_ATTRIBUTE}="${marker}"]`,
        includeUserAgentShadowDOM: true,
      });
      searchId = search?.searchId || '';
      if (!searchId || search.resultCount !== 1) throw this.#staleReferenceError();
      const matches = await debuggerApi.sendCommand('DOM.getSearchResults', {
        searchId,
        fromIndex: 0,
        toIndex: 1,
      });
      const nodeId = matches?.nodeIds?.[0];
      if (!Number.isInteger(nodeId) || nodeId < 1) throw this.#staleReferenceError();
      await debuggerApi.sendCommand('DOM.setFileInputFiles', { nodeId, files: [filePath] });
      const result = await this.#execute(describeAttachedFile, [ref], false, [
        inspectReferencedElement,
      ]);
      this.#assertActionResult(result);
      return {
        attached: true,
        ref,
        filename: result.filename,
        bytes: result.bytes,
        ...(result.mimeType && { mimeType: result.mimeType }),
        fileCount: result.fileCount,
      };
    } catch (error) {
      if (error instanceof AutomationError) throw error;
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Freedom could not attach the selected file to this page',
        { retryable: true, cause: error }
      );
    } finally {
      if (searchId) {
        await debuggerApi.sendCommand('DOM.discardSearchResults', { searchId }).catch(() => {});
      }
      await this.#execute(clearReferencedFileInputMarker, [ref, marker], false).catch(() => {});
      if (attachedDebugger) {
        try {
          debuggerApi.detach();
        } catch {
          // The file-selection result is authoritative even if Chromium already detached.
        }
      }
    }
  }

  async #trustedClick(ref) {
    const result = await this.#execute(inspectReferencedElement, [ref, 'click'], true);
    this.#assertActionResult(result);
    if (!result.point || typeof this.webContents.sendInputEvent !== 'function') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Trusted pointer input is unavailable for this page'
      );
    }
    const pointer = { x: result.point.x, y: result.point.y, button: 'left' };
    this.webContents.sendInputEvent({ type: 'mouseMove', x: pointer.x, y: pointer.y });
    const confirmed = await this.#execute(inspectReferencedElement, [ref, 'click'], true);
    this.#assertActionResult(confirmed);
    if (!confirmed.point) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Trusted pointer input is unavailable for this page'
      );
    }
    const confirmedPointer = {
      x: confirmed.point.x,
      y: confirmed.point.y,
      button: 'left',
    };
    await this.#deliverInput(ref, ['mousedown', 'mouseup'], () => {
      this.webContents.sendInputEvent({ type: 'mouseDown', ...confirmedPointer, clickCount: 1 });
      this.webContents.sendInputEvent({ type: 'mouseUp', ...confirmedPointer, clickCount: 1 });
    });
    return { clicked: true, ref };
  }

  async inspectAction(
    ref,
    { operation = 'browser_click', key = '', direction = 'down', pages = 1 } = {}
  ) {
    this.#assertAvailable();
    this.#requireReference(ref, operation === 'browser_scroll');
    if (operation === 'browser_scroll') {
      const result = await this.#execute(inspectScrollReference, [ref, 'down', false], false, [
        readScrollState,
      ]);
      this.#assertActionResult(result);
      return {
        label: `Scroll ${direction} by ${pages} viewport(s) in the observed page or container`,
      };
    }
    const action =
      operation === 'browser_press'
        ? 'press'
        : operation === 'browser_upload'
          ? 'upload'
          : operation === 'browser_type'
            ? 'type'
            : operation === 'browser_select'
              ? 'select'
              : 'click';
    const describeAction = operation === 'browser_download' ? 'download' : action;
    const result = await this.#execute(
      describeReferencedElement,
      [ref, describeAction, key],
      false,
      [readElementName]
    );
    this.#assertActionResult(result);
    return {
      label: typeof result.label === 'string' ? result.label : '',
      ...(result.sensitiveInput === true && { sensitiveInput: true }),
      ...(['form_submission', 'file_download', 'file_upload'].includes(result.effect) && {
        effect: result.effect,
      }),
      ...(result.effect === 'file_upload' && {
        accept: typeof result.accept === 'string' ? result.accept : '',
        multiple: result.multiple === true,
      }),
      ...(typeof result.navigationTarget === 'string' &&
        result.navigationTarget && { navigationTarget: result.navigationTarget }),
      ...(typeof result.formPayloadFingerprint === 'string' &&
        result.formPayloadFingerprint && {
          formPayloadFingerprint: result.formPayloadFingerprint,
        }),
    };
  }

  async type(ref, text, { replace = true } = {}) {
    this.#assertAvailable();
    this.#requireReference(ref);
    const result = await this.#execute(prepareTextInsertion, [ref, replace], true, [
      inspectReferencedElement,
    ]);
    this.#assertActionResult(result);
    if (typeof this.webContents.insertText !== 'function') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Text insertion is unavailable for this page'
      );
    }
    await this.#confirmFocusedReference(ref);
    await this.webContents.insertText(text);
    return { typed: true, ref, characters: text.length };
  }

  async select(ref, value) {
    this.#assertAvailable();
    this.#requireReference(ref);
    const result = await this.#execute(selectOptionByValue, [ref, value], true, [
      inspectReferencedElement,
    ]);
    this.#assertSelectResult(result);
    return { selected: true, ref, ...(Array.isArray(value) ? { values: value } : { value }), trusted: result.trusted === true };
  }

  async press(ref, key) {
    this.#assertAvailable();
    this.#requireReference(ref);
    const prepared = await this.#execute(inspectReferencedElement, [ref, 'press'], true);
    this.#assertActionResult(prepared);
    this.#requireReference(ref);
    this.#requireTrustedKeyInput();
    await this.#confirmFocusedReference(ref);
    await this.#deliverInput(ref, ['keydown', 'keyup'], () => this.#sendKey(key));
    return { pressed: true, ref, key };
  }

  async screenshot() {
    this.#assertAvailable();
    if (typeof this.webContents.capturePage !== 'function') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Screenshots are unavailable for this page'
      );
    }
    return this.visualTargets.screenshot();
  }

  async targetPoint(input) {
    this.#assertAvailable();
    return this.visualTargets.target(input);
  }

  async inspectVisualAction(ref, operation) {
    if (operation !== 'browser_click')
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Visual references support one click only'
      );
    return this.visualTargets.inspect(ref);
  }

  async clickVisual(ref, authorization) {
    this.#assertAvailable();
    return this.visualTargets.click(ref, authorization);
  }

  async wait(options) {
    this.#assertAvailable();
    const waitController = new AbortController();
    this.activeWaits.add(waitController);
    const deadline = Date.now() + options.timeoutMs;
    try {
      while (true) {
        if (waitController.signal.aborted) throw this.#cancelledWaitError();
        const matched = await this.#waitConditionMatches(options);
        if (waitController.signal.aborted) throw this.#cancelledWaitError();
        if (matched) {
          return {
            matched: true,
            condition: options.condition,
            ...(options.condition === 'element' && { ref: options.ref, state: options.state }),
            url: this.webContents.getURL?.() || '',
            navigationId: this.navigationId,
          };
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new AutomationError(
            ERROR_CODES.WAIT_TIMEOUT,
            `Timed out waiting for page condition: ${options.condition}`,
            {
              retryable: true,
              details: { condition: options.condition, timeoutMs: options.timeoutMs },
            }
          );
        }
        await this.#waitDelay(Math.min(WAIT_POLL_INTERVAL_MS, remaining), waitController.signal);
      }
    } finally {
      this.activeWaits.delete(waitController);
    }
  }

  async stopLoading() {
    this.#assertAvailable();
    const cancelledWaits = this.#cancelWaits();
    this.frameObserver.cancel();
    this.pageTools.cancel();
    this.nativeDialogs.stop();
    this.visualTargets.clear();
    if (this.stopLoadingHandler) {
      await this.stopLoadingHandler();
    } else {
      this.webContents.stop?.();
    }
    return { stopped: true, cancelledWaits };
  }

  dispose() {
    this.pageTools.cancel();
    this.pageTools.invalidate();
    this.frameObserver.dispose();
    this.nativeDialogs.dispose();
    this.visualTargets.clear();
    if (typeof this.webContents.off === 'function') {
      for (const [event, listener] of Object.entries(this.listeners)) {
        this.webContents.off(event, listener);
      }
    }
    this.#cancelWaits();
    this.references.clear();
  }

  async #execute(fn, args, userGesture, dependencies = []) {
    if (typeof this.webContents.executeJavaScriptInIsolatedWorld !== 'function') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Isolated page execution is unavailable for this page'
      );
    }
    const code = buildInvocation(fn, args, dependencies);
    const execute = () => this.webContents.executeJavaScriptInIsolatedWorld(
      AUTOMATION_WORLD_ID,
      [{ code, url: 'freedom://automation' }],
      userGesture
    );
    return this.nativeDialogs.ownsConnection() ? this.nativeDialogs.guard(execute) : execute();
  }

  #requireReference(ref, allowScrollOnly = false) {
    const reference = this.references.get(ref);
    if (!reference) {
      throw new AutomationError(
        ERROR_CODES.ELEMENT_NOT_FOUND,
        `Element reference not found: ${ref}`,
        {
          retryable: true,
          suggestedAction: 'Take a new snapshot',
        }
      );
    }
    if (reference.navigationId !== this.navigationId || this.navigationInProgress) {
      throw this.#staleReferenceError();
    }
    if (reference.scrollOnly && !allowScrollOnly) {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'This reference is only available for browser_scroll; use a control reference for other interactions'
      );
    }
    return reference;
  }

  #staleReferenceError() {
    return new AutomationError(
      ERROR_CODES.STALE_ELEMENT_REFERENCE,
      'The page navigated after this element reference was created',
      { retryable: true, suggestedAction: 'Take a new snapshot' }
    );
  }

  #assertActionResult(result) {
    if (result?.ok) return;
    if (result?.reason === 'not_interactable') {
      throw new AutomationError(
        ERROR_CODES.ELEMENT_NOT_INTERACTABLE,
        'The referenced element is not interactable',
        { retryable: true, suggestedAction: 'Take a new snapshot' }
      );
    }
    if (result?.reason === 'changed') throw this.#staleReferenceError();
    throw new AutomationError(
      ERROR_CODES.ELEMENT_NOT_FOUND,
      'The referenced element no longer exists',
      {
        retryable: true,
        suggestedAction: 'Take a new snapshot',
      }
    );
  }

  #assertSelectResult(result) {
    if (result?.ok) return;
    if (result?.reason === 'unsupported_select') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Use a native select; single-select controls require exactly one value'
      );
    }
    if (result?.reason === 'option_unavailable') {
      throw new AutomationError(
        ERROR_CODES.ELEMENT_NOT_FOUND,
        'The requested select option is unavailable',
        { retryable: true, suggestedAction: 'Take a new snapshot' }
      );
    }
    if (result?.reason === 'selection_not_applied') {
      throw new AutomationError(
        ERROR_CODES.ELEMENT_NOT_INTERACTABLE,
        'The requested select option could not be applied',
        { retryable: true, suggestedAction: 'Take a new snapshot' }
      );
    }
    this.#assertActionResult(result);
  }

  async #confirmFocusedReference(ref) {
    this.#assertAvailable();
    this.#requireReference(ref);
    // Preparation and native dispatch cross renderer queues. Do not restore
    // focus here: a redirected focus or replacement is evidence to reread.
    const confirmed = await this.#execute(inspectReferencedElement, [ref, 'verify_focus'], false);
    this.#assertActionResult(confirmed);
    this.#assertAvailable();
    this.#requireReference(ref);
  }

  #requireTrustedKeyInput() {
    if (typeof this.webContents.sendInputEvent !== 'function') {
      throw new AutomationError(
        ERROR_CODES.CAPABILITY_UNAVAILABLE,
        'Trusted keyboard input is unavailable for this page'
      );
    }
  }

  // Sends a trusted gesture and waits, up to INPUT_DELIVERY_LIMIT_MS, until its
  // last event (`types[1]`) has reached the reference's document, so the next
  // observation sees what the page did with it (see inputProbe).
  //
  // Never throws once the input is sent: an error would invite a retry that
  // delivers the gesture twice. Waiting stops early, without a verdict, when
  // the document navigates (Enter submitting a form), a dialog opens or the
  // probe cannot be read, and for a key when its keydown moved focus off the
  // reference (Tab, a handler focusing elsewhere), since the keyup then goes
  // to whatever has focus now, possibly in another frame. Remaining limit: a
  // page listener registered earlier on the same window that calls
  // stopImmediatePropagation() hides the event, so the call waits the full
  // limit; the input itself is unaffected.
  //
  // Deadlines use the monotonic clock: a wall-clock step backwards would
  // otherwise stretch the wait by the size of the step.
  async #deliverInput(ref, types, send) {
    const navigationId = this.navigationId;
    const probe = (action, deadline) => {
      let timer;
      return Promise.race([
        this.#execute(inputProbe, [ref, action, types], false),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - performance.now()), null);
        }),
      ]).finally(() => clearTimeout(timer));
    };
    const armed = await probe('arm', performance.now() + INPUT_DELIVERY_LIMIT_MS).then(
      (result) => result?.ok === true,
      () => false
    );
    send();
    if (!armed) return;
    const deadline = performance.now() + INPUT_DELIVERY_LIMIT_MS;
    try {
      while (performance.now() < deadline) {
        if (this.destroyed || this.navigationInProgress || navigationId !== this.navigationId)
          return;
        const state = await probe('read', deadline);
        if (state?.ok !== true || !Array.isArray(state.seen)) return;
        if (state.seen.includes(types[1])) return;
        if (types[0] === 'keydown' && state.seen.includes('keydown') && !state.focused) return;
        await new Promise((resolve) => setTimeout(resolve, INPUT_DELIVERY_POLL_MS));
      }
    } catch {
      // A dialog opened or the document went away: the input was sent.
    } finally {
      await Promise.resolve()
        .then(() => probe('disarm', performance.now() + INPUT_DELIVERY_LIMIT_MS))
        .catch(() => {});
    }
  }

  #sendKey(key) {
    const keyCode = ELECTRON_KEY_CODES[key] || key;
    this.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    if (CHARACTER_KEYS.has(key)) {
      this.webContents.sendInputEvent({ type: 'char', keyCode });
    }
    this.webContents.sendInputEvent({ type: 'keyUp', keyCode });
  }

  #assertAvailable() {
    if (this.destroyed || this.webContents.isDestroyed?.() === true) {
      throw new AutomationError(ERROR_CODES.TAB_NOT_FOUND, 'The automation tab was closed');
    }
  }

  async #waitConditionMatches(options) {
    switch (options.condition) {
      case 'load':
        return !this.navigationInProgress && this.webContents.isLoading?.() !== true;
      case 'navigation':
        return this.navigationId > options.sinceNavigationId;
      case 'url':
        return this.webContents.getURL?.() === options.url;
      case 'element': {
        this.#requireReference(options.ref);
        const navigationId = this.navigationId;
        const result = await this.#execute(
          referencedElementMatchesState,
          [options.ref, options.state],
          false,
          [readControlState]
        );
        if (navigationId !== this.navigationId) throw this.#staleReferenceError();
        this.#assertActionResult(result);
        return result.matched === true;
      }
      case 'text': {
        const navigationId = this.navigationId;
        try {
          const matched = await this.#execute(pageContainsText, [options.text], false);
          return navigationId === this.navigationId && matched === true;
        } catch (error) {
          this.#assertAvailable();
          if (
            navigationId !== this.navigationId ||
            this.navigationInProgress ||
            this.webContents.isLoading?.() === true
          ) {
            return false;
          }
          throw error;
        }
      }
      default:
        return false;
    }
  }

  #waitDelay(delayMs, signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, delayMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(this.#cancelledWaitError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  #cancelWaits() {
    const count = this.activeWaits.size;
    for (const waitController of this.activeWaits) waitController.abort();
    return count;
  }

  #cancelledWaitError() {
    return new AutomationError(ERROR_CODES.USER_CANCELLED, 'The page wait was cancelled', {
      retryable: true,
    });
  }

  #pruneReferences() {
    for (const [ref, reference] of this.references) {
      if (reference.navigationId < this.navigationId - 3) this.references.delete(ref);
    }
    while (this.references.size > MAX_RETAINED_REFERENCES) {
      this.references.delete(this.references.keys().next().value);
    }
  }
}

module.exports = {
  AUTOMATION_WORLD_ID,
  wheelScroll,
  settleScroll,
  awaitFirstPaint,
  WebContentsPageAdapter,
};
