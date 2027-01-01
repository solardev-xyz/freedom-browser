const params = new URLSearchParams(window.location.search);

document.getElementById('name-el').textContent = params.get('name') || '';
document.getElementById('uri-el').textContent = params.get('uri') || '';
document.getElementById('resolver-el').textContent = params.get('resolver') || '';

// What's shown here is display only: the shell opens the answer it kept.
const continueBtn = document.getElementById('continue-btn');
continueBtn.onclick = () => {
  continueBtn.disabled = true;
  window.freedomAPI?.hnsContinue?.();
};

// Shell-driven, not `window.history.back()`: see `ens-conflict.js`.
document.getElementById('back-btn').onclick = () => {
  window.freedomAPI?.interstitialGoBack?.();
};

document.getElementById('settings-btn').onclick = () => {
  window.freedomAPI?.hnsOpenSettings?.();
};
