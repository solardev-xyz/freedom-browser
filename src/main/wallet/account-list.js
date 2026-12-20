/**
 * The account list file (#1037): every wallet account's name and address,
 * plus the public details it takes to bring the account back on another
 * computer or after a reinstall. Never a key, the recovery phrase or its
 * passphrase, so the file can't restore funds on its own.
 *
 *   {
 *     "format": "freedom-account-list",
 *     "version": 1,
 *     "accounts": [
 *       { "type": "mnemonic", "name": "Main Wallet", "address": "0x…", "path": "m/44'/60'/0'/0/0" },
 *       { "type": "ledger", "name": "Ledger 1", "address": "0x…", "path": "44'/60'/0'/0/0" },
 *       { "type": "remote", "name": "Phone 1", "address": "0x…" },
 *       { "type": "safe", "name": "Joint", "address": "0x…",
 *         "owners": ["0x…", "0x…"], "threshold": 1, "saltNonce": "…" }
 *     ]
 *   }
 *
 * Safe owners are addresses, because wallet indexes only mean something on
 * the computer that made them. A Ledger's path is there for the user; import
 * never adds a device account.
 *
 * Importing goes through a session: main reads the file the user picked, and
 * the renderer only ever holds a token for it, so what gets imported is the
 * file that was previewed, read by main. The session also remembers which
 * Safes a preview showed as ones the import adds or keeps: as in main
 * (#1121's checked Safes), a Safe no preview showed that way is held back
 * from the import, even if the wallet has changed since so that the core
 * would now add it.
 *
 * What may be taken from a file is the identity core's (freedom-core design
 * 0013, "An account list file"): main reads the file's envelope and hands its
 * accounts to `accounts.preview_import` and `accounts.import`, which check
 * each one (the rest of the reference's `parseAccountList`, the paths
 * among it), work out each Safe's address from its owners, and plan the
 * import against the wallet list (`planAccountListImport`). A list the core
 * refuses is refused whole, with its code, INVALID_ACCOUNT_LIST.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const nativeDialogs = require('../windows/native-dialogs');
const { getAddress } = require('ethers');

const {
  WALLET_TYPES,
  getDerivedWallets,
  previewAccountListImport,
  applyAccountListImport,
} = require('../identity-manager');

const ACCOUNT_LIST_FORMAT = 'freedom-account-list';
const ACCOUNT_LIST_VERSION = 1;
const INVALID_ACCOUNT_LIST = 'INVALID_ACCOUNT_LIST';

// A list this size is far beyond any real wallet; the limits only keep a
// stray large file from being read into memory and planned.
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_ACCOUNTS = 1000;
const MAX_SESSIONS = 4;

const FILE_FILTERS = [{ name: 'Account list', extensions: ['json'] }];

function invalidAccountList() {
  const err = new Error("This file isn't an account list from Freedom");
  err.code = INVALID_ACCOUNT_LIST;
  return err;
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// ============================================
// Export
// ============================================

/**
 * The account list for these wallets.
 *
 * @param {Array<Object>} wallets - From getDerivedWallets
 * @returns {{format: string, version: number, accounts: Array<Object>}}
 */
function buildAccountList(wallets) {
  const addressOf = new Map(wallets.map((wallet) => [wallet.index, wallet.address]));
  const accounts = [];
  for (const wallet of wallets) {
    // Only a pre-multi-wallet record, read while locked, has no address yet.
    if (!wallet.address) continue;
    const account = {
      type: wallet.type,
      name: wallet.name?.trim() || 'Unnamed account',
      address: getAddress(wallet.address),
    };
    if (wallet.type === WALLET_TYPES.MNEMONIC) {
      account.path = wallet.path || `m/44'/60'/${wallet.index}'/0/0`;
    } else if (wallet.type === WALLET_TYPES.LEDGER && wallet.path) {
      account.path = wallet.path;
    } else if (wallet.type === WALLET_TYPES.SAFE) {
      const owners = (wallet.owners || []).map((index) => addressOf.get(index));
      // An owner can't be deleted while its Safe exists; a Safe whose owners
      // are gone anyway couldn't be imported, so it isn't exported either.
      if (owners.length === 0 || owners.some((owner) => !owner)) continue;
      account.owners = owners.map((owner) => getAddress(owner));
      account.threshold = wallet.threshold;
      account.saltNonce = wallet.saltNonce;
    }
    accounts.push(account);
  }
  return { format: ACCOUNT_LIST_FORMAT, version: ACCOUNT_LIST_VERSION, accounts };
}

