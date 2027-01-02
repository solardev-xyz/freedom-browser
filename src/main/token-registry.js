/**
 * Token Registry
 *
 * Builtin + user-added ERC-20 token metadata, keyed by `chainId:address`
 * (`chainId:native` for a chain's native asset). Chains themselves live
 * in the network registry — this module owns only tokens.
 *
 * The builtin tokens are the identity core's (networks/core-builtins.js;
 * freedom-core design 0005, "Built-in chains and tokens"): each chain's
 * native currency and its ERC-20s, with the address, symbol, name and
 * decimals the core lists. src/shared/tokens.json holds only what is
 * desktop's own for one of them, by token key: its logo and a swap link.
 * The user's own tokens stay in custom-tokens.json (design 0013, Q14),
 * but one at a builtin token's address never shadows it: the core's
 * address and decimals decide the amount. It stays in the file, as does
 * one whose key isn't its own chain and address (`validCustom`), which is
 * left out. Until main holds the core's list there is no token at all, the
 * user's included, so no entry of theirs decides an amount meanwhile, and
 * none is added or removed.
 *
 * **One versioned snapshot.** The merged map has a version, which goes up
 * whenever it changes: the core's list adopted, a custom token added or
 * removed. Each change is told to every window (`tokens:changed`) and to
 * main's own readers (`onTokensChanged`: the Agent, the balance cache).
 * Every approval of an amount names the token its atomic units were
 * computed from (chain, address, decimals, and the symbol shown), and main
 * refuses it unless that is the token in the snapshot now, on the chain
 * and at the contract of main's own record of the operation
 * (`assetCurrent`, `ASSET_CHANGED`). Main checks it right before each
 * prompt is shown, on each change while one is up (closing it), and last
 * right before the approval is minted or the transaction signed, with no
 * await between that check and the mint or the signature.
 */

const { app, ipcMain } = require('electron');
const { getFreedomDataPath } = require('./freedom-root');
const path = require('path');
const fs = require('fs');
const { writeFileAtomicSync } = require('./lib/atomic-file');
const coreBuiltins = require('./networks/core-builtins');

// Builtin + custom tokens, merged once on first use. This module is the
// only writer of custom-tokens.json and addCustomToken/removeCustomToken
// patch this map in step with the file; the merge is redone when the
// core's builtin list changes (its first read at each start).
let tokens = {};
let initialized = false;
// The snapshot's version and its text, to tell a change from none.
let version = 0;
let snapshotText = null;
const changeListeners = new Set();

// The core's list changed (or a start recovered): merged again now, so the
// windows and main's readers hear of it at once.
coreBuiltins.onChange(() => {
  initialized = false;
  initRegistry();
});

/** What an approval of an amount answers when its token isn't the
 * snapshot's any more: nothing is minted, and the user reviews again. */
const ASSET_CHANGED = 'ASSET_CHANGED';
const ASSET_CHANGED_ERROR =
  "This token's details changed since it was reviewed, so nothing was approved. Review it again.";

/** The `ASSET_CHANGED` refusal, with its text or `message`. */
function assetChangedError(message = ASSET_CHANGED_ERROR) {
  return Object.assign(new Error(message), { code: ASSET_CHANGED });
}

// Desktop's own for the builtin tokens: logos and swap links.
function getBuiltinTokensPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'app.asar', 'src', 'shared', 'tokens.json');
  }
  return path.join(__dirname, '..', 'shared', 'tokens.json');
}

function getCustomTokensPath() {
  return getFreedomDataPath('custom-tokens.json');
}

// An absent file is expected (custom-tokens.json until the user adds one);
// only genuine read/parse errors are logged.
function loadJsonFile(filePath, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`[TokenRegistry] Failed to load ${filePath}:`, err.message);
    }
    return fallback;
  }
}

// Keep in sync with normalizeTokenKey in src/renderer/lib/wallet/funding-actions.js.
// Lowercase the address part of a token key on load + on lookup so
// EIP-55 checksum-cased keys in tokens.json match the lowercase asset
// addresses that `tupleFromAccept` (and any other normalized lookup
// path) emits. Ethereum addresses are case-insensitive on the wire;
// EIP-55 is a hex-only display convention and shouldn't drive
// downstream string compares.
function normalizeTokenKey(rawKey) {
  const colon = rawKey.indexOf(':');
  if (colon < 0) return rawKey;
  const chain = rawKey.slice(0, colon);
  const addr = rawKey.slice(colon + 1);
  return `${chain}:${addr.toLowerCase()}`;
}

// The builtin tokens by key: the core's, each with desktop's own extras
// for it from tokens.json, the core's fields winning. None until main has
// read the core's list.
function builtinTokens() {
  const extras = {};
  for (const [rawKey, value] of Object.entries(loadJsonFile(getBuiltinTokensPath(), {}))) {
    if (value && typeof value === 'object') extras[normalizeTokenKey(rawKey)] = value;
  }
  const out = {};
  for (const [key, token] of Object.entries(coreBuiltins.tokens())) {
    out[key] = { ...extras[key], ...token, builtin: true };
  }
  return out;
}

