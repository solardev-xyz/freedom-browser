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
 * address and decimals decide the amount. It stays in the file. Until main
 * holds the core's list there is no token at all, the user's included, so
 * no entry of theirs decides an amount meanwhile, and none is added or
 * removed.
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

coreBuiltins.onChange(() => {
  initialized = false;
});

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

function initRegistry() {
  if (initialized) return;
  if (!coreBuiltins.hasList()) {
    // Merged once the list comes (onChange, above).
    tokens = {};
    return;
  }
  const builtin = builtinTokens();
  const customTokens = loadJsonFile(getCustomTokensPath(), {});
  tokens = { ...builtin };
  for (const [rawKey, value] of Object.entries(customTokens)) {
    const key = normalizeTokenKey(rawKey);
    if (!Object.hasOwn(builtin, key)) tokens[key] = value;
  }
  initialized = true;
  console.log(`[TokenRegistry] Initialized with ${Object.keys(tokens).length} tokens`);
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

  const key = getTokenKey(token.chainId, token.address);
  if (Object.hasOwn(builtinTokens(), key)) {
    return { success: false, error: 'Cannot override built-in token' };
  }

  const customTokens = loadJsonFile(getCustomTokensPath(), {});
  customTokens[key] = { ...token, builtin: false };
  if (!saveCustomTokens(customTokens)) {
    return { success: false, error: 'Failed to save custom token' };
  }
  tokens[key] = customTokens[key];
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
  delete tokens[key];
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
  ipcMain.handle('tokens:get-tokens', (_event, chainId) =>
    withBuiltins(() => ({ success: true, tokens: getTokens(chainId) }))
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
  initRegistry,
  normalizeTokenKey,
  getTokens,
  getToken,
  getTokenKey,
  addCustomToken,
  removeCustomToken,
  registerTokenRegistryIpc,
};
