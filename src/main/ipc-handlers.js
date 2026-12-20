const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const log = require('./logger');

const execFileAsync = promisify(execFile);
const {
  ipcMain,
  app,
  clipboard,
  nativeImage,
  webContents,
  ClipboardItem,
  session,
} = require('electron');
const nativeDialogs = require('./windows/native-dialogs');
const { URL } = require('url');
const path = require('path');
const { activeBzzBases } = require('./state');
const { fetchBuffer, fetchToFile } = require('./http-fetch');

// Save Image and Copy Image fetch the image again, through the window's own
// session as the page's request went: its proxy and gates apply, streamed to
// disk for a save and capped for the clipboard. http-fetch.js's Node stack
// goes out outside any session: from a Tor window, from the user's own IP
// address (#473); for an `.onion` image elsewhere, past the `.onion` routing
// and gate, handing the name to the system resolver (#1248). The sender is
// the window's chrome, so a private or Tor window's session is found by its
// partition. A private window without one is refused.
const CLIPBOARD_IMAGE_MAX_BYTES = 50 * 1024 * 1024;

function fetchSessionFor(sender) {
  const partition = getPartitionForWebContents(sender);
  if (partition) return session.fromPartition(partition);
  if (isPrivateWebContents(sender) || isTorWebContents(sender)) {
    throw new Error("The window's session wasn't found");
  }
  if (!session?.defaultSession) throw new Error("The window's session wasn't found");
  return session.defaultSession;
}
const { success, failure, validateWebContentsId } = require('./ipc-contract');
const IPC = require('../shared/ipc-channels');
const { normalizeSocksEndpoint } = require('../shared/socks-endpoint');
const { normalizeHttpEndpoint } = require('../shared/http-endpoint');
const { isOnionGatewayUrl } = require('./ipfs/gateway-transport');
const {
  startProbe: startSwarmProbe,
  cancelProbe: cancelSwarmProbe,
} = require('./swarm/swarm-probe');
const { getActiveProfile, validateProfileDeletionForActiveApp } = require('./profile-resolver');
// The catalog's operations, through freedom-cored's subcommands (freedom-core
// design 0013, PRF-4; profile-manager.js).
const profileManager = require('./profile-manager');
const { openOrFocusProfile } = require('./profile-launcher');
const {
  isPrivateWebContents,
  isTorWebContents,
  getPartitionForWebContents,
} = require('./private/private-windows');
const { readProfileFocusAck, requestProfileQuitAsync } = require('./profile-focus-handoff');
const { isProfileLocked } = require('./profile-lock');
const { withCoreGate } = require('./core/core-gate');
const { withIpfsGate } = require('./ipfs/ipfsd-gate');
const { withRadicleGate } = require('./radicle/radicled-gate');
const { relaunchArgs } = require('./launch-urls');
const {
  toggleToolbarsHidden,
  revealEdgeBar,
  foldEdgeBarFromChrome,
  dragEdgeBar,
} = require('./browser-fullscreen');
const { awaitScrollEnd, getSwipeNavigationState } = require('./swipe-navigation');

// Bzz content probes, keyed by probe id. Each entry exposes a promise that
// resolves to the probe outcome. Entries survive until BZZ_AWAIT_PROBE
// consumes them (or a safety TTL elapses so abandoned entries don't leak).
//
// We *must not* drop entries the moment the probe settles: the renderer
// receives the id from BZZ_START_PROBE over IPC, then calls BZZ_AWAIT_PROBE
// in a second round-trip. Probes that resolve quickly (Bee already has the
// content, returns 200 on the first HEAD) would otherwise be deleted before
// the second call arrives, producing a spurious UNKNOWN_PROBE failure and
// dumping the user on the error page.
const bzzProbePromises = new Map();
const BZZ_PROBE_ABANDON_TTL_MS = 5 * 60 * 1000;

// Path to webview preload script (for internal pages)
const webviewPreloadPath = path.join(__dirname, 'webview-preload.js');

// Canonical internal-pages list and the ethereum provider source. Tab
// webviews get both on their command line (webview-boot.js); the sync IPC
// below is what the chrome window's preload uses, and the webview preload's
// fallback.
const { internalPages, buildEthereumInjectSource } = require('./webview-boot');
const { internalPageFileForUrl, isChromeIndexUrl } = require('./ipc-sender-policy');

const isAllowedBaseUrl = (value) => {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const host = parsed.hostname;
    return host === '127.0.0.1' || host === 'localhost';
  } catch {
    return false;
  }
};

const formatWindowTitle = (title) => {
  return title?.trim() ? `${title.trim()} - Freedom` : 'Freedom';
};

function getIpcSenderUrl(event) {
  return event?.senderFrame?.url || event?.sender?.getURL?.() || '';
}

// The chrome window, settings.html or profiles.html. Same exact path match
// as ipc-sender-policy (resolved file path against this checkout's / this
// app.asar's renderer directory), never a suffix test: a look-alike file
// saved as `…/src/renderer/pages/settings.html` elsewhere on disk and opened
// as file:// is not the profile UI (#662). installIpcSenderPolicy's
// PROFILE_MANAGER tier already refuses such a sender before these handlers
// run; this keeps the handler-level check from being the weaker of the two.
function isTrustedProfileMutationSender(event) {
  const url = getIpcSenderUrl(event);
  if (isChromeIndexUrl(url)) return true;
  const file = internalPageFileForUrl(url);
  return file === internalPages.routable.settings || file === internalPages.routable.profiles;
}

function withTrustedProfileMutationSender(event, fn) {
  if (!isTrustedProfileMutationSender(event)) {
    return failure(
      'PROFILE_IPC_FORBIDDEN',
      'Profile changes are only available from trusted profile UI'
    );
  }
  return fn();
}

