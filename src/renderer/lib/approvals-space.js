/**
 * Where the approvals panel's column comes from (freedom-core design 0011,
 * "The approvals document", Where; APS-2).
 *
 * Main puts the panel, a view it stacks above the chrome, at the right edge
 * of the content area, the wallet sidebar's width (approvals-document.js
 * `panelBounds`). While the sidebar is in view that is the sidebar's own
 * column, so the panel covers the sidebar, and the window shows one column
 * beside the page, not two. While the sidebar is out of view (closed,
 * concealed in full screen, or hidden by Agent-first mode), the page makes
 * room for the panel instead.
 *
 * One exception keeps the sidebar in view beside the panel: a device wait
 * the sidebar holds (a signature in flight whose own prompt has been
 * decided: a Ledger send's "Confirm on your Ledger" and its Cancel). A page's
 * prompt then shows beside it, so the user can still see and cancel what the
 * device is asked to sign. While the wallet's own prompt is still open, it
 * is that flight's own confirmation, and it covers the sidebar as any other.
 *
 * Only the layout follows this; which prompt shows, and its decision, are
 * main's.
 */

/**
 * @param {object} state
 * @param {boolean} state.ownPrompts the window's own (the wallet's) prompts are open
 * @param {boolean} state.guestPrompts the tab in front has an open prompt
 * @param {boolean} state.chromePromptShown main shows this window's prompt in the chrome
 * @param {boolean} state.sidebarInView the wallet sidebar is open and laid out
 * @param {boolean} state.signatureInFlight a device signature holds the sidebar
 * @returns {{ room: boolean, coverSidebar: boolean }} whether the page makes
 *   room for the panel, and whether the panel covers the sidebar
 */
export function approvalsLayout({ ownPrompts, guestPrompts, chromePromptShown, sidebarInView, signatureInFlight }) {
  const showing = !chromePromptShown && (ownPrompts === true || guestPrompts === true);
  if (!showing) return { room: false, coverSidebar: false };
  if (!sidebarInView) return { room: true, coverSidebar: false };
  const deviceWait = signatureInFlight === true && ownPrompts !== true;
  return deviceWait ? { room: true, coverSidebar: false } : { room: false, coverSidebar: true };
}