/** `freedom-accounts-2026-11-08.json`, by the local date. */
function defaultFileName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `freedom-accounts-${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}.json`;
}

/**
 * Ask where to save the account list, and save it.
 *
 * @param {Electron.BrowserWindow|null} win - Window the save dialog belongs to
 * @returns {Promise<{canceled: true}|{fileName: string, count: number}>}
 */
async function exportAccountList(win) {
  const list = buildAccountList(await getDerivedWallets());
  if (list.accounts.length === 0) {
    throw new Error('There are no accounts to export');
  }
  const options = {
    title: 'Export Account List',
    defaultPath: path.join(app.getPath('downloads'), defaultFileName()),
    filters: FILE_FILTERS,
  };
  const result = win
    ? await nativeDialogs.showSaveDialog(win, options)
    : await nativeDialogs.showSaveDialog(options);
  if (result.canceled || !result.filePath) {
    return { canceled: true };
  }
  await replaceFile(result.filePath, `${JSON.stringify(list, null, 2)}\n`);
  return { fileName: path.basename(result.filePath), count: list.accounts.length };
}

/**
 * Write `text` to `target` without ever leaving it empty or half written:
 * into a new file beside it, flushed, then renamed over it. A failed write
 * leaves the earlier file as it was. Choosing a symbolic link replaces the
 * link with the list; the file it pointed to is left alone.
 *
 * @param {string} target
 * @param {string} text
 */
