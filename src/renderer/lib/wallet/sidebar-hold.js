/**
 * A wallet-sidebar screen that must stay in view and in reach while main's
 * panel shows something else (freedom-core design 0011, APS-2).
 *
 * The panel covers the open sidebar (approvals-space.js). Two screens can't
 * be covered: a Ledger send that has been approved and now waits on the
 * device, whose Cancel is the only way to call the device's request back
 * (send.js), and a storage purchase the panel is asking about, whose Cancel
 * withdraws it even when another prompt is in front (publish-setup.js). Any
 * other prompt the panel shows meanwhile answers only itself, so it shows
 * beside the sidebar instead. The screen that needs this says so here, for
 * exactly as long as it needs it; nothing is inferred from which prompts are
 * open.
 *
 * Layout only: it decides where the panel's column comes from, never what
 * the panel shows or what it decides.
 */

let holder = null;
const listeners = new Set();

/** Subscribe to the hold starting or ending. Returns an unsubscribe function. */
export function onSidebarHoldChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(wasHeld) {
  const held = holder !== null;
  if (held === wasHeld) return;
  listeners.forEach((listener) => {
    try {
      listener(held);
    } catch (err) {
      console.error('[SidebarHold] listener failed:', err);
    }
  });
}

/** Hold the sidebar in view for `token`, the screen's own object. */
export function holdSidebar(token) {
  const wasHeld = holder !== null;
  holder = token;
  notify(wasHeld);
}

/** Release the hold `token` took; a later holder's hold is kept. */
export function releaseSidebar(token) {
  if (holder !== token) return;
  holder = null;
  notify(true);
}

export function isSidebarHeld() {
  return holder !== null;
}
