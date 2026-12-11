// Bee/Swarm node UI controls
import { state, getDisplayMessage } from './state.js';
import { fetchAntJson } from './wallet/ant-api.js';
import { pushDebug } from './debug.js';
import { UNKNOWN, versionText } from './ui-format.js';

// DOM elements (initialized in initAntUi)
let beeToggleBtn = null;
let beeToggleSwitch = null;
let beePeersCount = null;
let beeNetworkPeers = null;
let beeVersionText = null;
let beeInfoPanel = null;
let beeStatusRow = null;
let beeStatusLabel = null;
let beeStatusValue = null;
let beeVerifyFailedNotice = null;
let beeMessagesOffNotice = null;
let beeActKeyText = null;
let beeActKeyCopy = null;

// The ACT public key last read from the node's /addresses (#1188), or null.
// Not cached across menu opens the way the version is: the endpoint can move
// from the bundled node to an external Bee, and a stale key would send
// shares to the wrong node.
let actPublicKey = null;
let actKeyCopiedTimer = null;
// Bumped every time the info panel is torn down, so a /addresses reply from
// an earlier open (or an earlier node behind the same menu) can't repaint a
// later one.
let actKeyGeneration = 0;
// The generation an /addresses read is in flight for, or null: one read per
// open at a time, since the 5 s status refresh calls updateAntUi again while
// one may still be pending. A read left over from an earlier open doesn't
// hold up the current one.
let actKeyInFlight = null;

// Compressed (66 hex, 02/03) or uncompressed (130 hex, 04) secp256k1 key, as
// Bee and Ant report it; an optional 0x is tolerated.
const ACT_PUBLIC_KEY_RE = /^(?:0x)?(?:0[23][0-9a-f]{64}|04[0-9a-f]{128})$/i;

const shortKey = (key) => {
  const hex = key.replace(/^0x/i, '');
  return `${hex.slice(0, 6)}…${hex.slice(-4)}`;
};

const paintActKey = (key) => {
  actPublicKey = key;
  if (beeActKeyText) {
    beeActKeyText.textContent = key ? shortKey(key) : UNKNOWN;
    // Monospace for the key itself; the Unknown placeholder reads like every
    // other row's.
    beeActKeyText.classList.toggle('has-key', Boolean(key));
    if (key) beeActKeyText.setAttribute('title', key);
    else beeActKeyText.removeAttribute('title');
  }
  if (beeActKeyCopy) {
    beeActKeyCopy.disabled = !key;
    if (!key) beeActKeyCopy.classList.remove('copied');
  }
};

// Binary availability state
let beeBinaryAvailable = true;

export const stopAntInfoPolling = () => {
  if (state.antPeersInterval) {
    clearInterval(state.antPeersInterval);
    state.antPeersInterval = null;
  }
  if (state.antVisibleInterval) {
    clearInterval(state.antVisibleInterval);
    state.antVisibleInterval = null;
  }
  beeInfoPanel?.classList.remove('visible');
  renderVerifyFailures(null);
  if (beePeersCount) beePeersCount.textContent = '0';
  if (beeNetworkPeers) beeNetworkPeers.textContent = '0';
  if (beeVersionText)
    beeVersionText.textContent = versionText(
      state.antVersionFetched ? state.antVersionValue : ''
    );
  actKeyGeneration += 1;
  paintActKey(null);
};

// "Your external node served content that failed verification" (freedom-core
// design 0009, Failures): shown while main counts a failure of the external
// Swarm node serving now in the last 10 minutes (`externalVerifyFailures` in
// `ant:getStatus`'s reply, a count; 0 for the bundled node). It informs: the
// node stays in use, and only the failing requests failed. Read with the
// status: when the panel opens, then at the status poll's pace.
const renderVerifyFailures = (reply) => {
  if (!beeVerifyFailedNotice) return;
  const failures = reply?.externalVerifyFailures;
  beeVerifyFailedNotice.hidden = !(Number.isSafeInteger(failures) && failures > 0);
};