function serializeActiveProfile() {
  const profile = getActiveProfile();
  if (!profile) return null;

  const serialized = {
    id: profile.id,
    displayName: profile.displayName,
    source: profile.source,
    isDev: profile.isDev === true,
  };

  const metadata = profile.metadata || null;
  if (Number.isInteger(metadata?.slot)) {
    serialized.slot = metadata.slot;
  }
  if (metadata?.nodes && typeof metadata.nodes === 'object') {
    serialized.nodes = {
      bee: metadata.nodes.bee ? { ...metadata.nodes.bee } : null,
      ipfs: metadata.nodes.ipfs ? { ...metadata.nodes.ipfs } : null,
      myotis: metadata.nodes.myotis ? { ...metadata.nodes.myotis } : null,
      radicle: metadata.nodes.radicle ? { ...metadata.nodes.radicle } : null,
      tor: metadata.nodes.tor ? { ...metadata.nodes.tor } : null,
    };
  }

  return serialized;
}

function broadcastProfileUpdated(profile = serializeActiveProfile()) {
  if (!webContents?.getAllWebContents) return;

  for (const contents of webContents.getAllWebContents()) {
    try {
      contents.send(IPC.PROFILE_UPDATED, profile);
    } catch {
      // The target may have been destroyed between enumeration and send.
    }
  }
}

function serializeProfileSummary(profile) {
  if (!profile) return null;
  const serialized = {
    id: profile.id,
    displayName: profile.displayName,
    slot: profile.slot,
    createdAt: profile.createdAt,
    lastOpenedAt: profile.lastOpenedAt,
    nodes: profile.nodes,
    isActive: profile.isActive === true,
  };
  if (profile.isUnregistered === true) {
    serialized.isUnregistered = true;
  }
  return serialized;
}

function serializeProfileMutationResult(result) {
  if (!result) return null;
  return serializeProfileSummary({
    id: result.metadata?.id || result.record?.id,
    displayName: result.metadata?.displayName || result.record?.displayName,
    slot: result.metadata?.slot ?? result.record?.slot,
    createdAt: result.metadata?.createdAt || result.record?.createdAt || null,
    lastOpenedAt: result.metadata?.lastOpenedAt || result.record?.lastOpenedAt || null,
    nodes: result.metadata?.nodes || result.record?.nodes || null,
    isActive: result.record?.id === getActiveProfile()?.id,
  });
}

const PROFILE_NODE_MODES = {
  bee: new Set(['managed', 'external', 'disabled']),
  ipfs: new Set(['managed', 'external', 'disabled']),
  myotis: new Set(['managed', 'disabled']),
  radicle: new Set(['managed', 'disabled']),
  tor: new Set(['managed', 'external', 'disabled']),
};
// `verify` is "Verify content from this node" (freedom-core design 0009,
// Modes), a boolean kept beside the external node's endpoint.
const PROFILE_NODE_FIELDS = {
  bee: ['mode', 'externalApi', 'verify'],
  ipfs: ['mode', 'externalGateway', 'verify'],
  myotis: ['mode'],
  radicle: ['mode'],
  tor: ['mode', 'externalSocks'],
};
const EXTERNAL_FIELDS = {
  bee: ['externalApi'],
  ipfs: ['externalGateway'],
  tor: ['externalSocks'],
};
const PROFILE_NODE_ENDPOINT_NORMALIZERS = {
  externalApi: normalizeProfileNodeEndpoint,
  externalGateway: normalizeProfileNodeEndpoint,
  externalSocks: normalizeSocksEndpoint,
};

// The node managers normalize the stored endpoint with this same function
// (see src/shared/http-endpoint.js), so a value accepted here is dialled
// verbatim later — including the userinfo rejection undici's fetch requires.
function normalizeProfileNodeEndpoint(rawValue) {
  return normalizeHttpEndpoint(rawValue);
}

function validateProfileNodeConfigUpdate(protocol, patch = {}) {
  if (!Object.prototype.hasOwnProperty.call(PROFILE_NODE_FIELDS, protocol)) {
    return {
      ok: false,
      response: failure('INVALID_PROFILE_PROTOCOL', 'Unsupported profile node protocol', {
        protocol,
      }),
    };
  }

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {
      ok: false,
      response: failure('INVALID_PROFILE_NODE_CONFIG', 'Profile node config must be an object'),
    };
  }

  const allowedFields = PROFILE_NODE_FIELDS[protocol];
  const sanitized = {};

  for (const field of allowedFields) {
    if (!Object.prototype.hasOwnProperty.call(patch, field)) continue;

    if (field === 'mode') {
      if (!PROFILE_NODE_MODES[protocol].has(patch.mode)) {
        return {
          ok: false,
          response: failure('INVALID_PROFILE_NODE_MODE', 'Unsupported profile node mode', {
            mode: patch.mode,
          }),
        };
      }
      sanitized.mode = patch.mode;
      continue;
    }

    if (field === 'verify') {
      if (typeof patch.verify !== 'boolean') {
        return {
          ok: false,
          response: failure('INVALID_PROFILE_NODE_CONFIG', 'Node verification must be on or off', {
            field,
          }),
        };
      }
      sanitized.verify = patch.verify;
      continue;
    }

    const normalizeEndpoint = PROFILE_NODE_ENDPOINT_NORMALIZERS[field] || (() => null);
    const normalized = normalizeEndpoint(patch[field]);
    if (patch[field] && !normalized) {
      return {
        ok: false,
        response: failure('INVALID_PROFILE_NODE_ENDPOINT', 'Invalid profile node endpoint', {
          field,
        }),
      };
    }
    // The main process probes the Swarm API with Node's own HTTP stack, which
    // ignores the session's Tor routing, so an onion host would go to the
    // system resolver: a lookup that leaks the name and cannot succeed (#360).
    // An IPFS gateway is dialled over the session and may be an onion host.
    if (field === 'externalApi' && isOnionGatewayUrl(normalized)) {
      return {
        ok: false,
        response: failure(
          'UNSUPPORTED_PROFILE_NODE_ENDPOINT',
          "Freedom can't reach a Swarm node at a .onion address yet",
          { field }
        ),
      };
    }
    sanitized[field] = normalized;
  }

  if (!Object.keys(sanitized).length) {
    return {
      ok: false,
      response: failure('EMPTY_PROFILE_NODE_CONFIG', 'No supported profile node config fields'),
    };
  }

  if (sanitized.mode === 'external') {
    const missing = (EXTERNAL_FIELDS[protocol] || []).filter((field) => !sanitized[field]);
    if (missing.length) {
      return {
        ok: false,
        response: failure(
          'MISSING_PROFILE_NODE_ENDPOINT',
          'External node mode requires endpoints',
          {
            fields: missing,
          }
        ),
      };
    }
  }

  return { ok: true, sanitized };
}

