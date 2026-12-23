// Publish on Swarm — freedom://publish
//
// Uses freedomAPI.swarm.* (internal-only, guarded by webview preload)

const swarm = window.freedomAPI?.swarm;

const PROGRESS_POLL_MS = 2000;
const PROGRESS_TIMEOUT_MS = 600000; // 10 minutes max poll

// DOM refs
const statusBanner = document.getElementById('publish-status-banner');
const actionsSection = document.getElementById('publish-actions');
const publishFileBtn = document.getElementById('publish-file-btn');
const publishFolderBtn = document.getElementById('publish-folder-btn');
const publishTextBtn = document.getElementById('publish-text-btn');
const textInputSection = document.getElementById('publish-text-input');
const textArea = document.getElementById('publish-text-area');
const textSubmitBtn = document.getElementById('publish-text-submit');
const textCancelBtn = document.getElementById('publish-text-cancel');
const progressSection = document.getElementById('publish-progress');
const progressText = document.getElementById('publish-progress-text');
const progressFill = document.getElementById('publish-progress-fill');
const resultSection = document.getElementById('publish-result');
const resultUrl = document.getElementById('publish-result-url');
const resultRef = document.getElementById('publish-result-ref');
const copyUrlBtn = document.getElementById('publish-copy-url');
const copyRefBtn = document.getElementById('publish-copy-ref');
const openUrlBtn = document.getElementById('publish-open-url');
const publishAnotherBtn = document.getElementById('publish-another');
const errorSection = document.getElementById('publish-error');
const errorText = document.getElementById('publish-error-text');
const errorRetryBtn = document.getElementById('publish-error-retry');
const errorSetupBtn = document.getElementById('publish-error-setup');
const historyList = document.getElementById('publish-history-list');
const historyClearBtn = document.getElementById('publish-history-clear');

let progressPollTimeout = null;
let lastResult = null;
let textPublishInFlight = false;

// Cmd+Enter on macOS, Ctrl+Enter elsewhere, publishes the text area like the
// Publish button (#720). Plain Enter, and Enter with any other modifier, still
// edits the text.
const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent || '');
const PUBLISH_SHORTCUT_LABEL = IS_MAC ? '\u2318\u21a9' : 'Ctrl+Enter';

