/**
 * The approvals document's page (freedom-core design 0011, "The approvals
 * document" and "Rendering a page's data"; APS-1, APS-2).
 *
 * It shows the one prompt main shows this window, from its kind's template
 * (approvals-kinds.js), and sends back the user's decision for that handle
 * alone. Much of what a prompt shows is a hostile page's choice, and script
 * running here could approve by itself, so (approvals-core.js):
 *
 *   - a closed, bounded schema per kind: an unknown kind or field, a wrong
 *     type, a value over its bound, or a view over 256 KiB shows a fixed
 *     error, and the prompt can then only be rejected; a view main sends in
 *     parts (APS-4) is asked for part by part, joined, and checked whole,
 *     within 4 MiB, before anything of it shows or the prompt is reported
 *     shown;
 *   - text only: every value goes in with `textContent`, from fixed
 *     templates; nothing from a page is ever markup, a style, a URL or an
 *     attribute (and the CSP's Trusted Types make every markup sink throw);
 *   - control, invisible and direction-changing characters show as visible
 *     escapes, and a long value is cut with a visible mark and shown in full
 *     in a scrolling box;
 *   - clicks and keys do nothing for 500 ms after a prompt appears, its
 *     content changes, or the panel is shown again or moves; an activation
 *     counts only if its press, too, came after the delay;
 *   - Enter never approves: no button is the default, focus starts on
 *     Reject, Enter does nothing anywhere, and approving by keyboard is
 *     Space on a focused Approve.
 *
 * An approval for an account that signs on a device keeps the panel up,
 * saying where to confirm, until main answers it. On the core's Ledger
 * backend (freedom-core design 0016, deviation `cancel`; LDG-3's PR 10),
 * once main says the device step can be cancelled (`onWaiting`), Reject
 * stays enabled: it cancels the device's request (`bridge.cancel`), the
 * page hears a rejection, and the panel shows main's notice (point 18) for
 * a moment, unless another prompt comes first.
 *
 * While an approval waits on a Ledger that can show only two hashes, main
 * sends the hash-only warning with them (freedom-core design 0016, Q23;
 * LDG-3's PR 11): it shows in the waiting state, the hashes as the device
 * will show them, and is reported on screen after two animation frames,
 * with the document visible and the warning laid out. Main's relay holds
 * the device until that report.
 *
 * A classic script, loaded last of the three.
 */