async function replaceFile(target, text) {
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.${crypto.randomUUID()}.tmp`
  );
  let handle;
  try {
    handle = await fs.promises.open(temp, 'wx');
    await handle.writeFile(text, 'utf-8');
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.promises.rename(temp, target);
  } catch (err) {
    await handle?.close().catch(() => {});
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

// ============================================
// Import
// ============================================

// The members an account of the list may have; the core reads no other, so
// none other is sent.
const ACCOUNT_MEMBERS = ['type', 'name', 'address', 'path', 'owners', 'threshold', 'saltNonce'];

/** An account as the core takes it: its known members, as the file has them. */
function accountMembers(entry) {
  if (!isPlainObject(entry)) return entry;
  return Object.fromEntries(
    ACCOUNT_MEMBERS.filter((name) => Object.hasOwn(entry, name)).map((name) => [name, entry[name]])
  );
}

/**
 * Read an account list's envelope. Anything that isn't a list made by
 * Freedom is refused as a whole, so a damaged file never half-imports; the
 * accounts themselves are the core's to check (`checkedAccounts`).
 *
 * @param {string} text - File contents
 * @returns {Array<Object>} The file's accounts, their known members only
 * @throws {Error} code INVALID_ACCOUNT_LIST
 */
function parseAccountList(text) {
  let data;
  try {
    // A file edited and saved on Windows often starts with a byte-order mark
    // (PowerShell's `Set-Content -Encoding utf8`, Notepad's "UTF-8 with BOM"),
    // which reading as UTF-8 keeps and JSON.parse refuses (#1489).
    data = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text);
  } catch {
    throw invalidAccountList();
  }
  if (
    !isPlainObject(data) ||
    data.format !== ACCOUNT_LIST_FORMAT ||
    data.version !== ACCOUNT_LIST_VERSION ||
    !Array.isArray(data.accounts) ||
    data.accounts.length === 0 ||
    data.accounts.length > MAX_ACCOUNTS
  ) {
    throw invalidAccountList();
  }
  return data.accounts.map(accountMembers);
}

/** The core's refusal of a list, as this module's. */
function asListError(err) {
  if (err?.code === INVALID_ACCOUNT_LIST) throw invalidAccountList();
  throw err;
}

// token -> { accounts, fileName, shownSafes, safeRows }
//   shownSafes: lowercased addresses of the Safes a preview showed as added
//     or kept (any kind but `skip`), for the rest of the session
//   safeRows: each Safe's row in the latest preview, by lowercased address
const sessions = new Map();

function openSession(accounts, fileName) {
  const token = crypto.randomUUID();
  sessions.set(token, { accounts, fileName, shownSafes: new Set(), safeRows: new Map() });
  while (sessions.size > MAX_SESSIONS) {
    sessions.delete(sessions.keys().next().value);
  }
  return token;
}

function getSession(token) {
  const session = sessions.get(token);
  if (!session) {
    throw new Error('This import has ended. Choose the file again.');
  }
  return session;
}

/**
 * Ask for an account list file and read it.
 *
 * @param {Electron.BrowserWindow|null} win - Window the open dialog belongs to
 * @returns {Promise<{canceled: true}|{token: string, fileName: string, count: number}>}
 * @throws {Error} code INVALID_ACCOUNT_LIST
 */
async function openAccountList(win) {
  const options = {
    title: 'Import Account List',
    properties: ['openFile'],
    filters: FILE_FILTERS,
  };
  const result = win
    ? await nativeDialogs.showOpenDialog(win, options)
    : await nativeDialogs.showOpenDialog(options);
  const filePath = result.filePaths?.[0];
  if (result.canceled || !filePath) {
    return { canceled: true };
  }
  const accounts = parseAccountList(await readListFile(filePath));
  // The core checks every account now, so a list it refuses never opens.
  await previewAccountListImport(accounts).catch(asListError);
  const fileName = path.basename(filePath);
  return { token: openSession(accounts, fileName), fileName, count: accounts.length };
}

/**
 * Read the picked file, at most MAX_FILE_BYTES of it. One open handle is
 * checked and read, so the file can't be swapped or grown between the check
 * and the read. Opened without blocking, so a FIFO is refused rather than
 * waited on (a regular file reads the same either way).
 *
 * @param {string} filePath
 * @returns {Promise<string>}
 * @throws {Error} code INVALID_ACCOUNT_LIST
 */
async function readListFile(filePath) {
  const handle = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0)
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
      throw invalidAccountList();
    }
    // One byte more than allowed tells a file that grew after the check.
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_FILE_BYTES) {
      throw invalidAccountList();
    }
    return buffer.toString('utf-8', 0, length);
  } finally {
    await handle.close();
  }
}

const isSafe = (account) => account?.type === WALLET_TYPES.SAFE;
const addressKey = (value) => (typeof value === 'string' ? value.toLowerCase() : '');

/**
 * What importing the opened file would do now (the core's plan, each Safe's
 * address worked out from its owners).
 *
 * @param {string} token - From openAccountList
 * @returns {Promise<{fileName: string, count: number, rows: Array<Object>}>}
 */
async function previewImport(token) {
  const session = getSession(token);
  const rows = await previewAccountListImport(session.accounts).catch(asListError);
  const safes = new Set(session.accounts.filter(isSafe).map((safe) => addressKey(safe.address)));
  for (const row of rows) {
    const key = addressKey(row?.address);
    if (!safes.has(key)) continue;
    session.safeRows.set(key, row);
    if (row.kind !== 'skip') session.shownSafes.add(key);
  }
  return { fileName: session.fileName, count: session.accounts.length, rows };
}

/**
 * Import the opened file, planned again over the wallet list as it is now.
 * Safes no preview showed as added or kept are held back (main's checked
 * Safes), so the import never adds a Safe the preview didn't show; they come
 * back as skipped, with the reason their preview gave.
 *
 * @param {string} token - From openAccountList
 * @returns {Promise<{rows: Array<Object>}>}
 */
async function importAccountList(token) {
  const session = getSession(token);
  const heldBack = (account) =>
    isSafe(account) && !session.shownSafes.has(addressKey(account.address));
  const sent = session.accounts.filter((account) => !heldBack(account));
  // The core takes a list of at least one account.
  const planned = sent.length ? await applyAccountListImport(sent).catch(asListError) : [];
  sessions.delete(token);
  if (sent.length === session.accounts.length) return { rows: planned };
  const byAddress = new Map(planned.map((row) => [addressKey(row?.address), row]));
  const rows = session.accounts.map((account) => {
    if (!heldBack(account)) return byAddress.get(addressKey(account.address));
    const shown = session.safeRows.get(addressKey(account.address));
    return shown
      ? { ...shown, kind: 'skip' }
      : {
          kind: 'skip',
          reason: 'safe-unchecked',
          name: account.name,
          address: account.address,
          type: account.type,
        };
  });
  return { rows: rows.filter(Boolean) };
}

module.exports = {
  ACCOUNT_LIST_FORMAT,
  ACCOUNT_LIST_VERSION,
  INVALID_ACCOUNT_LIST,
  buildAccountList,
  defaultFileName,
  parseAccountList,
  exportAccountList,
  openAccountList,
  previewImport,
  importAccountList,
};