// "Live messages are off while Tor is on: …" (freedom-core design 0015,
// Messaging, question 4): shown while main refuses subscriptions to the Swarm
// node in use because the session reaches it through a proxy or Tor (an
// external node not on loopback; never the bundled node, nor an external one
// on loopback). Main words it and says when (`panel`, a string or null): it
// pushes the line when Tor or the node changes, and the panel reads it when
// it opens and at the status poll's pace while it's open, since a system
// proxy changes with no event. A failed read keeps the last line. Main
// numbers each read (`revision`): a reply or push older than the last one
// applied is dropped, so a slow read's late reply never hides a newer line.
let messagesRouteRevision = 0;
const renderMessagesRoute = (route) => {
  if (!beeMessagesOffNotice) return;
  if (Number.isSafeInteger(route?.revision)) {
    if (route.revision < messagesRouteRevision) return;
    messagesRouteRevision = route.revision;
  }
  const text = typeof route?.panel === 'string' ? route.panel : '';
  beeMessagesOffNotice.textContent = text;
  beeMessagesOffNotice.hidden = text === '';
};

const fetchMessagesRoute = async () => {
  if (!window.swarmMessages?.getRoute) return;
  try {
    renderMessagesRoute(await window.swarmMessages.getRoute());
  } catch {
    // Keep the last line.
  }
};

// A status reply for the open panel; one that lands after it closed is dropped.
const renderVerifyFailuresIfOpen = (reply) => {
  if (beeInfoPanel?.classList.contains('visible')) renderVerifyFailures(reply);
};

const fetchVerifyFailures = async () => {
  try {
    renderVerifyFailuresIfOpen(await window.ant?.getStatus?.());
  } catch {
    renderVerifyFailuresIfOpen(null);
  }
};

const fetchConnectedPeers = async () => {
  if (!state.antMenuOpen) return;
  if (state.currentAntStatus === 'stopped') {
    stopAntInfoPolling();
    return;
  }
  if (!beeInfoPanel?.classList.contains('visible')) return;

  try {
    const response = await fetchAntJson('/peers');
    if (!beeInfoPanel?.classList.contains('visible')) return;
    if (response.ok) {
      const peersData = response.data;
      const peers = peersData?.peers || peersData || [];
      const count = Array.isArray(peers) ? peers.length : peers?.total || 0;
      if (beePeersCount) beePeersCount.textContent = String(count ?? 0);
    } else if (beePeersCount) {
      beePeersCount.textContent = '0';
    }
  } catch {
    if (beePeersCount) beePeersCount.textContent = '0';
  }
};

const fetchVisiblePeers = async () => {
  if (!state.antMenuOpen) return;
  if (state.currentAntStatus === 'stopped') {
    stopAntInfoPolling();
    return;
  }
  if (!beeInfoPanel?.classList.contains('visible')) return;

  try {
    const response = await fetchAntJson('/topology');
    if (!beeInfoPanel?.classList.contains('visible')) return;
    if (response.ok) {
      const topologyData = response.data;
      const populationSum = Object.values(topologyData?.bins || {}).reduce(
        (sum, bin) => sum + (bin?.population || 0),
        0
      );
      if (beeNetworkPeers) beeNetworkPeers.textContent = String(populationSum ?? 0);
    } else if (beeNetworkPeers) {
      beeNetworkPeers.textContent = '0';
    }
  } catch {
    if (beeNetworkPeers) beeNetworkPeers.textContent = '0';
  }
};

const fetchAntVersionOnce = async () => {
  if (state.antVersionFetched) return;
  try {
    const healthResponse = await fetchAntJson('/health');
    if (healthResponse.ok) {
      const healthData = healthResponse.data;
      // antd reports a wire-format version like "antd/0.5.8-<build>"; surface
      // it as the product label "Ant 0.5.8" to match the rest of the UI.
      const rawVersion = (healthData?.version || '').split('-')[0];
      const antSemver = rawVersion.includes('/') ? rawVersion.split('/').pop() : rawVersion;
      state.antVersionValue = antSemver ? `Ant ${antSemver}` : '';
      state.antVersionFetched = true;
      if (beeVersionText) beeVersionText.textContent = versionText(state.antVersionValue);
    } else if (beeVersionText) {
      beeVersionText.textContent = UNKNOWN;
    }
  } catch {
    if (beeVersionText) beeVersionText.textContent = UNKNOWN;
  }
};

const fetchActPublicKey = async () => {
  if (!state.antMenuOpen) return;
  if (!beeInfoPanel?.classList.contains('visible')) return;

  const generation = actKeyGeneration;
  if (actKeyInFlight === generation) return;
  actKeyInFlight = generation;
  let key = null;
  try {
    const response = await fetchAntJson('/addresses');
    const reported = response.ok ? response.data?.publicKey : null;
    if (typeof reported === 'string' && ACT_PUBLIC_KEY_RE.test(reported)) key = reported;
  } catch {
    key = null;
  } finally {
    if (actKeyInFlight === generation) actKeyInFlight = null;
  }
  // The menu closed or the node stopped while the read was in flight.
  if (generation !== actKeyGeneration) return;
  if (!state.antMenuOpen || !beeInfoPanel?.classList.contains('visible')) return;
  paintActKey(key);
};

