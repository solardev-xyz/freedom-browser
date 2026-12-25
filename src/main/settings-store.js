const log = require('./logger');
const { ipcMain, nativeTheme } = require('electron');
const { getFreedomDataPath } = require('./freedom-root');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { writeFileAtomicSync } = require('./lib/atomic-file');
const { parseJsonText } = require('./lib/json-text');
const IPC = require('../shared/ipc-channels');
const { broadcastToAllWebContents } = require('./lib/broadcast-to-all-webcontents');
const { sanitizeOverrides } = require('../shared/shortcuts');
const { normalizeCacheBytes } = require('./swarm/ant-cache');
const { SECURE_DNS_DEFAULTS, SECURE_DNS_KEYS, secureDnsSaveValue } = require('./secure-dns');
const { refusedSettingsKeys, describeSender } = require('./ipc-sender-policy');

// Apply theme to nativeTheme so webviews get correct prefers-color-scheme
function applyNativeTheme(theme) {
  if (theme === 'light') {
    nativeTheme.themeSource = 'light';
  } else if (theme === 'dark') {
    nativeTheme.themeSource = 'dark';
  } else {
    nativeTheme.themeSource = 'system';
  }
}

const SETTINGS_FILE = 'settings.json';

// Bee-era settings keys renamed to their ant-named replacements. Migrated on
// load (for users upgrading from a bee-based build): the value is copied to the
// new key and the old key is dropped from the live file.
const RENAMED_KEYS = {
  startBeeAtLaunch: 'startAntAtLaunch',
};
// Settings that no longer exist, dropped from the live file on load.
// `antNodeMode` (Bee-era `beeNodeMode`) was the ultra-light/light switch: the
// Swarm node now always starts able to publish, so there is nothing to pick.
const REMOVED_KEYS = new Set(['enableRadicleIntegration', 'antNodeMode', 'beeNodeMode']);

const AI_INVITATION_STEPS = ['enable', 'connect', 'resume'];
const isAiInvitationDismissed = (value) => value === false || AI_INVITATION_STEPS.includes(value);

// Before #881 a dismissal was stored as `true`, which hid every step. The
// banner the user could dismiss was usually the introduction, so `true` reads
// as that step: a later step ("Finish setting up", "Agent is off") shows again.
function normalizeAiInvitationDismissed(value) {
  if (value === true) return 'enable';
  return AI_INVITATION_STEPS.includes(value) ? value : false;
}