async function updateProfileNodeConfigFromIpc(protocol, patch) {
  const activeProfile = getActiveProfile();
  if (!activeProfile || activeProfile.source !== 'catalog') {
    return failure('PROFILE_NOT_EDITABLE', 'The active profile cannot be edited');
  }

  const validation = validateProfileNodeConfigUpdate(protocol, patch);
  if (!validation.ok) return validation.response;

  let profile;
  try {
    const result = await profileManager.updateNodeConfig(protocol, validation.sanitized);
    if (!result) {
      return failure('PROFILE_UPDATE_FAILED', 'Profile node config was not updated');
    }
    profile = serializeActiveProfile();
  } catch (err) {
    log.error('[profile] Failed to update node config:', err);
    return failure('PROFILE_UPDATE_FAILED', err.message || 'Profile node config update failed');
  }

  // The catalog write above has landed. A failure from here on (applying the
  // new mode to a running node) must not read as "not saved": the caller
  // gets `details.saved: true` and the stored profile, so Settings reports
  // the config as saved and only the apply step as failed.
  try {
    broadcastProfileUpdated(profile);
    if (protocol === 'myotis') {
      const myotisManager = require('./myotis/myotis-manager');
      if (validation.sanitized.mode === 'disabled') {
        await myotisManager.stopAllMyotis();
      } else {
        for (const chainId of myotisManager.NETWORKS.keys()) {
          myotisManager.refreshMyotisStatus(chainId);
        }
      }
    }
    if (protocol === 'radicle') {
      const radicleManager = require('./radicle-manager');
      const status = await radicleManager.syncProfileMode();
      // A disable whose stop wasn't proved (R-8): the mode is saved, but the
      // node may still be running, so it was not applied.
      if (validation.sanitized.mode === 'disabled' && status?.status === 'error') {
        throw new Error(status.error || 'The Radicle node did not stop');
      }
    }
    if (protocol === 'ipfs') {
      // Publish the newly configured mode to the service registry. Nothing is
      // restarted (the Settings hint tells the user to restart the node), but a
      // profile switched to external mode has to become controllable from the
      // nodes menu right away — otherwise, on a host where the bundled
      // freedom-ipfsd cannot start, the toggle stays disabled until the app is
      // relaunched.
      const ipfsManager = require('./ipfs-manager');
      await ipfsManager.syncProfileMode();
    }
    if (protocol === 'tor') {
      // Same reason: the Nodes menu reads a stopped Tor's mode and notice from
      // the registry, which otherwise only changes on the next start click.
      const torManager = require('./tor-manager');
      torManager.syncProfileMode();
    }
  } catch (err) {
    log.error('[profile] Node config saved, but applying it failed:', err);
    return failure(
      'PROFILE_NODE_APPLY_FAILED',
      err.message || 'Profile node config was saved but could not be applied',
      { saved: true },
      { profile }
    );
  }
  return success({ profile });
}

async function listProfilesFromIpc() {
  let profiles;
  try {
    profiles = await profileManager.listProfiles();
  } catch (err) {
    log.error('[profile] Failed to list profiles:', err);
    return failure('PROFILE_LIST_FAILED', err.message || 'Profiles could not be listed');
  }
  if (!profiles) {
    return failure(
      'PROFILE_CATALOG_UNAVAILABLE',
      'Profiles are not available for this launch mode'
    );
  }
  return success({ profiles: profiles.map(serializeProfileSummary) });
}

async function createProfileFromIpc(payload = {}) {
  try {
    const result = await profileManager.createProfile({
      displayName: payload.displayName,
      id: payload.id,
    });
    if (!result) {
      return failure(
        'PROFILE_CATALOG_UNAVAILABLE',
        'Profiles are not available for this launch mode'
      );
    }
    // No direct broadcast/menu rebuild here: writing the registry trips the
    // profile-registry watcher in *every* process (including this one), and its
    // onChange both rebuilds the native Profiles menu and re-broadcasts. Firing
    // here too would just duplicate that work in the originating process.
    return success({ profile: serializeProfileMutationResult(result) });
  } catch (err) {
    return failure('PROFILE_CREATE_FAILED', err.message || 'Profile could not be created');
  }
}

async function importProfileFromIpc(payload = {}) {
  try {
    const result = await profileManager.importProfile(payload.id);
    if (!result) {
      return failure(
        'PROFILE_CATALOG_UNAVAILABLE',
        'Profiles are not available for this launch mode'
      );
    }
    return success({ profile: serializeProfileMutationResult(result) });
  } catch (err) {
    return failure('PROFILE_IMPORT_FAILED', err.message || 'Profile could not be imported');
  }
}

