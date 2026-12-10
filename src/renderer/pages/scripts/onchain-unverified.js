const params = new URLSearchParams(window.location.search);
const target = params.get('target') || '';
const token = params.get('token') || '';
const network = params.get('network') || 'Unknown network';
const chain = params.get('chain') || '?';
const contract = params.get('contract') || 'Unknown contract';
const hash = params.get('hash') || 'Unknown';
const source = params.get('source') || 'Unknown RPC';
const dissented = params.get('dissented') || '';
const isConflict = params.get('conflict') === '1';

document.getElementById('network-el').textContent = `${network} (chain ${chain})`;
document.getElementById('contract-el').textContent = contract;
document.getElementById('source-el').textContent = source;
document.getElementById('hash-el').textContent = hash;

const continueBtn = document.getElementById('continue-btn');
const retryBtn = document.getElementById('retry-btn');

if (isConflict) {
  document.body.classList.remove('unverified');
  document.body.classList.add('conflict');
  document.title = 'RPC servers disagreed about this app';
  document.getElementById('heading-el').textContent = 'RPC servers disagreed about this app';
  document.getElementById('summary-el').textContent =
    'Public RPC endpoints returned different app code. Freedom blocked the load; no app code has run.';
  document.getElementById('learn-more-el').textContent =
    'Try again in case the endpoints were briefly at different chain heads, or configure an RPC you explicitly trust.';
  document.getElementById('dissented-el').textContent = dissented;
  document.querySelectorAll('.conflict-only').forEach((element) => {
    element.hidden = false;
  });
  // A conflict is a hard block: there is no "continue once" for it. Take the
  // control out of the document rather than hiding it, so no stylesheet or
  // injected click can present a dead security action as an available one.
  continueBtn.remove();
  retryBtn.onclick = () => {
    retryBtn.disabled = true;
    window.freedomAPI?.onchainRetry?.(target);
  };
} else {
  // The markup says one public RPC endpoint answered. Main adds `agreed`
  // when two or more agreed, still too few to verify the code, and
  // `required` when the trust names the M they fell short of
  // (onchain-app-protocol.js, `buildOnchainInterstitialUrl`). A count is a
  // whole number of 2 or more, written in digits; anything else (a
  // fraction, a sign, digits too many to be a safe integer) is no count, and
  // the markup's words stay.
  const countParam = (key) => {
    const value = params.get(key) || '';
    const count = /^\d+$/.test(value) ? Number(value) : NaN;
    return Number.isSafeInteger(count) && count >= 2 ? count : null;
  };
  const agreed = countParam('agreed');
  if (agreed !== null) {
    const required = countParam('required');
    const fewer =
      required !== null && required > agreed
        ? `fewer than the ${required} required`
        : 'fewer than required';
    document.getElementById('summary-el').textContent =
      `${agreed} public RPC endpoints agreed on this app's code, ${fewer} to verify it. ` +
      `The code may be correct, but ${agreed} endpoints acting together could have chosen it. ` +
      'The app has not run yet.';
  }
  retryBtn.remove();
  continueBtn.onclick = () => {
    continueBtn.disabled = true;
    window.freedomAPI?.onchainContinueUnverified?.({ target, token });
  };
}

// Shell-driven traversal, not `window.history.back()`: see the comment on the
// same button in `ens-conflict.js`. This page's entry behind it is usually an
// ordinary web page, where the two behave alike — but when it is a
// custom-scheme one (the user walked here from `ipfs://…`), a
// renderer-initiated hop back is caught by the main process' `will-navigate`
// intercept and replayed as a fresh navigation, which restores the URL but
// drops the forward history a traversal keeps.
document.getElementById('back-btn').onclick = () => {
  window.freedomAPI?.interstitialGoBack?.();
};

document.getElementById('settings-btn').onclick = () => {
  window.freedomAPI?.onchainOpenRpcSettings?.();
};
