'use strict';

/**
 * The window's approvals document for the wallet's own kinds (freedom-core
 * design 0011, APS-3), for tests that drive `wallet:confirm-signing`: main's
 * real wallet-approvals.js (`createWalletApprovals`), whose prompts the user
 * approves at once, or as `state.decide(spec)` answers each. Every chrome
 * sender is window 1's. A fee above the threshold is asked again in a second
 * prompt, as in the app, and approving that confirms the fee.
 *
 * From a jest.mock factory of wallet-approvals.js:
 *
 *   jest.mock('../approvals/wallet-approvals', () =>
 *     require('../../../test/helpers/approving-wallet-approvals').approvingWalletApprovalsModule());
 *
 * The mocked module's `approvalsState` holds what was asked (`prompts`, each
 * prompt's `{ kind, view }`) and the decision hook (`decide`). Its
 * dependencies default to main's own modules, as the test mocks them:
 * the identity manager's wallet list (indices 0 to 31 when it has none) and
 * the fee check (wallet/fee-check.js).
 */

/* global jest */

const SRC = '../../src/main';

function defaultWallets() {
  const identity = require(`${SRC}/identity-manager`);
  if (typeof identity.getDerivedWallets === 'function') return identity.getDerivedWallets();
  return Array.from({ length: 32 }, (_, index) => ({ index, name: `Account ${index}`, type: 'mnemonic' }));
}

function approvingWalletApprovalsModule({ getDerivedWallets = defaultWallets, ...deps } = {}) {
  const actual = jest.requireActual(`${SRC}/approvals/wallet-approvals`);
  const approvalsState = { prompts: [], decide: null, shared: null };
  function getWalletApprovals() {
    approvalsState.shared ??= actual.createWalletApprovals({
      walletPrompt: async (windowId, spec) => {
        approvalsState.prompts.push({ windowId, kind: spec.kind, view: spec.view });
        const decision = approvalsState.decide ? await approvalsState.decide(spec) : null;
        return decision ?? { approve: true, choices: {} };
      },
      chromeWindowOf: () => 1,
      getDerivedWallets: async () => getDerivedWallets(),
      checkFees: (tx) => require(`${SRC}/wallet/fee-check`).checkFees(tx),
      checkAtApproval: (tx, options) => require(`${SRC}/wallet/fee-check`).checkAtApproval(tx, options),
      ...deps,
    });
    return approvalsState.shared;
  }
  return { ...actual, getWalletApprovals, approvalsState };
}

/**
 * A stand-in for the window's approvals document where a test only needs
 * the user's approval, not the panel's views: each request is approved at
 * once, and what the approval mints (`onApproved`) joins the answer, as
 * wallet-approvals.js answers. `asked` records each request.
 */
function approvingPanel() {
  const asked = [];
  const approve = async (request, onApproved = () => ({})) => {
    asked.push(request);
    return { ...(await onApproved({ feeAcknowledged: false })), approved: true };
  };
  return { asked, confirm: approve, confirmCoreFee: approve, confirmActivation: approve };
}

module.exports = { approvingWalletApprovalsModule, approvingPanel };