async function renameProfileFromIpc(payload = {}) {
  try {
    const result = await profileManager.renameProfile(payload.id, payload.displayName);
    if (!result) {
      return failure(
        'PROFILE_CATALOG_UNAVAILABLE',
        'Profiles are not available for this launch mode'
      );
    }
    const activeProfile = serializeActiveProfile();
    // Unlike create/delete (which let the registry watcher rebuild the menu and
    // re-broadcast), rename keeps a direct broadcast on purpose: renaming the
    // active profile changes its display name in this window's UI, and we want
    // that reflected immediately rather than on the next watcher tick. It's also
    // the only sync path under TEST_MODE, where the watcher is disabled — the
    // E2E rename assertion relies on it. In production this overlaps the
    // watcher's broadcast; the duplicate is harmless.
    broadcastProfileUpdated(activeProfile);
    return success({
      profile: serializeProfileMutationResult(result),
      activeProfile,
    });
  } catch (err) {
    return failure('PROFILE_RENAME_FAILED', err.message || 'Profile could not be renamed');
  }
}

async function openProfileFromIpc(payload = {}) {
  const activeProfile = getActiveProfile();
  const profileId = payload.id;
  if (!profileId || typeof profileId !== 'string') {
    return failure('INVALID_PROFILE_ID', 'Missing profile id');
  }
  if (!activeProfile || activeProfile.source !== 'catalog') {
    return failure(
      'PROFILE_CATALOG_UNAVAILABLE',
      'Profiles are not available for this launch mode'
    );
  }
  if (profileId === activeProfile.id) {
    return failure('PROFILE_ALREADY_OPEN', 'This profile is already open');
  }

  let profiles;
  try {
    profiles = await profileManager.listProfiles();
  } catch (err) {
    return failure('PROFILE_OPEN_FAILED', err.message || 'Profile could not be opened');
  }
  const target = profiles?.find((profile) => profile.id === profileId);
  if (!target) {
    return failure('PROFILE_NOT_FOUND', 'Profile not found', { id: profileId });
  }

  try {
    // Focuses an already-running profile (fast) or cold-starts it. Shared with
    // the native Profiles menu so both paths behave identically. `openSettings`
    // (from the profile manager's edit button) lands the opened window on its
    // Profile settings page.
    const opened = await openOrFocusProfile(activeProfile, profileId, {
      openSettings: payload.openSettings === true,
    });
    // The profile is running but didn't acknowledge the focus request — report
    // it so the UI can show an error instead of falsely claiming success.
    if (opened.error) {
      return failure('PROFILE_FOCUS_FAILED', opened.error);
    }
    return success({
      profile: serializeProfileSummary(target),
      ...(opened.focused ? { focused: true } : { launch: opened.launch }),
    });
  } catch (err) {
    log.error('[profile] Failed to open profile:', err);
    return failure('PROFILE_OPEN_FAILED', err.message || 'Profile could not be opened');
  }
}

// Liveness probe: signal 0 tests for the process without delivering a signal.
// ESRCH → the process is gone; EPERM → it's alive but owned by another user.
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// Ask a running profile to close and wait until its data is safe to remove, so
// a delete can proceed. Returns true once the profile is closed (or was never
// open).
//
// A released lock alone is NOT a safe signal: the profile lock can read as free
// while the holder is still winding down — its heartbeat lapses during a slow
// shutdown and `isProfileLocked` honours the stale timeout, so we could delete
// node/vault data the process is still touching. When the target acks our quit
// request it includes its pid; we wait for that process to actually exit, which
// (per the will-quit ordering in index.js) only happens after it has finished
// closing databases and stopping its nodes. We fall back to the lock signal
// when no usable ack is available (older build, crash before ack).
async function ensureProfileClosedForDelete(profileId, options = {}) {
  const timeoutMs = options.timeoutMs ?? 15000;
  const intervalMs = options.intervalMs ?? 200;
  const processAlive = options.isProcessAlive || isProcessAlive;
  const readAck = options.readProfileFocusAck || readProfileFocusAck;

  // "Open": its lock fresh, or stale with its profile gate held
  // (profile-manager.js).
  const target = await profileManager.getProfileFocusTarget(profileId);
  if (!target || !target.isLocked) {
    return true;
  }
  // A profile that has quit lets its profile gate go a moment after its
  // lock and its process: the delete takes that gate, so it waits for it.
  const gateFree = () =>
    profileManager.waitForProfileGateFree(target, { deadline, intervalMs });

  const quit = requestProfileQuitAsync(target);

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));

    // Prefer the definitive signal: the acking process has actually exited.
    let ack;
    try {
      ack = readAck(target, quit?.nonce);
    } catch {
      ack = null;
    }
    const holderPid =
      ack && ack.nonce === quit?.nonce && Number.isInteger(ack.pid) ? ack.pid : null;
    if (holderPid != null) {
      if (!processAlive(holderPid)) return gateFree();
      continue;
    }

    // No usable ack (older build, crash before ack, unreadable) — fall back to
    // the lock-release signal. Use an effectively-infinite stale window so a
    // still-held lock can't read as "released" merely because its heartbeat
    // lapsed mid-shutdown. This matters for dev profiles, whose stale timeout
    // (5s) is shorter than this wait (15s): without it, a slow dev shutdown
    // could look closed while the process is still touching profile data. An
    // already-dead, genuinely-stale lock from a crash is handled earlier by the
    // target.isLocked gate (and resolves on a retry), so here we only accept a
    // real release — the lock dir actually going away.
    let stillLocked;
    try {
      stillLocked = isProfileLocked(target, { staleMs: Number.MAX_SAFE_INTEGER });
    } catch {
      stillLocked = false;
    }
    if (!stillLocked) {
      return gateFree();
    }
  }
  return false;
}

