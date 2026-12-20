const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ipcMain } = require('electron');
const IPC = require('../shared/ipc-channels');
const { findOwnLiveAntd } = require('./ant-process-marker');
const { resolveFreedomRoot } = require('./freedom-root');
const { writeFileAtomicSync } = require('./lib/atomic-file');
const { probeSocks5Endpoint } = require('./socks-probe');
const {
  IPFS_GATEWAY_PROBE_PATH,
  hasIpfsGatewayHeader,
  isIpfsGatewayProbeResponse,
} = require('./ipfs/ipfs-gateway-probe');

const EXTERNAL_CANDIDATE_PROMPT_KEY = 'externalCandidatePrompt';

// Legacy launches (FREEDOM_TEST_USER_DATA, --profile-dir) have no catalog
// entry to keep node config in. Of their nodes only Swarm adopts a node on the
// default port (ant-manager.js), so only it is asked about, and the answer is
// kept in a file in the profile directory (#218).
const LEGACY_PROFILE_SOURCES = new Set(['test-user-data', 'profile-dir']);
const LEGACY_PROMPT_PROTOCOLS = new Set(['bee']);
const LEGACY_DECISIONS_FILE = 'external-node-decisions.json';

const DEFAULT_EXTERNAL_NODE_CANDIDATES = {
  bee: {
    label: 'Swarm',
    endpoints: ['http://127.0.0.1:1633'],
    externalConfig: {
      mode: 'external',
      externalApi: 'http://127.0.0.1:1633',
    },
    probes: [
      {
        url: 'http://127.0.0.1:1633/health',
        method: 'GET',
        expectJson: true,
      },
    ],
  },
  ipfs: {
    label: 'IPFS',
    endpoints: ['http://127.0.0.1:8080'],
    // Shown with the prompt: Freedom verifies what an external gateway
    // serves, on by default and per node (freedom-core design 0009, Modes);
    // turned off, the gateway is trusted for what it serves.
    trustNote:
      'Freedom verifies the content this gateway serves, if the gateway supports it. You can turn this off for the node in Settings → Nodes; the gateway is then trusted for every ipfs:// page it serves.',
    externalConfig: {
      mode: 'external',
      externalGateway: 'http://127.0.0.1:8080',
    },
    probes: [
      {
        // The empty-file CID resolves locally on any gateway
        url: `http://127.0.0.1:8080${IPFS_GATEWAY_PROBE_PATH}`,
        method: 'GET',
        expectJson: false,
        // A 200 alone would also match the dev server that is far more likely
        // to be on :8080; require an IPFS-specific answer. See
        // ipfs/ipfs-gateway-probe.js.
        expectIpfsGateway: true,
      },
    ],
  },
  tor: {
    label: 'Tor',
    endpoints: ['SOCKS5 127.0.0.1:9150'],
    externalConfig: {
      mode: 'external',
      externalSocks: '127.0.0.1:9150',
    },
    probes: [
      {
        type: 'socks5',
        endpoint: '127.0.0.1:9150',
      },
    ],
  },
};

function getHttpClient(url) {
  return url.startsWith('https:') ? https : http;
}