function isPublishShortcut(event) {
  if (event.key !== 'Enter' || event.isComposing) return false;
  if (event.altKey || event.shiftKey) return false;
  return IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

// ============================================
// Init
// ============================================

function init() {
  if (!swarm) {
    showBanner('Swarm publishing API is not available.', 'error');
    disableActions();
    return;
  }

  publishFileBtn?.addEventListener('click', handlePublishFile);
  publishFolderBtn?.addEventListener('click', handlePublishFolder);
  publishTextBtn?.addEventListener('click', showTextInput);
  textSubmitBtn?.addEventListener('click', handlePublishText);
  if (textSubmitBtn) textSubmitBtn.title = `Publish (${PUBLISH_SHORTCUT_LABEL})`;
  textArea?.addEventListener('keydown', (event) => {
    if (!isPublishShortcut(event)) return;
    event.preventDefault();
    handlePublishText();
  });
  textCancelBtn?.addEventListener('click', resetToActions);
  publishAnotherBtn?.addEventListener('click', resetToActions);
  errorRetryBtn?.addEventListener('click', resetToActions);
  errorSetupBtn?.addEventListener('click', () => {
    window.freedomAPI?.openPublishSetup?.(errorTarget).catch(() => {});
  });
  copyUrlBtn?.addEventListener('click', () => copyToClipboard(lastResult?.bzzUrl));
  copyRefBtn?.addEventListener('click', () => copyToClipboard(lastResult?.reference));
  openUrlBtn?.addEventListener('click', () => {
    if (lastResult?.bzzUrl) {
      window.freedomAPI?.openInNewTab?.(lastResult.bzzUrl);
    }
  });

  resultUrl?.addEventListener('click', (e) => {
    e.preventDefault();
    if (lastResult?.bzzUrl) {
      window.freedomAPI?.openInNewTab?.(lastResult.bzzUrl);
    }
  });

  historyClearBtn?.addEventListener('click', async () => {
    await swarm.clearPublishHistory();
    loadHistory();
  });

  // Load history on init
  loadHistory();

  // Clean up polling on page unload
  window.addEventListener('pagehide', () => stopProgressPoll());
}

// ============================================
// View management
// ============================================

function showView(view) {
  actionsSection?.classList.toggle('hidden', view !== 'actions');
  textInputSection?.classList.toggle('hidden', view !== 'text');
  progressSection?.classList.toggle('hidden', view !== 'progress');
  resultSection?.classList.toggle('hidden', view !== 'result');
  errorSection?.classList.toggle('hidden', view !== 'error');
}

function resetToActions() {
  stopProgressPoll();
  lastResult = null;
  if (textArea) textArea.value = '';
  showView('actions');
}

function showTextInput() {
  showView('text');
  textArea?.focus();
}

function showBanner(message, type) {
  if (statusBanner) {
    statusBanner.textContent = message;
    statusBanner.className = `publish-banner ${type}`;
    statusBanner.classList.remove('hidden');
  }
}

function disableActions() {
  [publishFileBtn, publishFolderBtn, publishTextBtn].forEach((btn) => {
    if (btn) btn.disabled = true;
  });
}

// ============================================
// Readiness check (deferred to publish time)
// ============================================

// Asks the main process's publish setup (publish-setup-service.js) whether
// the node can publish, and when it cannot, says why and offers the setup.
async function ensurePublishReady() {
  try {
    const state = await window.freedomAPI?.getPublishSetupState?.();
    const readiness = state?.readiness;
    if (!readiness || readiness.ok) return true;
    // Where to go, as main decided it (`action`, Codex round 28): storage
    // that exists (a batch not usable yet, or one that can't take uploads)
    // is Storage's, never a plan's.
    // settings-publishing.js, loaded before this script.
    // eslint-disable-next-line no-undef
    showError(readiness.message || 'Publishing is not set up.', { offerSetup: true, target: publishingRoute(readiness) });
    return false;
  } catch {
    // Can't check — let the publish attempt proceed and fail if needed
    return true;
  }
}

// ============================================
// Publish handlers
// ============================================

async function handlePublishFile() {
  try {
    const picked = await swarm.pickFileForPublish();
    if (!picked?.success && picked?.error) { showError(picked.error); return; }
    if (!picked?.token) return; // User cancelled

    if (!(await ensurePublishReady())) return;

    showView('progress');
    setProgress('Uploading file\u2026', 0);

    const result = await swarm.publishFilePath(picked.token);

    if (!result?.success) {
      showError(result?.error || 'Upload failed.', { offerSetup: result?.needsStorage === true });
      return;
    }

    if (result.tagUid) {
      await pollProgress(result.tagUid, 'Sending file\u2026');
    }

    showResult(result);
  } catch (err) {
    showError(err.message || 'Upload failed.');
  }
}

async function handlePublishFolder() {
  try {
    const picked = await swarm.pickDirectoryForPublish();
    if (!picked?.success && picked?.error) { showError(picked.error); return; }
    if (!picked?.token) return; // User cancelled

    if (!(await ensurePublishReady())) return;

    showView('progress');
    setProgress('Uploading folder\u2026', 0);

    const result = await swarm.publishDirectoryPath(picked.token);

    if (!result?.success) {
      showError(result?.error || 'Upload failed.', { offerSetup: result?.needsStorage === true });
      return;
    }

    if (result.tagUid) {
      await pollProgress(result.tagUid, 'Sending folder\u2026');
    }

    showResult(result);
  } catch (err) {
    showError(err.message || 'Upload failed.');
  }
}

async function handlePublishText() {
  const text = textArea?.value;
  if (!text || textPublishInFlight) return;

  textPublishInFlight = true;
  try {
    if (!(await ensurePublishReady())) return;

    showView('progress');
    setProgress('Publishing text\u2026', 0);

    const result = await swarm.publishData(text);

    if (!result?.success) {
      showError(result?.error || 'Publish failed.', { offerSetup: result?.needsStorage === true });
      return;
    }

    showResult(result);
  } catch (err) {
    showError(err.message || 'Publish failed.');
  } finally {
    textPublishInFlight = false;
  }
}

// ============================================
// Progress polling
// ============================================

function setProgress(text, percent) {
  if (progressText) progressText.textContent = text;
  if (progressFill) progressFill.style.width = `${percent}%`;
}

async function pollProgress(tagUid, label) {
  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    const poll = async () => {
      if (Date.now() - startTime > PROGRESS_TIMEOUT_MS) {
        stopProgressPoll();
        reject(new Error('Upload timed out.'));
        return;
      }

      try {
        const status = await swarm.getUploadStatus(tagUid);
        if (status?.success) {
          setProgress(`${label} ${status.progress}%`, status.progress);
          if (status.done) {
            resolve();
            return;
          }
        }
      } catch {
        // Keep polling
      }
      progressPollTimeout = setTimeout(poll, PROGRESS_POLL_MS);
    };
    poll();
  });
}

