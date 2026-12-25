/**
 * Ask main for a signing confirmation (security audit O-7).
 *
 * Main signs nothing without a single-use token it issued for exactly the
 * request being signed. Approval screens call this at the moment the user
 * confirms, with the same request they are about to hand to the signing
 * call, and pass `{ confirmation }` along with it as its authorization:
 * only the token, never the rest of what this returns.
 *
 * @param {string} kind - 'wallet-send' | 'dapp-send' | 'sign-message' |
 *   'sign-typed-data' | 'safe-send' | 'safe-message' | 'intent-resend'
 *   (a held payment's {intentId, chainId, sender, nonce, hash}, sent again)
 *   | 'intent-replace' (a held payment's {intentId, chainId, sender, nonce,
 *   to, value, data, gasLimit} with its new fees, signed again at its nonce)
 *   | 'intent-close' (a held payment's {intentId, chainId, sender, nonce,
 *   hashes}, closed by hand once it is shown as Couldn't confirm)
 *   | 'x402-payment' (an HTTP 402 payment's {webContentsId, detectionId,
 *   url, acceptIndex, accept, grant} as its approval card shows it)
 * @param {number|null} accountIndex - the signing wallet / Safe index
 *   (ignored for 'wallet-send' and 'x402-payment': main binds the active
 *   account)
 * @param {*} payload - the request exactly as it will be signed. Main asks
 *   the user in the window's approvals panel, and mints the token only on
 *   their approval there. When main answers FEE_CHECK_ASK_AGAIN, the error
 *   carries that `code` and main's verdict as `feeCheck`.
 * @returns {Promise<{confirmation: string, cancellable?: true}>} the token,
 *   and for a 'wallet-send' whose account (main's, which signs) is a
 *   Ledger's, `cancellable`: its device step can be cancelled from the send
 *   screen. Not part of the authorization.
 */
export async function confirmSigning(kind, accountIndex, payload, options = undefined) {
  const result =
    options === undefined
      ? await window.wallet.confirmSigning(kind, accountIndex, payload)
      : await window.wallet.confirmSigning(kind, accountIndex, payload, options);
  if (!result?.success || !result.token) {
    const error = new Error(result?.error || 'Could not confirm this request');
    if (result?.code) error.code = result.code;
    if (result?.feeCheck) error.feeCheck = result.feeCheck;
    throw error;
  }
  // A wallet send's: whether main's account for it is a Ledger's, whose
  // device step the send screen can cancel. Not part of the authorization.
  return result.cancellable === true ? { confirmation: result.token, cancellable: true } : { confirmation: result.token };
}
