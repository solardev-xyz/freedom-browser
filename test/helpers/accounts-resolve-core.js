/* global jest */
/**
 * The identity core's `accounts.resolve` (freedom-core design 0013,
 * "`accounts.resolve`"; `crates/freedom-cored/src/accounts.rs`, freedom-core
 * #696, freedom-cored 0.47.0) for unit tests: the answer the core gives
 * over a vault-meta.json value, the vault's lock state and its derivation,
 * by the same rules, so main's mapping of each answer
 * (src/main/wallet/account-resolve.js) is tested on the answers the core
 * gives. The real core is asked in
 * src/main/wallet/account-resolve.integration.test.js.
 *
 * - `resolveAnswer(meta, query, options)`: the answer for `query` (`{ index
 *   }`, `{ address, prefer_index? }` or `{}`) over `meta`, the file's
 *   value: undefined for no file, `SET_ASIDE` for one the core found
 *   damaged and moved aside (not JSON). A value whose shape the core
 *   doesn't read (`unreadableShape`, fc-wallet-state's `check_shape`) is
 *   set aside too. `options`:
 *   `unlocked` (false), `derive(index, path)` (the vault key's address,
 *   while unlocked: by default one of the index's and path's own,
 *   `derivedAddress`, never the record's stored address).
 * - `fakeAccountsCore(source, options)`: `ask(query, caller)`, as
 *   core/vault-backend.js `accounts.resolve` answers, over `source()`'s
 *   meta, read at each request; `options.moved` false answers `not_moved`
 *   (before the metadata handoff), `options.fail` a code every request
 *   fails with (`storage`), `options.unlocked` a value or a function.
 *   `calls` records each query.
 * - `accountResolveFor(source, options)`: account-resolve.js over that
 *   fake (its `createAccountResolve`), for a suite's `jest.mock`;
 *   `options.vault` (true): whether there is a vault, for no file beside
 *   one.
 * - `accountResolveByIndex(recordAt, options)`: the same for a suite that
 *   says its accounts one index at a time (a `getWalletRecord(index)`
 *   mock): `{ index }` is answered over the one record `recordAt(index)`
 *   gives, at that index; `{}` and `{ address }` over `options.records()`,
 *   the whole list, where the suite gives one. Without one, `{}` answers
 *   no records and `options.active()` as the active index (the core's
 *   `active_index`), where the suite gives that.
 * - `metaOf(records, extra)`: a file of `records` (`derivedWallets`).
 */

const { getAddress, keccak256, toUtf8Bytes } = require('ethers');

const HARDWARE_INDEX_BASE = 1000000;
// fc_approval::MAX_ACCOUNT: past it nothing signs, approves or pays.
const MAX_ACCOUNT = 0x7fffffff;
const MAX_INDEX = 0xffffffff;
const SET_ASIDE = Symbol('vault-meta.json set aside');

const DEVICE_GONE = 'device_gone';
const SAFE = 'safe';
const ON_DEVICE = 'on_device';
const PATH = 'path';
const LOCKED = 'locked';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const coded = (code, message) => Object.assign(new Error(message), { code });

/**
 * An address in any form a record may hold (with or without `0x`, any
 * valid case, ICAP), checksummed; null for anything else (`0X` included).
 */
function checksummed(value) {
  if (typeof value !== 'string' || value.startsWith('0X')) return null;
  const text = /^[0-9a-fA-F]{40}$/.test(value) ? `0x${value}` : value;
  try {
    return getAddress(text);
  } catch {
    return null;
  }
}

/** A deterministic address for a vault key the record holds no address for. */
/**
 * A deterministic address for the vault's key at a path: the record's own
 * path, canonical (`canonicalWalletPath`), else Freedom's
 * `m/44'/60'/{index}'/0/0`. One key path is one address, so two records at
 * one key (`m/44/60` and `44/060`, or a path that is another index's own)
 * hold the same address, as the vault derives them.
 */
function derivedAddress(index, path = null) {
  const at = (path ? canonicalWalletPath(path) : null) ?? `m/44'/60'/${index}'/0/0`;
  return getAddress(`0x${keccak256(toUtf8Bytes(`vault:${at}`)).slice(26)}`);
}

/** `getWalletList(meta)`: the stored list, or the default one when none was written. */
function walletList(meta) {
  if (!isObject(meta)) return [];
  if (meta.derivedWallets) return Array.isArray(meta.derivedWallets) ? meta.derivedWallets : [];
  const userWallet = isObject(meta.addresses) ? meta.addresses.userWallet : undefined;
  return [{ index: 0, name: 'Main Wallet', address: userWallet ?? null }];
}

const typeOf = (record) => record.type || 'mnemonic';