function stopProgressPoll() {
  if (progressPollTimeout) {
    clearTimeout(progressPollTimeout);
    progressPollTimeout = null;
  }
}

// ============================================
// Result display
// ============================================

function showResult(result) {
  lastResult = result;
  showView('result');
  loadHistory();

  if (resultUrl) {
    resultUrl.textContent = result.bzzUrl || '--';
    resultUrl.href = '#';
  }

  if (resultRef) {
    resultRef.textContent = result.reference || '--';
  }
}

// The screen the error's button opens, and its label with it.
let errorTarget = 'setup';

function showError(message, { offerSetup = false, target = 'setup' } = {}) {
  showView('error');
  if (errorText) errorText.textContent = message;
  errorTarget = target;
  if (errorSetupBtn) errorSetupBtn.textContent = target === 'storage' ? 'Manage Storage' : 'Set Up Publishing';
  errorSetupBtn?.classList.toggle('hidden', !offerSetup);
  if (offerSetup) void explainSetupWithoutWallet(message);
}

// The publish setup lives in the wallet sidebar, which the Identity & Wallet
// feature flag gates: with it off, the button would open nothing (#719), so
// say where to turn it on instead, as the Settings row does.
async function explainSetupWithoutWallet(message) {
  let settings;
  try {
    settings = await window.freedomAPI?.getSettings?.();
  } catch {
    return;
  }
  if (!settings || settings.enableIdentityWallet === true) return;
  if (errorText?.textContent !== message) return; // A newer error is up.
  errorSetupBtn?.classList.add('hidden');
  errorText.textContent = `${message} Enable Identity & Wallet under Advanced to publish on Swarm.`;
}

async function copyToClipboard(text) {
  if (!text) return;
  if (window.freedomAPI?.copyText) {
    await window.freedomAPI.copyText(text);
  }
}

// ============================================
// History
// ============================================

async function loadHistory() {
  if (!swarm?.getPublishHistory) return;

  try {
    const result = await swarm.getPublishHistory();
    if (result?.success) {
      renderHistory(result.entries || []);
    }
  } catch {
    // Non-critical
  }
}

function renderHistory(entries) {
  if (!historyList) return;

  historyClearBtn?.classList.toggle('hidden', entries.length === 0);

  if (entries.length === 0) {
    historyList.innerHTML = '<div class="publish-history-empty">No publishes yet</div>';
    return;
  }

  historyList.innerHTML = '';

  entries.forEach((entry) => {
    const item = document.createElement('div');
    item.className = 'publish-history-item';

    const typeIcon = {
      data: '\u{1F4DD}',
      file: '\u{1F4C4}',
      directory: '\u{1F4C1}',
      chunk: '\u{1F9E9}',
      soc: '\u{1F510}',
    }[entry.type] || '\u{1F4E6}';

    const header = document.createElement('div');
    header.className = 'publish-history-item-header';

    const nameEl = document.createElement('span');
    nameEl.className = 'publish-history-item-name';
    nameEl.textContent = `${typeIcon} ${entry.name || 'Untitled'}`;
    header.appendChild(nameEl);

    const statusEl = document.createElement('span');
    statusEl.className = 'publish-history-item-status';
    statusEl.dataset.status = entry.status;
    statusEl.textContent = entry.status;
    header.appendChild(statusEl);

    item.appendChild(header);

    if (entry.bzzUrl && entry.status === 'completed') {
      const urlEl = document.createElement('a');
      urlEl.className = 'publish-history-item-url';
      urlEl.href = '#';
      urlEl.textContent = entry.bzzUrl;
      urlEl.addEventListener('click', (e) => {
        e.preventDefault();
        window.freedomAPI?.openInNewTab?.(entry.bzzUrl);
      });
      item.appendChild(urlEl);
    } else if (entry.reference && entry.status === 'completed') {
      const refEl = document.createElement('div');
      refEl.className = 'publish-history-item-url';
      refEl.textContent = entry.reference;
      item.appendChild(refEl);
    }

    const timeEl = document.createElement('div');
    timeEl.className = 'publish-history-item-time';
    timeEl.textContent = formatTimestamp(entry.timestamp);
    item.appendChild(timeEl);

    historyList.appendChild(item);
  });
}

function formatTimestamp(iso) {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleString();
  } catch {
    return iso;
  }
}

// ============================================
// Start
// ============================================

init();
