/**
 * Phone account check (#1078): Check on Phone.
 *
 * A phone record is added `unchecked`, from the phone's answer to the
 * window's connect job (freedom-core design 0012, "One scan"; ./bridge.js
 * `takeConnectedAddress`): that shows the phone shared the address, not
 * that it holds its key. This check does: the phone signs a challenge that
 * names the account and carries a fresh nonce, over a session of its own
 * in the window's phone panel (./phone-panel.js; one check per window, below
 * every core job: ./bridge.js `requestAccountCheck`), and main recovers the
 * signer with the check every phone signature gets (./signer.js). The
 * challenge is built and checked within one call, so no earlier signature
 * can answer it.
 *
 * It runs when the user asks (Wallet Settings), and a phone owner of a new
 * Safe must have passed it, or have had any signature main verifies for
 * it (../signers.js).
 */

const { randomBytes } = require('crypto');

const { getAddress, verifyMessage } = require('ethers');

const { requestAccountCheck } = require('./bridge');
const { REMOTE_ERROR_CODES } = require('./errors');
const { verifiedSignature } = require('./signer');
const { messageToBytes } = require('../signing-utils');

/** The job's purpose, for the QR panel's wording. */
const ACCOUNT_CHECK_PURPOSE = 'account-check';

/**
 * The text the phone is asked to sign: what it is for, the account, and
 * a nonce.
 *
 * @param {string} address
 * @param {string} nonce - 64 hex characters
 * @returns {string}
 */
function buildAccountChallenge(address, nonce) {
  return [
    'Freedom: confirm that this phone holds the account',
    getAddress(address),
    '',
    'Signing this only checks the account in your Freedom wallet. It sends nothing and costs nothing.',
    '',
    `Nonce: ${nonce}`,
  ].join('\n');
}

/**
 * Ask the phone to sign a fresh challenge as `address`.
 *
 * @param {string} address - The account the phone must sign as
 * @param {number|null} [walletIndex] - Its record, when it has one
 * @returns {Promise<boolean>} true when the phone signed as the account,
 *   false when it answered from another one (REMOTE_WRONG_ACCOUNT)
 * @throws the bridge's REMOTE_* error, or a bad signature's, when no answer
 *   shows either (timeout, cancel, rejection on the phone, malformed reply)
 */
async function proveRemoteAccount(address, walletIndex = null) {
  const bytes = messageToBytes(buildAccountChallenge(address, randomBytes(32).toString('hex')));
  try {
    const signature = await requestAccountCheck({
      walletIndex,
      address,
      method: 'personal_sign',
      params: ['0x' + bytes.toString('hex'), address],
      purpose: ACCOUNT_CHECK_PURPOSE,
    });
    verifiedSignature(address, signature, (sig) => verifyMessage(bytes, sig));
    return true;
  } catch (err) {
    if (err?.code === REMOTE_ERROR_CODES.WRONG_ACCOUNT) return false;
    throw err;
  }
}

module.exports = { proveRemoteAccount, buildAccountChallenge, ACCOUNT_CHECK_PURPOSE };
