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
 * Main says when its views at that place show (`page:panel-visible`: the
 * approvals document, and the phone panel, which shares its bounds), so the
 * layout follows what is on screen, not which prompts are open: a decided
 * prompt that waits on a device, and the notice after a cancel, keep the
 * panel up with no prompt open.
 *
 * One exception keeps the sidebar in view beside the panel: a screen that
 * holds it (wallet/sidebar-hold.js), a Ledger send waiting on the device
 * with its Cancel. Whatever the panel shows meanwhile then goes beside it.
 *
 * Only the layout follows this; which prompt shows, and its decision, are
 * main's.
 */

/**
 * @param {object} state
 * @param {boolean} state.panelVisible one of main's views shows at the panel's place
 * @param {boolean} state.chromePromptShown main shows this window's prompt in the chrome
 * @param {boolean} state.sidebarInView the wallet sidebar is open and laid out
 * @param {boolean} state.sidebarHeld a sidebar screen must stay in view and in reach
 * @returns {{ room: boolean, coverSidebar: boolean }} whether the page makes
 *   room for the panel, and whether the panel covers the sidebar
 */
export function approvalsLayout({ panelVisible, chromePromptShown, sidebarInView, sidebarHeld }) {
  if (panelVisible !== true || chromePromptShown === true) return { room: false, coverSidebar: false };
  if (!sidebarInView || sidebarHeld === true) return { room: true, coverSidebar: false };
  return { room: false, coverSidebar: true };
}