const DEFAULT_SETTINGS = {
  theme: 'system',
  enableAi: false,
  // The Freedom Agent setup step whose start-page banner the user dismissed
  // ('enable', 'connect' or 'resume'; see pages/scripts/ai-invitation-step.js),
  // or false. Only that step stays hidden, so a later step still shows (#881).
  aiInvitationDismissed: false,
  enableIdentityWallet: true,
  startAntAtLaunch: true,
  // Bee's `swap-enable` for the bundled Swarm node (#488): pay peers with
  // cheques from the node's chequebook, which lifts downloads past the free
  // tier. On by default, as in bee and Ant; the wallet sidebar's Nodes tab
  // switches it ("Pay peers from the chequebook") and restarts the node.
  antSwapEnable: true,
  // How much xBZZ the bundled node may move into its chequebook on its own
  // (Ant's background refill), `{ capPlur, windowSeconds }`, or null for
  // none: the chain bridge refuses a refill past it (swarm/refill-cap.js,
  // swarm/node-spend-policy.js). Set or raised only through the approvals
  // panel.
  antRefillCap: null,
  // What the bundled node refilled on its own, `[{ at, plur }]`, for the
  // cap's window (swarm/node-spend-policy.js): kept here so a relaunch, or
  // a profile move, doesn't start a fresh allowance.
  antRefillLog: [],
  // Chequebook top-ups the node sent, until a verified receipt settles them
  // (swarm/payment-book.js): kept here so a relaunch still lists one that
  // may land, and keeps looking up its receipt. No renderer may write it
  // (ipc-sender-policy.js MAIN_ONLY_SETTINGS).
  antPendingTopUps: [],
  // Swaps of xDAI for xBZZ the node sent, by node wallet, the same way.
  antPendingSwaps: [],
  // Buys that may have paid for a batch the node doesn't list, by node
  // wallet (publish-setup-service.js), so the warning outlives a restart.
  antUnresolvedPurchases: [],
  // The Swarm node's disk cache size in bytes (#579), one of the sizes in
  // swarm/ant-cache.js. Null until chosen: the node's first start saves the
  // default, or 10 GB for a profile whose node already has a cache from
  // before this setting. ant-manager writes it into config.yaml for the next
  // start; Settings → Nodes → Swarm cache size also applies a change to the
  // running node live (Ant v0.5.61+, not persisted by Ant itself).
  antCacheCapacityBytes: null,
  startIpfsAtLaunch: true,
  startRadicleAtLaunch: false,
  // Experimental: start the Myotis P2P Ethereum light client at launch.
  // Off by default — opt-in while the tier is experimental; requires the
  // addon (npm run myotis:download, or the packaged resource).
  startMyotisAtLaunch: false,
  startMyotisGnosisAtLaunch: false,
  // Tor (.onion) access via the bundled Arti SOCKS proxy. Off by default;
  // when enabled, only *.onion traffic is routed through Tor (clearnet and
  // the decentralized protocols keep connecting directly).
  enableTorIntegration: false,
  startTorAtLaunch: false,
  // Route IPFS through Tor (freedom-core design 0007, "Where the proxy comes
  // from"): every IPFS instance's connections go through Arti's SOCKS
  // endpoint, and fail closed while there is none. Off by default, and a
  // switch of its own, apart from any Radicle one; a future "everything
  // through Tor" mode would turn it on too (ipfs-manager's
  // routesIpfsThroughTor). It applies at once: the instances restart under
  // the new policy.
  routeIpfsThroughTor: false,
  // Route Radicle through Tor (freedom-core design 0008, "The setting"):
  // the freedom-radicled node's connections go through Arti's SOCKS
  // endpoint, and nothing is spawned while there is none. Off by default,
  // and a switch of its own, apart from IPFS's (0008, open question 9); a
  // future "everything through Tor" mode would turn both on. It applies at
  // once: the node's process restarts under the new policy.
  routeRadicleThroughTor: false,
  // Announce what the Radicle node seeds (freedom-core design 0008,
  // `rad.start`'s `inventory`, question 12). True by default, as Radicle
  // works: the node's signed inventory lists the repositories it seeds.
  // False is Settings → Advanced → "Don't announce what I seed" on: the node
  // starts with the inventory `none`, so other nodes aren't told what it
  // seeds (an empty signed inventory, a match-all subscription, no refs
  // announcement after a fetch, no relay), while it still serves a
  // repository to a node that asks for it, and still announces the refs of
  // the user's own issues and comments. It applies at once: the node's
  // process restarts with the new mode. Only `false` turns it off, a save
  // takes only a boolean, and over IPC only Settings or the chrome may write
  // it (ipc-sender-policy.js): turning it back on tells peers what the node
  // seeds.
  announceRadicleSeeds: true,
  // Allow seeding from private windows (freedom-core design 0008, "Private
  // windows", question 11): when true, a seed the user starts from a private
  // window, and confirms in main's prompt, works as a normal window's: the
  // repository stays in the profile after the window closes, and is
  // announced. Off by default: private windows stay read-only. Sync, clones
  // other than that seed's own fetch, COB writes and imports stay refused in
  // private windows either way (radicle-manager.js RADICLE_SEED). Stored only
  // as a boolean, and written over IPC only by Settings or the chrome
  // (ipc-sender-policy.js): turning it on lets a private window leave a
  // repository behind.
  allowPrivateRadicleSeeding: false,
  autoUpdate: true,
  showBookmarkBar: false,
  // When true, every download opens a native save dialog. Off by default:
  // files land in the OS Downloads folder without a prompt.
  askWhereToSave: false,
  // Address-bar search provider id used when typed input is not a URL, hash,
  // or name. Valid ids live in the renderer's search-utils.js SEARCH_PROVIDERS
  // map; unknown ids fall back to DuckDuckGo there.
  searchProvider: 'duckduckgo',
  customSearchProviders: [],
  // When true, navigating to an Ethereum name that resolved with trust.level =
  // 'unverified' is gated behind an interstitial with a single-use
  // "Continue once" option. ENS network config (resolution strategy, RPC
  // endpoints, prover, quorum params) lives in the network registry —
  // this is the one ENS-navigation setting kept here.
  blockUnverifiedEns: true,
  // "Always open without gateway" (#70): when true, a page on an ENS/Swarm
  // gateway (vitalik.eth.limo, vitalik.bzz.link, <cid>.bzz.link, …) that has
  // a native version opens that `ipfs://` / `bzz://` address instead. Off by
  // default — without it the address bar only *offers* the native version
  // (the "Open without gateway" pill) and never rewrites a URL itself. Set
  // from that pill's popover, the trust popover, or Settings → Networks →
  // Name Resolution.
  openWithoutGateway: false,
  // Strict mode (freedom-core design 0009; Settings → Nodes, "Load only
  // verified content from external nodes"): when true, content from an
  // external Swarm node or IPFS gateway that Freedom can't verify is refused
  // with a 403 that says why, instead of loading unverified. Off by default.
  // Read when a request's backend is captured (dweb/strict-mode.js), so a
  // change applies to the pages loaded after it, with no restart. Stored only
  // as a boolean, and written over IPC only by Settings or the chrome
  // (ipc-sender-policy.js): turning it off is a downgrade.
  loadOnlyVerifiedContent: false,
  // Experimental: when true, IPFS request progress phases ("Finding
  // providers…", "Searching the DHT…", etc.) are surfaced in the link
  // hover preview bar during ipfs:// / ipns:// loads. Off by default so the
  // preview bar stays a pure hover-URL surface; opt in via Settings →
  // Experimental. A follow-up will generalize this to other protocols.
  showIpfsProgressStatus: false,
  sidebarOpen: false,
  sidebarWidth: 320,
  // Linux only: render the tab strip as the window titlebar (frameless window).
  // Off by default so Linux users get the native OS frame; opt in via Settings.
  tabsInTitlebar: false,
  // Ad blocking (src/main/adblock/). Category defaults mirror Freedom iOS:
  // ads (EasyList) and trackers (EasyPrivacy) on, cookie banners and
  // annoyances opt-in. saveSettings() rebuilds the filter engine when any
  // of these change.
  adblockEnabled: true,
  adblockAds: true,
  adblockPrivacy: true,
  adblockCookies: false,
  adblockAnnoyances: false,
  // Pull refreshed filter lists from Swarm on a schedule (WP5). On by
  // default; dormant anyway until a feed trust anchor is compiled in.
  adblockAutoUpdate: true,
  // Secure DNS (#472, secure-dns.js): DNS over HTTPS for what Chromium
  // resolves. 'automatic' (fall back to the system's DNS), 'secure'
  // (Strict, no fallback) or 'off'; the provider is quad9, cloudflare,
  // mullvad or custom (with secureDnsCustomTemplate, an https:// address).
  // saveSettings stores only valid values, and only Settings may write them
  // (ipc-sender-policy.js).
  ...SECURE_DNS_DEFAULTS,
  // Third-party cookies (#474, third-party-cookies.js): blocked unless this
  // is false, from the next launch on. Booleans only, and only Settings may
  // write it (ipc-sender-policy.js).
  blockThirdPartyCookies: true,
  // Keyboard-shortcut remaps: shortcut id → accelerator string. Only ids
  // from the shared registry (src/shared/shortcuts.js) with valid, non-
  // reserved accelerators survive sanitization. The one non-primitive
  // settings value — saveSettings compares it by JSON, not ===.
  shortcutOverrides: {},
};