async function deleteProfileFromIpc(payload = {}, options = {}) {
  try {
    // Test seam (E2E): simulate a delete outcome (e.g. PROFILE_CLOSE_FAILED for
    // a profile open in another window) without a second process, so the
    // manager's failure handling — card restore + error toast — can be
    // exercised end-to-end. Inert in production (global undefined).
    const deleteSim = globalThis.__FREEDOM_TEST_DELETE_SIM__;
    if (typeof deleteSim === 'function') {
      const simulated = deleteSim(payload.id);
      if (simulated) return simulated;
    }

    const activeProfile = getActiveProfile();
    if (payload.id && activeProfile && payload.id === activeProfile.id) {
      return failure('PROFILE_ACTIVE', 'The active profile cannot be deleted');
    }

    // Validate the request (existence, confirmation, path safety) BEFORE closing
    // anything. ensureProfileClosedForDelete asks a running profile to quit; if
    // we ran it first, a stale or mismatched confirmation would quit a live
    // window and only then fail the delete. deleteProfile re-validates under the
    // catalog write lock — this pre-flight just gates the quit request.
    // (Returns null in non-catalog launch modes, where the delete below also
    // no-ops into PROFILE_CATALOG_UNAVAILABLE.)
    validateProfileDeletionForActiveApp(payload.id, payload.confirmDisplayName);

    // If the profile is open in another window, close it first so its data is
    // not in use when we remove it.
    const closed = await ensureProfileClosedForDelete(payload.id, options);
    if (!closed) {
      return failure(
        'PROFILE_CLOSE_FAILED',
        'This profile is open and could not be closed automatically. Close its window and try again.'
      );
    }

    // It is removed under every gate it has, the core's first: its core
    // still running on its identity directory fails the delete (freedom-core
    // design 0001, "Lifetime lock"; core/core-gate.js), and so does a writer
    // holding its IPFS data directory's gate (design 0007; ipfs/ipfsd-gate.js)
    // or its Radicle home's (design 0008; radicle/radicled-gate.js).
    const result = await profileManager.deleteProfile(payload.id, payload.confirmDisplayName, {
      withCoreGate,
      withIpfsGate,
      withRadicleGate,
    });
    if (!result) {
      return failure(
        'PROFILE_CATALOG_UNAVAILABLE',
        'Profiles are not available for this launch mode'
      );
    }
    // The registry write trips the profile-registry watcher (in this and every
    // other process), which rebuilds the native menu and re-broadcasts — no
    // need to duplicate that here. See createProfileFromIpc.
    return success({
      profile: serializeProfileSummary({
        id: result.record.id,
        displayName: result.record.displayName,
        slot: result.record.slot,
        createdAt: result.record.createdAt || null,
        lastOpenedAt: result.record.lastOpenedAt || null,
        nodes: result.record.nodes || null,
        isActive: false,
      }),
    });
  } catch (err) {
    return failure('PROFILE_DELETE_FAILED', err.message || 'Profile could not be deleted');
  }
}

// Electron 44.0 rearchitected the main-process `clipboard` module around the
// W3C Clipboard API: `writeText`/`readText` return promises, and
// `writeImage`/`readImage` were removed in favour of
// `clipboard.write([new ClipboardItem({ '<mime>': <Blob> })])`.
//
// Awaiting the text calls is correct on both majors - on Electron 43 they
// return plain values and `await` passes them straight through - so those
// call sites need no branching. The image write does: Electron 43's
// `clipboard.write(data)` takes a `{ text, html, image, ... }` object and
// silently ignores an array (verified on 43.6.0: `write([{ 'image/png': img }])`
// resolves, then `readImage()` comes back empty), while 44 rejects anything
// that is not an array of `ClipboardItem` instances. So pick the shape by
// what the running Electron actually exposes rather than writing one form and
// hoping - a wrong guess here fails silently on 43 and loudly on 44.
async function writeImageToClipboard(image) {
  if (typeof clipboard.writeImage === 'function') {
    // Electron <= 43.
    await clipboard.writeImage(image);
    return;
  }

  if (typeof ClipboardItem !== 'function') {
    throw new Error('clipboard exposes neither writeImage nor ClipboardItem');
  }

  // Electron >= 44. `ClipboardItem` payloads must be a string or a Blob -
  // a `nativeImage` is rejected - so hand it the PNG encoding of the image
  // we already validated with `isEmpty()`.
  const png = image.toPNG();
  await clipboard.write([
    new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) }),
  ]);
}

