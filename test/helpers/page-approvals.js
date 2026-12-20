'use strict';

/**
 * The approvals documents `createPageRequests` needs (freedom-core design
 * 0011, APS-1), for unit tests: every message main sends a window's document
 * goes to `sink(windowId, channel, payload)`. Main sends `page:prompt-closed`
 * to the chrome as well, so a test that reads the chrome's messages and the
 * document's from one list would see it twice: it is left out, unless
 * `closedToo`. Decisions come back through `decideInWindow` and
 * `cancelInWindow`, as the real document's `approvals:decide` and
 * `approvals:cancel` deliver them.
 */
function pageApprovals(sink = () => {}, { closedToo = false } = {}) {
  return {
    send: (windowId, channel, payload) => {
      if (closedToo || channel !== 'page:prompt-closed') sink(windowId, channel, payload);
    },
  };
}

/**
 * Main's Safe boards (approvals/safe-boards.js) as one prompt each in the
 * window's approvals document, for page tests that only need the board to
 * show and end: a send's board shows `{ safeIndex, state }` as
 * `eth.safe_send` (`stateOf(safeIndex, safeTxHash)` names the state), and a
 * message's `{ safeIndex }` as `eth.safe_message`, approved once its owners
 * have signed. The decision is the board's end: an approval completes a
 * message's board; anything else leaves the board.
 */
function promptBoards(stateOf = (safeIndex, safeTxHash) => ({ safeIndex, safeTxHash })) {
  const none = (raw) => (Object.keys(raw).length === 0 ? {} : null);
  return {
    runSendBoard: (context, { safeIndex, safeTxHash }) =>
      context.prompt({ kind: 'eth.safe_send', view: { safeIndex, state: stateOf(safeIndex, safeTxHash) }, choices: none }),
    runMessageBoard: async (context, { safeIndex }) => {
      const decision = await context.prompt({ kind: 'eth.safe_message', view: { safeIndex }, choices: none });
      if (decision.error) return { error: decision.error };
      return { outcome: decision.approve === true ? 'complete' : 'left' };
    },
  };
}

module.exports = { pageApprovals, promptBoards };
