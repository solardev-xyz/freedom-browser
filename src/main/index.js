// Before anything can queue libuv threadpool work: the pool is sized once,
// on first use (uv-threadpool.js, #514).
require('./uv-threadpool').applyThreadpoolSize();

// Set app name early, before electron-log initializes (it uses app name for log path)
const { app, ipcMain } = require('electron');

// Sender checks for every IPC handler (docs/security-audit-electron.md, E-1).
// Installed before anything below can register a handler, so none escapes it.
// The logger is resolved lazily: electron-log must not initialise before the
// app name is set just below.
require('./ipc-sender-policy').installIpcSenderPolicy(ipcMain, {
  logger: { warn: (...args) => require('./logger').warn(...args) },
});

// Packaged builds drop --remote-debugging-port/-pipe unless the launch was
// pointed at a scratch E2E profile (docs/security-audit-electron.md, O-4).
// Must run before Chromium starts its DevTools handler; logged further down,
// once the logger may initialise.
const removedDebugSwitches = require('./remote-debugging-gate').applyRemoteDebuggingGate({ app });
// No read of the profile's Freedom root until its move has settled (below):
// one now would resolve the root layout the move is about to change, and the
// packaged default profile's userData is set before any app.setPath
// (freedom-core design 0013, MG5). Such a read throws until resetFreedomRoot.
const { holdFreedomRoot, profileLayout, resetFreedomRoot } = require('./freedom-root');
holdFreedomRoot();
const RUNTIME_MODE = process.argv.includes('--runtime');
const { RUNTIME_PROCESS_EXIT_CODES } = require('../shared/automation-runtime-contract');
const { createRuntimeServer, inspectRuntimeDiscovery } = require('./automation/runtime-server');

function reportRuntimeLaunchError(code, message, details = {}) {
  console.error(
    JSON.stringify({
      type: 'freedom.runtime.error',
      error: { code, message },
      ...details,
    })
  );
}

const appName = app.isPackaged
  ? process.platform === 'linux'
    ? 'freedom'
    : 'Freedom'
  : 'Freedom Dev';

// Suppress Electron security warnings in development (CSP handles security in production)
if (!app.isPackaged) {
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = 'true';
}

app.name = appName;
app.setName(appName);
// Before any window exists: a source-tree run must not borrow the installed
// app's WM_CLASS/app_id from package.json's desktopName (issue #142).
require('./linux-desktop-name').applyLinuxDesktopName(app);
// Web content sees a plain Chrome User-Agent, without the Freedom/ and
// Electron/ tokens (issue #471). Before any session exists: each one reads the
// fallback when it is created.
require('./web-user-agent').applyWebUserAgent(app);

