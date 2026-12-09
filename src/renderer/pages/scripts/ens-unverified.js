const params = new URLSearchParams(window.location.search);
const name = params.get('name') || '';
const uri = params.get('uri') || '';

document.getElementById('name-el').textContent = name;
document.getElementById('uri-el').textContent = uri;

// The markup says one RPC answered. The shell adds `agreed` when two or more
// agreed, still fewer than the quorum's M, and `required` when the answer's
// trust names that M (navigation.js, `buildNameUnverifiedPageUrl`). A count
// is a whole number of 2 or more, written in digits; anything else (a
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
  document.title = 'Name resolution not verified';
  document.getElementById('heading-el').textContent = 'Resolution not verified';
  document.getElementById('summary-el').textContent =
    `${agreed} RPC servers agreed on this name resolution, ${fewer} to verify it. ` +
    `The destination may be correct, but ${agreed} servers acting together could have chosen it — we can't tell.`;
}

const continueBtn = document.getElementById('continue-btn');
continueBtn.onclick = () => {
  // Guard against double-click: second activation is a no-op visually and
  // avoids firing a duplicate sendToHost that would trigger two loadTarget
  // calls on the shell side.
  continueBtn.disabled = true;
  window.freedomAPI?.ensContinueUnverified?.(name);
};

// Shell-driven traversal, not `window.history.back()`: see the comment on the
// same button in `ens-conflict.js` — a renderer-initiated hop back onto the
// blocked name is replayed through `loadTarget` and re-raises this page.
document.getElementById('back-btn').onclick = () => {
  window.freedomAPI?.interstitialGoBack?.();
};

document.getElementById('settings-btn').onclick = () => {
  window.freedomAPI?.ensOpenSettings?.();
};