function registerBaseIpcHandlers(callbacks = {}) {
  ipcMain.handle(IPC.BZZ_SET_BASE, (_event, payload = {}) => {
    const { webContentsId, baseUrl } = payload;
    if (!validateWebContentsId(webContentsId)) {
      return failure('INVALID_WEB_CONTENTS_ID', 'Invalid webContentsId', { webContentsId });
    }
    if (!baseUrl) {
      return failure('INVALID_BASE_URL', 'Missing baseUrl');
    }
    if (!isAllowedBaseUrl(baseUrl)) {
      log.warn('[ipc] Rejecting non-local bzz base URL');
      return failure('INVALID_BASE_URL', 'Base URL must be localhost or 127.0.0.1', { baseUrl });
    }
    try {
      const normalized = new URL(baseUrl);
      activeBzzBases.set(webContentsId, normalized);
      return success();
    } catch (err) {
      log.error('Invalid base URL received from renderer', err);
      return failure('INVALID_BASE_URL', 'Invalid baseUrl', { baseUrl });
    }
  });

  ipcMain.handle(IPC.BZZ_CLEAR_BASE, (_event, payload = {}) => {
    const { webContentsId } = payload;
    if (!validateWebContentsId(webContentsId)) {
      return failure('INVALID_WEB_CONTENTS_ID', 'Invalid webContentsId', { webContentsId });
    }
    activeBzzBases.delete(webContentsId);
    return success();
  });

  // Each probe is split across start/await/cancel so the renderer can
  // obtain the id before the probe settles (enabling mid-flight cancel
  // from the stop button / next navigation).
  ipcMain.handle(IPC.BZZ_START_PROBE, (event, payload = {}) => {
    const { hash, path } = payload;
    // TOR WINDOW GUARD (#473): the probe asks the user's own Swarm node,
    // outside Tor, and a Tor window doesn't open Swarm content.
    if (isTorWebContents(event?.sender)) {
      return failure('TOR_WINDOW', "Swarm content doesn't open in Tor windows");
    }
    if (typeof hash !== 'string' || !hash) {
      return failure('INVALID_HASH', 'Missing hash');
    }
    const { id, promise } = startSwarmProbe(hash, { path });
    // Keep the entry until await-probe consumes it. A safety TTL drops
    // abandoned entries (e.g. the tab was closed before awaiting) without
    // racing the start→await IPC round-trip for fast-resolving probes.
    const timer = setTimeout(() => {
      bzzProbePromises.delete(id);
    }, BZZ_PROBE_ABANDON_TTL_MS);
    // Avoid keeping the Electron event loop alive solely for this cleanup.
    if (typeof timer.unref === 'function') timer.unref();
    bzzProbePromises.set(id, { promise, timer });
    return success({ id });
  });

  ipcMain.handle(IPC.BZZ_AWAIT_PROBE, async (_event, payload = {}) => {
    const { id } = payload;
    if (typeof id !== 'string' || !id) {
      return failure('INVALID_ID', 'Missing probe id');
    }
    const entry = bzzProbePromises.get(id);
    if (!entry) {
      return failure('UNKNOWN_PROBE', 'Unknown probe id', { id });
    }
    const outcome = await entry.promise;
    clearTimeout(entry.timer);
    bzzProbePromises.delete(id);
    return success({ outcome });
  });

  ipcMain.handle(IPC.BZZ_CANCEL_PROBE, (_event, payload = {}) => {
    const { id } = payload;
    if (typeof id !== 'string' || !id) {
      return failure('INVALID_ID', 'Missing probe id');
    }
    const cancelled = cancelSwarmProbe(id);
    return success({ cancelled });
  });

  ipcMain.on(IPC.WINDOW_SET_TITLE, (event, title) => {
    const win = event.sender.getOwnerBrowserWindow();
    if (!win) return;
    const formatted = formatWindowTitle(title);
    // PRIVATE MODE GUARD (window title): a private page's <title> — and, for
    // view-source/error tabs, its full URL, which the renderer sends as the
    // title — must not reach the persistent on-disk log, nor seed the
    // process-wide `currentWindowTitle` that every later normal window
    // inherits at ready-to-show. The private window's own native title still
    // updates (matching Chrome/Firefox), it just stays out of shared state.
    const isPrivate = isPrivateWebContents(event.sender);
    if (isPrivate) {
      log.info('[main] Setting window title for a private window (title redacted)');
    } else {
      log.info(`[main] Setting window title to: "${formatted}" (requested: "${title}")`);
    }
    win.setTitle(formatted);
    if (!isPrivate && callbacks.onSetTitle) {
      callbacks.onSetTitle(formatted);
    }
  });

  ipcMain.on(IPC.WINDOW_CLOSE, (event) => {
    const win = event.sender.getOwnerBrowserWindow();
    if (win) {
      win.close();
    }
  });

  ipcMain.on(IPC.WINDOW_MINIMIZE, (event) => {
    const win = event.sender.getOwnerBrowserWindow();
    if (win) {
      win.minimize();
    }
  });

  ipcMain.on(IPC.WINDOW_MAXIMIZE, (event) => {
    const win = event.sender.getOwnerBrowserWindow();
    if (win) {
      if (win.isMaximized()) {
        win.unmaximize();
      } else {
        win.maximize();
      }
    }
  });

  ipcMain.handle(IPC.WINDOW_GET_PLATFORM, () => {
    return process.platform;
  });

  // The tab `webContentsId` names, when it is a live tab of the asking window.
  const swipeTabOf = (event, webContentsId) => {
    if (!validateWebContentsId(webContentsId)) return null;
    let contents;
    try {
      contents = webContents.fromId(webContentsId);
    } catch {
      return null;
    }
    if (!contents || contents.isDestroyed?.()) return null;
    if (!Number.isInteger(event?.sender?.id) || contents.hostWebContents?.id !== event.sender.id) {
      return null;
    }
    return contents;
  };

  // Asked at the start of each two-finger swipe past a page's edge (#980),
  // so a change to "Swipe between pages" applies without a restart.
  // Not in a tab Agent automation is scrolling (#1531); only a tab of the
  // asking window is looked up, as for the scroll's end below.
  ipcMain.handle(IPC.WINDOW_GET_SWIPE_NAVIGATION, (event, webContentsId) =>
    getSwipeNavigationState({ tab: swipeTabOf(event, webContentsId) })
  );

  // After a two-finger swipe navigates, the chrome waits for that tab's scroll
  // to be over before it takes another swipe from it. Only for a tab of the
  // asking window: a page could otherwise keep listeners on other tabs.
  ipcMain.handle(IPC.WINDOW_AWAIT_SWIPE_SCROLL_END, (event, webContentsId) => {
    const contents = swipeTabOf(event, webContentsId);
    return contents ? awaitScrollEnd(contents) : null;
  });

  // Which window-manager buttons the desktop expects (GNOME defaults to
  // close-only). Returns null off-GNOME/non-Linux so the caller shows all three.
  ipcMain.handle(IPC.WINDOW_GET_BUTTON_LAYOUT, async () => {
    if (process.platform !== 'linux') return null;
    try {
      const { stdout } = await execFileAsync(
        'gsettings',
        ['get', 'org.gnome.desktop.wm.preferences', 'button-layout'],
        { timeout: 2000 }
      );
      const tokens = stdout
        .replace(/['"\n]/g, '')
        .replace(':', ',')
        .split(',');
      return {
        minimize: tokens.includes('minimize'),
        maximize: tokens.includes('maximize'),
        close: tokens.includes('close'),
      };
    } catch {
      return null;
    }
  });

  ipcMain.on(IPC.APP_RELAUNCH, () => {
    // Not a bare relaunch(): that reuses this launch's whole command line, so
    // the links it was started with (and --open-settings) would open again.
    app.relaunch({ args: relaunchArgs(process.argv) });
    app.quit();
  });

  ipcMain.on(IPC.WINDOW_TOGGLE_FULLSCREEN, (event) => {
    const win = event.sender.getOwnerBrowserWindow();
    if (win) {
      win.setFullScreen(!win.isFullScreen());
    }
  });

  ipcMain.on(IPC.WINDOW_TOGGLE_TOOLBARS_HIDDEN, (event) => {
    const win = event.sender.getOwnerBrowserWindow();
    if (win) toggleToolbarsHidden(win);
  });

  // `false` folds it (honoured on a Wayland session only, see
  // browser-fullscreen.js); anything else reveals it.
  ipcMain.on(IPC.WINDOW_REVEAL_EDGE_BAR, (event, reveal) => {
    const win = event.sender.getOwnerBrowserWindow();
    if (!win) return;
    if (reveal === false) foldEdgeBarFromChrome(win);
    else revealEdgeBar(win);
  });

  ipcMain.on(IPC.WINDOW_EDGE_BAR_DRAG, (event, phase) => {
    if (!['start', 'move', 'end'].includes(phase)) return;
    const win = event.sender.getOwnerBrowserWindow();
    if (win) dragEdgeBar(win, phase);
  });

  ipcMain.on(IPC.WINDOW_NEW, () => {
    if (callbacks.onNewWindow) {
      callbacks.onNewWindow();
    }
  });

  // PRIVATE MODE GUARD (windows): "Open Link in New Window" carries a URL out
  // of the window that asked for it. Asked from a private window, the link
  // must land in another PRIVATE window — routing it through createMainWindow
  // would load it on the persistent default session, where history records
  // it, cookies and site data stick, and wallet providers inject. Resolve the
  // sender through the private registry so the guard holds whatever the
  // renderer sends.
  ipcMain.on(IPC.WINDOW_NEW_WITH_URL, (event, url) => {
    // TOR WINDOW GUARD (#473): asked from a Tor window, the link opens in
    // another Tor window, never on a session outside Tor. Checked first: a
    // Tor window is a private window too.
    if (isTorWebContents(event?.sender)) {
      if (callbacks.onNewTorWindow) {
        callbacks.onNewTorWindow(url);
      } else {
        log.warn('[tor-window] no Tor-window factory — dropping window:new-with-url');
      }
      return;
    }
    if (isPrivateWebContents(event?.sender)) {
      if (callbacks.onNewPrivateWindow) {
        callbacks.onNewPrivateWindow(url);
      } else {
        // Never fall back to a normal window: dropping the request is the
        // safe failure here.
        log.warn('[private] no private-window factory — dropping window:new-with-url');
      }
      return;
    }
    if (callbacks.onNewWindow) {
      // Pass URL directly to createMainWindow to avoid home page flash
      callbacks.onNewWindow(url);
    }
  });

  ipcMain.on(IPC.WINDOW_NEW_PRIVATE, () => {
    if (callbacks.onNewPrivateWindow) {
      callbacks.onNewPrivateWindow();
    }
  });

  ipcMain.on(IPC.WINDOW_NEW_TOR, () => {
    if (callbacks.onNewTorWindow) {
      callbacks.onNewTorWindow();
    }
  });

  // Sync: a webview preload asks (before any page script runs) whether it
  // lives inside a private window, to gate wallet provider injection.
  // PRIVATE MODE GUARD (providers): consumer is src/main/webview-preload.js.
  ipcMain.on(IPC.PRIVATE_IS_PRIVATE, (event) => {
    event.returnValue = isPrivateWebContents(event.sender);
  });

  ipcMain.on(IPC.PRIVATE_IS_TOR, (event) => {
    event.returnValue = isTorWebContents(event.sender);
  });

  ipcMain.on(IPC.APP_SHOW_ABOUT, () => {
    app.showAboutPanel();
  });

  ipcMain.handle(IPC.PROFILE_GET_ACTIVE, () => serializeActiveProfile());
  ipcMain.handle(IPC.PROFILE_LIST, () => listProfilesFromIpc());
  ipcMain.handle(IPC.PROFILE_CREATE, (event, payload = {}) =>
    withTrustedProfileMutationSender(event, () => createProfileFromIpc(payload))
  );
  ipcMain.handle(IPC.PROFILE_IMPORT, (event, payload = {}) =>
    withTrustedProfileMutationSender(event, () => importProfileFromIpc(payload))
  );
  ipcMain.handle(IPC.PROFILE_RENAME, (event, payload = {}) =>
    withTrustedProfileMutationSender(event, () => renameProfileFromIpc(payload))
  );
  ipcMain.handle(IPC.PROFILE_OPEN, (event, payload = {}) =>
    withTrustedProfileMutationSender(event, () => openProfileFromIpc(payload))
  );
  ipcMain.handle(IPC.PROFILE_DELETE, (event, payload = {}) =>
    withTrustedProfileMutationSender(event, () => deleteProfileFromIpc(payload))
  );
  ipcMain.handle(IPC.PROFILE_UPDATE_NODE_CONFIG, (event, payload = {}) =>
    withTrustedProfileMutationSender(event, () =>
      updateProfileNodeConfigFromIpc(payload.protocol, payload.config)
    )
  );

  // A manager page (webview) requests the chrome's create-profile modal.
  // Resolve the webview's owning BrowserWindow and tell it to show the modal.
  // Gate on the same trust boundary as the profile-mutation IPC: only the
  // trusted profile UI may pop the create modal, so a hostile page loaded in a
  // webview can't drive the chrome into showing it.
  ipcMain.on(IPC.PROFILE_REQUEST_CREATE_MODAL, (event) => {
    if (!isTrustedProfileMutationSender(event)) return;
    const win = event.sender.getOwnerBrowserWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(IPC.PROFILE_SHOW_CREATE_MODAL);
    }
  });

  ipcMain.handle(IPC.GET_WEBVIEW_PRELOAD_PATH, () => {
    return webviewPreloadPath;
  });

  // Sync handler: preloads use sendSync to get internal pages at load time
  ipcMain.on(IPC.GET_INTERNAL_PAGES, (event) => {
    event.returnValue = internalPages;
  });

  ipcMain.on(IPC.GET_ETHEREUM_INJECT_SOURCE, (event) => {
    // One UUID per webview-preload load (i.e. per page session), stable
    // across eip6963:requestProvider re-announcements within that session.
    // Each new tab / reload is a fresh session and gets a fresh UUID.
    event.returnValue = buildEthereumInjectSource(crypto.randomUUID());
  });

  ipcMain.handle(IPC.OPEN_URL_IN_NEW_TAB, (event, url) => {
    // Send to the main renderer to open in new tab
    // event.sender is the webview's webContents, hostWebContents is the main renderer
    const hostWebContents = event.sender.hostWebContents;
    if (hostWebContents) {
      hostWebContents.send('tab:new-with-url', url);
    }
  });

  ipcMain.handle(IPC.SIDEBAR_OPEN_PUBLISH_SETUP, (event, target) => {
    event.sender.hostWebContents?.send(
      IPC.SIDEBAR_OPEN_PUBLISH_SETUP,
      target === 'storage' ? 'storage' : 'setup'
    );
  });

  ipcMain.handle(IPC.CONTEXT_MENU_SAVE_IMAGE, async (event, imageUrl) => {
    if (!imageUrl) {
      return { success: false, error: 'No image URL provided' };
    }

    try {
      // Get default filename from URL
      let defaultName = 'image';
      try {
        const urlObj = new URL(imageUrl);
        const pathname = urlObj.pathname;
        const lastSegment = pathname.split('/').pop();
        if (lastSegment && lastSegment.includes('.')) {
          defaultName = lastSegment;
        } else if (lastSegment) {
          defaultName = lastSegment;
        }
      } catch {
        // Use default
      }

      const win = event.sender.getOwnerBrowserWindow();
      const result = await nativeDialogs.showSaveDialog(win, {
        defaultPath: defaultName,
        filters: [
          { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });

      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }

      await fetchToFile(imageUrl, result.filePath, { session: fetchSessionFor(event?.sender) });
      return { success: true, filePath: result.filePath };
    } catch (error) {
      log.error('[context-menu] Failed to save image:', error);
      return { success: false, error: error.message };
    }
  });

  // Copy text to clipboard. `writeText` returns a promise on Electron >= 44,
  // so it has to be awaited before we can claim the write landed - and an
  // awaited promise can reject, so it needs the same catch `clipboard:copy-image`
  // already has. Without it a rejection escapes the `{ success, error }` reply
  // contract as an `ipcRenderer.invoke` rejection and the renderer's
  // navigator.clipboard fallback never runs.
  ipcMain.handle('clipboard:copy-text', async (_event, text) => {
    if (!text) {
      return { success: false, error: 'No text provided' };
    }

    try {
      await clipboard.writeText(text);
      return { success: true };
    } catch (error) {
      log.error('[clipboard] Failed to copy text:', error);
      return { success: false, error: error.message };
    }
  });

  // Address-bar chrome context menu Paste fallback. Restricted to the
  // trusted main renderer: webviews (which expose `hostWebContents`)
  // could otherwise exfiltrate the user's clipboard without a paste
  // gesture by invoking this IPC directly through the exposed
  // electronAPI on a hostile page.
  //
  // `readText` returns a promise on Electron >= 44; returning it unawaited
  // puts a Promise in the reply payload, which the IPC serializer cannot
  // structured-clone, so `ipcRenderer.invoke` never settles at all. That
  // promise can also reject, so the read is wrapped the same way the write is
  // - the sender check stays outside the try, it is a trust gate and not
  // something a clipboard failure may be allowed to reword.
  ipcMain.handle('clipboard:read-text', async (event) => {
    if (event?.sender?.hostWebContents) {
      return { success: false, error: 'Untrusted sender' };
    }

    try {
      return { success: true, text: await clipboard.readText() };
    } catch (error) {
      log.error('[clipboard] Failed to read text:', error);
      return { success: false, error: error.message };
    }
  });

  // Copy image to clipboard
  ipcMain.handle('clipboard:copy-image', async (event, imageUrl) => {
    if (!imageUrl) {
      return { success: false, error: 'No image URL provided' };
    }

    try {
      const imageData = await fetchBuffer(imageUrl, {
        session: fetchSessionFor(event?.sender),
        maxBytes: CLIPBOARD_IMAGE_MAX_BYTES,
      });
      const image = nativeImage.createFromBuffer(imageData);

      if (image.isEmpty()) {
        return { success: false, error: 'Failed to create image from data' };
      }

      await writeImageToClipboard(image);
      return { success: true };
    } catch (error) {
      log.error('[clipboard] Failed to copy image:', error);
      return { success: false, error: error.message };
    }
  });
}

module.exports = {
  broadcastProfileUpdated,
  createProfileFromIpc,
  deleteProfileFromIpc,
  importProfileFromIpc,
  isTrustedProfileMutationSender,
  listProfilesFromIpc,
  openProfileFromIpc,
  renameProfileFromIpc,
  registerBaseIpcHandlers,
  serializeActiveProfile,
  serializeProfileSummary,
  updateProfileNodeConfigFromIpc,
  validateProfileNodeConfigUpdate,
};