// E2E test mode (Playwright). `FREEDOM_TEST_MODE=1` activates the
// fixture-driven harness in src/main/test-harness.js (stubbed protocols,
// no real Bee/IPFS spawn). `FREEDOM_TEST_USER_DATA` redirects userData
// to a per-run temp dir so each spec gets a clean settings/bookmarks/
// history store — honoured independently of FREEDOM_TEST_MODE so the
// live-network E2E suite can also opt into a clean userData without
// activating the harness. Both must be applied before any other module
// touches userData.
if (process.env.FREEDOM_TEST_USER_DATA) {
  app.setPath('userData', process.env.FREEDOM_TEST_USER_DATA);
  // Keep E2E download artifacts inside the per-run temp dir instead of
  // polluting the real ~/Downloads folder.
  app.setPath('downloads', require('path').join(process.env.FREEDOM_TEST_USER_DATA, 'downloads'));
}
// Honoured in a packaged build only when the launch also kept a CDP debug port
// on a scratch profile, i.e. the packaged E2E launcher
// (docs/security-audit-electron.md, O-4/O-12); see test-mode.js.
const TEST_MODE = require('./test-mode').isTestModeRequested();
const {
  migrateBeeDataToAntData,
  migrateUserData,
  purgeSetAsideBeeData,
  purgeSetAsideLegacyKuboData,
  setAsideLegacyKuboRepo,
} = require('./migrate-user-data');
if (app.isPackaged && !process.env.FREEDOM_TEST_USER_DATA) {
  migrateUserData({ logger: console });
}
const {
  finishProfileMove,
  getProfileLaunchReport,
  openActiveProfile,
  PROFILE_SWITCH_REJECTED,
  startProfileMove,
  warnAboutLegacyDevData,
} = require('./profile-resolver');
function exitProfileOpenFailed(error) {
  if (RUNTIME_MODE) {
    reportRuntimeLaunchError(
      'PROFILE_INITIALIZATION_FAILED',
      `Freedom runtime could not initialize its profile: ${error?.message || error}`
    );
  } else {
    require('./windows/native-dialogs').showErrorBox(
      'Freedom profile could not open',
      `Freedom could not initialize the selected profile.\n\n${error?.message || error}`
    );
  }
  const exitCode = RUNTIME_MODE ? RUNTIME_PROCESS_EXIT_CODES.PROFILE_INITIALIZATION_FAILED : 1;
  app.exit(exitCode);
  process.exit(exitCode);
}
// The profile, through `freedom-cored profile open` (freedom-core design
// 0013, 5.1; in JS on Windows until its qualification, see
// profile-resolver.js), and app.setPath on it.
let activeProfile = null;
try {
  activeProfile = openActiveProfile(app);
} catch (error) {
  // An `x-freedom-profile:` switch (Linux, profile-switch-scheme.js) naming no
  // registered profile: do nothing at all rather than open some other one.
  if (error?.code === PROFILE_SWITCH_REJECTED) {
    console.warn(`[profile] ${error.message}`);
    app.exit(0);
    process.exit(0);
  }
  exitProfileOpenFailed(error);
}
const profileLaunch = getProfileLaunchReport();
const {
  acquireProfileLock,
  hasStaleProfileLock,
  isLockUnavailableError,
  releaseProfileLock,
  startLockWaitMs,
} = require('./profile-lock');
const {
  isProfileGateHeldSync,
  isProfileHeldElsewhere,
  startProfileGate,
} = require('./profile-gate');
const {
  requestInstanceLockProbeSync,
  requestProfileFocusSync,
  startProfileFocusRequestWatcher,
} = require('./profile-focus-handoff');
const {
  handleLockedProfileLaunch,
  listenForProfileRelaunches,
  recordProfileSwitch,
} = require('./profile-instance-handoff');
const {
  buildColdStartUrls,
  createFirstWindowLinkQueue,
  extractLaunchUrls,
  sanitizeLaunchUrls,
} = require('./launch-urls');
// Links this launch was given (an OS link handler, `freedom <url>`), checked
// against the schemes Freedom opens. A cold start opens them in its first
// window; a second launch of an already-open profile hands them over below.
const launchUrls = extractLaunchUrls(process.argv);
// An in-app switch in another profile is waiting on this `x-freedom-profile:`
// launch; tell it the launch arrived (profile-switch-scheme.js).
recordProfileSwitch(activeProfile, 'received', { logger: console });
// The profile is open elsewhere: hand this launch over to it, or report it
// busy, and exit.
function exitProfileLocked() {
  if (RUNTIME_MODE) {
    const discovery = inspectRuntimeDiscovery(activeProfile);
    reportRuntimeLaunchError('PROFILE_LOCKED', 'The selected Freedom profile is already open', {
      profile: { id: activeProfile.id, displayName: activeProfile.displayName },
      discovery: {
        state: discovery.state,
        path: discovery.discoveryPath,
        ...(discovery.advertisedState && { advertisedState: discovery.advertisedState }),
      },
    });
  } else {
    // Linux: through the running profile's single-instance lock when it
    // answers a probe saying it listens on one, which carries this launch's
    // XDG activation token along (#142); otherwise through the focus-request
    // file. Never the lock without the probe: see profile-instance-handoff.js.
    handleLockedProfileLaunch({
      app,
      profile: activeProfile,
      launchUrls,
      probe: () => requestInstanceLockProbeSync(activeProfile),
      requestFocus: requestProfileFocusSync,
      showError: (title, message) => require('./windows/native-dialogs').showErrorBox(title, message),
      logger: console,
    });
  }
  const exitCode = RUNTIME_MODE ? RUNTIME_PROCESS_EXIT_CODES.PROFILE_LOCKED : 0;
  app.exit(exitCode);
  process.exit(exitCode);
}
// The reader release (0013, "Readers, and the downgrade"): a move's journal
// is completed or rolled back before anything reads the profile, under the
// move's own exclusion, before the gate's holder starts and before main
// takes its lock. Every path getter then resolves the profile's Freedom root
// once (freedom-root.js).
if (profileLaunch.layout === 'pending') {
  let settled;
  try {
    settled = finishProfileMove(activeProfile);
  } catch (error) {
    exitProfileOpenFailed(error);
  }
  console.info(`[profile] A move's journal was found and settled: ${settled}`);
  if (settled === 'busy') exitProfileLocked();
}
// "Open" means a fresh lock or a held profile gate (0013, "The lock"): a
// stale lock whose gate another new build holds is a live profile whose main
// has stalled, handed over to or reported busy, never taken over.
// `profile open` asked the gate; where it didn't run, it is asked here, and
// only for a lock that reads stale.
if (
  isProfileHeldElsewhere(profileLaunch, activeProfile, {
    hasStaleLock: hasStaleProfileLock,
    askGate: (profile) => isProfileGateHeldSync(profile, { log: console }),
  })
) {
  exitProfileLocked();
}
// How long main's lock is tried below (profile-lock.js), read before the
// move, which takes the lock itself: a lock that read fresh with no gate
// held (an older build's, a new build's still starting or replacing its
// gate's holder, a crashed process's) gets one try, as before; otherwise a
// holder is a launch starting at the same moment, settling the move, that
// lets go in a moment.
const profileLockWaitMs = startLockWaitMs(profileLaunch, activeProfile);
// PRF-9's move (0013, "The move"): a profile in the root layout that is idle
// has its Freedom-owned entries moved into `<userData>/freedom/` (a new
// profile takes the empty move), under the move's own exclusion and its
// ten-minute bound, still before the gate's holder starts, main takes its
// lock and anything reads the profile. A deferred or rolled-back move, or one
// skipped (a profile open elsewhere, a node that outlived a crashed main, a
// development build without freedom-cored), leaves the old layout working
// and is tried again at the next start, as is a profile whose journal was
// settled above.
if (profileLaunch.layout === 'root') {
  let moved;
  try {
    moved = startProfileMove(app, activeProfile, profileLaunch);
  } catch (error) {
    exitProfileOpenFailed(error);
  }
  console.info(
    `[profile] The move into freedom/: ${moved.outcome}${moved.reason ? ` (${moved.reason})` : ''}`
  );
  if (moved.outcome === 'busy') exitProfileLocked();
}
// The layout has settled: every path getter resolves the profile's Freedom
// root from here on, once (freedom-root.js).
resetFreedomRoot();
console.info(`[profile] Layout: ${profileLayout(activeProfile.userDataDir)}`);
// The profile gate, from before the lock to after its release
// (profile-gate.js): bootstrap() waits for it before the core, any node, any
// store write and the first window. Until then startup writes none of the
// profile's stores and takes no hand-off: the settings are only peeked at
// (peekSettings, below) and the focus-request watcher starts in bootstrap()
// (startProfileFocusWatcher), so a refused gate leaves both as they were.
const profileGate = startProfileGate(activeProfile, {
  packaged: app.isPackaged,
  log: console,
  // Another new build holds the profile now: stop, as on a compromised lock.
  onFatal: () => app.quit(),
});
let activeProfileLock = null;
try {
  activeProfileLock = acquireProfileLock(activeProfile, {
    logger: console,
    waitMs: profileLockWaitMs,
  });
} catch (error) {
  if (isLockUnavailableError(error)) {
    profileGate.release();
    exitProfileLocked();
  }
  throw error;
}
// An `x-freedom-profile:` switch only raises a profile that is already open
// (profile-switch-scheme.js). It got here because that profile quit between
// the resolver's check and the lock: don't cold-start it in its place.
if (activeProfile.switchOnly) {
  console.warn(`[profile] Refused an x-freedom-profile switch to "${activeProfile.id}": not open`);
  recordProfileSwitch(activeProfile, 'failed', { logger: console });
  releaseProfileLock(activeProfileLock, { logger: console });
  profileGate.release();
  app.exit(0);
  process.exit(0);
}
// Deep-link the profile manager's edit button lands an opened profile on. The
// intent crosses process boundaries as a boolean (focus request field / the
// `--open-settings` launch flag); this is the only place it becomes a URL.
const PROFILE_SETTINGS_DEEPLINK = 'freedom://settings/profile';
let focusCurrentProfileWindow = null;
// Links handed to this process before its first window exists (an early macOS
// `open-url`, a second launch's focus request during cold start). bootstrap()
// drains them into that window's initial tabs; see createFirstWindowLinkQueue.
const firstWindowLinks = createFirstWindowLinkQueue();
// Set once this process holds its single-instance lock (Linux, #142, below).
let listeningOnInstanceLock = false;
// Second launches' focus requests (profile-focus-handoff.js). The watcher's
// checks remove request files and write acknowledgements, so it starts only
// once main holds the profile gate (bootstrap()): a launch refused the gate
// consumes no hand-off. Requests written meanwhile wait in their files.
let profileFocusWatcher = null;
function startProfileFocusWatcher() {
  profileFocusWatcher = startProfileFocusRequestWatcher(
    activeProfile,
    (request) => {
      // The request file is only a transport: re-check the URLs it carries.
      const urls = request?.openSettings
        ? [PROFILE_SETTINGS_DEEPLINK]
        : sanitizeLaunchUrls(request?.urls);
      // A handoff that lands while this process is still cold-starting goes to
      // the first window bootstrap() is about to open (which comes up focused),
      // not to a window of its own racing it. The ack can go out right away:
      // the queue is drained into that window when it is created.
      if (firstWindowLinks.queue(urls)) return Promise.resolve();
      return app.whenReady().then(() => focusCurrentProfileWindow(urls));
    },
    {
      logger: console,
      allowFocus: !RUNTIME_MODE,
      // Another Freedom process asked us to close — e.g. it is deleting this
      // profile and needs our lock released first. Quit on the next tick so the
      // ack is written before shutdown begins.
      onQuit: () => {
        setTimeout(() => app.quit(), 0);
        return Promise.resolve();
      },
      // The answer to a second launch's instance-lock probe (#142).
      isListeningOnInstanceLock: () => listeningOnInstanceLock,
    }
  );
}

// Linux: later launches of this profile arrive as 'second-instance' with the
// launch's XDG activation token (profile-instance-handoff.js, #142). The
// focus-request watcher (startProfileFocusWatcher, above) stays the fallback
// for launches that cannot reach this lock, or that this process does not
// answer the probe for.
listeningOnInstanceLock = listenForProfileRelaunches(app, {
  runtimeMode: RUNTIME_MODE,
  settingsUrl: PROFILE_SETTINGS_DEEPLINK,
  firstWindowLinks,
  focusWindow: (urls) => focusCurrentProfileWindow(urls),
  userDataDir: activeProfile.userDataDir,
  logger: console,
});

// macOS hands a link to the running app through `open-url` rather than argv,
// including the one that launches it, which can arrive before `ready`. Those
// wait for the first window, which opens them; later ones get a new tab.
app.on('open-url', (event, url) => {
  event.preventDefault();
  const urls = sanitizeLaunchUrls([url]);
  if (urls.length === 0) return;
  if (firstWindowLinks.queue(urls)) return;
  focusCurrentProfileWindow(urls);
});

const { version } = require('../../package.json');
const iconPath = app.isPackaged
  ? require('path').join(process.resourcesPath, 'assets', 'icon.png')
  : require('path').join(__dirname, '..', '..', 'assets', 'icon.png');