/** `getWalletRecord(index, meta)`: the first record there, normalized. */
function recordAt(meta, index) {
  const record = walletList(meta).find((wallet) => isObject(wallet) && wallet.index === index);
  if (!record) return null;
  let address = record.address ?? null;
  if (!address && record.index === 0) address = (isObject(meta.addresses) ? meta.addresses.userWallet : null) ?? null;
  return { ...record, address, type: typeOf(record) };
}

const MAX_CHILD = 0x7fffffff;
// fc-keys `freedom.rs`: the Swarm node's wallet, and the coin types of
// Freedom's node, publishing and encryption keys.
const BEE_WALLET = "44'/60'/0'/0/1";
const RESERVED_COIN_TYPES = [73404, 73405, 73406, 73407];

/**
 * fc-keys `wallet_path.rs`: a mnemonic record's `path` the vault signs at,
 * canonical (`m/`, no leading zeros), or null for one it refuses. A string,
 * JS-trimmed, `m/` optional, at most 10 elements, each 1 to 10 digits with
 * an optional `'`, at most 2^31 − 1; not the Swarm node's wallet, nor under
 * `m/44'/{reserved}'`.
 */
function canonicalWalletPath(path) {
  if (typeof path !== 'string') return null;
  const text = path.trim().replace(/^m\//, '');
  const segments = text.split('/');
  if (segments.length > 10) return null;
  const children = [];
  for (const segment of segments) {
    const match = /^([0-9]{1,10})('?)$/.exec(segment);
    if (!match || Number(match[1]) > MAX_CHILD) return null;
    children.push({ index: Number(match[1]), hardened: match[2] === "'" });
  }
  const canonical = children.map((child) => `${child.index}${child.hardened ? "'" : ''}`).join('/');
  if (canonical === BEE_WALLET) return null;
  const [purpose, coin] = children;
  if (purpose?.hardened && purpose.index === 44 && coin?.hardened && RESERVED_COIN_TYPES.includes(coin.index)) return null;
  return `m/${canonical}`;
}

const walletPathOk = (path) => canonicalWalletPath(path) !== null;

/**
 * fc-ledger `path.rs`: a Ledger record's path, exactly a scheme's text (no
 * `m/`, no leading zeros), its index at most 2^31 − 1.
 */
function ledgerPathOk(path) {
  if (typeof path !== 'string') return false;
  const match = /^44'\/60'\/(0|[1-9][0-9]{0,9})'\/0\/0$/.exec(path) ?? /^44'\/60'\/0'\/(0|[1-9][0-9]{0,9})$/.exec(path);
  return Boolean(match) && Number(match[1]) <= MAX_CHILD;
}

/** `vault_key`: whether the vault signs for `index` (null), or its refusal. */
function vaultKeyRefusal(meta, index) {
  const hardware = index >= HARDWARE_INDEX_BASE;
  const record = recordAt(meta, index);
  if (!record) return hardware ? DEVICE_GONE : null;
  if (record.type === 'safe') return SAFE;
  if (record.type !== 'mnemonic') return ON_DEVICE;
  // A falsy path (`""`, `false`, `0`) is no path, as fc-wallet-state drops
  // it: the index's own key below the hardware range, none above it.
  const path = record.path ? record.path : null;
  if (hardware && path === null) return ON_DEVICE;
  if (path !== null && !walletPathOk(path)) return PATH;
  return null;
}

function ledgerSigns(record) {
  return ledgerPathOk(record.path) && checksummed(record.address) !== null;
}

/** `resolve_index`: account `index` as signing finds it in `meta`. */
function resolveIndex(meta, index, { unlocked, derive }) {
  const record = recordAt(meta, index);
  const recorded = checksummed(record?.address);
  let kind;
  let address;
  let reason = null;
  const type = record ? record.type : index >= HARDWARE_INDEX_BASE ? null : 'mnemonic';
  if (type === 'mnemonic') {
    kind = 'vault';
    address = recorded;
    const refused = vaultKeyRefusal(meta, index);
    if (refused) reason = refused;
    else if (!unlocked) reason = LOCKED;
    else {
      const derived = checksummed(derive(index, record?.path ? record.path : null, record));
      if (derived) address = derived;
      else reason = PATH;
    }
  } else if (type === 'ledger') {
    kind = 'ledger';
    address = recorded;
    if (!ledgerSigns(record)) reason = 'ledger_record';
  } else if (type === 'remote') {
    kind = 'phone';
    address = recorded;
    if (!address) reason = 'address';
  } else if (type === 'safe') {
    kind = 'safe';
    address = recorded;
    reason = SAFE;
  } else if (!record) {
    kind = 'unknown';
    address = null;
    reason = DEVICE_GONE;
  } else {
    kind = 'unknown';
    address = recorded;
    reason = 'unknown_type';
  }
  if (index > MAX_ACCOUNT && record) reason = 'index';
  return {
    index,
    kind,
    name: typeof record?.name === 'string' ? record.name : null,
    address: address ?? null,
    recorded_address: recorded,
    recorded: Boolean(record),
    can_sign: reason === null,
    reason,
  };
}

const kindOf = (record) =>
  ({ mnemonic: 'vault', ledger: 'ledger', remote: 'phone', safe: 'safe' })[typeof typeOf(record) === 'string' ? typeOf(record) : ''] ??
  'unknown';
const accountIndex = (index) => Number.isInteger(index) && index >= 0 && index <= MAX_INDEX;
// `0` and `-0` are one index.
const keyOf = (index) => (Object.is(index, -0) ? 0 : index);

/** `resolve_all`: every record, in the list's order, with `shadowed` and `duplicate`. */
function resolveAll(meta, options) {
  const records = walletList(meta).filter((record) => isObject(record) && typeof record.index === 'number');
  const counts = new Map();
  for (const record of records) counts.set(keyOf(record.index), (counts.get(keyOf(record.index)) ?? 0) + 1);
  const seen = new Set();
  return records.map((record) => {
    const at = record.index;
    const shadowed = seen.has(keyOf(at));
    seen.add(keyOf(at));
    const duplicate = counts.get(keyOf(at)) > 1;
    let resolved;
    if (accountIndex(at) && !shadowed) {
      resolved = resolveIndex({ ...meta, derivedWallets: [record] }, at, options);
    } else {
      const stored = checksummed(record.address);
      const reason = accountIndex(at) && at <= MAX_ACCOUNT ? 'shadowed' : 'index';
      resolved = {
        index: at,
        kind: kindOf(record),
        name: typeof record.name === 'string' ? record.name : null,
        address: stored,
        recorded_address: stored,
        recorded: true,
        can_sign: false,
        reason,
      };
    }
    return { ...resolved, shadowed, duplicate };
  });
}

/**
 * Why the core sets the file aside, or null for a shape it reads
 * (fc-wallet-state `vault_meta.rs` `check_shape`, `vault-meta-unreadable`):
 * not an object; a list (`derivedWallets`, when truthy) that isn't an
 * array, or holds a record that isn't an object or whose `index` isn't an
 * integer, or a Safe whose truthy `owners` isn't an array; an
 * `activeWalletIndex` that is there, not null, and not an integer.
 */
function unreadableShape(meta) {
  if (!isObject(meta)) return 'not_object';
  const wallets = meta.derivedWallets;
  if (Array.isArray(wallets)) {
    for (const wallet of wallets) {
      if (!isObject(wallet)) return 'record_not_object';
      if (!Number.isInteger(wallet.index)) return 'index_not_integer';
      if (wallet.type === 'safe' && wallet.owners && !Array.isArray(wallet.owners)) return 'owners_not_array';
    }
  } else if (wallets) {
    return 'wallets_not_array';
  }
  const active = meta.activeWalletIndex;
  if (active !== undefined && active !== null && !Number.isInteger(active)) return 'active_not_integer';
  return null;
}

const maySign = (account) => account.can_sign || account.reason === LOCKED;

/** The answer `accounts.resolve` gives for `query` over `meta`. */
function resolveAnswer(meta, query = {}, { unlocked = false, derive = null } = {}) {
  const options = {
    unlocked,
    // The vault's key, never the record's own address: a stale one must
    // show as stale (Codex's eighth look at #1566).
    derive: derive ?? ((index, path) => derivedAddress(index, path)),
  };
  const setAside = meta === SET_ASIDE || (meta !== undefined && meta !== null && unreadableShape(meta) !== null);
  const file = setAside || !isObject(meta) ? undefined : meta;
  const answer = { unlocked, metadata: setAside ? 'set_aside' : file ? 'ok' : 'none' };
  const has = (key) => Object.prototype.hasOwnProperty.call(query, key);
  const keys = Object.keys(query);
  if (keys.some((key) => !['index', 'address', 'prefer_index'].includes(key))) throw coded('invalid_argument', 'unknown member');
  for (const key of ['index', 'prefer_index']) {
    if (has(key) && !accountIndex(query[key])) throw coded('invalid_argument', `${key} is not an account number`);
  }
  if (has('index') && (has('address') || has('prefer_index'))) throw coded('invalid_argument', 'one question');
  if (has('prefer_index') && !has('address')) throw coded('invalid_argument', 'prefer_index without an address');
  if (!has('index') && !has('address')) {
    return {
      ...answer,
      accounts: resolveAll(file, options),
      active_index: typeof file?.activeWalletIndex === 'number' ? file.activeWalletIndex : 0,
    };
  }
  if (has('index')) {
    const index = query.index;
    const account = resolveIndex(file, index, options);
    const named = walletList(file).filter((record) => isObject(record) && record.index === index).length;
    const status = named > 1 ? 'ambiguous' : account.reason === DEVICE_GONE ? 'absent' : 'ok';
    return { ...answer, status, account };
  }
  const wanted = checksummed(query.address);
  if (wanted === null) throw coded('invalid_argument', 'not an address');
  const prefer = has('prefer_index') ? query.prefer_index : null;
  const all = resolveAll(file, options);
  const shared = new Set(all.filter((account) => account.duplicate).map((account) => keyOf(account.index)));
  const isShared = (account) => shared.has(keyOf(account.index));
  const holding = all.filter((account) => account.address !== null && account.address === wanted);
  const candidates = holding.filter((account) => maySign(account) && !isShared(account));
  const blocking = holding.some((account) => isShared(account) && maySign(account));
  const preferredUndecided =
    prefer !== null &&
    all.some((account) => !account.shadowed && account.index === prefer && account.reason === LOCKED && account.address !== wanted);
  const anyUnresolved = all.some((account) => !account.shadowed && account.address === null && account.reason === LOCKED);
  const preferred = prefer === null ? undefined : candidates.find((account) => account.index === prefer);
  const strip = ({ shadowed: _s, duplicate: _d, ...account }) => account;
  let status;
  let account = null;
  if (preferred) [status, account] = ['ok', preferred];
  else if (preferredUndecided) status = 'unavailable';
  else if (candidates.length === 1 && !blocking) [status, account] = ['ok', candidates[0]];
  else if (candidates.length > 0 || blocking) status = 'ambiguous';
  else if (holding.length === 1 && !anyUnresolved) [status, account] = ['ok', holding[0]];
  else if (holding.length > 1) status = 'ambiguous';
  else if (anyUnresolved) status = 'unavailable';
  else status = 'absent';
  return { ...answer, status, account: account ? strip(account) : null };
}

function fakeAccountsCore(source, { moved = true, fail = null, unlocked = false, derive = null } = {}) {
  const calls = [];
  const ask = async (query = {}, caller = null) => {
    calls.push({ query, caller });
    if (fail) throw coded(fail, `accounts.resolve failed: ${fail}`);
    if (!moved) throw coded('not_moved', 'vault_meta is not the core’s yet');
    return resolveAnswer(source(), query, { unlocked: typeof unlocked === 'function' ? unlocked() : unlocked, derive });
  };
  ask.calls = calls;
  return ask;
}

// Whether there is a vault (`vault.status`): `vault`, a value or a
// function; by default there is one.
const vaultOf = (vault) => async () => (typeof vault === 'function' ? vault() : vault) === true;

function accountResolveFor(source, { vault = true, ...options } = {}) {
  const actual = jest.requireActual('../../src/main/wallet/account-resolve');
  const ask = fakeAccountsCore(source, options);
  return { ...actual, ...actual.createAccountResolve(ask, { vaultExists: vaultOf(vault) }), ask };
}

function accountResolveByIndex(recordAt, { records = null, active = null, vault = true, ...options } = {}) {
  const actual = jest.requireActual('../../src/main/wallet/account-resolve');
  let asked = null;
  const ask = fakeAccountsCore(() => {
    if (asked !== null) {
      const record = recordAt(asked);
      return { derivedWallets: record ? [{ ...record, index: asked }] : [], activeWalletIndex: 0 };
    }
    if (!records && active) return { derivedWallets: [], activeWalletIndex: active() };
    if (!records) throw new Error('accountResolveByIndex: this suite gives no list for `{}` or `{ address }`');
    return { derivedWallets: records(), activeWalletIndex: 0 };
  }, options);
  // `ask` reads its source before its first await: `asked` is this question's.
  const byIndex = (query = {}, caller = null) => {
    asked = Number.isInteger(query?.index) ? query.index : null;
    const answer = ask(query, caller);
    asked = null;
    return answer;
  };
  byIndex.calls = ask.calls;
  return { ...actual, ...actual.createAccountResolve(byIndex, { vaultExists: vaultOf(vault) }), ask: byIndex };
}

const metaOf = (records, extra = {}) => ({ derivedWallets: records, activeWalletIndex: 0, ...extra });

module.exports = {
  HARDWARE_INDEX_BASE,
  MAX_ACCOUNT,
  SET_ASIDE,
  checksummed,
  derivedAddress,
  unreadableShape,
  resolveAnswer,
  fakeAccountsCore,
  accountResolveFor,
  accountResolveByIndex,
  metaOf,
};
