'use strict';

/**
 * The standing cap on Ant's own chequebook refills (node-spend-policy.js),
 * the same pattern as x402's auto-pay cap: `{ capPlur, windowSeconds }`
 * saved as the `antRefillCap` setting, or none. Setting one, or raising it,
 * asks the approvals panel of the window that asked
 * (wallet-approvals.js `confirmCredit`); lowering or removing it asks
 * nothing, since it only narrows what the node may spend.
 */

const WEEK_SECONDS = 7 * 24 * 60 * 60;
// The caps the browsing credit screen offers, in PLUR (1 xBZZ = 1e16).
const CAP_CHOICES = Object.freeze(['10000000000000', '100000000000000', '1000000000000000']);
const MAX_CAP_PLUR = 10n ** 16n;

function parseCap(value) {
  if (!value || typeof value !== 'object') return null;
  const { capPlur, windowSeconds } = value;
  if (typeof capPlur !== 'string' || !/^[1-9]\d{0,30}$/.test(capPlur)) return null;
  const plur = BigInt(capPlur);
  if (plur > MAX_CAP_PLUR || windowSeconds !== WEEK_SECONDS) return null;
  return { capPlur: plur, windowSeconds };
}

/** The cap the settings hold, `{ capPlur: bigint, windowSeconds }`, or null. */
function readRefillCap({ loadSettings = () => require('../settings-store').loadSettings() } = {}) {
  try {
    return parseCap(loadSettings().antRefillCap);
  } catch {
    return null;
  }
}

/**
 * Set the cap to `capPlur` (one of CAP_CHOICES) a week, or remove it
 * (`null`), from chrome `sender`. Raising it asks the panel first.
 * Answers `{ ok, cap }` or `{ ok: false, error }`.
 */
async function setRefillCap(
  { sender, capPlur },
  {
    loadSettings = () => require('../settings-store').loadSettings(),
    saveSettings = (patch) => require('../settings-store').saveSettings(patch),
    // The card also lists the node's payments that may still land (#1571).
    confirm = (request) =>
      require('../approvals/wallet-approvals')
        .getWalletApprovals()
        .confirmCredit({ ...request, ...require('./publish-setup-service').openPaymentsForCredit(request.wallet ?? null) }),
    nodeWallet = () => null,
    // How the panel is asked: `ask(confirmWith)` calls `confirmWith(signal)`
    // and answers `{ answer, same }`, `same` false once the node it asked for
    // no longer runs (browsing-credit-service.js asks only for the node
    // Freedom runs, and withdraws the ask on a switch).
    ask = async (confirmWith) => ({ answer: await confirmWith(null), same: true }),
    nodeChangedMessage = 'The Swarm node changed while you approved, so nothing was changed. Try again.',
  } = {}
) {
  const current = readRefillCap({ loadSettings });
  // A save that fails keeps the limit that is in force, and says so.
  const saved = (patch) => saveSettings(patch) !== false;
  const NOT_SAVED = { ok: false, error: "Freedom couldn't save the change. The limit you had is still in force.", cap: current };
  if (capPlur === null) {
    if (!saved({ antRefillCap: null })) return NOT_SAVED;
    return { ok: true, cap: null };
  }
  if (typeof capPlur !== 'string' || !CAP_CHOICES.includes(capPlur)) return { ok: false, error: 'Choose one of the limits offered.' };
  const next = { capPlur, windowSeconds: WEEK_SECONDS };
  if (!current || BigInt(capPlur) > current.capPlur) {
    const { answer, same } = await ask((signal) =>
      confirm({ sender, signal, action: 'refill-cap', capPlur, windowSeconds: WEEK_SECONDS, wallet: nodeWallet() })
    );
    // Approved for a node that no longer runs: nothing is saved.
    if (!same) return { ok: false, error: nodeChangedMessage, cap: current };
    if (answer?.approved !== true) return { ok: false, error: answer?.code === 'USER_REJECTED' ? null : answer?.error || 'Not approved.' };
  }
  if (!saved({ antRefillCap: next })) return NOT_SAVED;
  return { ok: true, cap: next };
}

module.exports = { WEEK_SECONDS, CAP_CHOICES, readRefillCap, setRefillCap };