app.setAboutPanelOptions({
  applicationName: 'Freedom',
  applicationVersion: version,
  version: `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
  copyright: '© 2025-2026 Freedom Team\nCopyleft — MPL-2.0',
  credits: 'A browser for the decentralized web\nSwarm · IPFS · ENS',
  website: 'https://freedombrowser.eth.limo/',
  iconPath,
});

const log = require('./logger');

if (removedDebugSwitches.length) {
  log.warn(
    `[security] Ignored ${removedDebugSwitches.map((name) => `--${name}`).join(', ')}: ` +
      'remote debugging is only available to E2E runs on a scratch profile'
  );
}

// Global error handlers - must be set up early
process.on('uncaughtException', (error) => {
  log.error('Uncaught exception:', error);
});

process.on('unhandledRejection', (reason, _promise) => {
  log.error('Unhandled rejection:', reason);
});

// Main-process event-loop watchdog (#498): logs `[main] event loop blocked N ms`
// when the loop stalls for 1 s or more, with the chain-data reads that were
// running. Started this early so a stall during startup is caught too.
const { describeChainDataActivity } = require('./networks/chain-data-activity');
const eventLoopWatchdog = require('./event-loop-watchdog').startEventLoopWatchdog({
  log,
  describeActivity: describeChainDataActivity,
});

const { createShutdownDiagnostics, registerShutdownSignalHandlers } = require('./shutdown-signals');
const { drainLogFile, flushLogFileSync } = require('./log-file-flush');
const shutdownDiagnostics = createShutdownDiagnostics({ app, logger: log });
const unregisterShutdownSignalHandlers = registerShutdownSignalHandlers({
  app,
  logger: log,
  onSignal: shutdownDiagnostics.signal,
  beforeForceExit: () => flushLogFileSync(log.transports.file),
});
const { BrowserWindow, protocol, safeStorage, session, shell } = require('electron');
const { registerBaseIpcHandlers, broadcastProfileUpdated } = require('./ipc-handlers');
const { watchProfileRegistry } = require('./profile-registry-watcher');
const { installRequestRewriter } = require('./request-rewriter');
const { installAdblockInterception, registerAdblockIpc } = require('./adblock/service');
const { installAdblockUpdater } = require('./adblock/update-scheduler');
const { attachWebRequestDispatcher } = require('./webrequest-dispatcher');
const { installAntApiGuard } = require('./swarm/ant-api-guard');
const { installX402Interception } = require('./x402/intercept');
const {
  installSiweInterception,
  registerSiweIpc,
  forgetAllAccounts: forgetSiweAccounts,
} = require('./siwe-auth/intercept');
const { registerX402Ipc } = require('./x402/ipc');
const { registerBzzProtocol } = require('./swarm/bzz-protocol');
const { registerIpfsProtocol, registerIpnsProtocol } = require('./ipfs/ipfs-protocol');
const { closeDwebSession } = require('./dweb/fetch-admission');
const { installContentTrustCapture, registerContentTrustIpc } = require('./dweb/content-trust');
const { registerRadProtocol } = require('./radicle/rad-protocol');
const {
  installOnchainProvenanceCapture,
  registerOnchainAppProtocol,
  registerOnchainProvenanceIpc,
} = require('./onchain/onchain-app-protocol');
const { registerRadicleApiProtocol } = require('./radicle-api-protocol');

// Register `bzz:`, `ipfs:`, `ipns:`, and `web3:` as privileged standard schemes.
// Must run before `app.whenReady()` —
// see https://www.electronjs.org/docs/latest/api/protocol.
// See README "Swarm Content Retrieval" and "IPFS / IPNS Content Retrieval"
// for why these exist.
const DWEB_PROTOCOL_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true,
  allowServiceWorkers: true,
};
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'freedom-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
  { scheme: 'bzz', privileges: DWEB_PROTOCOL_PRIVILEGES },
  { scheme: 'ipfs', privileges: DWEB_PROTOCOL_PRIVILEGES },
  { scheme: 'ipns', privileges: DWEB_PROTOCOL_PRIVILEGES },
  // ERC-8244 documents are single onchain HTML responses. They need a
  // standard, secure origin and Fetch-compatible Response handling, but
  // deliberately do not get service-worker privileges: their response CSP
  // denies ambient network access and mutable offchain dependencies.
  {
    scheme: 'web3',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  // Embedded Radicle API (radicle-api-protocol.js). Standard host casing
  // is fine here — RIDs travel in the path, not the host.
  { scheme: 'radapi', privileges: DWEB_PROTOCOL_PRIVILEGES },
  // `rad` is deliberately NOT `standard`: standard schemes get their host
  // lowercased by URL canonicalization, which would destroy case-sensitive
  // base58 RIDs (`rad://z3gqcJUoA1n9…`). Non-standard keeps the URL opaque
  // and case-intact; the handler parses it by hand. See rad-protocol.js.
  {
    scheme: 'rad',
    privileges: {
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);
const {
  registerSettingsIpc,
  loadSettings,
  peekSettings,
  onSettingsChanged,
} = require('./settings-store');
const { initSecureDns } = require('./secure-dns');
const { registerShortcutsIpc } = require('./shortcuts-ipc');
const { registerBookmarksIpc } = require('./bookmarks-store');
const { registerHistoryIpc, onHistoryCleared, closeDb: closeHistoryDb } = require('./history');
const {
  registerDownloadsIpc,
  attachDownloadsManager,
  cancelPartitionDownloads: cancelPrivateDownloads,
  cancelAgentDownloads,
  getActiveDownloadCount,
  listAgentDownloads,
  onDownloadActivity,
  runControlledDownload,
  setControlledPage,
  takeBlockedDownload,
} = require('./downloads/downloads-manager');
const { closeDb: closeDownloadsDb } = require('./downloads/downloads-store');
const { createAgentFileUploadController } = require('./agent/file-upload-controller');
const { dropPartition: dropPrivateDownloads } = require('./downloads/private-downloads-store');
const { registerFaviconsIpc } = require('./favicons');
const { registerEnsIpc } = require('./ens-resolver');
const { registerGatewayOfferIpc } = require('./gateway-offer');
const { registerMarkdownViewIpc, installMarkdownDocumentHeaders } = require('./markdown-view');
const myotisManager = require('./myotis/myotis-manager');
const { registerTezosDomainsIpc } = require('./tezos-domains-resolver');
const {
  registerAntIpc,
  createAntLifecycle,
  stopAnt,
  startAnt,
  getStatus: getAntStatus,
  setUseInjectedIdentity: setAntInjectedIdentity,
} = require('./ant-manager');
const {
  registerIpfsIpc,
  stopIpfs,
  startIpfs,
  getStatus: getIpfsStatus,
  syncProfileMode: syncIpfsProfileMode,
  setUseInjectedIdentity: setIpfsInjectedIdentity,
} = require('./ipfs-manager');
const {
  registerRadicleIpc,
  stopRadicleAtQuit,
  startRadicle,
  getCurrentStatus: getRadicleStatus,
  syncProfileMode: syncRadicleProfileMode,
  setUseInjectedIdentity: setRadicleInjectedIdentity,
  createRadicleLifecycle,
} = require('./radicle-manager');
const {
  registerTorIpc,
  stopTor,
  startTor,
  getStatus: getTorStatus,
  registerOnionRoutingSession,
  unregisterOnionRoutingSession,
  unregisterTorWindowSession,
} = require('./tor-manager');
const {
  openTorWindow,
  blockDwebSchemes,
  installTorWindowGate,
  TOR_DENIED_PERMISSIONS,
} = require('./tor-window');
const { installOnionGate } = require('./tor-onion-gate');
const {
  registerIdentityIpc,
  hasVault,
  setBeeLifecycle,
  setRadicleLifecycle,
} = require('./identity-manager');
const { startCore, stopCore } = require('./core/core-process');
const { drainAfterFirstWindow } = require('./keystore-drain');
const { registerQuickUnlockIpc } = require('./quick-unlock');
const { registerWalletIpc } = require('./wallet/wallet-ipc');
const { getIntentStore } = require('./wallet/intent-store');
const { registerIntentIpc } = require('./wallet/intent-ipc');
const { getIntentTracker } = require('./wallet/intent-tracker');
const { registerLedgerIpc } = require('./wallet/ledger/ipc');
const { registerRemoteSignerIpc } = require('./wallet/remote/bridge');
const { registerPhonePanelIpc } = require('./wallet/remote/phone-panel');
const { registerTokenRegistryIpc } = require('./token-registry');
const { registerNetworkConfigIpc } = require('./networks/network-ipc');
const { registerDappPermissionsIpc } = require('./wallet/dapp-permissions');
const {
  installPermissionHandlers,
  registerPermissionsIpc,
  clearPrivateDecisions: clearPrivatePermissionDecisions,
} = require('./permissions/permissions-manager');
const { registerScreenShareIpc } = require('./permissions/screen-share');
const { registerExternalProtocolIpc } = require('./external-protocol');
const { registerPopupBlockerIpc } = require('./popup-blocker');
const { registerSwarmIpc } = require('./swarm/stamp-service');
const { registerRestampIpc } = require('./swarm/restamp-service');
const { registerPublishSetupIpc } = require('./swarm/publish-setup-service');
const { registerBrowsingCreditIpc } = require('./swarm/browsing-credit-service');
const { registerPublishIpc } = require('./swarm/publish-service');
const { registerPublishHistoryIpc } = require('./swarm/publish-history');
const paymentHistory = require('./payment-history');
const { getTransactionStatus: getTxStatus } = require('./wallet/transaction-service');
const { resumePhoneChecks } = require('./wallet/tx-recorder');
const { registerSwarmPermissionsIpc } = require('./swarm/swarm-permissions');
const { registerSwarmProviderIpc } = require('./swarm/swarm-provider-ipc');
const { registerRadiclePermissionsIpc } = require('./radicle/radicle-permissions');
const { registerRadicleProviderIpc } = require('./radicle/radicle-provider-ipc');
const { registerPageRequestsIpc } = require('./page/page-requests');
const { registerApprovalsIpc } = require('./approvals/approvals-document');
const { setAgentPromptRoute } = require('./page/page-eip1193');
const { registerSelectedChainIpc } = require('./wallet/selected-chain');
const { registerPageEvents } = require('./page/page-events');
const { registerFeedStoreIpc } = require('./swarm/feed-store');
const { registerPermissionManifestIpc } = require('./swarm/permission-manifests');
const { registerGithubBridgeIpc, cleanupTempDirs } = require('./github-bridge');
const { registerServiceRegistryIpc } = require('./service-registry');
const { promptForDefaultExternalCandidates } = require('./profile-external-candidates');
const {
  createMainWindow,
  focusOrCreateMainWindow,
  setWindowTitle,
  getMainWindows,
} = require('./windows/mainWindow');
focusCurrentProfileWindow = focusOrCreateMainWindow;
const {
  createPrivateWindow,
  isPrivateWebContents,
  setPrivateSessionConfigurator,
  registerPrivateCleanup,
  getPrivateWindowCount,
} = require('./private/private-windows');
const { initUpdater } = require('./updater');
const { setupApplicationMenu, stopHistoryMenuRefresh, updateTabMenuItems } = require('./menu');
const { registerWebContentsHandlers } = require('./webcontents-setup');
const { registerClientCertificateHandler } = require('./client-certificate');
const {
  configureTouchIdPasskeys,
  installPasskeyAccountChooser,
  registerPasskeysIpc,
} = require('./passkeys');
const {
  createAgentNodeLifecycleTestOptions,
  createAgentNodeRequestTestOptions,
  createAgentWalletTestOptions,
  installTestHarness,
  registerStubProtocols,
  adblockEngineLandingGate,
} = require('./test-harness');
const {
  automationController,
  automationTabIdForRenderer,
  automationTabIdForGuest,
  desktopBindingForAutomationTab,
  registerAutomationWebContents,
  subscribeAutomationTabLifecycle,
  createDesktopAutomationPage,
  createDesktopAutomationPageForHost,
  closeDesktopAutomationPage,
  focusDesktopAutomationPage,
} = require('./automation/runtime');
const { createFreedomAgentRuntime } = require('./agent/runtime');
const { PREVIEW_PARTITION, isolatePreviewNetwork } = require('./agent/workspace-preview-network');
const {
  webMcpBlinkFeatures,
  recordWebMcpLaunch,
  registerWebMcpLaunchIpc,
} = require('./agent/webmcp-launch');
const {
  applyThirdPartyCookieBlocking,
  registerThirdPartyCookiesIpc,
} = require('./third-party-cookies');
let agentPreviewNetwork;
const { getAgentDataDir } = require('./profile-paths');
const { createHiddenPageManager } = require('./automation/hidden-page-manager');
const {
  DEFAULT_RUNTIME_IDLE_TIMEOUT_MS,
  createRuntimeIdleController,
} = require('./automation/runtime-idle-controller');
// Every chain-data caller above holds the chain-data module object and reads
// `.request` at call time, so wrapping the export here covers all of them.
require('./networks/chain-data-activity').instrumentChainData(require('./networks/chain-data'));

let runtimeServer = null;
let hiddenPageManager = null;
let runtimeIdleController = null;
let unregisterRuntimeDownloadActivity = null;
let agentRuntime = null;
const RUNTIME_BUSY_NODE_STATES = new Set(['starting', 'stopping']);

function hasRuntimeNodeTransition() {
  return [getAntStatus(), getIpfsStatus(), getRadicleStatus(), getTorStatus()].some((entry) =>
    RUNTIME_BUSY_NODE_STATES.has(entry?.status)
  );
}

// Native WebMCP only for a launch with AI on; see agent/webmcp-launch.js.
// Peeked at, not loaded: main doesn't hold the profile gate yet, and
// loadSettings() writes the file's migrations back (0013: `locked` before any
// store write). bootstrap()'s first load writes them.
const webMcpFeatures = webMcpBlinkFeatures(peekSettings());
if (webMcpFeatures) app.commandLine.appendSwitch('enable-blink-features', webMcpFeatures);
recordWebMcpLaunch(webMcpFeatures);
// Third-party cookies (#474): a launch-wide switch, so the stored choice at
// launch decides; see third-party-cookies.js.
applyThirdPartyCookieBlocking(app, peekSettings(), { logger: log });
// <link rel=dns-prefetch> asks the system resolver directly: no proxy, no Tor, no CSP,
// and Chromium ignores X-DNS-Prefetch-Control for it. A workspace preview could
// otherwise exfiltrate data in a hostname. Disabled for every renderer, because a
// per-guest switch would not survive renderer process reuse.
app.commandLine.appendSwitch('blink-settings', 'dnsPrefetchingEnabled=false');
log.info('[profile] Active profile:', {
  id: activeProfile.id,
  source: activeProfile.source,
  userDataDir: activeProfile.userDataDir,
  appRoot: activeProfile.appRoot,
  // `profile open`'s wall time, which 0013's latency gate bounds.
  openedBy: profileLaunch.backend,
  ...(profileLaunch.ms !== null && { openMs: Math.round(profileLaunch.ms) }),
  layout: profileLaunch.layout,
  gated: profileGate.gated,
});
warnAboutLegacyDevData(activeProfile, { logger: log });
app.on('will-quit', () => {
  // Writes out any stalls still folded into the watchdog's pending summary.
  eventLoopWatchdog.stop();
  unregisterShutdownSignalHandlers();
  profileFocusWatcher?.stop();
  if (activeProfileLock) {
    releaseProfileLock(activeProfileLock, { logger: log });
    activeProfileLock = null;
  }
  // Only after the lock's release: whenever the lock is held, the gate is.
  profileGate.release();
});

async function bootstrap() {
  // The profile gate's holder says `locked` before the core, any node, any
  // store write or the first window (freedom-core design 0013, "The lock"):
  // main never starts the core for a profile it doesn't hold.
  try {
    await profileGate.whenLocked();
  } catch (error) {
    log.error('[profile] The profile gate could not be taken', { code: error.code });
    releaseProfileLock(activeProfileLock, { logger: log });
    activeProfileLock = null;
    // Another new build holds the profile: as for a fresh lock.
    if (error.code === 'lock_held') exitProfileLocked();
    exitProfileOpenFailed(error);
  }
  // Main holds the profile from here: hand-offs may be taken.
  startProfileFocusWatcher();

  // A suspended machine is not a blocked loop: don't report the sleep.
  // 'suspend' opens the window before the machine sleeps, so the sleep gap is
  // recognised even when the overdue tick beats 'resume' on wake (Windows),
  // while a real stall around the sleep is still reported (see the watchdog).
  const { powerMonitor } = require('electron');
  powerMonitor.on('suspend', () => eventLoopWatchdog.suspend());
  powerMonitor.on('resume', () => eventLoopWatchdog.reset());

  // Carry the injected Swarm identity from the Bee-era bee-data/ into
  // ant-data/. Must run before the Ant node is started below, or antd
  // self-generates a throwaway identity on the empty directory. Its
  // gigabytes of Bee-only state are only set aside here; they are deleted
  // off the main thread once the first window has painted (below, #526).
  migrateBeeDataToAntData();
  // Move the pre-0.8.0 Kubo repo out of ipfs-data/ (keeping the live
  // ipfs-data/freedom-ipfs/), before IPFS starts below. Like the Bee-only
  // state, it is only renamed aside here and deleted after first paint (#101).
  setAsideLegacyKuboRepo();
  // Secure DNS (#472) before anything goes out over Chromium's network stack,
  // so not even the first window's lookups leave as plaintext DNS.
  initSecureDns({ loadSettings, onSettingsChanged });

  const defaultSession = session.defaultSession;
  await defaultSession.clearCache();
  registerBaseIpcHandlers({
    onSetTitle: setWindowTitle,
    onNewWindow: createMainWindow,
    onNewPrivateWindow: createPrivateWindow,
    onNewTorWindow: openTorWindow,
  });
  registerSettingsIpc();
  registerWebMcpLaunchIpc(ipcMain);
  registerThirdPartyCookiesIpc(ipcMain);
  registerAdblockIpc();
  registerShortcutsIpc();
  registerBookmarksIpc();
  registerHistoryIpc();
  registerDownloadsIpc();
  automationController.setDownloadController({
    setControlledPage,
    takeBlockedDownload,
    download: async ({ pageAdapter, ref, conversationId, signal, onProgress }) =>
      runControlledDownload({
        expectedUrl: (await pageAdapter.inspectAction(ref)).navigationTarget,
        pageAdapter,
        conversationId,
        signal,
        onProgress,
        trigger: () => pageAdapter.download(ref),
      }),
    list: listAgentDownloads,
  });
  automationController.setUploadController(
    createAgentFileUploadController({
      dialog: require('./windows/native-dialogs'),
      getOwnerWindow: (webContents) =>
        webContents.getOwnerBrowserWindow?.() || BrowserWindow.fromWebContents(webContents),
    })
  );
  registerFaviconsIpc();
  registerEnsIpc();
  registerGatewayOfferIpc();
  registerMarkdownViewIpc();
  registerTezosDomainsIpc();
  registerAntIpc();
  registerIpfsIpc();
  myotisManager.registerMyotisIpc();
  registerRadicleIpc();
  registerTorIpc();
  registerGithubBridgeIpc();
  registerServiceRegistryIpc();
  registerIdentityIpc();
  registerQuickUnlockIpc();
  // The Rust identity core owns the vault and keys (freedom-core design 0001,
  // migration step 2). The client exists as soon as this call returns, so
  // the vault calls below (hasVault) wait for its handshake.
  startCore().catch((err) => log.error('[Core] failed to start:', err.message));
  registerWalletIpc();
  registerIntentIpc();
  registerLedgerIpc();
  registerRemoteSignerIpc();
  // Each window's phone panel, which runs the phone's sessions and draws
  // their codes (freedom-core design 0012, "The phone panel (PHN-3)").
  registerPhonePanelIpc();
  // The wallet's durable intent records (freedom-core design 0005, "Retrying
  // an intent"), which the identity core keeps (design 0013, "The intent
  // journal"; PRF-6(b2)): its first `intents.usage`, once the core is up,
  // loads them, checks them and compacts them, and sets a damaged file
  // aside. Then the finality tracker labels the held ones at the finalized
  // block, settling those paid, failed or taken. On a core that didn't take
  // the store, the load fails `requirement_unmet`, and no tracker starts.
  getIntentStore()
    .load()
    .then(() => getIntentTracker().start())
    .catch((err) => log.warn(`[App] wallet intent records unavailable: ${err.message}`));

  // Let identity (re)injection stop the Bee node before wiping its statestore
  // (which it holds a LevelDB lock on) and restart it with the new key. Without
  // this, the wipe fails with EPERM on Windows during onboarding (issue #90).
  setBeeLifecycle(createAntLifecycle());
  // Same for Radicle: a re-key stops the node, and waits for its process
  // to exit, before the core's identity change wipes node/, cobs/ and
  // storage/ (R-8).
  setRadicleLifecycle(createRadicleLifecycle());
  registerTokenRegistryIpc();
  registerNetworkConfigIpc();
  registerDappPermissionsIpc();
  registerPermissionsIpc();
  registerPasskeysIpc();
  registerScreenShareIpc();
  registerExternalProtocolIpc();
  registerPopupBlockerIpc({
    // A dweb-link popup from a page in Agent custody stays in Agent custody.
    openAgentPopup: (contents, url) => agentRuntime?.service?.openCustodyPopup(contents, url) ?? false,
  });
  registerX402Ipc();
  registerSiweIpc();
  // Which account signed in to which site goes with the browsing history.
  onHistoryCleared(forgetSiweAccounts);
  registerOnchainProvenanceIpc();
  registerContentTrustIpc();
  paymentHistory.registerPaymentHistoryIpc();
  registerSwarmIpc();
  registerRestampIpc();
  registerPublishSetupIpc();
  registerBrowsingCreditIpc();
  registerPublishIpc();
  registerPublishHistoryIpc();
  registerSwarmPermissionsIpc();
  registerSwarmProviderIpc();
  registerRadiclePermissionsIpc();
  registerRadicleProviderIpc();
  // The page request channels (freedom-core design 0011), which serve the
  // Ethereum reads, and the chain each window's switcher selected, which
  // those reads answer.
  registerPageRequestsIpc();
  // Each window's approvals document shows main's prompts and takes the
  // decisions (0011 APS-1).
  registerApprovalsIpc();
  // The identity core's prompt for a page's connect, signature or send in a
  // tab the agent holds goes to the Agent's sheet (0012 APB-5).
  setAgentPromptRoute(
    (guestId, prompt, options) =>
      agentRuntime?.handlePageWalletPrompt?.(guestId, prompt, options) ?? { handled: false }
  );
  registerSelectedChainIpc();
  // The chain switcher's chainChanged, and accountsChanged when a grant is
  // revoked or its account changes, go from main to the pages (0011 PRQ-6).
  registerPageEvents();
  registerFeedStoreIpc();
  registerPermissionManifestIpc();

  if (!RUNTIME_MODE) {
    automationController.setPageLifecycle({
      createPage: createDesktopAutomationPage,
      closePage: closeDesktopAutomationPage,
      focusPage: focusDesktopAutomationPage,
    });
    const previewSession = session.fromPartition(PREVIEW_PARTITION, { cache: false });
    agentPreviewNetwork = await isolatePreviewNetwork(previewSession);
    agentRuntime = createFreedomAgentRuntime({
      BrowserWindow,
      ipcMain,
      safeStorage,
      profile: activeProfile,
      protocolSession: previewSession,
      dataDir: getAgentDataDir(),
      workspaceRuntimeOptions: {
        packaged: app.isPackaged === true,
        freedomVersion: app.getVersion(),
      },
      controller: automationController,
      automationTabIdForRenderer,
      automationTabIdForGuest,
      createAutomationPageForHost: createDesktopAutomationPageForHost,
      desktopBindingForAutomationTab,
      subscribeTabLifecycle: subscribeAutomationTabLifecycle,
      cancelAgentDownloads,
      dialog: require('./windows/native-dialogs'),
      getOwnerWindow: (webContents) => BrowserWindow.fromWebContents(webContents) || webContents.getOwnerBrowserWindow?.(),
      isTrustedSender: (sender) =>
        !isPrivateWebContents(sender) &&
        getMainWindows().some((window) => window.webContents === sender),
      openExternal: (url) => shell.openExternal(url),
      walletControllerOptions: createAgentWalletTestOptions(),
      nodeRequestControllerOptions: createAgentNodeRequestTestOptions(),
      nodeLifecycleControllerOptions: createAgentNodeLifecycleTestOptions(),
    });
  }

  // Resolve any pending broadcast txs that didn't get a final receipt
  // before the previous run exited, once the identity core, which keeps
  // the payment history (design 0013, PRF-6(c)), is up, and again at each
  // restart of it, after the writes a restart left unanswered are settled.
  // Fire-and-forget — the wallet stack is up by now (registerWalletIpc
  // above wires the provider pool) and the sweep updates rows in place.
  paymentHistory.attachCore(getTxStatus);
  // Phone payments an earlier run left unverified: each waits for the
  // core's `phone.checked`, up to its deadline (design 0012, PHN-2).
  resumePhoneChecks().catch((err) => {
    log.warn(`[App] unverified phone payments not resumed: ${err.message}`);
  });

  if (!TEST_MODE) {
    // Skip registering the real bzz/ipfs/ipns/web3 handlers in test mode —
    // installTestHarness() registers fixture-driven stubs on the same
    // schemes below. Electron only allows one handler per scheme per
    // session, so the harness must own them outright in test mode.
    registerBzzProtocol(defaultSession);
    registerIpfsProtocol(defaultSession);
    registerIpnsProtocol(defaultSession);
    registerRadProtocol(defaultSession);
    // Before attachWebRequestDispatcher() below: this also installs the
    // process-wide `radapi-guard` onBeforeRequest handler.
    registerRadicleApiProtocol(defaultSession);
    registerOnchainAppProtocol(defaultSession);
  }
  // All consumers register their handlers first, then the dispatcher
  // attaches exactly one Electron listener per event to the session.
  // First in the chain, so no rewrite or later handler can wave a request
  // to the local Ant API past it (docs/security-audit-electron.md, O-1).
  // Runs in test mode too — it is browser policy, like onchain-app-guard.
  // The Tor window gate (#473) cancels a Tor window's requests while its
  // route through Tor isn't live; it goes ahead of anything that could
  // rewrite them. The `.onion` gate (#1248) does the same for `.onion`
  // addresses in normal and private windows while Tor isn't routing them.
  installTorWindowGate();
  installOnionGate();
  installAntApiGuard();
  installRequestRewriter();
  // After the rewriter (which owns scheme/gateway rewriting) and before
  // x402, so blocked requests never reach the payment flow. The landing gate
  // is null unless the E2E harness armed it for this launch (#538).
  installAdblockInterception({ engineLandingGate: adblockEngineLandingGate() });
  // Also installs the `onchain-app-guard` onBeforeRequest handler, which keeps
  // web content out of the `web3:` trust gate. Runs unconditionally — the test
  // harness owns the `web3:` bytes in test mode, but the guard is browser
  // policy either way.
  installOnchainProvenanceCapture();
  // The trust panel's content label (freedom-core design 0009, Labels):
  // taken off every bzz:/ipfs:/ipns: response, kept for a main frame. Runs
  // in test mode too, where the harness's fixtures play main's label.
  installContentTrustCapture();
  // A Markdown document's charset and sandbox, before Chromium reads it (#1035).
  installMarkdownDocumentHeaders();
  installX402Interception();
  // Sign-In with Ethereum over HTTP auth (#1152): asks, never signs alone.
  installSiweInterception();
  // Google sign-in sees Electron's default UA, header and navigator.userAgent
  // alike; everything else keeps the plain Chrome one (#1326). Private and
  // Tor sessions get it too: its name passes their dispatcher `exclude`.
  require('./web-user-agent').installGoogleSignInUserAgent({
    app,
    registerWebRequestHandler: require('./webrequest-dispatcher').registerWebRequestHandler,
  });
  attachWebRequestDispatcher(defaultSession);
  // Per-site permission prompts (camera, mic, notifications, …) with
  // deny-by-default for everything unhandled. Webviews don't set a
  // `partition` attribute, so the default session is the one they use.
  installPermissionHandlers(defaultSession);
  // Touch ID passkeys (#5): on only in a macOS build that embeds the
  // provisioning profile its keychain entitlement needs. Before the first
  // window, whose webviews' boot switch reads the result. The account chooser
  // goes on the default session either way: without it Electron cancels
  // every sign-in that lists passkeys.
  configureTouchIdPasskeys();
  installPasskeyAccountChooser(defaultSession);
  // All webviews run on the default session (no partitions today), so this
  // one hook covers every download source — including the bzz:/ipfs:/ipns:
  // protocol handlers, whose responses route through Chromium's download
  // manager like any http(s) response.
  attachDownloadsManager(defaultSession);
  // Private windows: each gets a unique non-persisted `private-<uuid>`
  // partition whose session is configured here, before the window's first
  // webview loads — same protocol handlers (or their test-mode stubs),
  // request rewriter and downloads hook (rows kept in memory only, never
  // in the profile database) as the default session, and permission
  // prompts whose decisions stay session-only. One deliberate exception:
  // PRIVATE MODE GUARD (x402): payment interception is NOT attached to
  // private sessions. The wallet providers are unavailable in private
  // windows, so no payment could ever be signed; excluding the x402
  // handlers keeps 402 responses flowing to the page untouched. The same
  // holds for SIWE sign-in (#1152): a private window never offers to sign
  // a site in, so its 401s reach the page untouched too.
  setPrivateSessionConfigurator((privateSession, { partition, tor = false }) => {
    // The dweb protocol handlers log request URLs (and, underneath, the
    // names they resolve) to the persistent main.log. Passing the partition
    // marks this session's registrations private so those lines are
    // redacted — see src/main/private/private-log-context.js.
    if (TEST_MODE) {
      registerStubProtocols(privateSession, { privatePartition: partition });
      // A Tor window (#473) answers the dweb schemes with its notice, in
      // place of the harness's stubs too, so tests see what users get.
      if (tor) blockDwebSchemes(privateSession);
    } else if (tor) {
      // Its own nodes and RPC providers are outside Tor: tor-window.js.
      blockDwebSchemes(privateSession);
    } else {
      registerBzzProtocol(privateSession, { privatePartition: partition });
      registerIpfsProtocol(privateSession, { privatePartition: partition });
      registerIpnsProtocol(privateSession, { privatePartition: partition });
      registerRadProtocol(privateSession, { privatePartition: partition });
      registerRadicleApiProtocol(privateSession, { privatePartition: partition });
      registerOnchainAppProtocol(privateSession, { privatePartition: partition });
    }
    attachWebRequestDispatcher(privateSession, {
      exclude: (name) => name.startsWith('x402-') || name.startsWith('siwe-'),
    });
    attachDownloadsManager(privateSession, { privatePartition: partition });
    installPermissionHandlers(privateSession, {
      privatePartition: partition,
      alwaysDenied: tor ? TOR_DENIED_PERMISSIONS : [],
      isolated: tor,
    });
    // PRIVATE MODE GUARD (passkeys): answers sign-in (a security key's
    // accounts) only for this private or Tor window's own tabs; creating a
    // Touch ID passkey here is refused by the webview preload.
    installPasskeyAccountChooser(privateSession, { privatePartition: partition });
    // `.onion` routing is per-session: the PAC on the default session does
    // not cover this partition, so without this registration a private window
    // resolves *.onion DIRECT and hands the onion hostname to the system
    // resolver. Applies the live policy immediately when Tor is already up.
    // A Tor window's session is routed as a whole instead, and before its
    // window opens (tor-window.js#openTorWindow).
    if (!tor) registerOnionRoutingSession(partition, privateSession);
  });
  // On private-window close: cancel the window's still-running downloads
  // FIRST (once its rows are gone nothing can see or stop them, and a
  // finished file would leave no record anywhere), then drop the window's
  // in-memory download rows (they never touch SQLite — completed files stay
  // on disk, Chromium semantics) and its session-only permission decisions.
  // Its dweb fetches, waiting or streaming, stop and free their slots.
  // The session's storage is cleared by the private-windows module itself.
  registerPrivateCleanup((partition) => cancelPrivateDownloads(partition));
  registerPrivateCleanup((partition) => dropPrivateDownloads(partition));
  registerPrivateCleanup((partition) => clearPrivatePermissionDecisions(partition));
  registerPrivateCleanup((partition) => unregisterOnionRoutingSession(partition));
  registerPrivateCleanup((partition) => closeDwebSession(partition));
  registerPrivateCleanup((partition) => unregisterTorWindowSession(partition));
  // Colibri's private store (#1058): the private windows share one in-memory
  // verifier store per chain (a freedom-colibrid private process's), dropped
  // once the last of them has closed.
  require('./ens/colibri-resolver').registerColibriPrivateCleanup({
    registerPrivateCleanup,
    getPrivateWindowCount,
  });

  registerWebContentsHandlers({
    isManagedPage: contents => hiddenPageManager?.ownsWebContents(contents) === true,
    // Popups from a page in Agent custody stay in Agent custody.
    openAgentPopup: (contents, url) => agentRuntime?.service?.openCustodyPopup(contents, url) ?? false,
  });
  registerClientCertificateHandler();
  if (!RUNTIME_MODE) setupApplicationMenu();

  // Profiles are shared across processes (one process per profile). When any
  // process renames / creates / deletes a profile, the registry file changes;
  // pick that up here so this process rebuilds its native Profiles menu and
  // refreshes its renderers, keeping every window's profile list in sync.
  if (
    !RUNTIME_MODE &&
    !TEST_MODE &&
    activeProfile?.source === 'catalog' &&
    activeProfile?.appRoot
  ) {
    watchProfileRegistry(activeProfile.appRoot, () => {
      setupApplicationMenu();
      broadcastProfileUpdated();
    });
  }

  // Test harness is installed AFTER all production IPC + protocol
  // registrations, so it can override (via removeHandler + re-register)
  // the channels it needs to stub — ENS resolution, the bzz: probe,
  // and bee/ipfs/radicle start/stop. No-op when FREEDOM_TEST_MODE is
  // unset, so the production path is unaffected.
  installTestHarness({ defaultSession, agentRuntime });

  // If a vault exists, flag the node managers so bee/ipfs/radicle start with
  // the user's derived keys. Without a vault, nodes start with their own
  // randomly-generated keys; users opt in to vault-backed identity later via
  // the wallet sidebar's "Get Started" flow, which re-keys and restarts them.
  try {
    if (await hasVault()) {
      log.info('[App] Identity vault found, enabling injected identity mode');
      setAntInjectedIdentity(true);
      setIpfsInjectedIdentity(true);
      setRadicleInjectedIdentity(true);
    }
  } catch (err) {
    log.error('[App] Failed to check vault status:', err.message);
  }

  const settings = loadSettings();
  // A profile cold-started from another window's "edit" button (Profiles
  // manager) carries --open-settings; land its first tab on Profile settings.
  let mainWindow = null;
  if (!RUNTIME_MODE) {
    // Otherwise the first window opens the links the launch was given, if any.
    // Links that arrived before this window (an early macOS `open-url`, a second
    // launch handed over during this cold start) are opened either way, after
    // the settings tab when there is one.
    const coldStartUrls = buildColdStartUrls(process.argv, {
      settingsUrl: PROFILE_SETTINGS_DEEPLINK,
      pendingOpenUrls: firstWindowLinks.drainForFirstWindow(),
    });
    mainWindow = createMainWindow(coldStartUrls.length > 0 ? coldStartUrls : null);
    // One-off big deletes wait until the window is up, so an upgrade never
    // shows up as a slow launch (#526). Interrupted purges (quit before it
    // finished) are picked up on the next launch.
    mainWindow.once('ready-to-show', () => {
      void purgeSetAsideBeeData({ logger: log });
      void purgeSetAsideLegacyKuboData({ logger: log });
      // Deleted profiles' key-store items, when `profile open` reported
      // some (freedom-core design 0013, "Forgetting an item"): after the
      // first window, never on the startup path.
      void drainAfterFirstWindow({ log });
    });
  }

  if (!RUNTIME_MODE && !TEST_MODE) {
    await promptForDefaultExternalCandidates(activeProfile, {
      window: mainWindow,
      enabledProtocols: {
        bee: settings.startAntAtLaunch !== false,
        ipfs: settings.startIpfsAtLaunch !== false,
        tor: settings.enableTorIntegration === true && settings.startTorAtLaunch === true,
      },
      logger: log,
    });
  }

  // In test mode the harness has already seeded service-registry with
  // fake endpoints. Starting real Ant / IPFS / Radicle runtimes against
  // a temp userData would fail port checks, take seconds, and defeat
  // the purpose of fixture-driven tests.
  if (!TEST_MODE) {
    if (settings.startAntAtLaunch) {
      startAnt();
    }
    if (settings.startIpfsAtLaunch) {
      startIpfs();
    } else {
      // Same reason as Radicle below: publish the profile's IPFS mode even when
      // the node is not started at launch, so the nodes-menu toggle knows an
      // external gateway is controllable (and a disabled profile routes
      // `ipfs://` to its panel) instead of seeing a registry that still says
      // 'none'.
      void syncIpfsProfileMode();
    }
    if (settings.startRadicleAtLaunch) {
      startRadicle();
    } else {
      // Publish the profile's Radicle mode even when the node is not started
      // at launch: the renderer routes a rad: navigation to the "disabled for
      // this profile" panel off the registry entry, and without this the
      // registry would still say 'none' for a disabled profile.
      void syncRadicleProfileMode();
    }
    // EXPERIMENTAL: Myotis P2P light client. Opt-in via the settings toggle
    // (requires the addon — myotis:download or packaged resource); the
    // MYOTIS_NODE_PATH env var force-starts regardless (spike/e2e harness).
    // Syncs invisibly in the background; the ENS resolver starts preferring
    // it once the node reports ready.
    if (
      myotisManager.isEnabled() &&
      (settings.startMyotisAtLaunch || process.env.MYOTIS_NODE_PATH)
    ) {
      myotisManager.startMyotis();
    }
    if (myotisManager.isEnabled() && settings.startMyotisGnosisAtLaunch) {
      myotisManager.startMyotis({ chainId: 100 });
    }
    if (settings.enableTorIntegration && settings.startTorAtLaunch) {
      startTor({ targetSession: defaultSession });
    }
  }

  if (RUNTIME_MODE) {
    const idleTimeoutMs = process.argv.includes('--persistent')
      ? 0
      : DEFAULT_RUNTIME_IDLE_TIMEOUT_MS;
    runtimeIdleController = createRuntimeIdleController({
      timeoutMs: idleTimeoutMs,
      logger: log,
      onIdle: () => {
        log.info('[automation-runtime] Idle timeout reached; shutting down...');
        app.quit();
      },
    });
    runtimeIdleController.registerProbe('downloads', () => getActiveDownloadCount() > 0);
    runtimeIdleController.registerProbe('node-transition', hasRuntimeNodeTransition);
    unregisterRuntimeDownloadActivity = onDownloadActivity(() =>
      runtimeIdleController?.touch('download-state-changed')
    );
    runtimeIdleController.start();
    hiddenPageManager = createHiddenPageManager({
      BrowserWindow,
      registerWebContents: registerAutomationWebContents,
      logger: log,
      onActivity: (reason) => runtimeIdleController?.touch(reason),
    });
    automationController.setPageLifecycle(hiddenPageManager);
    runtimeServer = createRuntimeServer({
      profile: activeProfile,
      controller: automationController,
      activityTracker: runtimeIdleController,
      appVersion: version,
      logger: log,
      onShutdown: () => app.quit(),
    });
    const discovery = await runtimeServer.start();
    log.info(
      `[automation-runtime] Ready (${discovery.endpoint.kind}, protocol v${discovery.protocolVersion})`
    );
  }

  // Initialize auto-updater (pass menu update callback). Skipped in
  // test mode so specs don't trigger background network checks against
  // freedom.baby.
  if (!RUNTIME_MODE && !TEST_MODE) {
    initUpdater(mainWindow, setupApplicationMenu, { profile: activeProfile });
    // Schedule Swarm filter-list update checks. No-op until a feed trust
    // anchor is compiled in (WP5); safe to install unconditionally.
    installAdblockUpdater();
  }

  app.on('activate', () => {
    if (RUNTIME_MODE) return;
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
}

app.whenReady().then(bootstrap);

app.on('window-all-closed', () => {
  updateTabMenuItems();
  if (RUNTIME_MODE) return;
  if (process.platform !== 'darwin') {
    app.quit();
  }
  // Note: Bee is stopped in 'before-quit' handler, not here,
  // so it keeps running on macOS when all windows are closed
});

let isQuitting = false;
// Flipped once windDown() has finished (or its watchdog gave up), so the
// app.quit() that follows is let straight through instead of being held again.
let shutdownSettled = false;

// Bound on how long a re-entrant quit is held back. Holding it unconditionally
// would let one wedged manager keep the app alive forever. Measured wind-downs
// on a dev box are ~30-120ms, but this has to stay above the *longest* stop
// budget underneath it, or the watchdog fires while a manager is still inside
// its own budget and the quit proceeds with the wind-down unfinished. Longest
// first, as of this commit: Tor SIGKILLs arti 10s after the SIGTERM
// (tor-manager.js); freedom-radicled
// is killed 10s after rad.shutdown, and its leg ends 1s after that whatever
// happened (radicle-manager.js stopRadicleAtQuit, freedom-core design 0008:
// Radicle's 10 s leg equals Tor's); Ant SIGKILLs antd after 5s
// (ant-manager.js), Myotis waits 5s for its child to exit (myotis-process.js
// EXIT_WAIT_MS), freedom-colibrid is killed 5s after colibri.shutdown
// (colibrid-client.js SHUTDOWN_GRACE_MS), and freedom-ipfsd and its
// private windows' process are each killed 5s after ipfs.shutdown
// (ipfsd-client.js SHUTDOWN_GRACE_MS). Re-derive against those six before
// trimming this number.
const SHUTDOWN_WATCHDOG_MS = 20_000;

// Everything that has to happen before the process may go away. Split out of
// the before-quit handler so the handler can bound it and still be the only
// place that decides when quitting is allowed.
async function windDown() {
  const myotisStopped = myotisManager.stopAllMyotis({ shutdown: true });
  const coreStopped = stopCore();
  // Before any window closes: a window's 'closed' event arms a History-menu
  // refresh that would otherwise fire after closeHistoryDb() and reopen it.
  stopHistoryMenuRefresh();

  runtimeIdleController?.stop();
  unregisterRuntimeDownloadActivity?.();
  unregisterRuntimeDownloadActivity = null;
  if (runtimeServer) {
    log.info('[automation-runtime] Stopping control endpoint...');
    await runtimeServer.stop();
    runtimeServer = null;
  }
  if (hiddenPageManager) {
    hiddenPageManager.closeAll();
    hiddenPageManager = null;
    automationController.setPageLifecycle(null);
  }
  runtimeIdleController = null;

  if (agentRuntime) {
    shutdownDiagnostics.phase('agent_dispose_started');
    await agentRuntime.dispose();
    await agentPreviewNetwork?.dispose();
    shutdownDiagnostics.phase('agent_dispose_finished');
    agentRuntime = null;
    automationController.setPageLifecycle(null);
  }

  // Close all DevTools first to prevent crashes during cleanup
  log.info('[App] Closing all DevTools...');
  for (const win of getMainWindows()) {
    try {
      win.webContents.send('devtools:close-all');
    } catch {
      // Window might already be closing
    }
  }

  // Small delay to allow DevTools to close
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Close all windows first, before winding down peers
  log.info('[App] Closing all windows...');
  shutdownDiagnostics.phase('windows_close_started');
  const allWindows = BrowserWindow.getAllWindows();
  if (allWindows.length > 0) {
    await Promise.all(
      allWindows.map((win) => {
        return new Promise((resolve) => {
          if (win.isDestroyed()) {
            resolve();
            return;
          }
          win.once('closed', resolve);
          win.destroy();
        });
      })
    );
  }
  log.info('[App] All windows closed');
  shutdownDiagnostics.phase('windows_close_finished');

  // Close history databases
  log.info('[App] Closing history databases...');
  closeHistoryDb();
  closeDownloadsDb();

  // Clean up any GitHub bridge temp directories
  cleanupTempDirs();

  log.info('[App] Waiting for Ant, IPFS, Myotis, Radicle, and Tor to stop...');
  shutdownDiagnostics.phase('nodes_stop_started');
  // allSettled, not all: Promise.all settles on the *first* rejection, so one
  // manager throwing would release the quit while the other legs are still in
  // flight — notably stopIpfs(), whose service shutdown is the kind of
  // window this wind-down exists to hold open (issue #345). Every leg has to finish, and
  // a rejecting one is logged rather than abandoning the others. The
  // SHUTDOWN_WATCHDOG_MS timer above still bounds the total wait, so waiting
  // for more legs can't wedge the quit.
  const LEGS = [
    ['Myotis', () => myotisStopped],
    ['Core', () => coreStopped],
    ['Ant', stopAnt],
    ['IPFS', () => stopIpfs({ final: true })],
    ['Radicle', stopRadicleAtQuit],
    ['Tor', stopTor],
    // freedom-colibrid's processes (freedom-core design 0014).
    ['Colibri', () => require('./ens/colibri-resolver').stopColibri()],
  ];
  // The async wrapper keeps a *synchronous* throw from a stop function inside
  // the join too: thrown straight into Promise.allSettled's argument array it
  // would escape past every sibling leg, the same short-circuit one step
  // earlier. Each leg still starts in this tick, as before.
  const settled = await Promise.allSettled(LEGS.map(async ([, start]) => start()));
  settled.forEach((result, i) => {
    if (result.status === 'rejected') log.error(`[App] ${LEGS[i][0]} stop failed:`, result.reason);
  });
  // A rejected Myotis leg proves nothing about its children, so treat it the
  // same as an unconfirmed exit rather than as a clean stop.
  const myotisExits = settled[0].status === 'fulfilled' ? settled[0].value : null;
  if (!myotisExits || myotisExits.some((exited) => !exited)) {
    log.warn('[App] Myotis child exit unconfirmed; data-directory reuse remains blocked');
  }
  log.info(
    myotisExits && myotisExits.every(Boolean)
      ? '[App] All processes stopped, quitting...'
      : '[App] Quitting with Myotis exit unconfirmed'
  );
}

app.on('before-quit', async (event) => {
  if (isQuitting) {
    // Re-entrant quit. Destroying the last window inside windDown() makes
    // Electron fire 'window-all-closed', whose handler calls app.quit() again
    // — and a before-quit that returns without preventDefault() lets Electron
    // shut the process down right there, while the wind-down is still in
    // flight. That is what took the main process out with
    // `Error::ThrowAsJavaScriptException napi_throw` on most quits (issue
    // #345): the dispatcher worker of the IPFS add-on (since removed) had its
    // env destroyed inside a native gatewayWaitNextEvent call. It also meant no node was
    // reliably stopped on quit — the wind-down was racing the process exit
    // every time, and usually losing.
    if (!shutdownSettled) event.preventDefault();
    return;
  }

  event.preventDefault();
  isQuitting = true;
  // At once, before any await: a Swarm purchase quoted, asked or about to be
  // sent stops here, and nothing more goes out while the app winds down.
  try {
    require('./swarm/publish-setup-service').disposePublishSetupService();
  } catch (err) {
    log.warn('[App] Could not stop the Swarm purchase:', err?.message || err);
  }

  const watchdog = setTimeout(() => {
    log.warn('[App] Shutdown watchdog fired; quitting with the wind-down unfinished');
    flushLogFileSync(log.transports.file);
    shutdownSettled = true;
    app.quit();
  }, SHUTDOWN_WATCHDOG_MS);

  try {
    await windDown();
  } catch (err) {
    // A manager that rejects must not strand the app in a half-quit state.
    log.error('[App] Wind-down failed:', err);
  } finally {
    // The node and its chain bridge are down: a payment record changed
    // during the wind-down (a give-back) that couldn't be saved then gets
    // one last write.
    try {
      require('./swarm/publish-setup-service').flushPublishSetupPayments();
    } catch (err) {
      log.warn('[App] Could not save the Swarm payment records:', err?.message || err);
    }
    // The log file is written asynchronously (#511): write everything still
    // pending, in order, and make the quit handlers' lines land at once.
    await drainLogFile(log.transports.file);
    clearTimeout(watchdog);
    shutdownSettled = true;
  }

  shutdownDiagnostics.phase('final_quit_requested');
  app.quit();
  shutdownDiagnostics.phase('final_quit_returned');
});

app.on('browser-window-created', () => {
  updateTabMenuItems();
});
