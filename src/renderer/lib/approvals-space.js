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
 * The panel never stands beside the sidebar. While a wallet send's Ledger
 * signs, main shows no new prompt (approvals-document.js
 * `holdForDeviceWait`), and what already covers the sidebar shows a line
 * with the send's own Cancel.
 *
 * Only the layout follows this; which prompt shows, and its decision, are
 * main's.
 */

/**
 * @param {object} state
 * @param {boolean} state.panelVisible one of main's views shows at the panel's place
 * @param {boolean} state.sidebarInView the wallet sidebar is open and laid out
 * @returns {{ room: boolean, coverSidebar: boolean }} whether the page makes
 *   room for the panel, and whether the panel covers the sidebar
 */
export function approvalsLayout({ panelVisible, sidebarInView }) {
  if (panelVisible !== true) return { room: false, coverSidebar: false };
  if (!sidebarInView) return { room: true, coverSidebar: false };
  return { room: false, coverSidebar: true };
}