let cachedSettings = null;
// False while settings.json is malformed and keepMalformedFile couldn't keep
// a copy of it: then no save replaces it, so the user's only copy survives
// until a later start keeps one (or the user fixes the file).
let settingsFileReplaceable = true;

// Shortcut remaps sanitizeOverrides had to revert because their chord is now
// taken by another shortcut's default or fixed alias. Kept in memory (id →
// { accelerator, conflictId, conflict }) so Settings > Shortcuts can tell
// the user which remap went away instead of it just vanishing.
let revertedShortcutOverrides = {};

const getRevertedShortcutOverrides = () => revertedShortcutOverrides;

// One notice per dropped remap, shared by the load and the save path so
// neither can prune a binding silently: both write the same log line and
// both feed getRevertedShortcutOverrides() → the Settings > Shortcuts row.
function recordRevertedOverrides(target) {
  return ({ id, accelerator, conflict }) => {
    target[id] = { accelerator, conflictId: conflict.id, conflict: conflict.settingsLabel };
    log.warn(
      `[shortcuts] Reverted remap ${id} → ${accelerator}: that combination is now used by "${conflict.settingsLabel}".`
    );
  };
}

const SEARCH_TERMS_PLACEHOLDER = '{searchTerms}';
const CUSTOM_SEARCH_PROVIDER_LIMIT = 50;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function normalizeSearchUrlTemplate(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  const openSearchCount = trimmed.split(SEARCH_TERMS_PLACEHOLDER).length - 1;
  const percentCount = trimmed.split('%s').length - 1;
  if (openSearchCount + percentCount !== 1) return null;

  const normalized = percentCount === 1 ? trimmed.replace('%s', SEARCH_TERMS_PLACEHOLDER) : trimmed;

  try {
    const parsed = new URL(normalized.replace(SEARCH_TERMS_PLACEHOLDER, 'test'));
    const secure = parsed.protocol === 'https:';
    const loopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname);
    if ((!secure && !loopbackHttp) || parsed.username || parsed.password) return null;
  } catch {
    return null;
  }

  return normalized;
}

