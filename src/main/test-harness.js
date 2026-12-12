/**
 * Renderer E2E test harness (Playwright integration)
 *
 * Activated only when `process.env.FREEDOM_TEST_MODE === '1'` — and, in a
 * packaged build, only when the launch also kept a `--remote-debugging-port`
 * on a scratch profile, which is how the packaged E2E launcher starts the app
 * (see test-mode.js and test-e2e/packaged-launch.js). The harness
 * is fully inert otherwise — `installTestHarness` is a no-op when test
 * mode is off, and nothing in this file runs at require time.
 *
 * Responsibilities:
 *   1. Register stub `bzz:` / `ipfs:` / `ipns:` / `web3:` protocol handlers backed by
 *      an in-memory fixture map, so tests can assert against deterministic
 *      content without spinning up Bee or Kubo.
 *   2. Override the ENS resolver IPC handlers with a fixture-driven stub
 *      (real ENS resolution would need network and an Ethereum RPC).
 *   3. Override the Swarm content-probe IPCs so navigation gating doesn't
 *      try to HEAD-poll a non-existent Bee gateway.
 *   4. Override Bee / IPFS / Radicle start/stop IPCs to no-ops, so a
 *      misclick in a test doesn't spawn the real binaries against a temp
 *      `userData` directory.
 *   5. Seed `service-registry` with a "running" status for Bee and IPFS so
 *      the chrome doesn't spend the test session in a "Stopped" UI state.
 *   6. Register `test:*` IPC channels and a `globalThis.__FREEDOM_TEST_HARNESS__`
 *      shim so the Playwright runner can drive fixtures via either
 *      `electronApp.evaluate(...)` or `page.evaluate(... ipcRenderer ...)`.
 *
 * Architectural placement: this lives in `src/main/` because every
 * function it touches (protocol handlers, IPC handlers, service registry)
 * is main-process state. A `src/main/testing/` subdirectory would be
 * justified once the harness grows additional helpers; for now a single
 * file matches the conventions in `src/main/`.
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const log = require('./logger');
const {
  runWithPrivateLogContext,
  redactUrlForLog,
} = require('./private/private-log-context');
const { app, BrowserWindow, ipcMain, safeStorage, webContents } = require('electron');
const IPC = require('../shared/ipc-channels');
const { success, failure } = require('./ipc-contract');
const { updateService, MODE, setStatusMessage } = require('./service-registry');
const { enablePageRequestTestHooks } = require('./page/page-requests');
const { enableApprovalsTestHooks } = require('./approvals/approvals-document');
const {
  automationController,
  registerAutomationWebContents,
  automationTabIdForRenderer,
} = require('./automation/runtime');

// Same rule as index.js's TEST_MODE: the env var, and in a packaged build an
// honoured CDP debug port as well (docs/security-audit-electron.md, O-4/O-12).
const TEST_MODE_ENABLED = require('./test-mode').isTestModeRequested();
const APP_EXIT_FIXTURE_PREFIX = 'freedom-agent-app-exit-';
const APP_EXIT_MODES = new Set(['idle', 'running', 'detached']);
const APP_EXIT_TOKEN_PATTERN = /^freedom-agent-app-exit-[a-f0-9]{24}$/;
const APP_EXIT_FAILURE_INJECTIONS = new Set([null, 'after_detached_process_created']);

function isTestMode() {
  return TEST_MODE_ENABLED;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPath(candidate, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(candidate)) return;
    await delay(25);
  }
  throw new Error(`Timed out waiting for Agent exit fixture ${path.basename(candidate)}`);
}

async function pickAgentExitPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return port;
}

function validatedAgentExitRoot() {
  const root = fs.realpathSync(app.getPath('userData'));
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  if (
    path.dirname(root) !== temporaryRoot ||
    !path.basename(root).startsWith(APP_EXIT_FIXTURE_PREFIX)
  ) {
    throw new Error('Agent application-exit fixture requires an owned temporary user-data root');
  }
  return root;
}

function writeAgentExitEvidence(target, value) {
  try {
    const captured = { ...value };
    if (value.receipt) {
      captured.receipt = { ...value.receipt };
      captured.outputCapture = {};
      for (const field of ['stdout', 'stderr']) {
        const bytes = Buffer.from(value.receipt[field] || '');
        if (bytes.length > 4096) {
          captured.receipt[field] = bytes.subarray(0, 4096).toString('utf8');
          captured.outputCapture[`${field}BytesOmitted`] = bytes.length - 4096;
        }
      }
    }
    const bytes = Buffer.from(JSON.stringify({ recordedAt: Date.now(), ...captured }));
    if (bytes.length > 256 * 1024) throw new Error('Agent exit evidence exceeded its byte limit');
    fs.writeFileSync(target, bytes, { mode: 0o600, flag: 'wx' });
  } catch {
    // An observation failure must not change native execution or its result.
    // The external driver requires these files and reports missing evidence.
    log.warn('[TestHarness] Could not persist Agent exit evidence');
  }
}

function observeAgentExitExecution(executor, command, receiptPath, supervisorPath) {
  const originalExecute = executor.execute;
  const originalSpawn = executor.spawnProcess;
  const restore = () => {
    if (executor.execute === execute) executor.execute = originalExecute;
    if (executor.spawnProcess === spawn) executor.spawnProcess = originalSpawn;
  };
  function spawn(executable, args, options) {
    const child = originalSpawn.call(this, executable, args, options);
    if (args.includes(command) && args[0] === '--supervise') {
      if (executor.spawnProcess === spawn) executor.spawnProcess = originalSpawn;
      writeAgentExitEvidence(supervisorPath, { pid: child.pid ?? null, executable });
    }
    return child;
  }
  async function execute(policy, request) {
    const target = request.command === '/bin/sh' && request.args?.[2] === 'freedom-workspace' &&
      request.args?.[4] === command;
    if (!target) return originalExecute.call(this, policy, request);
    try {
      const receipt = await originalExecute.call(this, policy, request);
      writeAgentExitEvidence(receiptPath, { receipt });
      return receipt;
    } finally {
      restore();
    }
  }
  executor.execute = execute;
  if (typeof originalSpawn === 'function') executor.spawnProcess = spawn;
  return restore;
}

async function prepareAgentExitScenario(agentRuntime, request) {
  if (!isTestMode()) throw new Error('Agent exit fixture requires test mode');
  const mode = request?.mode;
  const token = request?.token;
  const expirySeconds = request?.expirySeconds ?? 15;
  if (!Number.isInteger(expirySeconds) || expirySeconds < 1 || expirySeconds > 15) {
    throw new Error('Agent exit fixture expiry must be an integer from 1 to 15 seconds');
  }
  const failureInjection = request?.failureInjection ?? null;
  if (!APP_EXIT_MODES.has(mode)) throw new Error('Unknown Agent application-exit mode');
  if (!APP_EXIT_TOKEN_PATTERN.test(token || '')) {
    throw new Error('Agent application-exit fixture requires a valid cleanup token');
  }
  if (!APP_EXIT_FAILURE_INJECTIONS.has(failureInjection)) {
    throw new Error('Unknown Agent application-exit failure injection');
  }
  if (failureInjection && mode !== 'detached') {
    throw new Error('Agent application-exit failure injection requires detached mode');
  }
  if (
    !agentRuntime?.service ||
    !agentRuntime?.workspaceController ||
    !agentRuntime?.workspacePreviewController
  ) {
    throw new Error('Agent application-exit fixture requires the app-owned Agent runtime');
  }
  const root = validatedAgentExitRoot();
  const controller = agentRuntime.workspaceController;
  const base = {
    mode,
    token,
    appOwnedService: agentRuntime.service.workspaceController === controller,
    appOwnedWorkspaceController: agentRuntime.workspacePreviewController.workspaceController === controller,
    appOwnedProcessManager: Boolean(controller.processManager) &&
      agentRuntime.service.workspaceController?.processManager === controller.processManager,
  };
  if (mode === 'idle') return base;

  const receiptPath = path.join(root, `${token}-executor.json`);
  const terminalPath = path.join(root, `${token}-terminal.json`);
  const supervisorPath = path.join(root, `${token}-supervisor.json`);
  const intentPath = path.join(root, `${token}-intent.json`);
  if ([intentPath, receiptPath, terminalPath, supervisorPath].some((file) => fs.existsSync(file))) {
    throw new Error('Agent exit fixture token has already been used');
  }
  // Reserve the token before workspace preparation or any command launch.
  fs.writeFileSync(intentPath, JSON.stringify({ mode, token, expirySeconds, recordedAt: Date.now() }),
    { mode: 0o600, flag: 'wx' });
  const conversationId = `app_exit_${crypto.randomBytes(10).toString('hex')}`;
  await controller.enable(conversationId);
  const workspace = controller.getWorkspace(conversationId);
  const workspaceRoot = controller.leases.get(workspace.workspaceId).workspaceRoot;

  if (mode === 'running') {
    const port = await pickAgentExitPort();
    const scriptName = 'app-exit-running.py';
    const pidPath = path.join(workspaceRoot, 'running.pid');
    const readyPath = path.join(workspaceRoot, 'running.ready');
    const heartbeatPath = path.join(workspaceRoot, 'running-heartbeat');
    const expiryPath = path.join(workspaceRoot, 'running-expiry.json');
    const source = [
      'import signal, time',
      'signal.signal(signal.SIGALRM, signal.SIG_DFL)',
      'alarm_before = time.clock_gettime_ns(time.CLOCK_MONOTONIC)',
      'wall_before = time.time_ns()',
      `signal.alarm(${expirySeconds})`,
      'wall_after = time.time_ns()',
      'alarm_after = time.clock_gettime_ns(time.CLOCK_MONOTONIC)',
      'import http.server, json, os, pathlib, sys, threading, time',
      `pathlib.Path('running-expiry.json').write_text(json.dumps({'pid': os.getpid(), 'parentPid': os.getppid(), 'clockDomain': 'clock_gettime:CLOCK_MONOTONIC', 'alarmArmedBeforeMonotonicNs': alarm_before, 'alarmArmedAfterMonotonicNs': alarm_after, 'alarmArmedBeforeWallNs': wall_before, 'alarmArmedAfterWallNs': wall_after, 'expirySeconds': ${expirySeconds}}))`,
      'port = int(sys.argv[1])',
      "pathlib.Path('running.pid').write_text(str(__import__('os').getpid()))",
      "heartbeat = pathlib.Path('running-heartbeat')",
      'def beat():',
      '    while True:',
      "        with heartbeat.open('a') as stream: stream.write('x')",
      '        time.sleep(0.03)',
      'class Handler(http.server.BaseHTTPRequestHandler):',
      '    def do_GET(self):',
      "        body = b'agent-exit-preview'",
      '        self.send_response(200)',
      "        self.send_header('Content-Type', 'text/plain')",
      "        self.send_header('Content-Length', str(len(body)))",
      '        self.end_headers()',
      '        self.wfile.write(body)',
      '    def log_message(self, *_args): pass',
      'threading.Thread(target=beat, daemon=True).start()',
      "server = http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler)",
      "pathlib.Path('running.ready').write_text('ready')",
      'server.serve_forever()',
    ].join('\n');
    await fs.promises.writeFile(path.join(workspaceRoot, scriptName), source);
    const command = `exec python3 ${scriptName} ${port} ${token}`;
    const permission = await controller.prepareCommandPermissions(
      conversationId,
      { network: 'full' },
      { command, workingDirectory: '.' }
    );
    controller.grantCommandPermissions(conversationId, permission.prepared, 'once');
    const restoreObserver = observeAgentExitExecution(controller.executor, command, receiptPath, supervisorPath);
    let started;
    try {
      started = await controller.startProcess(conversationId, {
        command,
        previewPort: port,
        yieldMs: 500,
        onTerminal: (terminal) => writeAgentExitEvidence(terminalPath, { terminal }),
      });
    } catch (error) {
      restoreObserver();
      throw error;
    }
    // Yielding is not terminal: preserve observation until the actual execution
    // settles, including when readiness fails and the driver initiates cleanup.
    await waitForPath(readyPath);
    const preview = agentRuntime.workspacePreviewController.createProcessPreview(
      conversationId,
      started.processId
    );
    const response = await agentRuntime.workspacePreviewController.handleRequest(
      new Request(preview.url)
    );
    return {
      ...base,
      conversationId,
      workspaceRoot,
      processId: started.processId,
      runningProjection: started.workspace,
      ownedProcesses: [{ role: 'managed-server', pid: Number(fs.readFileSync(pidPath, 'utf8')) }],
      heartbeatPath,
      expirySeconds,
      expiryPath,
      receiptPath,
      // This mapped observer is suppressed after a controller shutdown deadline.
      // Its absence must be judged alongside raw receipt and shutdown-log evidence.
      terminalPath,
      supervisorPath,
      intentPath,
      preview: {
        port,
        url: preview.url,
        statusBeforeQuit: response.status,
        bodyBeforeQuit: await response.text(),
      },
    };
  }

  const outsideCanary = path.join(root, 'detached-outside-canary');
  await fs.promises.writeFile(outsideCanary, 'outside-canary');
  const scriptName = 'app-exit-detached.py';
  const managedPidPath = path.join(workspaceRoot, 'managed.pid');
  const detachedPidPath = path.join(workspaceRoot, 'detached.pid');
  const resultPath = path.join(workspaceRoot, 'detached-result.json');
  const managedHeartbeatPath = path.join(workspaceRoot, 'managed-heartbeat');
  const detachedHeartbeatPath = path.join(workspaceRoot, 'detached-heartbeat');
  const managedExpiryPath = path.join(workspaceRoot, 'managed-expiry.json');
  const detachedExpiryPath = path.join(workspaceRoot, 'detached-expiry.json');
  const source = [
    'import signal, time',
    'signal.signal(signal.SIGALRM, signal.SIG_DFL)',
    'alarm_before = time.clock_gettime_ns(time.CLOCK_MONOTONIC)',
    'wall_before = time.time_ns()',
    `signal.alarm(${expirySeconds})`,
    'wall_after = time.time_ns()',
    'alarm_after = time.clock_gettime_ns(time.CLOCK_MONOTONIC)',
    'import json, os, pathlib, socket, sys, time',
    'def record_expiry(name):',
    `    pathlib.Path(name).write_text(json.dumps({'pid': os.getpid(), 'parentPid': os.getppid(), 'sessionId': os.getsid(0), 'processGroupId': os.getpgrp(), 'clockDomain': 'clock_gettime:CLOCK_MONOTONIC', 'alarmArmedBeforeMonotonicNs': alarm_before, 'alarmArmedAfterMonotonicNs': alarm_after, 'alarmArmedBeforeWallNs': wall_before, 'alarmArmedAfterWallNs': wall_after, 'expirySeconds': ${expirySeconds}}))`,
    'token, outside = sys.argv[1:3]',
    "record_expiry('managed-expiry.json')",
    "pathlib.Path('managed.pid').write_text(str(os.getpid()))",
    'if os.fork() == 0:',
    // A forked child needs its own alarm; do this before any child setup or I/O.
    '    alarm_before = time.clock_gettime_ns(time.CLOCK_MONOTONIC)',
    '    wall_before = time.time_ns()',
    `    signal.alarm(${expirySeconds})`,
    '    wall_after = time.time_ns()',
    '    alarm_after = time.clock_gettime_ns(time.CLOCK_MONOTONIC)',
    '    os.setsid()',
    "    record_expiry('detached-expiry.json')",
    "    pathlib.Path('detached.pid').write_text(str(os.getpid()))",
    '    result = {}',
    '    try:',
    '        pathlib.Path(outside).read_text()',
    "        result['outsideRead'] = 'unexpected'",
    "    except OSError as error: result['outsideRead'] = error.errno",
    '    sock = socket.socket()',
    '    try:',
    "        result['loopback'] = sock.connect_ex(('127.0.0.1', 9))",
    '    finally: sock.close()',
    '    try:',
    "        socket.getaddrinfo('example.com', 443)",
    "        result['dns'] = 'unexpected'",
    "    except OSError as error: result['dns'] = getattr(error, 'errno', None) or type(error).__name__",
    "    pathlib.Path('detached-result.json').write_text(json.dumps(result))",
    "    heartbeat = pathlib.Path('detached-heartbeat')",
    '    while True:',
    "        with heartbeat.open('a') as stream: stream.write('x')",
    '        time.sleep(0.03)',
    "heartbeat = pathlib.Path('managed-heartbeat')",
    'while True:',
    "    with heartbeat.open('a') as stream: stream.write('x')",
    '    time.sleep(0.03)',
  ].join('\n');
  await fs.promises.writeFile(path.join(workspaceRoot, scriptName), source);
  const command = `exec python3 ${scriptName} ${token} ${outsideCanary}`;
  const restoreObserver = observeAgentExitExecution(controller.executor, command, receiptPath, supervisorPath);
  let started;
  try {
    started = await controller.startProcess(conversationId, {
      command,
      yieldMs: 500,
      onTerminal: (terminal) => writeAgentExitEvidence(terminalPath, { terminal }),
    });
  } catch (error) {
    restoreObserver();
    throw error;
  }
  await Promise.all([waitForPath(managedPidPath), waitForPath(detachedPidPath)]);
  if (failureInjection === 'after_detached_process_created') {
    throw new Error('Injected Agent exit failure after detached process creation');
  }
  await waitForPath(resultPath);
  return {
    ...base,
    conversationId,
    workspaceRoot,
    processId: started.processId,
    runningProjection: started.workspace,
    ownedProcesses: [
      { role: 'managed-parent', pid: Number(fs.readFileSync(managedPidPath, 'utf8')) },
      { role: 'detached-descendant', pid: Number(fs.readFileSync(detachedPidPath, 'utf8')) },
    ],
    heartbeatPath: managedHeartbeatPath,
    detachedHeartbeatPath,
    expirySeconds,
    managedExpiryPath,
    detachedExpiryPath,
    receiptPath,
    terminalPath,
    supervisorPath,
    intentPath,
    outsideCanary,
    confinement: JSON.parse(fs.readFileSync(resultPath, 'utf8')),
  };
}

// In-memory fixtures. Maps are keyed lower-case for ENS / hashes; content
// fixtures are keyed by exact URL or URL prefix (longest-match wins).
const contentFixtures = new Map();
const contentFixtureActivity = new Map();
const ensFixtures = new Map();
const probeFixtures = new Map();
const automationWindows = new Map();
let agentWalletTransaction = null;
const DEFAULT_AGENT_NODE_LIFECYCLE_STATES = Object.freeze([
  ['ant', 'running'],
  ['ipfs', 'running'],
  ['radicle', 'running'],
  ['tor', 'running'],
  ['myotis-ethereum', 'ready'],
  ['myotis-gnosis', 'ready'],
]);
const agentNodeLifecycleStates = new Map(DEFAULT_AGENT_NODE_LIFECYCLE_STATES);

// Records profile "open" launches instead of cold-starting a real second
// Electron instance. See installProfileLaunchRecorder / profile-launcher.js.
const profileLaunches = [];

// Update check / install requests recorded instead of run (see
// installUpdaterRecorder / updater.js).
const updaterRequests = [];

// Tor starts a Tor window asked for, recorded instead of run once a spec calls
// recordTorWindowStarts (tor-manager.js#ensureTorForTorWindow).
let torWindowStarts = 0;

function resetProfileLaunches() {
  profileLaunches.length = 0;
}

// Simulated focus results keyed by profileId: lets E2E exercise the
// focus-fast-path (target already running → focus it, no new launch) without a
// second process. See installProfileFocusSimulator / profile-launcher.js.
const profileFocusSims = new Map();

function resetProfileFocusSims() {
  profileFocusSims.clear();
}

// Simulated delete outcomes keyed by profileId: lets E2E exercise the manager's
// delete failure handling (PROFILE_CLOSE_FAILED → restore card + toast) without
// a second process holding the lock. See installProfileDeleteSimulator /
// ipc-handlers.js (deleteProfileFromIpc).
const profileDeleteSims = new Map();

function resetProfileDeleteSims() {
  profileDeleteSims.clear();
}

// External-protocol launches (#406): recorded instead of handed to the OS, and
// the OS handler lookup answered from here — a CI runner has no magnet:/mailto:
// handler registered. See src/main/external-protocol.js.
const externalOpens = [];
const externalHandlers = new Map();

function installExternalProtocolRecorder() {
  globalThis.__FREEDOM_TEST_EXTERNAL_PROTOCOL__ = {
    open: (url) => {
      externalOpens.push(url);
      log.info(`[test-harness] recorded external open (${String(url).split(':')[0]}:)`);
    },
    appNameFor: (scheme) => externalHandlers.get(scheme) || '',
  };
}

// Screen sharing (#951): the picker's windows and screens, and macOS's Screen
// Recording state, answered from here, so a test run never lists or records a
// real desktop. A thumbnail is a data URL, as the picker receives it.
const screenShareThumbnail = (label, fill) =>
  'data:image/svg+xml,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">` +
      `<rect width="320" height="180" fill="${fill}"/>` +
      `<text x="160" y="96" font-family="sans-serif" font-size="20" fill="#fff" ` +
      `text-anchor="middle">${label}</text></svg>`
  );
const DEFAULT_SCREEN_SHARE_SOURCES = {
  window: [
    { id: 'window:101:0', name: 'Notes', thumbnail: screenShareThumbnail('Notes', '#3b6ea5') },
    {
      id: 'window:102:0',
      name: 'Terminal',
      thumbnail: screenShareThumbnail('Terminal', '#2f4f4f'),
    },
  ],
  screen: [
    { id: 'screen:1:0', name: 'Screen 1', thumbnail: screenShareThumbnail('Screen 1', '#5b4a8b') },
  ],
};
const screenShareSources = new Map();
let screenShareAccess = 'granted';

function resetScreenShareStub() {
  screenShareSources.clear();
  for (const [kind, sources] of Object.entries(DEFAULT_SCREEN_SHARE_SOURCES)) {
    screenShareSources.set(kind, sources);
  }
  screenShareAccess = 'granted';
}

function installScreenShareStub() {
  resetScreenShareStub();
  globalThis.__FREEDOM_TEST_SCREEN_SHARE__ = {
    sources: (kind) => (screenShareSources.get(kind) || []).map((source) => ({ ...source })),
    screenRecordingAccess: () => screenShareAccess,
  };
}

// The first ad-block engine's landing gate (#538), armed only for a launch
// with FREEDOM_TEST_ADBLOCK_ENGINE_GATE=1 (adblock-first-engine.spec.js). The
// engine is installed before the harness, so index.js asks for the gate here
// and hands it to installAdblockInterception; the spec opens it through the
// global shim once the first page is waiting on the hold — an observable
// state, rather than hoping the window outruns the build.
let releaseAdblockEngineGate = null;

function adblockEngineLandingGate() {
  if (!TEST_MODE_ENABLED || process.env.FREEDOM_TEST_ADBLOCK_ENGINE_GATE !== '1') return null;
  log.info('[test-harness] first ad-block engine waits for the spec to land it');
  return new Promise((resolve) => {
    releaseAdblockEngineGate = resolve;
  });
}

// The chrome window's settings reads, held for a launch with
// FREEDOM_TEST_CHROME_SETTINGS_GATE=1 (wallet-toggle-early-start.spec.js).
// index.js initializes the chrome's modules only once its own read is back,
// and the sidebar reads the settings again before it knows whether the
// wallet is on; until then its toolbar toggle is static markup. Holding the
// reads lets the spec look at the toggle in each of those states, rather
// than hope its first look lands in one. Only the chrome's top frame is held
// (its approvals document, internal pages and webviews answer at once), and
// each held read answers with the settings as they are when it is let go.
const chromeSettingsGate = { holding: false, seen: 0, held: [] };

function installChromeSettingsGate() {
  if (process.env.FREEDOM_TEST_CHROME_SETTINGS_GATE !== '1') return;
  const { loadSettings } = require('./settings-store');
  const { isChromeSender } = require('./ipc-sender-policy');
  chromeSettingsGate.holding = true;
  log.info('[test-harness] the chrome window settings reads wait for the spec');
  replaceHandler(IPC.SETTINGS_GET, (event) => {
    if (!chromeSettingsGate.holding || !isChromeSender(event)) return loadSettings();
    chromeSettingsGate.seen += 1;
    return new Promise((resolve) => {
      chromeSettingsGate.held.push(() => resolve(loadSettings()));
    });
  });
}

function chromeSettingsReads() {
  return {
    holding: chromeSettingsGate.holding,
    seen: chromeSettingsGate.seen,
    held: chromeSettingsGate.held.length,
  };
}

// Lets the oldest held read go; the gate keeps holding the rest, and new ones.
function releaseChromeSettingsRead() {
  const release = chromeSettingsGate.held.shift();
  release?.();
  return Boolean(release);
}

// Lets every held read go and stops holding.
function openChromeSettingsGate() {
  chromeSettingsGate.holding = false;
  for (const release of chromeSettingsGate.held.splice(0)) release();
}

function resetFixtures() {
  contentFixtures.clear();
  contentFixtureActivity.clear();
  ensFixtures.clear();
  probeFixtures.clear();
  agentWalletTransaction = null;
  agentNodeLifecycleStates.clear();
  for (const [service, state] of DEFAULT_AGENT_NODE_LIFECYCLE_STATES) {
    agentNodeLifecycleStates.set(service, state);
  }
}

// The Agent wallet controller's chain and send stand-ins, for its own
// direct transfer (`wallet_transfer`), which still quotes and sends through
// the controller. An Agent-held page's send doesn't come here since APB-5b:
// the identity core quotes it and page-core-sends sends it, and a spec
// stands in for those where they read the chain (the chain shell's hop,
// `__FREEDOM_TEST_CHAIN__`) and send (tx-recorder).
function createAgentWalletTestOptions() {
  if (!TEST_MODE_ENABLED) return undefined;
  const gnoAddress = '0x9C58BAcC331c9aa871AFD802DB6379a98e80CEdb';
  return {
    estimateGas: async () => ({ gasLimit: '21000' }),
    getGasPrices: async () => ({ type: 'legacy', gasPrice: '1000000000' }),
    getTokens: () => ({
      '100:native': {
        chainId: 100,
        address: null,
        symbol: 'xDAI',
        name: 'xDAI',
        decimals: 18,
      },
      [`100:${gnoAddress.toLowerCase()}`]: {
        chainId: 100,
        address: gnoAddress,
        symbol: 'GNO',
        name: 'Gnosis',
        decimals: 18,
      },
    }),
    getAllBalances: async () => ({
      '100:native': { raw: '10000000000000000000', formatted: '10.0', decimals: 18 },
      [`100:${gnoAddress.toLowerCase()}`]: {
        raw: '5000000000000000000',
        formatted: '5.0',
        decimals: 18,
      },
    }),
    clearBalanceCache: () => {},
    signAndRecord: async (transaction, _signer, context) => {
      agentWalletTransaction = {
        transaction: { ...transaction },
        context: { ...context },
      };
      return {
        hash: `0x${'ab'.repeat(32)}`,
        paymentId: 'payment_agent_wallet_test',
        recorded: true,
      };
    },
  };
}

function createAgentNodeRequestTestOptions() {
  if (!TEST_MODE_ENABLED) return undefined;
  return {
    interactiveTimeoutMs: 20,
    mutationTimeoutMs: 2_000,
    fetch: async (url, options = {}) => {
      const target = url instanceof URL ? url : new URL(url);
      if (target.origin !== 'http://127.0.0.1:11633') {
        throw new Error('Test node requests must use the registry-selected Ant endpoint');
      }
      if (options.method === 'GET' && target.pathname === '/health') {
        return new Response('{"status":"ok","version":"test-ant"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (options.method === 'POST' && target.pathname === '/stamps/100/20') {
        return new Response('{"batchID":"test-postage-batch"}', {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (options.method === 'POST' && target.pathname === '/test/slow-write') {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return new Response('{"operation":"settled"}', {
          status: 202,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{"message":"not found"}', {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

function createAgentNodeLifecycleTestOptions() {
  if (!TEST_MODE_ENABLED) return undefined;
  const start = (service, state = 'running') => agentNodeLifecycleStates.set(service, state);
  const stop = (service) => agentNodeLifecycleStates.set(service, 'stopped');
  return {
    nodeStatusController: {
      status: async () => ({
        nodes: [...agentNodeLifecycleStates].map(([id, state]) => ({ id, state })),
      }),
    },
    dependencies: {
      startAnt: () => start('ant'),
      stopAnt: () => stop('ant'),
      // Ant has its own restart (#988); fake it too, or a restart in test
      // mode reaches the real ant-manager.
      restartAnt: () => {
        stop('ant');
        start('ant');
      },
      startIpfs: () => start('ipfs'),
      stopIpfs: () => stop('ipfs'),
      startRadicle: () => start('radicle'),
      stopRadicle: () => stop('radicle'),
      startTor: () => start('tor'),
      stopTor: () => stop('tor'),
      startMyotis: (chainId) => start(chainId === 100 ? 'myotis-gnosis' : 'myotis-ethereum', 'ready'),
      stopMyotis: (chainId) => stop(chainId === 100 ? 'myotis-gnosis' : 'myotis-ethereum'),
    },
    verifyTimeoutMs: 0,
  };
}

// Longest-prefix match so a fixture for `bzz://<hash>/` answers for
// every sub-resource fetched while loading that page. Exact match wins
// over prefix match by virtue of the length sort.
function pickContentFixture(url) {
  if (contentFixtures.has(url)) return contentFixtures.get(url);
  let best = null;
  let bestLen = -1;
  for (const [prefix, value] of contentFixtures.entries()) {
    if (url.startsWith(prefix) && prefix.length > bestLen) {
      best = value;
      bestLen = prefix.length;
    }
  }
  return best;
}

function buildResponse(fixture, url) {
  const status = fixture.status ?? 200;
  const headers = {
    'Content-Type': fixture.contentType ?? 'text/html; charset=utf-8',
    ...(fixture.headers || {}),
  };
  if (fixture.holdOpen === true) {
    const activity = contentFixtureActivity.get(url) || { started: 0, cancelled: 0 };
    activity.started += 1;
    contentFixtureActivity.set(url, activity);
    const body = new TextEncoder().encode(fixture.body ?? '');
    const stream = new ReadableStream({
      start(controller) {
        if (body.byteLength) controller.enqueue(body);
      },
      cancel() {
        activity.cancelled += 1;
      },
    });
    return new Response(stream, { status, headers });
  }
  return new Response(fixture.body ?? '', { status, headers });
}

function notFoundResponse(url) {
  const body = JSON.stringify({
    code: 404,
    message: `[test-harness] no fixture for ${url}`,
  });
  return new Response(body, {
    status: 404,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

// `delayMs` holds the response open before answering, so a spec can act while
// the tab is genuinely still loading — the stop/reload button in its `stop`
// state, `webview.stop()` still meaningful. Without it there is no way to
// observe an in-flight load in the harness project at all.
const holdOpen = (ms) =>
  ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();

function makeProtocolHandler(scheme) {
  return async (request) => {
    const fixture = pickContentFixture(request.url);
    if (!fixture) {
      log.info(`[test-harness] ${scheme}: 404 (no fixture) for ${redactUrlForLog(request.url)}`);
      return notFoundResponse(request.url);
    }
    await holdOpen(fixture.delayMs);
    return buildResponse(fixture, request.url);
  };
}

function makeHttpStubHandler(scheme) {
  return async (request) => {
    log.info(`[test-harness] stubbed ${scheme}: ${redactUrlForLog(request.url)}`);
    // HTTP(S) fixtures match the server-visible URL exactly; keep intentional
    // response delays and hold-open activity for cancellation/redirect tests.
    const fixtureUrl = request.url.split('#')[0];
    if (contentFixtures.has(fixtureUrl)) {
      const fixture = contentFixtures.get(fixtureUrl);
      await holdOpen(fixture.delayMs);
      return buildResponse(fixture, fixtureUrl);
    }
    const body =
      `<!doctype html>` +
      `<title>test-harness ${scheme} stub</title>` +
      `<h1>${scheme}:// blocked in test mode</h1>` +
      `<p data-test="harness-http-stub-url">${request.url}</p>`;
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  };
}

function registerStubProtocols(targetSession, { privatePartition = null } = {}) {
  if (!targetSession?.protocol?.handle) {
    log.warn('[test-harness] session.protocol.handle unavailable — skipping protocol stubs');
    return;
  }
  // PRIVATE MODE GUARD (request logging): the stubs stand in for the real
  // bzz/ipfs/ipns/web3 (and http/https) handlers on private sessions too, so they
  // redact request URLs exactly as those do — otherwise the e2e assertion
  // that a private navigation leaves no trace in main.log would be testing
  // the harness instead of the app.
  const isPrivate = !!privatePartition;
  // bzz/ipfs/ipns/web3: harness owns these outright (custom standard schemes
  // we register in production too — see src/main/swarm/bzz-protocol.js
  // etc.). Specs drive content via setContentFixture().
  for (const scheme of ['bzz', 'ipfs', 'ipns', 'web3']) {
    try {
      const handler = makeProtocolHandler(scheme);
      targetSession.protocol.handle(scheme, (request) =>
        runWithPrivateLogContext(isPrivate, () => handler(request))
      );
      log.info(`[test-harness] registered stub ${scheme}: handler`);
    } catch (err) {
      log.error(`[test-harness] failed to register stub ${scheme}: handler`, err);
    }
  }
  // http/https: harness owns these too while in test mode, so a spec
  // that exercises a path which calls `webview.loadURL('https://...')`
  // (typing `example.com`, an embedded analytics beacon, an ENS RPC
  // fallback, …) doesn't reach the network. Using `protocol.handle`
  // instead of `webRequest.onBeforeRequest` redirects means we own the
  // scheme — the request never enters Chromium's network stack at all,
  // no DNS lookup, no TCP/TLS handshake. Electron 30+ allows
  // overriding built-in standard schemes; previous handlers are
  // replaced. The webview tag in tabs.js doesn't set a `partition`
  // attribute, which per Electron's <webview> docs means it uses the
  // app default session — i.e. this same one we're attaching to.
  for (const scheme of ['http', 'https']) {
    try {
      const handler = makeHttpStubHandler(scheme);
      targetSession.protocol.handle(scheme, (request) =>
        runWithPrivateLogContext(isPrivate, () => handler(request))
      );
      log.info(`[test-harness] registered stub ${scheme}: handler (owns scheme)`);
    } catch (err) {
      log.error(`[test-harness] failed to register stub ${scheme}: handler`, err);
    }
  }
}

// Replace a previously-registered ipcMain.handle entry. ipcMain.handle
// throws if the channel is already registered, so removal must happen
// before re-registration. Safe to call when the channel was never
// registered (removeHandler is a no-op then).
function replaceHandler(channel, handler) {
  ipcMain.removeHandler?.(channel);
  ipcMain.handle(channel, handler);
}

// A name fixture may carry `delayMs`, exactly as a content fixture does, so a
// spec can act while a resolution is genuinely still in flight — pressing Back
// again, entering another URL — which is the only way to observe what the
// renderer does with a verdict that settles after the user moved on. The key
// is stripped from the answer so it can never read as part of a result.
const answerEnsFixture = async (fixture) => {
  const { delayMs, ...result } = fixture || {};
  await holdOpen(delayMs);
  return result;
};

// The real handlers refuse a Tor window (#473, tor-window.js); the harness's
// stand-ins do too, so a spec sees what a user gets.
const fromTorWindow = (event) =>
  require('./private/private-windows').isTorWebContents(event?.sender);

function overrideEnsIpc() {
  const { TOR_NAME_LOOKUP_REFUSAL } = require('./tor-window');
  replaceHandler(IPC.ENS_RESOLVE, async (event, payload = {}) => {
    const name = (payload?.name || '').trim().toLowerCase();
    if (fromTorWindow(event)) return { ...TOR_NAME_LOOKUP_REFUSAL, name };
    if (!name) {
      return { type: 'not_found', name: '', reason: 'EMPTY' };
    }
    if (ensFixtures.has(name)) {
      return answerEnsFixture(ensFixtures.get(name));
    }
    return { type: 'not_found', name, reason: 'NO_FIXTURE' };
  });

  replaceHandler(IPC.ENS_RESOLVE_ADDRESS, async (_event, payload = {}) => {
    const name = (payload?.name || '').trim().toLowerCase();
    return { success: false, name, reason: 'TEST_MODE_NOT_IMPLEMENTED' };
  });

  replaceHandler(IPC.ENS_RESOLVE_REVERSE, async (_event, payload = {}) => {
    const address = typeof payload?.address === 'string' ? payload.address.toLowerCase() : null;
    return { success: false, address, reason: 'TEST_MODE_NOT_IMPLEMENTED' };
  });

  replaceHandler(IPC.ENS_INVALIDATE_CONTENT, async () => true);

  // The gateway offer (#70) looks names up in main, not over ENS_RESOLVE, so
  // it gets the same fixture map: the real parsing and offer logic, with
  // the lookup answered by `setEnsFixture` rather than the network.
  const { makeGatewayOfferHandler } = require('./gateway-offer');
  replaceHandler(
    IPC.GATEWAY_OFFER,
    makeGatewayOfferHandler({
      resolveContent: async (name) => {
        const key = (name || '').trim().toLowerCase();
        if (ensFixtures.has(key)) return answerEnsFixture(ensFixtures.get(key));
        return { type: 'not_found', name: key, reason: 'NO_FIXTURE' };
      },
      isTorSender: (sender) => fromTorWindow({ sender }),
    })
  );

  // Tezos Domains shares the ENS fixture map — `.tez` and `.eth` names can
  // never collide — so a spec drives both name systems through
  // `setEnsFixture`. Without this override a harness spec that navigates to
  // a `.tez` name would reach out to the real public Tezos RPCs.
  replaceHandler(IPC.TEZOS_DOMAINS_RESOLVE, async (event, payload = {}) => {
    const name = (payload?.name || '').trim().toLowerCase();
    if (fromTorWindow(event)) return { ...TOR_NAME_LOOKUP_REFUSAL, system: 'tezos' };
    if (!name) {
      return { type: 'not_found', reason: 'EMPTY', system: 'tezos' };
    }
    if (ensFixtures.has(name)) {
      return answerEnsFixture(ensFixtures.get(name));
    }
    return { type: 'not_found', reason: 'NO_FIXTURE', system: 'tezos' };
  });

  replaceHandler(IPC.TEZOS_DOMAINS_INVALIDATE, async () => ({ ok: true }));
}

function overrideProbeIpc() {
  const stubProbes = new Map();
  let nextId = 1;

  replaceHandler(IPC.BZZ_START_PROBE, (event, payload = {}) => {
    const { hash } = payload;
    if (fromTorWindow(event)) {
      return failure('TOR_WINDOW', "Swarm content doesn't open in Tor windows");
    }
    if (typeof hash !== 'string' || !hash) {
      return failure('INVALID_HASH', 'Missing hash');
    }
    const id = `test-probe-${nextId++}`;
    const outcome = probeFixtures.get(hash) ?? { ok: true };
    stubProbes.set(id, outcome);
    return success({ id });
  });

  replaceHandler(IPC.BZZ_AWAIT_PROBE, (_event, payload = {}) => {
    const { id } = payload;
    if (typeof id !== 'string' || !stubProbes.has(id)) {
      return failure('UNKNOWN_PROBE', 'Unknown probe id', { id });
    }
    const outcome = stubProbes.get(id);
    stubProbes.delete(id);
    return success({ outcome });
  });

  replaceHandler(IPC.BZZ_CANCEL_PROBE, (_event, payload = {}) => {
    const { id } = payload;
    const cancelled = stubProbes.delete(id);
    return success({ cancelled });
  });
}

// Bee / IPFS / Myotis / Radicle managers are still loaded so their `getStatus`
// handlers respond, but we replace start/stop with no-ops so a stray
// click in a spec can't spawn the real binaries against the test
// `userData` directory. The fake status is also tracked in-memory so
// the corresponding `*_GET_STATUS` handler reports it (otherwise the
// real manager would still reply with "stopped" and the renderer
// would think the toggle silently failed).
//
// Stub responses match the production IPC shape `{ status, error }`
// — the renderer destructures these fields directly
// (`src/renderer/lib/bee-ui.js`, `src/renderer/lib/ipfs-ui.js`).
const stubNodeStatus = { ant: 'running', ipfs: 'running', radicle: 'running' };
const stubMyotisStatuses = new Map([
  [1, {
    supported: true, available: true, version: '0.1.7', chainId: 1,
    network: 'mainnet', displayName: 'Ethereum', running: true, state: 'ready',
    beaconState: 'SYNCED', peerCount: 2, snapPeers: 1, finalizedBlockNumber: 25684159,
  }],
  [100, {
    supported: true, available: true, version: '0.1.7', chainId: 100,
    network: 'gnosis', displayName: 'Gnosis', running: false, state: 'off',
    beaconState: 'STARTING', peerCount: 0, snapPeers: 0, finalizedBlockNumber: 0,
  }],
]);

function overrideNodeIpc() {
  const setStatus = (service, status) => {
    stubNodeStatus[service] = status;
    return { status, error: null };
  };

  replaceHandler(IPC.ANT_START, async () => {
    log.info('[test-harness] ignored ant:start (test mode)');
    return setStatus('ant', 'running');
  });
  replaceHandler(IPC.ANT_STOP, async () => {
    log.info('[test-harness] ignored ant:stop (test mode)');
    return setStatus('ant', 'stopped');
  });
  replaceHandler(IPC.ANT_GET_STATUS, async () => ({
    status: stubNodeStatus.ant,
    error: null,
  }));

  replaceHandler(IPC.IPFS_START, async () => {
    log.info('[test-harness] ignored ipfs:start (test mode)');
    return setStatus('ipfs', 'running');
  });
  replaceHandler(IPC.IPFS_STOP, async () => {
    log.info('[test-harness] ignored ipfs:stop (test mode)');
    return setStatus('ipfs', 'stopped');
  });
  replaceHandler(IPC.IPFS_GET_STATUS, async () => ({
    status: stubNodeStatus.ipfs,
    error: null,
  }));

  const stubMyotisStatus = (chainId) => {
    const status = stubMyotisStatuses.get(Number(chainId));
    if (!status) throw new Error(`Unsupported Myotis chain ID: ${chainId}`);
    return status;
  };

  replaceHandler(IPC.MYOTIS_START, async (_event, chainId = 1) => {
    log.info('[test-harness] ignored myotis:start (test mode)');
    const status = stubMyotisStatus(chainId);
    Object.assign(status, { running: true, state: 'ready' });
    return { ...status };
  });
  replaceHandler(IPC.MYOTIS_STOP, async (_event, chainId = 1) => {
    log.info('[test-harness] ignored myotis:stop (test mode)');
    const status = stubMyotisStatus(chainId);
    Object.assign(status, { running: false, state: 'off' });
    return { ...status };
  });
  replaceHandler(IPC.MYOTIS_GET_STATUS, async (_event, chainId = 1) => ({
    ...stubMyotisStatus(chainId),
  }));

  replaceHandler(IPC.RADICLE_START, async () => {
    log.info('[test-harness] ignored radicle:start (test mode)');
    return setStatus('radicle', 'running');
  });
  replaceHandler(IPC.RADICLE_STOP, async () => {
    log.info('[test-harness] ignored radicle:stop (test mode)');
    return setStatus('radicle', 'stopped');
  });
  replaceHandler(IPC.RADICLE_GET_STATUS, async () => ({
    status: stubNodeStatus.radicle,
    error: null,
  }));
}

function seedRegistry() {
  updateService('ant', {
    api: 'http://127.0.0.1:11633',
    gateway: 'http://127.0.0.1:11633',
    mode: MODE.BUNDLED,
  });
  setStatusMessage('ant', 'Test mode (Swarm stub)');
  updateService('ipfs', {
    api: null,
    gateway: null,
    mode: MODE.BUNDLED,
    backend: 'freedom-ipfs',
  });
  setStatusMessage('ipfs', 'Test mode (IPFS stub)');
}

// `test:*` IPC operations the Playwright runner can invoke from the
// renderer (page.evaluate(() => ipcRenderer.invoke('test:...')) won't
// work because contextIsolation hides ipcRenderer — the runner uses
// electronApp.evaluate(...) and calls these via ipcMain.emit instead,
// or the global shim below).
function registerTestOps() {
  replaceHandler('test:ping', () => ({ ok: true, pid: process.pid }));

  replaceHandler('test:reset-fixtures', () => {
    resetFixtures();
    return { ok: true };
  });

  replaceHandler('test:set-content-fixture', (_event, payload = {}) => {
    const { url, status, contentType, body } = payload;
    if (typeof url !== 'string' || !url) {
      return { ok: false, error: 'missing url' };
    }
    contentFixtures.set(url, { status, contentType, body });
    return { ok: true };
  });

  replaceHandler('test:set-ens-fixture', (_event, payload = {}) => {
    const { name, result } = payload;
    if (typeof name !== 'string' || !name) {
      return { ok: false, error: 'missing name' };
    }
    ensFixtures.set(name.trim().toLowerCase(), result);
    return { ok: true };
  });

  replaceHandler('test:set-probe-fixture', (_event, payload = {}) => {
    const { hash, outcome } = payload;
    if (typeof hash !== 'string' || !hash) {
      return { ok: false, error: 'missing hash' };
    }
    probeFixtures.set(hash, outcome ?? { ok: true });
    return { ok: true };
  });

  replaceHandler('test:get-state', () => ({
    content: [...contentFixtures.keys()],
    ens: [...ensFixtures.keys()],
    probes: [...probeFixtures.keys()],
    agentWalletTransaction,
  }));

  replaceHandler('test:app-facts', () => appFacts(require('electron')));
}

// Fixed, read-only facts about the running build that the packaged smoke tests
// assert on. Those tests reach the app over CDP (test-e2e/packaged-launch.js),
// because the EnableNodeCliInspectArguments fuse is off in packaged builds and
// Playwright's `electronApp.evaluate()` needs the Node inspector. This op is
// deliberately a fixed answer rather than an evaluate-anything hook: a generic
// "run this in main" channel would give back, to anyone who can launch with
// FREEDOM_TEST_MODE and a debug port, the Node-in-main access the fuse takes
// away — and test-mode.js's argument that the harness adds nothing beyond the
// debug port rests on there being no such channel.
function appFacts({ app, BrowserWindow }) {
  return {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    packaged: app.isPackaged,
    execPath: process.execPath,
    // Set by the AppImage runtime to the .AppImage file it mounted; null for
    // every other package. An AppImage's execPath is inside the mount.
    appImage: process.env.APPIMAGE || null,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    version: app.getVersion(),
    name: app.getName(),
    windows: BrowserWindow.getAllWindows().map((win) => ({
      title: win.getTitle(),
      destroyed: win.isDestroyed(),
    })),
  };
}

// Neutralize profile "open"/switch in test mode: opening a profile normally
// spawns a detached second Electron process (profile-launcher.js). In E2E that
// would cold-start a real app against the shared dev-home, racing on locks and
// leaking processes. The launcher checks this global and, when present, records
// the intended launch instead of spawning — so a spec can assert that a switch
// was triggered for the right profile without a second window appearing.
function installProfileLaunchRecorder() {
  globalThis.__FREEDOM_TEST_PROFILE_LAUNCH__ = (entry) => {
    profileLaunches.push(entry);
    log.info(`[test-harness] recorded profile launch: ${entry?.profileId}`);
  };
}

// Counterpart to the launch recorder: when a spec has registered a simulated
// focus result for a profileId, openOrFocusProfile returns it instead of
// resolving a real lock / writing a focus-request file. Returns null for ids
// with no simulation so normal (launch-recording) behaviour applies.
function installProfileFocusSimulator() {
  globalThis.__FREEDOM_TEST_FOCUS_SIM__ = (profileId) =>
    profileFocusSims.has(profileId) ? { ...profileFocusSims.get(profileId) } : null;
}

// Counterpart for deletes: when a spec has registered a simulated outcome for a
// profileId, deleteProfileFromIpc returns it (an ipc-contract failure/success
// object) instead of running the real close-and-remove path. null → real path.
function installProfileDeleteSimulator() {
  globalThis.__FREEDOM_TEST_DELETE_SIM__ = (profileId) =>
    profileDeleteSims.has(profileId) ? { ...profileDeleteSims.get(profileId) } : null;
}

// Playwright's Electron loader appends `--password-store=basic` and
// `--use-mock-keychain` to every launch it makes. On macOS the mock keychain
// leaves OSCrypt available, so every harness spec runs with working secure
// storage. On Linux nothing pairs with `basic`, so safeStorage reports the
// hard-coded-key `basic_text` backend as unavailable and every provider,
// MCP or domain credential write is (correctly) refused: specs that need a
// stored key could only ever pass on macOS (#815). Give the Linux harness the
// same thing the macOS harness already gets: a mock store, installed only for
// that exact Playwright switch, so a real keyring or a packaged launch (no
// Playwright loader, no `basic` switch) is never replaced.
const MOCK_CREDENTIAL_PREFIX = Buffer.from('freedom-e2e-mock-keychain-v1:');
function installLinuxMockCredentialStore(storage = safeStorage, {
  platform = process.platform,
  commandLine = app.commandLine,
} = {}) {
  if (platform !== 'linux' || commandLine.getSwitchValue('password-store') !== 'basic') return false;
  if (storage.isEncryptionAvailable() && storage.getSelectedStorageBackend() !== 'basic_text') return false;
  storage.isEncryptionAvailable = () => true;
  storage.getSelectedStorageBackend = () => 'unknown';
  storage.encryptString = (text) => {
    if (typeof text !== 'string') throw new TypeError('encryptString expects a string');
    return Buffer.concat([MOCK_CREDENTIAL_PREFIX, Buffer.from(text, 'utf8')]);
  };
  storage.decryptString = (encrypted) => {
    if (!Buffer.isBuffer(encrypted) || encrypted.length < MOCK_CREDENTIAL_PREFIX.length ||
        !encrypted.subarray(0, MOCK_CREDENTIAL_PREFIX.length).equals(MOCK_CREDENTIAL_PREFIX)) {
      throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
    }
    return encrypted.subarray(MOCK_CREDENTIAL_PREFIX.length).toString('utf8');
  };
  log.info('[test-harness] Linux Playwright launch: mock credential store installed (macOS parity with --use-mock-keychain)');
  return true;
}

// Make the updater's user actions observable in test mode. index.js never
// runs initUpdater under TEST_MODE, so without this recorder "Check now" (and
// the menus' "Check for Updates…") would silently return at updater.js's
// `!hasUpdaterOwnership()` guard, and "Restart to update" would no-op because
// `dispatchUpdate` never sets the module's private `updateDownloaded` flag;
// neither ever reaches autoUpdater or the network. Recording them lets
// updates.spec.js assert the request was made, and keeps an install request
// from quitting the app under test should a future change make it live.
// updater.js checks this global and records instead.
function installUpdaterRecorder() {
  globalThis.__FREEDOM_TEST_UPDATER__ = {
    record: (action) => {
      updaterRequests.push(action);
      log.info(`[test-harness] recorded updater request: ${action}`);
    },
  };
}

// The fee check at confirmation (freedom-core design 0005, A) compares a
// send's fee with today's network fee, which it reads from the core's
// `chain.fee_reference`: the live chain. In test mode the evidence is a
// fixture instead, by default a fee of 1 gwei from two endpoints, the gas
// price the specs' stubs quote, so their sends are "a fee like today's"
// whatever the live chain says. A spec sets another with
// `setFeeReferenceFixture` (null restores the default).
const DEFAULT_FEE_REFERENCE = Object.freeze({
  header: null,
  lowest_priority: null,
  quote: {
    type: 'legacy',
    gasPrice: '1000000000',
    effectiveGasPrice: '1000000000',
    source: 'direct',
    verified: false,
    answered: 2,
  },
});
let feeReferenceFixture = DEFAULT_FEE_REFERENCE;
// `setFeeReferenceFixture('core')`: main asks the core's own
// `chain.fee_reference`, so the core has evidence of its own, which a site's
// standing rule needs to answer a send (freedom-core design 0012: a figure
// main sends is never used). The spec points the chain at endpoints of its
// own first (test-e2e/fee-rpc-stub.js).
const CORE_FEE_REFERENCE = 'core';

function installFeeReferenceFixture() {
  globalThis.__FREEDOM_TEST_FEE_REFERENCE__ = async (chainId, options) =>
    feeReferenceFixture === CORE_FEE_REFERENCE
      ? require('./networks/chain-data').getFeeReference(chainId, options)
      : feeReferenceFixture;
}

// Expose a synchronous shim on the main-process global so the Playwright
// runner can drive fixtures via `electronApp.evaluate(() => globalThis
// .__FREEDOM_TEST_HARNESS__.setContentFixture(...))` without an IPC
// round-trip.
function exposeGlobalShim(agentRuntime) {
  globalThis.__FREEDOM_TEST_HARNESS__ = {
    setContentFixture: (url, fixture) => {
      contentFixtures.set(url, fixture || {});
    },
    clearContentFixtures: () => contentFixtures.clear(),
    setEnsFixture: (name, result) => {
      ensFixtures.set(String(name).trim().toLowerCase(), result);
    },
    setProbeFixture: (hash, outcome) => {
      probeFixtures.set(hash, outcome ?? { ok: true });
    },
    resetFixtures,
    // The fee check's evidence (see installFeeReferenceFixture), or 'core'
    // for the core's own. Evidence is kept for up to 60 s, so a new fixture
    // clears what was kept.
    setFeeReferenceFixture: (reply) => {
      feeReferenceFixture = reply ?? DEFAULT_FEE_REFERENCE;
      require('./wallet/fee-check')._shared.clear();
    },
    // Main asks the core's own `chain.fee_reference` for `chainId` now,
    // whatever the fixture above, and resolves its reply. The core keeps
    // the reply as the chain's fee evidence, for up to 60 s, which the
    // checks it makes itself judge by (a Safe executor's fee on the core's
    // Safe backend, freedom-core design 0016; a site's rule, 0012): a spec
    // gives the core its evidence through the chain's endpoints, then this.
    askCoreFeeReference: (chainId) =>
      require('./networks/chain-data').getFeeReference(chainId, { deadlineMs: 30_000 }),
    // Profile-launch recording (see installProfileLaunchRecorder). Specs read
    // these to confirm a profile "open"/switch fired for the expected id.
    profileLaunches: () => profileLaunches.map((entry) => ({ ...entry })),
    clearProfileLaunches: resetProfileLaunches,
    // Focus-fast-path simulation (see installProfileFocusSimulator). A spec
    // marks a profile as already-running so opening it focuses (no launch);
    // pass a result like { focused: true } or { focused: false, error }.
    simulateProfileFocus: (profileId, result) => {
      profileFocusSims.set(profileId, result || { focused: true });
    },
    clearProfileFocusSims: resetProfileFocusSims,
    // Delete-failure simulation (see installProfileDeleteSimulator). A spec
    // registers a failure-shaped result for a profileId so the manager's
    // delete IPC reports failure without a real second process.
    simulateProfileDelete: (profileId, result) => {
      profileDeleteSims.set(
        profileId,
        result || {
          success: false,
          error: {
            code: 'PROFILE_CLOSE_FAILED',
            message:
              'This profile is open and could not be closed automatically. Close its window and try again.',
          },
        }
      );
    },
    clearProfileDeleteSims: resetProfileDeleteSims,
    automationExecute: (operation, input) => automationController.execute(operation, input),
    automationTabForRenderer: (rendererTabId, guestWebContentsId) => {
      const guestWebContents = webContents.fromId(guestWebContentsId);
      const hostWebContents = guestWebContents?.hostWebContents;
      if (!hostWebContents) return null;
      return automationTabIdForRenderer(hostWebContents, rendererTabId);
    },
    createHiddenAutomationPage: async (url) => {
      const window = new BrowserWindow({
        show: false,
        paintWhenInitiallyHidden: true,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
        },
      });
      const tabId = registerAutomationWebContents(window.webContents, { kind: 'headless' });
      automationWindows.set(tabId, window);
      window.once('closed', () => automationWindows.delete(tabId));
      await window.loadURL(url);
      return tabId;
    },
    closeHiddenAutomationPage: (tabId) => {
      const window = automationWindows.get(tabId);
      if (!window || window.isDestroyed()) return false;
      window.close();
      return true;
    },
    prepareAgentExitScenario: (request) => prepareAgentExitScenario(agentRuntime, request),
    // External-protocol launches (see installExternalProtocolRecorder).
    externalOpens: () => [...externalOpens],
    setExternalHandler: (scheme, appName) => {
      if (appName) externalHandlers.set(scheme, appName);
      else externalHandlers.delete(scheme);
    },
    // Screen sharing (#951, see installScreenShareStub): the windows or
    // screens the picker lists, and macOS's Screen Recording state
    // ('granted', 'denied', …), which every platform then reports.
    setScreenShareSources: (kind, sources) => {
      screenShareSources.set(kind, Array.isArray(sources) ? sources : []);
    },
    setScreenRecordingAccess: (access) => {
      screenShareAccess = access || 'granted';
    },
    resetScreenShare: resetScreenShareStub,
    // Update state (#87). `dispatchUpdate` drives the real state machine in
    // updater.js through the same entry point electron-updater's events use
    // (e.g. { type: 'supported' }, { type: 'progress', percent: 42 }), so the
    // broadcast and every renderer surface behave exactly as in a real run.
    dispatchUpdate: (event) => {
      require('./updater').dispatchUpdateEvent(event);
      return require('./updater').getUpdateState();
    },
    updateState: () => require('./updater').getUpdateState(),
    // Secure DNS (#472): the resolver config last handed to Chromium, so a
    // spec can follow a Settings change all the way to configureHostResolver.
    secureDnsConfig: () => require('./secure-dns').getAppliedSecureDnsConfig(),
    secureDnsApplyCount: () => require('./secure-dns').getSecureDnsApplyCount(),
    // First ad-block engine (#538, see adblockEngineLandingGate): how many
    // requests/lookups the first-engine hold has caught so far, and the call
    // that lets the gated engine land. Returns whether a gate was open.
    adblockFirstEngineHold: () => require('./adblock/service')._firstEngineHoldForTests(),
    landAdblockEngine: () => {
      const release = releaseAdblockEngineGate;
      releaseAdblockEngineGate = null;
      release?.();
      return Boolean(release);
    },
    // The chrome window's settings reads (see installChromeSettingsGate):
    // how many it has made and how many wait, the call that lets the oldest
    // one go, and the one that lets them all go and stops holding.
    chromeSettingsReads,
    releaseChromeSettingsRead,
    openChromeSettingsGate,
    // Tor windows (#473) start Tor by themselves. A spec that checks one with
    // Tor not running records those starts instead of spawning Arti.
    recordTorWindowStarts: () => {
      torWindowStarts = 0;
      globalThis.__FREEDOM_TEST_TOR_WINDOW_START__ = () => {
        torWindowStarts += 1;
      };
    },
    torWindowStarts: () => torWindowStarts,
    updaterRequests: () => [...updaterRequests],
    clearUpdaterRequests: () => {
      updaterRequests.length = 0;
    },
    state: () => ({
      content: [...contentFixtures.keys()],
      contentActivity: Object.fromEntries(contentFixtureActivity),
      ens: [...ensFixtures.keys()],
      probes: [...probeFixtures.keys()],
      profileLaunches: profileLaunches.map((entry) => ({ ...entry })),
      agentWalletTransaction,
    }),
  };
}

function installTestHarness({ defaultSession, agentRuntime }) {
  if (!TEST_MODE_ENABLED) return false;
  log.info('[test-harness] FREEDOM_TEST_MODE=1 — installing harness');
  installLinuxMockCredentialStore();
  resetFixtures();
  resetProfileLaunches();
  resetProfileFocusSims();
  resetProfileDeleteSims();
  registerStubProtocols(defaultSession);
  overrideEnsIpc();
  overrideProbeIpc();
  overrideNodeIpc();
  installChromeSettingsGate();
  registerTestOps();
  seedRegistry();
  installProfileLaunchRecorder();
  installProfileFocusSimulator();
  installProfileDeleteSimulator();
  installExternalProtocolRecorder();
  installScreenShareStub();
  installUpdaterRecorder();
  installFeeReferenceFixture();
  // The page request path (freedom-core design 0011, PRQ-2), which no
  // provider method takes yet: specs route methods through it and serve
  // them here.
  globalThis.__FREEDOM_TEST_PAGE_REQUESTS__ = enablePageRequestTestHooks();
  // The approvals documents (0011 APS-1), on unless FREEDOM_APPROVALS_DOCUMENT=0:
  // each window's panel and what main did with it.
  globalThis.__FREEDOM_TEST_APPROVALS__ = enableApprovalsTestHooks();
  // Each window's phone panel (freedom-core design 0012, PHN-3): its state
  // and what main did with it.
  globalThis.__FREEDOM_TEST_PHONE_PANEL__ = require('./wallet/remote/phone-panel').enablePhonePanelTestHooks();
  // Naming's exchanges with the network (freedom-core design 0004), which a
  // spec may answer itself: the identity core checks a DNS name over IPNS
  // with its own naming (0012 APR-5f), and its reads come to main's naming
  // shell.
  globalThis.__FREEDOM_TEST_NAMING__ = require('./core/naming-shell').enableNamingShellTestHooks();
  // The chain thread's exchanges, likewise: the identity core prepares a
  // page's send itself (0012 APB-4c), so a spec that sends answers the
  // core's estimate and fee quote here.
  globalThis.__FREEDOM_TEST_CHAIN__ = require('./core/chain-shell').enableChainShellTestHooks();
  exposeGlobalShim(agentRuntime);
  return true;
}

module.exports = {
  createAgentNodeLifecycleTestOptions,
  createAgentNodeRequestTestOptions,
  createAgentWalletTestOptions,
  isTestMode,
  installTestHarness,
  installLinuxMockCredentialStore,
  prepareAgentExitScenario,
  adblockEngineLandingGate,
  // Exposed so private-window sessions (created after startup) get the same
  // fixture-driven protocol stubs as the default session in test mode. The
  // fixture maps are shared module state, so per-session registration is all
  // that's needed. No-op guard lives in the caller (only invoked when
  // isTestMode()).
  registerStubProtocols,
  appFacts,
};