// The only decimals a chain's native currency may have (freedom-browser
// #1665): the wallet reads every native amount with 18. network-ipc.js
// adds no chain whose currency has others.
const NATIVE_DECIMALS = 18;
const NATIVE_DECIMALS_ERROR = 'Freedom supports only chains whose currency has 18 decimals.';
const INVALID_ADDRESS = "That token address isn't valid";

/**
 * Whether `address` is the one no token may have: getTokenKey keys a
 * chain's native currency `<chain>:native`, so an ERC-20 at "NATIVE", in
 * any case, would take its place (Codex on freedom-browser #1667, A3).
 */
function reservedAddress(address) {
  return typeof address === 'string' && address.toLowerCase() === 'native';
}

/**
 * Whether a native currency of `decimals` may be the wallet's on
 * `chainId`: 18, on a chain Freedom sends on. A chain saved before with
 * other decimals (network-registry.js `chainSendable`) has none, whatever
 * its token entry says (Codex on freedom-browser #1667, A2).
 */
function nativeAllowed(chainId, decimals) {
  return decimals === NATIVE_DECIMALS && require('./networks/network-registry').chainSendable(chainId);
}

/**
 * Whether a stored custom token may be merged: its key is its own chain
 * and address, as getTokenKey writes them (no alias of another token, and
 * no ERC-20 at the native key), on a chain ID that is one, with decimals
 * an amount can be computed with: a native currency's 18, on a chain saved
 * with 18, and an ERC-20's 0 to 36. A native token saved before with
 * other decimals, or on a chain saved with others, is left out, so the
 * wallet can't send that currency; its chain stays, with its payment
 * history (#1665).
 */
function validCustom(key, value) {
  if (!value || typeof value !== 'object') return false;
  const { chainId, address = null, decimals, symbol } = value;
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return false;
  if (address !== null && typeof address !== 'string') return false;
  if (reservedAddress(address)) return false;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return false;
  // Native when it names no address, as getTokenKey keys it.
  if (!address && !nativeAllowed(chainId, decimals)) return false;
  if (typeof symbol !== 'string' || !symbol) return false;
  return key === getTokenKey(chainId, address);
}

/** The snapshot changed (or not): its version goes up, and everyone hears. */
function publish() {
  const text = JSON.stringify(tokens);
  if (text === snapshotText) return;
  snapshotText = text;
  version += 1;
  for (const listener of changeListeners) {
    try {
      listener(version);
    } catch (err) {
      console.error('[TokenRegistry] A change listener failed:', err?.message || err);
    }
  }
  const all = require('electron').webContents?.getAllWebContents?.() ?? [];
  for (const contents of all) {
    try {
      contents.send('tokens:changed', { version });
    } catch {
      // A window going away.
    }
  }
}

function initRegistry() {
  if (initialized) return;
  if (!coreBuiltins.hasList()) {
    // Merged once the list comes (onChange, above).
    tokens = {};
    publish();
    return;
  }
  const builtin = builtinTokens();
  const customTokens = loadJsonFile(getCustomTokensPath(), {});
  tokens = { ...builtin };
  for (const [rawKey, value] of Object.entries(customTokens || {})) {
    const key = normalizeTokenKey(rawKey);
    if (Object.hasOwn(builtin, key)) continue;
    if (!validCustom(key, value)) {
      console.warn(`[TokenRegistry] A custom token under ${key.slice(0, 80)} isn't its own chain and address, or has no decimals the wallet takes: left out, kept in the file`);
      continue;
    }
    // A native currency's address is null, as getTokenKey keys it (A3).
    tokens[key] = value.address ? value : { ...value, address: null };
  }
  initialized = true;
  publish();
  console.log(`[TokenRegistry] Initialized with ${Object.keys(tokens).length} tokens`);
}

/** The snapshot's version now. */
function tokensVersion() {
  initRegistry();
  return version;
}

/** `listener(version)` after each change to the snapshot. Returns the
 * function that stops it. */