function normalizeCustomSearchProviders(value) {
  if (!Array.isArray(value)) return [];

  const normalized = [];
  const seenIds = new Set();
  for (const candidate of value.slice(0, CUSTOM_SEARCH_PROVIDER_LIMIT)) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;

    const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
    const name = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    const searchUrlTemplate = normalizeSearchUrlTemplate(candidate.searchUrlTemplate);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !name || name.length > 64) continue;
    if (!searchUrlTemplate || seenIds.has(id)) continue;

    seenIds.add(id);
    normalized.push({ id, name, searchUrlTemplate });
  }

  return normalized;
}

function structuredSettingEquals(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function normalizeStructuredSettings(parsed) {
  if (!Object.prototype.hasOwnProperty.call(parsed, 'customSearchProviders')) return false;
  const normalized = normalizeCustomSearchProviders(parsed.customSearchProviders);
  if (structuredSettingEquals(parsed.customSearchProviders, normalized)) return false;
  parsed.customSearchProviders = normalized;
  return true;
}

function getSettingsPath() {
  return getFreedomDataPath(SETTINGS_FILE);
}

// settings.json replaced whole (lib/atomic-file.js, design 0013's set B): a
// crash mid-save leaves the old file or the new one, never a torn one. Throws
// as an in-place write did; a save whose flush failed is in place, and logged.
function writeSettingsFile(filePath, settings) {
  if (!settingsFileReplaceable) {
    throw new Error(`${SETTINGS_FILE} is malformed and no copy of it could be kept: not replacing it`);
  }
  const { durable } = writeFileAtomicSync(filePath, JSON.stringify(settings, null, 2));
  lastWriteDurable = durable;
  if (!durable) {
    log.warn(`[settings] ${SETTINGS_FILE} saved, but not flushed to disk (durable: false)`);
  }
}
// Whether the last settings write was flushed to disk (saveSettingsDurable).
let lastWriteDurable = true;

// Rewrites bee-era keys to their ant-named replacements in place. Returns true
// when at least one key was migrated so the caller can persist the result.
function migrateRenamedKeys(parsed) {
  let migrated = false;
  for (const [oldKey, newKey] of Object.entries(RENAMED_KEYS)) {
    if (!Object.prototype.hasOwnProperty.call(parsed, oldKey)) continue;
    if (!Object.prototype.hasOwnProperty.call(parsed, newKey)) {
      parsed[newKey] = parsed[oldKey];
    }
    delete parsed[oldKey];
    migrated = true;
  }
  return migrated;
}

function migrateRemovedKeys(parsed) {
  let migrated = false;
  for (const key of REMOVED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
    delete parsed[key];
    migrated = true;
  }
  return migrated;
}

// The file's text as JSON (a leading byte-order mark dropped:
// lib/json-text.js). Anything but a JSON object is malformed, as text that
// doesn't parse is: a SyntaxError.
function parseSettingsText(text) {
  const parsed = parseJsonText(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SyntaxError(`${SETTINGS_FILE} is not a JSON object`);
  }
  return parsed;
}

// The file's settings, its migrations applied to the parsed object in
// memory: `changed` says whether the file needs writing back. `parsed` is
// null when there is no file. Throws on an unreadable or malformed file
// (a malformed one: a SyntaxError).
function readStoredSettings() {
  const filePath = getSettingsPath();
  if (!fs.existsSync(filePath)) return { filePath, parsed: null, changed: false };
  const parsed = parseSettingsText(fs.readFileSync(filePath, 'utf-8'));
  const keysMigrated = migrateRenamedKeys(parsed);
  const removedKeysMigrated = migrateRemovedKeys(parsed);
  const structuredSettingsChanged = normalizeStructuredSettings(parsed);
  return {
    filePath,
    parsed,
    changed: keysMigrated || removedKeysMigrated || structuredSettingsChanged,
  };
}

function withDefaults(parsed) {
  if (!parsed) return { ...DEFAULT_SETTINGS };
  const settings = { ...DEFAULT_SETTINGS, ...parsed };
  settings.enableAi = parsed.enableAi === true;
  settings.loadOnlyVerifiedContent = parsed.loadOnlyVerifiedContent === true;
  settings.allowPrivateRadicleSeeding = parsed.allowPrivateRadicleSeeding === true;
  settings.announceRadicleSeeds = parsed.announceRadicleSeeds !== false;
  settings.aiInvitationDismissed = normalizeAiInvitationDismissed(parsed.aiInvitationDismissed);
  return settings;
}

// A malformed settings.json runs on the defaults, and the next save would
// replace it with them: the user's own settings, whatever made the file
// unreadable, would be gone. So the load that finds it keeps a copy beside
// it first, logging the copy's name, and answers whether the copy holds the
// file's bytes; until one does, no save replaces the file
// (settingsFileReplaceable).
// - The copy is named for its bytes, `settings.json.malformed-<first 16 hex
//   digits of their SHA-256>`: a file left malformed across starts is kept
//   once, not once per start. A copy found under that name counts only if
//   it holds those bytes; anything else there (a torn copy, a directory) is
//   replaced or fails the keep.
// - It is written as settings.json is (lib/atomic-file.js: a temp file, a
//   flush and a rename), then read back.
// - At most MALFORMED_COPIES_KEPT copies stay: the oldest others go once
//   this one is kept.
// Only loadSettings does this: peekSettings runs before main holds the
// profile gate and writes nothing. A file that couldn't be read at all
// (permissions, a lock) isn't copied: it may be whole.
const MALFORMED_COPIES_KEPT = 3;
const MALFORMED_COPY_NAME = /^settings\.json\.malformed-[0-9a-f]{16}$/;

function holdsBytes(filePath, bytes) {
  try {
    return fs.readFileSync(filePath).equals(bytes);
  } catch {
    return false;
  }
}

function keepMalformedFile() {
  const filePath = getSettingsPath();
  try {
    const bytes = fs.readFileSync(filePath);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
    const copyName = `${SETTINGS_FILE}.malformed-${digest}`;
    const copyPath = path.join(path.dirname(filePath), copyName);
    if (holdsBytes(copyPath, bytes)) {
      log.warn(
        `[settings] ${SETTINGS_FILE} is malformed; the defaults apply, and ${copyName} already holds it`
      );
    } else {
      const { durable } = writeFileAtomicSync(copyPath, bytes);
      if (!holdsBytes(copyPath, bytes)) {
        throw new Error(`${copyName} doesn't hold the file's bytes after its write`);
      }
      log.warn(
        `[settings] ${SETTINGS_FILE} is malformed; the defaults apply, and a copy is kept as ${copyName}` +
          (durable ? '' : ' (not flushed to disk: durable: false)')
      );
    }
    pruneMalformedCopies(path.dirname(filePath), copyName);
    return true;
  } catch (err) {
    log.error(
      `[settings] Could not keep a copy of the malformed ${SETTINGS_FILE}; it won't be replaced:`,
      err
    );
    return false;
  }
}

// The newest MALFORMED_COPIES_KEPT copies stay, `kept` among them; a copy
// that can't be read or removed is left, and logged.
function pruneMalformedCopies(dir, kept) {
  const others = [];
  for (const name of fs.readdirSync(dir)) {
    if (name === kept || !MALFORMED_COPY_NAME.test(name)) continue;
    try {
      others.push({ name, at: fs.statSync(path.join(dir, name)).mtimeMs });
    } catch (err) {
      log.warn(`[settings] Could not read ${name}'s age:`, err);
    }
  }
  others.sort((a, b) => b.at - a.at);
  for (const { name } of others.slice(MALFORMED_COPIES_KEPT - 1)) {
    try {
      fs.rmSync(path.join(dir, name));
      log.warn(`[settings] Removed ${name}: at most ${MALFORMED_COPIES_KEPT} malformed copies are kept`);
    } catch (err) {
      log.warn(`[settings] Could not remove ${name}:`, err);
    }
  }
}

function loadSettings() {
  if (cachedSettings) {
    return cachedSettings;
  }

  try {
    const { filePath, parsed, changed } = readStoredSettings();
    if (changed) {
      try {
        writeSettingsFile(filePath, parsed);
      } catch (err) {
        log.error('Failed to persist migrated settings:', err);
      }
    }
    cachedSettings = withDefaults(parsed);
  } catch (err) {
    log.error('Failed to load settings:', err);
    if (err instanceof SyntaxError) settingsFileReplaceable = keepMalformedFile();
    cachedSettings = { ...DEFAULT_SETTINGS };
  }

  // Defense against hand-edited or stale files: only registry-known,
  // editable, valid, conflict-free shortcut remaps survive into the live
  // settings. A remap recorded while its chord was free but since claimed
  // by a new default or fixed alias is reverted here (it would otherwise
  // fire alongside the new binding on a single press); the file itself is
  // rewritten without it by the next settings save, which persists this
  // sanitized map.
  const reverted = {};
  cachedSettings.shortcutOverrides = sanitizeOverrides(
    cachedSettings.shortcutOverrides,
    process.platform,
    { onDrop: recordRevertedOverrides(reverted), aiEnabled: cachedSettings.enableAi === true }
  );
  revertedShortcutOverrides = reverted;

  // Apply theme to nativeTheme
  applyNativeTheme(cachedSettings.theme);

  return cachedSettings;
}

/**
 * The settings loadSettings() would give, without its side effects: the
 * file's migrations are applied in memory only, nothing is written back or
 * cached, and the native theme and the reverted-remap notices are left alone.
 * For main's lookup before it holds the profile gate (index.js, the WebMCP
 * switch before `ready`): main writes nothing to the profile before the
 * gate's holder says `locked` (freedom-core design 0013, "The lock"). The
 * first loadSettings() after that writes the migrations back.
 */
function peekSettings() {
  if (cachedSettings) {
    return cachedSettings;
  }
  let settings;
  try {
    settings = withDefaults(readStoredSettings().parsed);
  } catch (err) {
    log.error('Failed to read settings:', err);
    settings = { ...DEFAULT_SETTINGS };
  }
  settings.shortcutOverrides = sanitizeOverrides(settings.shortcutOverrides, process.platform, {
    aiEnabled: settings.enableAi === true,
  });
  return settings;
}

function broadcastSettingsUpdated(merged) {
  broadcastToAllWebContents(IPC.SETTINGS_UPDATED, merged);
}

// Main-process subscribers to committed settings changes (e.g. the
// application menu rebuilding on shortcut remaps). Renderers keep using
// the SETTINGS_UPDATED broadcast instead.
const changeListeners = new Set();

function onSettingsChanged(listener) {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function notifySettingsChanged(merged, previous) {
  for (const listener of changeListeners) {
    try {
      listener(merged, previous);
    } catch (err) {
      log.error('Settings change listener failed:', err);
    }
  }
}

// Walks DEFAULT_SETTINGS keys in one pass: drops unknown input keys (defense
// against a buggy or compromised internal page persisting junk to disk) and
// detects no-op saves at the same time. Two structured settings get special
// handling: customSearchProviders is normalized before it reaches disk or a
// renderer, and shortcutOverrides is sanitized against the shortcut registry;
// both compare by JSON, everything else is primitive-valued and compares
// by === .
function saveSettings(newSettings) {
  try {
    const previous = loadSettings();
    const merged = { ...previous };
    let changed = false;
    // AI shortcuts take no part in the conflict pass while AI is off (see
    // sanitizeOverrides), so a save is judged against the AI state it leaves.
    const aiEnabled =
      typeof newSettings?.enableAi === 'boolean' ? newSettings.enableAi : previous.enableAi === true;

    if (newSettings && typeof newSettings === 'object') {
      for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (!Object.prototype.hasOwnProperty.call(newSettings, key)) continue;

        if (key === 'enableAi' && typeof newSettings[key] !== 'boolean') continue;
        if (key === 'loadOnlyVerifiedContent' && typeof newSettings[key] !== 'boolean') continue;
        if (key === 'allowPrivateRadicleSeeding' && typeof newSettings[key] !== 'boolean') continue;
        if (key === 'announceRadicleSeeds' && typeof newSettings[key] !== 'boolean') continue;
        if (key === 'blockThirdPartyCookies' && typeof newSettings[key] !== 'boolean') continue;
        if (key === 'aiInvitationDismissed' && !isAiInvitationDismissed(newSettings[key])) continue;

        if (key === 'shortcutOverrides') {
          // The conflict pass has to run here too, not just at load: this is
          // the generic settings write (any internal page can hand it a whole
          // overrides map), and Reset is the one interactive action that can
          // *create* a conflict — restoring an entry's default may claim a
          // chord a sibling was remapped onto, which setOverride never gets
          // to check. Dropping it live is right; dropping it silently is not,
          // so save-path drops go through the same notice as the load path.
          const dropped = {};
          const sanitized = sanitizeOverrides(newSettings[key], process.platform, {
            onDrop: recordRevertedOverrides(dropped),
            aiEnabled,
          });
          const overridesChanged =
            JSON.stringify(sanitized) !== JSON.stringify(previous[key] || {});
          if (overridesChanged) {
            merged[key] = sanitized;
            changed = true;
          }
          // The user has been in Settings > Shortcuts and rebound something —
          // the older "we reverted your old remap" notices have been seen and
          // acted on, so replace them with whatever this save itself dropped
          // (usually nothing).
          if (overridesChanged || Object.keys(dropped).length > 0) {
            revertedShortcutOverrides = dropped;
          }
          continue;
        }

        // Only a size Freedom offers is stored; anything else leaves the
        // setting as it was (config.yaml would resolve it to the default
        // anyway, but the file shouldn't hold a value nothing can show).
        if (
          key === 'antCacheCapacityBytes' &&
          newSettings[key] !== null &&
          normalizeCacheBytes(newSettings[key]) === null
        ) {
          continue;
        }

        // Secure DNS: an invalid value, or `custom` with no usable address
        // to go with it, leaves the stored setting as it was.
        if (SECURE_DNS_KEYS.includes(key)) {
          const value = secureDnsSaveValue(key, newSettings[key], {
            previous,
            incoming: newSettings,
          });
          if (value === undefined) continue;
          if (previous[key] !== value) {
            merged[key] = value;
            changed = true;
          }
          continue;
        }

        const nextValue =
          key === 'customSearchProviders'
            ? normalizeCustomSearchProviders(newSettings[key])
            : newSettings[key];
        const valuesMatch =
          key === 'customSearchProviders'
            ? structuredSettingEquals(previous[key], nextValue)
            : previous[key] === nextValue;

        if (!valuesMatch) {
          merged[key] = nextValue;
          changed = true;
        }
      }
    }

    // Turning AI on brings Show Agent and Start dictation back, and with
    // them their chords: a shortcut remapped onto one of those while AI was
    // off now collides, so settle it the way a load would, visibly.
    if (merged.enableAi === true && previous.enableAi !== true) {
      const dropped = {};
      const settled = sanitizeOverrides(merged.shortcutOverrides, process.platform, {
        onDrop: recordRevertedOverrides(dropped),
        aiEnabled: true,
      });
      if (Object.keys(dropped).length > 0) {
        merged.shortcutOverrides = settled;
        revertedShortcutOverrides = { ...revertedShortcutOverrides, ...dropped };
      }
    }

    if (!changed) return true;

    const filePath = getSettingsPath();
    writeSettingsFile(filePath, merged);
    cachedSettings = merged;

    if (merged.theme !== previous.theme) {
      applyNativeTheme(merged.theme);
    }

    // Same keyed side-effect shape as theme above: a changed adblock flag
    // rebuilds the filter engine, so toggles take effect without a
    // restart. Lazy require — adblock/service requires this module back.
    const adblockChanged = Object.keys(DEFAULT_SETTINGS).some(
      (key) => key.startsWith('adblock') && merged[key] !== previous[key]
    );
    if (adblockChanged) {
      require('./adblock/service')
        .refreshEngine()
        .catch((err) => log.error('[adblock] engine refresh after settings change failed:', err));
    }

    broadcastSettingsUpdated(merged);
    notifySettingsChanged(merged, previous);

    return true;
  } catch (err) {
    log.error('Failed to save settings:', err);
    return false;
  }
}

/**
 * saveSettings, and whether what it wrote is on disk for good: `durable`
 * false when the file was replaced but its flush failed (a power loss could
 * bring back the old one). A save that changed nothing writes nothing and
 * is durable. For records that must survive a restart before what they
 * guard may happen (swarm/payment-book.js).
 * @returns {{ saved: boolean, durable: boolean }}
 */
function saveSettingsDurable(newSettings) {
  lastWriteDurable = true;
  const saved = saveSettings(newSettings) !== false;
  return { saved, durable: saved && lastWriteDurable };
}

function registerSettingsIpc() {
  ipcMain.handle(IPC.SETTINGS_GET, () => {
    return loadSettings();
  });

  ipcMain.handle(IPC.SETTINGS_SAVE, (event, newSettings) => {
    // Refuse the whole save rather than drop the key: the caller learns it
    // failed, and nothing else in the same request is half-applied.
    const refused = refusedSettingsKeys(event, newSettings);
    if (refused.length > 0) {
      log.warn(`[settings] refused ${refused.join(', ')} from ${describeSender(event)}`);
      return false;
    }
    return saveSettings(newSettings);
  });

  // Sync read for the sandboxed webview preload: internal pages need the
  // Appearance theme at document-start, before their first paint, and cannot
  // await the async SETTINGS_GET handler that early. Returns the raw setting
  // ('system' | 'light' | 'dark'); the preload resolves 'system' against
  // prefers-color-scheme, exactly as the page CSS used to.
  ipcMain.on(IPC.GET_THEME, (event) => {
    let theme = DEFAULT_SETTINGS.theme;
    try {
      theme = loadSettings().theme || DEFAULT_SETTINGS.theme;
    } catch (err) {
      log.error('Failed to read theme for internal page:', err.message);
    }
    event.returnValue = theme;
  });
}

module.exports = {
  loadSettings,
  peekSettings,
  saveSettings,
  saveSettingsDurable,
  registerSettingsIpc,
  // Exported for the parity test against the renderer copy in search-utils.js.
  normalizeSearchUrlTemplate,
  onSettingsChanged,
  getRevertedShortcutOverrides,
};
