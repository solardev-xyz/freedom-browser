/**
 * A file replaced whole, never written in place (freedom-core design 0001,
 * "Writes and durability": the single-file write).
 *
 * For main's files that a crash mid-write must not leave torn, or that
 * another process reads while main writes them:
 *
 * - **Set B**, the settings and caches main keeps (design 0013, "Which
 *   stores", as the user decided Q14 on 2026-11-21): `settings.json`
 *   (settings-store.js), `network-config.json` and `custom-chains.json`
 *   (networks/network-registry.js), `custom-tokens.json`
 *   (token-registry.js), `permissions.json` (permissions/permissions-store.js),
 *   `adblock-allowlist.json` (adblock/allowlist-store.js), a legacy
 *   profile's `external-node-decisions.json`
 *   (profile-external-candidates.js), and the caches `balance-cache.json`
 *   (wallet/balance-cache.js), `chain-catalog.json` (networks/chain-catalog.js,
 *   from chain-catalog-worker.js's thread) and `swarm-browsing-credit.json`
 *   (swarm/browsing-credit-service.js), and `safe-execution-holds.json`
 *   (wallet/safe/execution-holds.js), which SafeTx waits for "Try again".
 *   Each store keeps its own JSON text,
 *   read path and error handling, and logs a write that answers
 *   `durable: false`. A crash mid-save now leaves the old file or the new
 *   one, never a torn one that each store's read would have taken as its
 *   defaults. On POSIX the files become owner-only (0600), which costs
 *   nothing: only Freedom, as this user, opens them. Windows ignores the
 *   mode; there the profile directory's ACL protects them.
 * - **The Radicle home's `config.json`**, whose `node.alias` main rewrites
 *   with the node stopped, under the home's gate (radicle-manager.js's
 *   `writeAlias`; freedom-core design 0008, "Identity changes"). The node's
 *   start right after reads it, so a write that fails must leave the old
 *   file whole.
 * - **The reference dApp store.** From the APR-3 pin on, freedom-cored reads
 *   the four permission files at each of its checks (design 0012, "The files
 *   (Q10)"), and each has since moved to the core, which is its only writer
 *   (`dapp-permissions.json` from APB-2, `swarm-permissions.json` and
 *   `radicle-permissions.json` from APB-3, `x402-permissions.json` from
 *   X402-2). Main writes none of the four, but
 *   test/helpers/reference-dapp-permissions.js, an older build's dApp store,
 *   writes `dapp-permissions.json` through here for the rollback tests. The
 *   core reads a file that doesn't parse as an empty store, so a read must
 *   never see a half-written one.
 *
 * Each write:
 *
 * - **The temp file** is new, in the target's directory, made exclusively
 *   (`wx`, so a name already there, a link included, fails the write instead
 *   of being written through) with mode 0600.
 * - **The order** is 0001's: write the temp file, fsync it, rename it over
 *   the target, then flush the directory. A rename replaces the target's
 *   link itself, never what it points at.
 * - **A failure before the rename** leaves the target as it was, removes the
 *   temp file and throws.
 * - **After the rename, the flush** makes the rename durable: on POSIX an
 *   fsync of the directory; on Windows, which has no directory flush, the
 *   renamed file reopened and flushed (`FlushFileBuffers`, which Node's
 *   fsync calls), as 0001 does. Its failure isn't ignored, and isn't thrown
 *   either, since the new file is already in place: the write returns
 *   `{ durable: false }` (0001's committed-but-not-durable outcome), and the
 *   caller reports it.
 *
 * Synchronous, as the stores that use it are. chain-catalog.js normally
 * writes its ~2 MB cache from its worker thread, so that fsync waits on the
 * worker; only when the worker is unavailable does chain-catalog-host.js
 * run the same refresh, and its fsync, on main.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const FILE_MODE = 0o600;

/** The temp file's name beside `filePath`'s: unique to this write. */
function tempPathFor(filePath) {
  const unique = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  return path.join(path.dirname(filePath), `${path.basename(filePath)}.${unique}.tmp`);
}

/**
 * Makes the rename of `filePath` durable: the directory's entries flushed
 * (POSIX), or the renamed file reopened and flushed (Windows).
 * @returns {boolean} whether the flush succeeded
 */
function flushAfterRename(filePath) {
  const windows = process.platform === 'win32';
  let fd;
  try {
    // FlushFileBuffers needs a handle open for writing.
    fd = windows ? fs.openSync(filePath, 'r+') : fs.openSync(path.dirname(filePath), 'r');
    fs.fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // The flush's outcome is already decided.
      }
    }
  }
}

/**
 * Replaces `filePath` with `data` by a temp file and a rename.
 * @param {string} filePath
 * @param {string} data - written as UTF-8
 * @returns {{ durable: boolean }} `durable: false` when the rename is done but
 *   its flush failed: the new file is in place, and a power loss before the
 *   system writes it back could restore the old one.
 */
function writeFileAtomicSync(filePath, data) {
  const tempPath = tempPathFor(filePath);
  const fd = fs.openSync(tempPath, 'wx', FILE_MODE);
  let renamed = false;
  try {
    try {
      fs.writeFileSync(fd, data, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
    renamed = true;
  } finally {
    if (!renamed) fs.rmSync(tempPath, { force: true });
  }
  return { durable: flushAfterRename(filePath) };
}

module.exports = { writeFileAtomicSync };