const copyActPublicKey = async () => {
  const key = actPublicKey;
  if (!key || !beeActKeyCopy) return;
  try {
    await window.electronAPI.copyText(key);
    beeActKeyCopy.classList.add('copied');
    if (actKeyCopiedTimer) clearTimeout(actKeyCopiedTimer);
    actKeyCopiedTimer = setTimeout(() => {
      beeActKeyCopy?.classList.remove('copied');
      actKeyCopiedTimer = null;
    }, 1500);
  } catch (err) {
    console.error('[ant-ui] Copy ACT public key failed:', err);
    pushDebug(`Copy ACT public key failed: ${err?.message || err}`);
  }
};

export const startAntInfoPolling = () => {
  if (!state.antMenuOpen || state.currentAntStatus === 'stopped') {
    stopAntInfoPolling();
    return;
  }

  beeInfoPanel?.classList.add('visible');

  fetchConnectedPeers();
  fetchVisiblePeers();
  fetchVerifyFailures();
  fetchMessagesRoute();
  if (!state.antVersionFetched) fetchAntVersionOnce();
  // Not per poll tick: the key doesn't change while the node runs. Read on
  // each open (a reopen picks up a node switch) and again from updateAntUi
  // once the node reports running, if the first read found it still starting.
  if (!actPublicKey) fetchActPublicKey();

  if (state.antPeersInterval) clearInterval(state.antPeersInterval);
  state.antPeersInterval = setInterval(fetchConnectedPeers, 500);

  if (state.antVisibleInterval) clearInterval(state.antVisibleInterval);
  state.antVisibleInterval = setInterval(fetchVisiblePeers, 1000);
};

export const updateAntUi = (status, error) => {
  if (state.suppressRunningStatus && status === 'running') {
    return;
  }
  if (status === 'stopped' || status === 'error') {
    state.suppressRunningStatus = false;
  }

  state.currentAntStatus = status;

  // Fetch version immediately when Bee becomes running (don't wait for polling)
  if (status === 'running' && !state.antVersionFetched) {
    fetchAntVersionOnce();
  }
  // Same for the ACT key, but only while the menu shows it (the read bails
  // otherwise): an open menu whose first read hit a node still starting.
  if (status === 'running' && !actPublicKey) {
    fetchActPublicKey();
  }

  // Update status line and toggle state from registry
  updateAntStatusLine();
  updateAntToggleState();

  if (!beeToggleBtn || !beeToggleSwitch) return;

  beeToggleSwitch.classList.remove('running');
  switch (status) {
    case 'running':
    case 'starting':
      beeToggleSwitch.classList.add('running');
      break;
    case 'error':
      if (error) pushDebug(`Ant Error: ${error}`);
      break;
    case 'stopping':
    case 'stopped':
    default:
      // Clear status row when stopped
      if (beeStatusRow) beeStatusRow.classList.remove('visible');
      break;
  }

  if (state.antMenuOpen) {
    if (status === 'stopped') {
      stopAntInfoPolling();
    } else if (
      !state.antPeersInterval &&
      !state.antVisibleInterval &&
      beeToggleSwitch?.classList.contains('running')
    ) {
      startAntInfoPolling();
    }
  }
};

export const resetAntVersion = () => {
  state.antVersionFetched = false;
  state.antVersionValue = '';
  if (beeVersionText) beeVersionText.textContent = UNKNOWN;
};

const setToggleDisabled = (disabled) => {
  if (!beeToggleBtn) return;

  if (disabled) {
    beeToggleBtn.classList.add('disabled');
    beeToggleBtn.setAttribute('disabled', 'true');
    beeToggleBtn.setAttribute('title', 'Swarm binary not found');
  } else {
    beeToggleBtn.classList.remove('disabled');
    beeToggleBtn.removeAttribute('disabled');
    beeToggleBtn.removeAttribute('title');
  }
};

