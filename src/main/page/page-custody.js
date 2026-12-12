'use strict';

/**
 * Agent custody of a page's tab, read live at a request (freedom-core design
 * 0011): the Ethereum dispatcher (`page-ethereum.js`) sends it to the core
 * as the request's PageContext `agent`, so the core's prompt for a tab the
 * agent holds goes to the Agent's sheet and no standing rule answers it
 * (design 0012); the core's sends (`page-core-sends.js`) recheck it for a
 * send the sheet approved (A7-6); Swarm's and Radicle's dispatchers read it
 * too.
 *
 * It lived in `page-signing.js`, main's own signing route, until APB-4d
 * removed that route.
 */

/**
 * Whether the agent holds the tab `guestId` now (`agent-tab-custody.js`), or
 * may be opening it: until that is decided no standing rule answers for it
 * either.
 */
function guestInCustody(guestId) {
  const { webContents } = require('electron');
  let contents;
  try {
    contents = webContents.fromId(guestId);
  } catch {
    contents = null;
  }
  const { isAgentPage, isUndecidedPageId } = require('../wallet/agent-tab-custody');
  return isAgentPage(contents) || isUndecidedPageId(guestId);
}

module.exports = { guestInCustody };