function probeEndpoint(probe, options = {}) {
  const timeoutMs = options.timeoutMs ?? 1000;
  if (probe.type === 'socks5') {
    return probeSocks5Endpoint(probe.endpoint, { timeoutMs });
  }

  return new Promise((resolve) => {
    const parsed = new URL(probe.url);
    const requestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: probe.method || 'GET',
      headers: probe.method === 'POST' ? { 'Content-Length': 0 } : undefined,
      timeout: timeoutMs,
    };

    const req = getHttpClient(probe.url).request(requestOptions, (res) => {
      let data = '';
      let bodyBytes = 0;
      const ipfsHeaderSignal =
        probe.expectIpfsGateway === true &&
        res.statusCode === 200 &&
        hasIpfsGatewayHeader(res.headers);
      res.on('data', (chunk) => {
        bodyBytes += chunk.length;
        data += chunk;
        // An IPFS gateway answers the empty-file CID with a zero-byte body, so
        // the first byte already settles the probe against, say, a dev server
        // returning its index.html for every path. Stop reading it.
        if (probe.expectIpfsGateway && !ipfsHeaderSignal) {
          resolve(false);
          req.destroy();
        }
      });
      res.on('end', () => {
        if (probe.acceptAnyHttpResponse) {
          resolve(true);
          return;
        }

        if (res.statusCode !== 200) {
          resolve(false);
          return;
        }

        if (probe.expectIpfsGateway) {
          // Redirects never reach here (node's http client does not follow
          // them and a 3xx fails the status check above), so a gateway is only
          // accepted when it answers this request itself.
          resolve(
            isIpfsGatewayProbeResponse({
              status: res.statusCode,
              headers: res.headers,
              bodyBytes,
            })
          );
          return;
        }

        if (!probe.expectJson) {
          resolve(true);
          return;
        }

        try {
          JSON.parse(data);
          resolve(true);
        } catch {
          resolve(false);
        }
      });
      res.resume();
    });

    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function isLegacyProfile(profile) {
  return LEGACY_PROFILE_SOURCES.has(profile?.source) && Boolean(profile?.userDataDir);
}

function getLegacyDecisionsPath(profile) {
  return path.join(resolveFreedomRoot(profile.userDataDir), LEGACY_DECISIONS_FILE);
}

function readLegacyDecisions(profile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(getLegacyDecisionsPath(profile), 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

// The saved "use the node already on the default port?" answer of a legacy
// profile, or null when it was never asked (or the profile is a catalog one,
// which keeps its answer in the catalog).
function getLegacyExternalCandidateChoice(profile, protocol) {
  if (!isLegacyProfile(profile)) return null;
  const choice = readLegacyDecisions(profile)[protocol]?.choice;
  return choice === 'external' || choice === 'managed' ? choice : null;
}

// The file replaced whole (lib/atomic-file.js, design 0013's set B): a crash
// mid-save leaves the old answers or the new ones, never a torn file. Throws
// as an in-place write did.
function saveLegacyDecision(profile, protocol, updates, logger = console) {
  const decisions = readLegacyDecisions(profile);
  decisions[protocol] = updates[EXTERNAL_CANDIDATE_PROMPT_KEY];
  fs.mkdirSync(profile.userDataDir, { recursive: true });
  const { durable } = writeFileAtomicSync(
    getLegacyDecisionsPath(profile),
    JSON.stringify(decisions, null, 2)
  );
  if (!durable) {
    logger.warn?.(`[profile] ${LEGACY_DECISIONS_FILE} saved, but not flushed (durable: false)`);
  }
}

function shouldPromptForProtocol(profile, protocol) {
  if (isLegacyProfile(profile)) {
    return LEGACY_PROMPT_PROTOCOLS.has(protocol)
      && !getLegacyExternalCandidateChoice(profile, protocol);
  }
  const config = profile?.metadata?.nodes?.[protocol];
  return config?.mode === 'managed' && !config?.[EXTERNAL_CANDIDATE_PROMPT_KEY]?.choice;
}

// A legacy profile runs its own antd on the default 1633 too. One left running
// by a Freedom that crashed is not "an existing node" to offer: ant-manager.js
// reuses it regardless (it holds the data dir's lock), so asking would only
// save an answer that is ignored now and misapplied later.
async function isOwnLegacySwarmNode(profile, protocol, definition, options = {}) {
  if (protocol !== 'bee' || !isLegacyProfile(profile)) return false;
  const find = options.findOwnLiveAntd || findOwnLiveAntd;
  for (const endpoint of definition.endpoints || []) {
    let port;
    try {
      port = Number(new URL(endpoint).port);
    } catch {
      continue;
    }
    if (port && await find(profile.userDataDir, { apiPort: port })) return true;
  }
  return false;
}

async function detectDefaultExternalCandidates(profile, options = {}) {
  const candidates = [];
  const probe = options.probeEndpoint || probeEndpoint;
  const definitions = options.candidates || DEFAULT_EXTERNAL_NODE_CANDIDATES;

  for (const [protocol, definition] of Object.entries(definitions)) {
    if (options.enabledProtocols && options.enabledProtocols[protocol] === false) continue;
    if (!shouldPromptForProtocol(profile, protocol)) continue;
    if (await isOwnLegacySwarmNode(profile, protocol, definition, options)) continue;

    const results = await Promise.all(
      definition.probes.map((candidateProbe) => probe(candidateProbe, options))
    );
    if (results.every(Boolean)) {
      candidates.push({
        protocol,
        ...definition,
      });
    }
  }

  return candidates;
}

function buildPromptMarker(choice, candidate, now = new Date().toISOString()) {
  return {
    choice,
    checkedAt: now,
    endpoints: candidate.endpoints,
  };
}

function serializeCandidate(candidate) {
  return {
    protocol: candidate.protocol,
    label: candidate.label,
    endpoints: candidate.endpoints,
    trustNote: candidate.trustNote || null,
  };
}

function normalizeChoice(choice) {
  return choice === 'external' ? 'external' : 'managed';
}

// Async: the decision usually lands while the user may have a profile delete
// running from the Profiles manager, which holds the catalog lock across its
// off-thread rm. Waiting it out (rather than failing fast with ELOCKED) keeps
// a Tor start that asked for this decision from wedging in STARTING.
async function applyExternalCandidateDecisions(candidates, choices = {}, options = {}) {
  // Lazy: profile-manager loads the logger and the catalog's modules.
  const updateNodeConfig =
    options.updateNodeConfig || require('./profile-manager').updateNodeConfigWhenIdle;
  const logger = options.logger || console;
  const decisions = [];

  for (const candidate of candidates) {
    const choice = normalizeChoice(choices[candidate.protocol]);
    const marker = buildPromptMarker(choice, candidate, options.now);
    const updates = choice === 'external'
      ? { ...candidate.externalConfig, [EXTERNAL_CANDIDATE_PROMPT_KEY]: marker }
      : { [EXTERNAL_CANDIDATE_PROMPT_KEY]: marker };

    await updateNodeConfig(candidate.protocol, updates);
    decisions.push({
      protocol: candidate.protocol,
      choice,
      endpoints: candidate.endpoints,
    });
    logger.info?.('[profile] Default-port external node decision:', {
      protocol: candidate.protocol,
      choice,
      endpoints: candidate.endpoints,
    });
  }

  return decisions;
}

function managedChoicesFor(candidates) {
  return Object.fromEntries(candidates.map((candidate) => [candidate.protocol, 'managed']));
}

function singleEnabledProtocol(protocol, definitions = DEFAULT_EXTERNAL_NODE_CANDIDATES) {
  return Object.fromEntries(
    Object.keys(definitions).map((candidateProtocol) => [
      candidateProtocol,
      candidateProtocol === protocol,
    ])
  );
}

function waitForWindowLoad(window) {
  if (!window || window.isDestroyed?.()) {
    return Promise.resolve(false);
  }

  const webContents = window.webContents;
  if (!webContents) {
    return Promise.resolve(false);
  }

  if (typeof webContents.isLoading === 'function' && !webContents.isLoading()) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    const cleanup = () => {
      webContents.removeListener?.('did-finish-load', onReady);
      webContents.removeListener?.('did-fail-load', onFailed);
      window.removeListener?.('closed', onClosed);
    };
    const onReady = () => {
      cleanup();
      resolve(!window.isDestroyed?.());
    };
    const onFailed = () => {
      cleanup();
      resolve(false);
    };
    const onClosed = () => {
      cleanup();
      resolve(false);
    };

    webContents.once?.('did-finish-load', onReady);
    webContents.once?.('did-fail-load', onFailed);
    window.once?.('closed', onClosed);
  });
}

async function presentExternalCandidatesInWindow(profile, candidates, options = {}) {
  const window = options.window;
  if (!window || window.isDestroyed?.() || !window.webContents) {
    return null;
  }

  const isLoaded = await waitForWindowLoad(window);
  if (!isLoaded || window.isDestroyed?.()) {
    return managedChoicesFor(candidates);
  }

  const requestId = options.requestId || crypto.randomBytes(16).toString('hex');
  const ipc = options.ipcMain || ipcMain;
  const expectedSender = window.webContents;
  return new Promise((resolve) => {
    const finish = (choices) => {
      ipc.removeListener(IPC.PROFILE_EXTERNAL_CANDIDATES_DECISION, onDecision);
      window.removeListener?.('closed', onClosed);
      resolve(choices || managedChoicesFor(candidates));
    };
    const onDecision = (_event, payload = {}) => {
      if (payload.requestId !== requestId) return;
      if (_event?.sender !== expectedSender) return;
      finish(payload.choices);
    };
    const onClosed = () => {
      finish(managedChoicesFor(candidates));
    };

    ipc.on(IPC.PROFILE_EXTERNAL_CANDIDATES_DECISION, onDecision);
    window.once?.('closed', onClosed);
    window.webContents.send(IPC.PROFILE_EXTERNAL_CANDIDATES, {
      requestId,
      profile: {
        id: profile.id,
        displayName: profile.displayName || profile.id,
      },
      candidates: candidates.map(serializeCandidate),
    });
  });
}

async function promptForDefaultExternalCandidates(profile, options = {}) {
  if (!profile) return [];
  const logger = options.logger || console;
  if (isLegacyProfile(profile)) {
    options = {
      ...options,
      updateNodeConfig: options.updateNodeConfig
        || ((protocol, updates) => saveLegacyDecision(profile, protocol, updates, logger)),
    };
  } else if (profile.source !== 'catalog') {
    return [];
  }

  const dialog = options.dialog || require('./windows/native-dialogs');
  const candidates = await detectDefaultExternalCandidates(profile, options);
  if (!candidates.length) return [];

  const rendererChoices = options.presentCandidates
    ? await options.presentCandidates(profile, candidates, options)
    : await presentExternalCandidatesInWindow(profile, candidates, options);
  if (rendererChoices) {
    return applyExternalCandidateDecisions(candidates, rendererChoices, options);
  }

  const decisions = [];
  for (const candidate of candidates) {
    const profileName = profile.displayName || profile.id;
    const endpointText = candidate.endpoints.join(' and ');
    const result = await dialog.showMessageBox({
      type: 'question',
      buttons: ['Use External Node', 'Keep Managed Node'],
      defaultId: 1,
      cancelId: 1,
      title: `Use existing ${candidate.label} node?`,
      message: `Freedom found an existing ${candidate.label} node at ${endpointText}.`,
      detail:
        `Use it for the "${profileName}" profile, or keep this profile independent ` +
        // A legacy profile has no catalog entry to keep ports in: its node
        // takes the next free port beside the existing one on every start.
        (isLegacyProfile(profile)
          ? 'with a Freedom-managed node on the next free port beside it.'
          : 'with a Freedom-managed node on profile-specific ports.') +
        (candidate.trustNote ? `\n\n${candidate.trustNote}` : ''),
    });

    const choice = result.response === 0 ? 'external' : 'managed';
    decisions.push(...await applyExternalCandidateDecisions(
      [candidate],
      { [candidate.protocol]: choice },
      { ...options, logger }
    ));
  }

  return decisions;
}

function promptForDefaultExternalCandidateProtocol(profile, protocol, options = {}) {
  const definitions = options.candidates || DEFAULT_EXTERNAL_NODE_CANDIDATES;
  if (!definitions[protocol]) return Promise.resolve([]);
  return promptForDefaultExternalCandidates(profile, {
    ...options,
    enabledProtocols: singleEnabledProtocol(protocol, definitions),
  });
}

module.exports = {
  DEFAULT_EXTERNAL_NODE_CANDIDATES,
  EXTERNAL_CANDIDATE_PROMPT_KEY,
  applyExternalCandidateDecisions,
  buildPromptMarker,
  detectDefaultExternalCandidates,
  getLegacyExternalCandidateChoice,
  probeEndpoint,
  presentExternalCandidatesInWindow,
  promptForDefaultExternalCandidateProtocol,
  promptForDefaultExternalCandidates,
  shouldPromptForProtocol,
};