// Update the status row from registry
export const updateAntStatusLine = () => {
  if (!beeStatusRow || !beeStatusLabel || !beeStatusValue) return;

  const message = getDisplayMessage('ant');

  if (message) {
    // Parse "Label: value" format
    const colonIndex = message.indexOf(':');
    if (colonIndex > 0) {
      beeStatusLabel.textContent = message.substring(0, colonIndex + 1);
      beeStatusValue.textContent = message.substring(colonIndex + 1).trim();
    } else {
      // Fallback for messages without colon
      beeStatusLabel.textContent = message;
      beeStatusValue.textContent = '';
    }
    beeStatusRow.classList.add('visible');
  } else {
    beeStatusLabel.textContent = '';
    beeStatusValue.textContent = '';
    beeStatusRow.classList.remove('visible');
  }
};

// Update toggle disabled state based on node mode
export const updateAntToggleState = () => {
  if (!beeToggleBtn) return;

  const mode = state.registry?.ant?.mode;
  const isReused = mode === 'reused';

  if (isReused) {
    beeToggleBtn.classList.add('external');
    beeToggleBtn.setAttribute('title', 'Using existing node — cannot be controlled from Freedom');
  } else if (beeBinaryAvailable) {
    beeToggleBtn.classList.remove('external');
    beeToggleBtn.removeAttribute('title');
  }
};

export const initAntUi = () => {
  // Initialize DOM elements
  beeToggleBtn = document.getElementById('bee-toggle-btn');
  beeToggleSwitch = document.getElementById('bee-toggle-switch');
  beePeersCount = document.getElementById('bee-peers-count');
  beeNetworkPeers = document.getElementById('bee-network-peers');
  beeVersionText = document.getElementById('bee-version-text');
  beeInfoPanel = document.querySelector('.bee-info');
  beeStatusRow = document.getElementById('bee-status-row');
  beeStatusLabel = document.getElementById('bee-status-label');
  beeStatusValue = document.getElementById('bee-status-value');
  beeVerifyFailedNotice = document.getElementById('bee-verify-failed-notice');
  beeMessagesOffNotice = document.getElementById('bee-messages-off-notice');
  window.swarmMessages?.onRoute?.(renderMessagesRoute);
  beeActKeyText = document.getElementById('bee-act-key-text');
  beeActKeyCopy = document.getElementById('bee-act-key-copy');

  beeActKeyCopy?.addEventListener('click', () => {
    copyActPublicKey();
  });

  // Check binary availability
  if (window.ant) {
    window.ant.checkBinary().then(({ available }) => {
      beeBinaryAvailable = available;
      setToggleDisabled(!available);
      if (!available) {
        pushDebug('Swarm binary not found - toggle disabled');
      }
    });
  }

  // Toggle button listener
  beeToggleBtn?.addEventListener('click', () => {
    if (!beeBinaryAvailable) return;

    // Don't allow toggling when using an external node
    const mode = state.registry?.ant?.mode;
    if (mode === 'reused') return;

    if (state.currentAntStatus === 'running' || state.currentAntStatus === 'starting') {
      state.suppressRunningStatus = true;
      beeToggleSwitch?.classList.remove('running');
      stopAntInfoPolling();
      pushDebug('User toggled Swarm Off');
      window.ant
        .stop()
        .then(({ status, error }) => updateAntUi(status, error))
        .catch((err) => {
          console.error('Failed to toggle Ant', err);
          pushDebug(`Failed to toggle Ant: ${err.message}`);
        });
    } else {
      state.suppressRunningStatus = false;
      beeToggleSwitch?.classList.add('running');
      startAntInfoPolling();
      pushDebug('User toggled Swarm On');
      window.ant
        .start()
        .then(({ status, error }) => updateAntUi(status, error))
        .catch((err) => {
          console.error('Failed to toggle Ant', err);
          pushDebug(`Failed to toggle Ant: ${err.message}`);
        });
    }
  });

  // Listen for status updates from main process
  if (window.ant) {
    const handleStatus = ({ status, error }) => {
      pushDebug(`Ant Status Update: ${status} ${error ? `(${error})` : ''}`);
      updateAntUi(status, error);
    };
    window.ant.onStatusUpdate(handleStatus);

    // Initial status check
    const refreshBeeStatus = () => {
      window.ant.getStatus().then((reply) => {
        updateAntUi(reply.status, reply.error);
        renderVerifyFailuresIfOpen(reply);
      });
      if (beeInfoPanel?.classList.contains('visible')) fetchMessagesRoute();
    };
    refreshBeeStatus();
    setInterval(refreshBeeStatus, 5000);
  }
};
