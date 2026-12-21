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
 *   while unlocked: by default the record's own address, else one of the
 *   index's own, `derivedAddress`).
 * - `fakeAccountsCore(source, options)`: `ask(query, caller)`, as
 *   core/vault-backend.js `accounts.resolve` answers, over `source()`'s
 *   meta, read at each request; `options.moved` false answers `not_moved`
 *   (before the metadata handoff), `options.fail` a code every request
 *   fails with (`storage`), `options.unlocked` a value or a function.
 *   `calls` records each query.
 * - `accountResolveFor(source, options)`: account-resolve.js over that
 *   fake (its `createAccountResolve`), for a suite's `jest.mock`.
 * - `accountResolveByIndex(recordAt, options)`: the same for a suite that
 *   says its accounts one index at a time (a `getWalletRecord(index)`
 *   mock): `{ index }` is answered over the one record `recordAt(index)`
 *   gives, at that index; `{}` and `{ address }` over `options.records()`,
 *   the whole list, where the suite gives one.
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
function derivedAddress(index, path = null) {
  return getAddress(`0x${keccak256(toUtf8Bytes(`vault:${index}:${path ?? ''}`)).slice(26)}`);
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

const VAULT_PATH = /^m\/44'\/60'\/(0|[1-9][0-9]{0,9})'\/(0|[1-9][0-9]{0,9})\/(0|[1-9][0-9]{0,9})$/;
const LEDGER_PATHS = [/^44'\/60'\/(0|[1-9][0-9]{0,9})'\/0\/0$/, /^44'\/60'\/0'\/(0|[1-9][0-9]{0,9})$/];

/** `vault_key`: whether the vault signs for `index` (null), or its refusal. */
function vaultKeyRefusal(meta, index) {
  const hardware = index >= HARDWARE_INDEX_BASE;
  const record = recordAt(meta, index);
  if (!record) return hardware ? DEVICE_GONE : null;
  if (record.type === 'safe') return SAFE;
  if (record.type !== 'mnemonic') return ON_DEVICE;
  const path = record.path ?? null;
  if (hardware && path === null) return ON_DEVICE;
  if (path !== null && !(typeof path === 'string' && VAULT_PATH.test(path))) return PATH;
  return null;
}

function ledgerSigns(record) {
  return (
    typeof record.path === 'string' &&
    LEDGER_PATHS.some((form) => form.test(record.path)) &&
    checksummed(record.address) !== null
  );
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
      const derived = checksummed(derive(index, record?.path ?? null, record));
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
    derive: derive ?? ((index, path, record) => checksummed(record?.address) ?? derivedAddress(index, path)),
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

function accountResolveFor(source, options = {}) {
  const actual = jest.requireActual('../../src/main/wallet/account-resolve');
  const ask = fakeAccountsCore(source, options);
  return { ...actual, ...actual.createAccountResolve(ask), ask };
}

function accountResolveByIndex(recordAt, { records = null, ...options } = {}) {
  const actual = jest.requireActual('../../src/main/wallet/account-resolve');
  let asked = null;
  const ask = fakeAccountsCore(() => {
    if (asked !== null) {
      const record = recordAt(asked);
      return { derivedWallets: record ? [{ ...record, index: asked }] : [], activeWalletIndex: 0 };
    }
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
  return { ...actual, ...actual.createAccountResolve(byIndex), ask: byIndex };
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