(function approvalsDocument(root) {
  'use strict';

  const core = root.ApprovalsCore;
  const kinds = root.ApprovalsKinds;
  const bridge = root.approvals;
  const doc = root.document;
  if (!core || !kinds || !bridge || !doc) return;
  const { INPUT_DELAY_MS, NOTICE_MS, MAX_NOTICE_CHARS, INPUT_EVENTS, visible, createInputGate, createBuilders } = core;

  const el = {
    panel: doc.getElementById('panel'),
    heading: doc.getElementById('heading'),
    site: doc.getElementById('site'),
    body: doc.getElementById('body'),
    error: doc.getElementById('error'),
    waiting: doc.getElementById('waiting'),
    hashOnly: doc.getElementById('hash-only'),
    reject: doc.getElementById('reject'),
    approve: doc.getElementById('approve'),
    ledgerSend: doc.getElementById('ledger-send'),
    ledgerSendText: doc.getElementById('ledger-send-text'),
    ledgerSendCancel: doc.getElementById('ledger-send-cancel'),
  };

  const ui = createBuilders(doc);
  const gate = createInputGate({ now: () => root.performance.now() });
  // The checked prompt shown, or null; with the revision of the message it
  // came in, which every report names (APS-4).
  let current = null;
  let form = null; // what its template reads the user's choices from
  let deciding = false;
  // An approval for an account that signs on a device: `{ handle, closed,
  // cancellable, cancelling, over }` while the panel says where to confirm,
  // until main answers it. `cancellable` once main says Reject reaches the
  // device step; `over` once main answered the approval.
  let waiting = null;
  // `{ handle, timer }`: the notice after a Reject cancelled that wait.
  let notice = null;
  // The hash-only warning shown in the waiting state: `{ handle, warning }`.
  let hashOnly = null;
  let hashOnlyFrame = null;
  let armTimer = null;
  let armFrame = null;
  // Each prompt message's turn: a view's parts still arriving for an older
  // message are dropped (APS-4). Main checks the same with the revision
  // every message names: it gives a part, and counts a report, only for the
  // revision it shows.
  let turn = 0;

  // Whether Reject now cancels the device's request the panel waits on.
  const rejectCancels = () => Boolean(waiting && waiting.cancellable && !waiting.cancelling && !notice);

  function setButtons() {
    el.approve.hidden = !current || !current.valid;
    el.approve.disabled = !current || !current.valid || deciding;
    el.reject.disabled = !current || (deciding && !rejectCancels());
  }

  function stopArming() {
    if (armFrame !== null) root.cancelAnimationFrame(armFrame);
    if (armTimer !== null) root.clearTimeout(armTimer);
    armFrame = null;
    armTimer = null;
  }

  // Restart the delay once the prompt is on screen, and tell main. A view
  // still loading its parts is not on screen: nothing arms, and nothing is
  // reported, until it renders in full (APS-4).
  function rearm() {
    gate.disarm();
    stopArming();
    if (!current || current.loading) return;
    el.panel.classList.add('arming');
    const { handle, revision } = current;
    armFrame = root.requestAnimationFrame(() => {
      armFrame = root.requestAnimationFrame(() => {
        armFrame = null;
        if (current?.handle !== handle || current.revision !== revision) return;
        gate.arm();
        // Reported for the revision it rendered: main counts it for that
        // delivery alone (APS-4).
        bridge.shown(handle, revision);
        armTimer = root.setTimeout(() => {
          armTimer = null;
          el.panel.classList.remove('arming');
        }, INPUT_DELAY_MS);
      });
    });
  }

  const WAITING_COPY = Object.freeze({
    ledger: 'Confirm on your Ledger…',
    remote: 'Confirm on your phone…',
  });
  // A page's prompt, or a Safe board's owner (APS-3b): the wallet's other
  // prompts are answered once their token is minted, and the chrome's screen
  // says where to confirm after that.
  const deviceOf = (prompt, choices) => {
    const device = kinds.deviceOf(prompt, choices);
    return device !== null && Object.prototype.hasOwnProperty.call(WAITING_COPY, device) ? device : null;
  };

  function stopHashOnly() {
    hashOnly = null;
    if (hashOnlyFrame !== null) root.cancelAnimationFrame(hashOnlyFrame);
    hashOnlyFrame = null;
    stopWatchingHashOnly();
    el.hashOnly.hidden = true;
    el.hashOnly.replaceChildren();
  }

  // The column above the action row scrolls (approvals.css): the document's
  // body. The action row sticks at its bottom; above it is what shows.
  const scroller = () => doc.scrollingElement && doc.scrollingElement !== doc.documentElement ? doc.scrollingElement : doc.body;
  const actionsTop = () => {
    const actions = el.approve?.parentElement;
    const box = actions && !el.panel.hidden ? actions.getBoundingClientRect() : null;
    return box && box.height > 0 ? box.top : root.innerHeight;
  };
  const MARGIN = 8;
  // Where the column's view starts: under the Ledger line while it shows
  // (it stays at the top), else at the top.
  const viewTop = () => {
    const line = el.ledgerSend && !el.ledgerSend.hidden ? el.ledgerSend.getBoundingClientRect() : null;
    return line && line.height > 0 ? Math.max(0, line.bottom) : 0;
  };

  /**
   * Scroll the column so the run from `first` to `last` sits whole between
   * the Ledger line and the action row: what the prompt showed above it
   * yields its space (the device's instructions, the hash-only warning's
   * caution and hashes). Nothing scrolls inside it: the column is the one
   * scroller.
   */
  function revealRun(first, last = first) {
    if (!first || !last || first.hidden || last.hidden) return;
    const box = scroller();
    const room = actionsTop() - viewTop();
    const height = last.getBoundingClientRect().bottom - first.getBoundingClientRect().top;
    // Some air above and below where there's room for it; where there's
    // just room for the run, none.
    const air = height + MARGIN * 2 <= room ? MARGIN : Math.max(0, Math.floor((room - height) / 2));
    const below = last.getBoundingClientRect().bottom - (actionsTop() - air);
    if (below > 0) box.scrollTop += below;
    const above = viewTop() + air - first.getBoundingClientRect().top;
    if (above > 0) box.scrollTop -= above;
  }

  // Whether the run from `first` to `last` fits between the line and the
  // action row at all.
  const runFits = (first, last) =>
    last.getBoundingClientRect().bottom - first.getBoundingClientRect().top <= actionsTop() - viewTop();
  const reveal = (node) => revealRun(node, node);

  // Whole between the Ledger line and the action row, and inside every
  // element around it that clips (an overflow that isn't visible): a box
  // laid out but cut off by one of them is not on screen.
  const wholeInView = (node) => {
    const box = node.getBoundingClientRect();
    if (!(box.height > 0) || root.getComputedStyle(node).visibility === 'hidden') return false;
    let top = viewTop();
    let bottom = actionsTop();
    for (let around = node.parentElement; around && around !== doc.body; around = around.parentElement) {
      const style = root.getComputedStyle(around);
      if (style.overflowY === 'visible' && style.overflowX === 'visible') continue;
      const outer = around.getBoundingClientRect();
      top = Math.max(top, outer.top);
      bottom = Math.min(bottom, outer.bottom);
    }
    return box.top >= top - 0.5 && box.bottom <= bottom + 0.5;
  };

  // The warning's caution and its two hashes: what must be on screen.
  const hashOnlyParts = () => {
    const caution = el.hashOnly.querySelector('.hash-only-caution');
    const hashes = [...el.hashOnly.querySelectorAll('.mono')];
    return caution && hashes.length === 2 ? [caution, ...hashes] : null;
  };
  // The whole warning where it fits, explanation included; else what must
  // show, the caution and both hashes.
  const revealHashOnly = () => {
    const parts = hashOnlyParts();
    if (!parts) return;
    if (runFits(el.hashOnly, el.hashOnly)) revealRun(el.hashOnly);
    else revealRun(parts[0], parts[parts.length - 1]);
  };

  /**
   * The warning's caution and both hashes, each whole on screen between the
   * Ledger line and the action row, and nothing around them clipping them;
   * where the whole warning fits there, all of it, its explanation too.
   * Where it doesn't, the explanation may run on under the action row: the
   * caution says on its own what the device will and won't show.
   */
  function hashOnlyInView() {
    if (doc.visibilityState !== 'visible' || !laidOut(el.hashOnly)) return false;
    const parts = hashOnlyParts();
    if (!parts || !parts.every((node) => wholeInView(node))) return false;
    return !runFits(el.hashOnly, el.hashOnly) || wholeInView(el.hashOnly);
  }

  // While the warning isn't yet whole on screen (the user scrolls it there,
  // or the panel grows), each scroll or resize looks again.
  let hashOnlyWatch = null;
  function stopWatchingHashOnly() {
    if (!hashOnlyWatch) return;
    const { check, resized } = hashOnlyWatch;
    scroller().removeEventListener('scroll', check);
    root.removeEventListener('resize', resized);
    hashOnlyWatch = null;
  }

  function stopWaiting() {
    waiting = null;
    if (notice) root.clearTimeout(notice.timer);
    notice = null;
    el.waiting.hidden = true;
    el.waiting.textContent = '';
    stopHashOnly();
  }

  // Laid out: an element with a box (an ancestor hidden leaves it none).
  const laidOut = (node) =>
    typeof node.checkVisibility === 'function' ? node.checkVisibility() : node.getClientRects().length > 0;

  /**
   * Main's hash-only warning (`approvals:hash-only`) for the approval this
   * panel waits on: shown with the two hashes as the device shows them, and
   * reported once it is on screen; `warning: null` takes it down.
   */
  function showHashOnly(message) {
    const checked = kinds.checkHashOnly(message);
    if (!checked) return;
    if (checked.warning === null) {
      if (hashOnly?.handle === checked.handle) stopHashOnly();
      return;
    }
    if (!waiting || waiting.handle !== checked.handle || current?.handle !== checked.handle) return;
    stopHashOnly();
    const { handle, warning } = checked;
    const copy = kinds.HASH_ONLY_COPY;
    const row = (label, hash) => {
      const field = ui.own(label, kinds.deviceHash(hash));
      field.classList.add('hash-only-row');
      field.lastChild.classList.add('mono');
      return field;
    };
    // Compact, what to check first: one line of caution and both hashes,
    // which fit whole in the smallest panel, the Ledger line up included;
    // the explanation follows below them.
    el.hashOnly.replaceChildren(
      ui.note(copy.caution, 'hash-only-caution'),
      row(copy.domain, checked.domainSeparator),
      row(copy.message, checked.structHash),
      ui.note(copy.title, 'hash-only-title'),
      ui.note(copy.body, 'hash-only-body')
    );
    el.hashOnly.hidden = false;
    hashOnly = { handle, warning };
    // The warning comes first: the column scrolls to it, above the action
    // row, before anything is reported.
    revealHashOnly();
    const report = () => {
      if (hashOnly?.handle !== handle || hashOnly.warning !== warning || hashOnly.reported) return true;
      if (!hashOnlyInView()) return false;
      hashOnly.reported = true;
      stopWatchingHashOnly();
      bridge.hashOnlyShown(handle, warning);
      return true;
    };
    hashOnlyFrame = root.requestAnimationFrame(() => {
      hashOnlyFrame = root.requestAnimationFrame(() => {
        hashOnlyFrame = null;
        if (hashOnly?.handle !== handle || hashOnly.warning !== warning) return;
        revealHashOnly();
        // Reported only once the warning and both hashes are whole on
        // screen; a box laid out off screen, or under the action row, is
        // not shown.
        if (report()) return;
        // A scroll is the user's: look again. A resize changes the room:
        // bring the warning back into view first, then look again.
        const check = () => {
          report();
        };
        const resized = () => {
          if (hashOnly?.handle === handle && hashOnly.warning === warning) revealHashOnly();
          report();
        };
        hashOnlyWatch = { check, resized };
        scroller().addEventListener('scroll', check, { passive: true });
        root.addEventListener('resize', resized);
      });
    });
  }

  // The wait for `handle` is over: the panel goes if its prompt closed.
  // Returns whether it went.
  function endWait(handle) {
    const closed = Boolean(waiting && waiting.handle === handle && waiting.closed);
    stopWaiting();
    if (closed) clear(handle);
    return closed;
  }

  function render(prompt) {
    stopWaiting();
    current = prompt;
    form = null;
    deciding = false;
    el.body.replaceChildren();
    el.site.textContent = prompt.valid ? visible(prompt.site.label) : '';
    el.error.hidden = prompt.valid;
    if (prompt.valid) {
      const kind = kinds.KINDS[prompt.kind];
      el.heading.textContent = kind.heading(prompt.view);
      el.approve.textContent = kind.approve(prompt.view);
      el.reject.textContent = typeof kind.reject === 'function' ? kind.reject(prompt.view) : 'Reject';
      form = kind.render(prompt.view, ui, el.body) || null;
      // A board's choice names what Approve does (APS-3b): its label follows.
      if (form && typeof form.watch === 'function') {
        const handle = prompt.handle;
        form.watch((label) => {
          if (current?.handle === handle && typeof label === 'string') el.approve.textContent = label;
        });
      }
    } else {
      el.heading.textContent = 'Request';
      el.approve.textContent = 'Approve';
      el.reject.textContent = 'Reject';
    }
    el.panel.hidden = false;
    setButtons();
    // Focus starts on Reject.
    el.reject.focus();
    rearm();
  }

  /**
   * A prompt whose view comes in parts (APS-4): the panel shows it is
   * loading, with nothing to approve and the input gate closed, while the
   * page asks main for each part of that revision in turn. The joined view
   * is checked whole and then shown as any prompt is; a part refused, a
   * length that doesn't match, or a view off its schema shows the fixed
   * error. A revision main has replaced since (`stale`) is dropped, not
   * joined and not shown: the panel stays loading, with nothing to approve,
   * and reads the newer prompt main has already sent it.
   */
  async function load(message, prompt) {
    const mine = turn;
    const { revision } = prompt;
    stopWaiting();
    stopArming();
    gate.disarm();
    current = { handle: prompt.handle, revision, kind: null, site: null, view: null, valid: false, loading: true };
    form = null;
    deciding = false;
    el.body.replaceChildren(ui.note('Loading the request…'));
    el.site.textContent = visible(prompt.site.label);
    el.error.hidden = true;
    el.heading.textContent = 'Request';
    el.approve.textContent = 'Approve';
    el.reject.textContent = 'Reject';
    el.panel.hidden = false;
    el.panel.classList.add('arming');
    setButtons();
    el.reject.focus();
    const parts = [];
    let length = 0;
    for (let index = 0; index < prompt.parts.count && length <= prompt.parts.length; index += 1) {
      let answer;
      try {
        answer = await bridge.viewPart(prompt.handle, revision, index);
      } catch {
        answer = null;
      }
      if (mine !== turn || current?.handle !== prompt.handle || current.revision !== revision) return;
      // Replaced under the same handle, whole or in parts: dropped, not
      // shown as the fixed error; the newer message is on its way.
      if (answer?.ok !== true && answer?.reason === 'stale') return;
      if (answer?.ok !== true || typeof answer.part !== 'string' || answer.part.length === 0) break;
      parts.push(answer.part);
      length += answer.part.length;
    }
    const whole =
      parts.length === prompt.parts.count && length === prompt.parts.length
        ? kinds.checkJoined(message, parts.join(''))
        : null;
    render({
      ...(whole?.valid ? whole : { handle: prompt.handle, kind: null, site: null, view: null, valid: false }),
      revision,
    });
  }

  function clear(handle) {
    if (!current || current.handle !== handle) return;
    // Still signing on its device: the panel stays until main answers.
    if (waiting && waiting.handle === handle) {
      waiting.closed = true;
      return;
    }
    current = null;
    form = null;
    deciding = false;
    gate.disarm();
    stopArming();
    el.panel.hidden = true;
    el.body.replaceChildren();
    el.site.textContent = '';
    setButtons();
  }

  async function decide(approve) {
    if (!current || deciding || (approve && !current.valid)) return;
    // What the user chose, as the template reads it; nothing to approve yet
    // (an empty password, say) leaves the prompt as it is.
    let choices;
    if (approve && form && typeof form.choices === 'function') {
      choices = form.choices();
      if (choices === null) return;
    } else if (!approve && form && typeof form.rejectChoices === 'function') {
      // A choice a rejection carries too (a Radicle write's rule).
      choices = form.rejectChoices();
    }
    const handle = current.handle;
    deciding = true;
    setButtons();
    const device = approve ? deviceOf(current, choices) : null;
    if (device) {
      waiting = { handle, closed: false };
      el.waiting.textContent = WAITING_COPY[device];
      el.waiting.hidden = false;
      // Where to confirm, in view above the action row.
      reveal(el.waiting);
    }
    let answer;
    try {
      answer = await bridge.decide(handle, approve, choices);
    } catch {
      answer = null;
    }
    if (waiting && waiting.handle === handle) {
      waiting.over = true;
      // A Reject under way ends the wait itself, after its notice.
      if (waiting.cancelling || notice) return;
      if (endWait(handle)) return;
    }
    // Refused (too soon for main, say): the user can try again.
    if (current?.handle === handle && answer?.ok !== true) {
      deciding = false;
      setButtons();
    }
  }

  /**
   * Reject while the Ledger waits: main cancels the device's request and
   * answers the page rejected. The panel then shows main's notice (its
   * text, never a page's) until NOTICE_MS have passed, or another prompt
   * shows. Not cancelled (the device answered first), it goes on waiting.
   */
  async function cancelWait() {
    const handle = waiting.handle;
    waiting.cancelling = true;
    setButtons();
    let answer;
    try {
      answer = await bridge.cancel(handle);
    } catch {
      answer = null;
    }
    if (!waiting || waiting.handle !== handle) return;
    waiting.cancelling = false;
    if (answer?.ok === true) {
      const text = typeof answer.notice === 'string' ? answer.notice.slice(0, MAX_NOTICE_CHARS) : '';
      el.waiting.textContent = visible(text);
      el.waiting.hidden = false;
      reveal(el.waiting);
      notice = {
        handle,
        timer: root.setTimeout(() => {
          if (notice?.handle !== handle) return;
          notice = null;
          endWait(handle);
        }, NOTICE_MS),
      };
      setButtons();
      return;
    }
    if (waiting.over) {
      endWait(handle);
      return;
    }
    setButtons();
  }

  const controlOf = (target) => (target === el.approve ? 'approve' : target === el.reject ? 'reject' : 'other');

  for (const type of INPUT_EVENTS) {
    root.addEventListener(
      type,
      (event) => {
        // The Ledger line's Cancel only ever cancels a wallet send: the
        // prompt's input gate isn't its guard. Focus may always move to it
        // (Tab, which activates nothing), and a pointer or Space on it acts,
        // whether or not a prompt has armed the gate (after the document
        // reloaded during a device wait, none has).
        if (el.ledgerSendCancel && event.target === el.ledgerSendCancel) return;
        if ((type === 'keydown' || type === 'keyup') && event.key === 'Tab') return;
        const admitted = gate.admit(type, {
          key: event.key,
          code: event.code,
          repeat: event.repeat === true,
          target: controlOf(event.target),
        });
        if (!admitted) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      true
    );
  }
  // No form ever submits.
  doc.addEventListener('submit', (event) => event.preventDefault(), true);

  el.approve.addEventListener('click', (event) => {
    if (gate.activates('approve', event)) decide(true);
  });
  el.reject.addEventListener('click', (event) => {
    if (!gate.activates('reject', event)) return;
    if (rejectCancels()) cancelWait();
    else decide(false);
  });

  bridge.onPrompt((message) => {
    const prompt = kinds.checkMessage(message);
    if (!prompt) return;
    turn += 1;
    if (prompt.parts) load(message, prompt);
    else render(prompt);
  });
  // The approval waits on a Ledger whose request Reject can still cancel.
  bridge.onWaiting?.((message) => {
    const handle = message?.handle;
    if (!waiting || typeof handle !== 'string' || waiting.handle !== handle) return;
    waiting.cancellable = true;
    setButtons();
  });
  // A wallet send's Ledger signing in this window, while this panel covers
  // the sidebar and its Cancel: the send's line, with a Cancel of its own,
  // which main takes as the send screen's (`approvals:ledger-cancel`).
  const showLedgerSend = (summary) => {
    if (!el.ledgerSend) return;
    if (typeof summary !== 'string') {
      el.ledgerSend.hidden = true;
      el.ledgerSendText.textContent = '';
      doc.body.classList.remove('ledger-line');
      return;
    }
    el.ledgerSendText.textContent = visible(`Your Ledger is waiting for: ${summary || 'a payment'}`);
    el.ledgerSendCancel.disabled = false;
    el.ledgerSendCancel.textContent = 'Cancel';
    el.ledgerSend.hidden = false;
    doc.body.classList.add('ledger-line');
  };
  bridge.onLedgerSend?.((message) => showLedgerSend(message?.summary ?? null));
  el.ledgerSendCancel?.addEventListener('click', async (event) => {
    if (!event.isTrusted || el.ledgerSendCancel.disabled || typeof bridge.ledgerCancel !== 'function') return;
    el.ledgerSendCancel.disabled = true;
    el.ledgerSendCancel.textContent = 'Cancelling…';
    let result;
    try {
      result = await bridge.ledgerCancel();
    } catch {
      result = null;
    }
    if (!result?.ok) {
      el.ledgerSendCancel.disabled = false;
      el.ledgerSendCancel.textContent = 'Cancel';
    }
  });
  bridge.onHidden((message) => clear(message?.handle));
  bridge.onClosed((message) => clear(message?.handle));
  bridge.onMoved(() => rearm());
  if (typeof bridge.onHashOnly === 'function') bridge.onHashOnly((message) => showHashOnly(message));
  root.addEventListener('resize', () => rearm());
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'visible') rearm();
  });

  // Settings > Appearance, which main sends (it doesn't reach
  // `prefers-color-scheme` on every platform): 'system' follows the OS. The
  // chrome's tokens key the light palette on this attribute.
  const dark = root.matchMedia('(prefers-color-scheme: dark)');
  let theme = 'system';
  const applyTheme = () => {
    const isDark = theme === 'dark' || (theme !== 'light' && dark.matches);
    if (isDark) doc.documentElement.removeAttribute('data-theme');
    else doc.documentElement.setAttribute('data-theme', 'light');
  };
  applyTheme();
  dark.addEventListener('change', applyTheme);
  bridge.onTheme((message) => {
    theme = message?.theme === 'light' || message?.theme === 'dark' ? message.theme : 'system';
    applyTheme();
  });

  setButtons();
  bridge.ready();
})(typeof window === 'undefined' ? globalThis : window);