function onTokensChanged(listener) {
  if (typeof listener !== 'function') return () => {};
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/**
 * Whether `asset`, the token an amount's atomic units were computed from
 * (`{ chainId, address, decimals, symbol? }`, address null for a chain's
 * native currency), is the snapshot's token now, with those decimals (and
 * that symbol, when it names the one shown); on `chainId`, the chain the
 * request pays on, when given; and, when `contract` is given, the token at
 * that contract (a string: an ERC-20 transfer's target; null: the chain's
 * native currency).
 */
function assetCurrent(asset, { chainId, contract } = {}) {
  if (!asset || typeof asset !== 'object' || !Number.isSafeInteger(asset.chainId)) return false;
  if (chainId !== undefined && Number(chainId) !== asset.chainId) return false;
  const address = asset.address ?? null;
  if (address !== null && typeof address !== 'string') return false;
  if (contract !== undefined) {
    const same = contract === null ? address === null : typeof contract === 'string' && address?.toLowerCase() === contract.toLowerCase();
    if (!same) return false;
  }
  const token = getToken(getTokenKey(asset.chainId, address));
  if (!token || token.chainId !== asset.chainId || token.decimals !== asset.decimals) return false;
  return asset.symbol === undefined || token.symbol === asset.symbol;
}

// custom-tokens.json replaced whole (lib/atomic-file.js, design 0013's set
// B): a crash mid-save leaves the old file or the new one, never a torn one.
function saveCustomTokens(customTokens) {
  try {
    const { durable } = writeFileAtomicSync(
      getCustomTokensPath(),
      JSON.stringify(customTokens, null, 2)
    );
    if (!durable) {
      console.warn('[TokenRegistry] Custom tokens saved, but not flushed to disk (durable: false)');
    }
    return true;
  } catch (err) {
    console.error('[TokenRegistry] Failed to save custom tokens:', err);
    return false;
  }
}

// All tokens, or — when a chainId is given — only that chain's tokens.
function getTokens(chainId = null) {
  initRegistry();
  if (chainId === null) return { ...tokens };
  const filtered = {};
  for (const [key, token] of Object.entries(tokens)) {
    if (token.chainId === chainId) filtered[key] = token;
  }
  return filtered;
}

function getToken(key) {
  initRegistry();
  return tokens[key] || null;
}

function getTokenKey(chainId, address) {
  return address ? `${chainId}:${address.toLowerCase()}` : `${chainId}:native`;
}

// What a change to the user's tokens answers while main has no list.
const NO_BUILTINS = "Freedom can't change its tokens until it has read its built-in tokens from the identity core";

function addCustomToken(token) {
  if (!coreBuiltins.hasList()) return { success: false, error: NO_BUILTINS };
  initRegistry();
  if (!token.chainId) return { success: false, error: 'Chain ID is required' };
  if (!token.symbol) return { success: false, error: 'Token symbol is required' };
  const chainId = Number(token.chainId);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return { success: false, error: 'Chain ID is required' };
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) {
    return { success: false, error: 'Token decimals are required' };
  }
  // No address is a chain's native currency, as getTokenKey keys it, and
  // saved as null; "NATIVE" is no token's address (A3).
  const address = token.address || null;
  if ((address !== null && typeof address !== 'string') || reservedAddress(address)) {
    return { success: false, error: INVALID_ADDRESS };
  }
  // A native currency has 18 decimals, on a chain saved with 18, or isn't
  // added (#1665; A2).
  if (address === null && !nativeAllowed(chainId, token.decimals)) {
    return { success: false, error: NATIVE_DECIMALS_ERROR };
  }

  const key = getTokenKey(chainId, address);
  if (Object.hasOwn(builtinTokens(), key)) {
    return { success: false, error: 'Cannot override built-in token' };
  }

  const customTokens = loadJsonFile(getCustomTokensPath(), {});
  customTokens[key] = { ...token, chainId, address, builtin: false };
  if (!saveCustomTokens(customTokens)) {
    return { success: false, error: 'Failed to save custom token' };
  }
  tokens[key] = customTokens[key];
  publish();
  return { success: true, token: tokens[key], key };
}

function removeCustomToken(key) {
  if (!coreBuiltins.hasList()) return { success: false, error: NO_BUILTINS };
  initRegistry();
  if (Object.hasOwn(builtinTokens(), normalizeTokenKey(String(key)))) {
    return { success: false, error: 'Cannot remove built-in token' };
  }

  const customTokens = loadJsonFile(getCustomTokensPath(), {});
  if (!customTokens[key]) return { success: false, error: 'Custom token not found' };
  delete customTokens[key];
  if (!saveCustomTokens(customTokens)) {
    return { success: false, error: 'Failed to save changes' };
  }
  delete tokens[normalizeTokenKey(String(key))];
  publish();
  return { success: true };
}

/** `answer()` once the running core has answered a valid builtin list
 * (core-builtins.js); else its refusal, never a list without them. */
async function withBuiltins(answer) {
  try {
    await coreBuiltins.ready();
  } catch (err) {
    return { success: false, error: err?.message || 'Built-in tokens unavailable' };
  }
  return answer();
}

function registerTokenRegistryIpc() {
  // The snapshot's version goes with it: a window keeps the newest it has.
  ipcMain.handle('tokens:get-tokens', (_event, chainId) =>
    withBuiltins(() => ({ success: true, tokens: getTokens(chainId), version: tokensVersion() }))
  );

  ipcMain.handle('tokens:get-token', (_event, key) =>
    withBuiltins(() => {
      const token = getToken(key);
      return token ? { success: true, token } : { success: false, error: 'Token not found' };
    })
  );

  ipcMain.handle('tokens:add-token', (_event, token) => withBuiltins(() => addCustomToken(token)));

  ipcMain.handle('tokens:remove-token', (_event, key) => withBuiltins(() => removeCustomToken(key)));

  console.log('[TokenRegistry] IPC handlers registered');
}

module.exports = {
  ASSET_CHANGED,
  ASSET_CHANGED_ERROR,
  assetChangedError,
  assetCurrent,
  onTokensChanged,
  tokensVersion,
  initRegistry,
  normalizeTokenKey,
  getTokens,
  getToken,
  getTokenKey,
  addCustomToken,
  removeCustomToken,
  registerTokenRegistryIpc,
};
