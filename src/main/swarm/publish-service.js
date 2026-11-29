/**
 * Publish Service: freedom://publish's IPC handlers (text, a picked file, a
 * picked folder, upload status, the pickers). Runs in the main process only
 * — the renderer reaches it via IPC.
 *
 * **On the core** (freedom-core design 0015, "Methods main calls", SWM-8;
 * the SWM-6 to SWM-9 plan's PR 8.3; the core is the only Swarm backend):
 * the handlers send main's own `swarm.publish` (core/swarm-own-calls.js):
 * text as one `data` part (inline up to 64 KiB, else main's held bytes), a
 * picked file as one `file` part main streams from the file when the core
 * asks, and a picked folder walked into a `collection` of parts, each
 * streamed from its file, named by its `/`-separated path in the folder.
 * Each carries `history`, so the core keeps the freedom://publish row
 * around the upload itself (`addEntry` before it, `updateEntry` after it,
 * D3), and main writes none of it; a publish that fails before anything is
 * sent (its file or folder can't be read) has its row written through the
 * core's `swarm.history`. `swarm:get-upload-status` is
 * `swarm.upload_status`, within 10 s. The answers are `{ success,
 * reference, bzzUrl, tagUid }`, and the failure texts the service's
 * (`describePublishError`'s "try again shortly", `describePickedPathError`'s
 * `Could not read "<name>" (<code>)`, `needsStorage` for no usable batch).
 * A history row the core can't insert (`history_insert`, core PR K2)
 * rejects the invoke (core/swarm-own-calls.js `HistoryInsertError`); a
 * later write of the row that fails is the core's to retry
 * (`history-retry`), and answers its error (`history_update`) as `{
 * success: false, error }`. A picked folder whose parts don't fit one
 * request frame (1 MiB; tens of thousands of files) is refused before
 * anything is sent, `FOLDER_TOO_LARGE_MESSAGE`, its row failed.
 */

const fs = require('fs');
const path = require('path');
const { ipcMain, dialog, BrowserWindow } = require('electron');
const { isNoUsableBatchError } = require('./batch-errors');
const publishHistory = require('./publish-history');
const { isPrivateWebContents } = require('../private/private-windows');
const log = require('electron-log');
const { isBatchNotYetKnownError, BATCH_NOT_YET_KNOWN_MESSAGE } = require('./ant-storage-api');
const { createPickTokenStore } = require('./publish-pick-tokens');
// Main's own calls on the core (core/swarm-own-calls.js), loaded with their
// first call.
const coreCalls = () => require('../core/swarm-own-calls');

/** `swarm:get-upload-status`'s bound on the core, as bee-js's `tag.get` had it. */
const UPLOAD_STATUS_MS = 10_000;

/**
 * What freedom://publish answers on the core for a picked folder whose
 * `swarm.publish` params don't fit one request frame (1 MiB; each file is
 * a part named in them): refused before anything is sent, its row failed
 * with this text. On js bee-js uploads it. A named difference until the
 * user decides between a designed folder limit on both backends and a
 * parts list streamed through the core.
 */
const FOLDER_TOO_LARGE_MESSAGE = 'This folder has too many files to publish through the core';

// What the user reads when a publish fails. A batch bought moments ago that
// storer peers have not synced yet gets a "try again shortly" sentence
// instead of the node's raw pushsync error.
function describePublishError(err) {
  return isBatchNotYetKnownError(err?.message) ? BATCH_NOT_YET_KNOWN_MESSAGE : err?.message;
}

// The failed-publish IPC result. `needsStorage` tells freedom://publish to
// offer the publish setup: no batch had room for the upload.
function publishFailure(err, message = describePublishError(err)) {
  const failure = { success: false, error: message };
  if (isNoUsableBatchError(err)) failure.needsStorage = true;
  return failure;
}

// A picked path's absolute location never reaches the renderer (S-7): only
// its basename, which swarm:pick-* already handed back. Node's fs errors
// (ENOENT/EACCES from stat or the read stream, e.g. the file was deleted or
// its permissions changed between pick and publish) carry the full path in
// err.message, so those are reported by basename and error code instead.
function describePickedPathError(err, pickedPath) {
  if (err && typeof err.code === 'string' && typeof err.syscall === 'string') {
    const name = path.basename(err.path || pickedPath);
    return `Could not read "${name}" (${err.code})`;
  }
  const message = describePublishError(err);
  return typeof message === 'string' ? message.split(pickedPath).join(path.basename(pickedPath)) : message;
}

// Sentinel for user-initiated publishes (text/file/directory triggered from
// the freedom://publish UI). dApp-driven publishes pass their actual origin.
const USER_ORIGIN = 'freedom://publish';

/** The IPC answer for a publish the core made: the reference's fields. */
function publishedOnCore(result) {
  return {
    success: true,
    reference: result.reference,
    bzzUrl: `bzz://${result.reference}`,
    tagUid: result.tag_uid,
  };
}

/**
 * The row of a freedom://publish upload that failed on the core's backend
 * before `swarm.publish` was sent (its text not readable as bytes, its
 * file or folder not read, a folder past one frame): the core's
 * `swarm.history` `add` and `update`,
 * as `shell` (publish-history.js `coreOps`), the row the handler keeps on
 * `js`, where it is written before the upload. `message` is its text.
 */
async function unsentRowOnCore(type, name, message) {
  const row = await publishHistory.coreOps.addEntry({
    type,
    name,
    status: 'uploading',
    origin: USER_ORIGIN,
  });
  await publishHistory.coreOps.updateEntry(row.id, { status: 'failed', errorMessage: message });
}

/**
 * The bytes of `swarm.publish`'s one `data` part: a string's UTF-8, or a
 * buffer's own bytes, as `publishData`'s `Buffer.byteLength` and bee-js
 * read them; anything else throws what `Buffer.byteLength` throws.
 */
function dataBytes(data) {
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  Buffer.byteLength(data);
  throw new TypeError('The data must be a string or bytes');
}

/**
 * A core publish's failure, rethrown where its history row wasn't
 * inserted (core/swarm-own-calls.js `HistoryInsertError`): js's `addEntry`
 * throws before the handler's `try`, so the invoke rejects there, as here.
 */
function rethrowRowInsert(err) {
  if (err instanceof coreCalls().HistoryInsertError) throw err;
}

/** `swarm:publish-data` on the core's backend. */
async function publishDataOnCore(data) {
  let bytes;
  try {
    bytes = dataBytes(data);
  } catch (err) {
    log.error('[PublishService] Failed to publish data:', err.message);
    await unsentRowOnCore('data', 'Text', err.message);
    return publishFailure(err);
  }
  try {
    const result = await coreCalls().swarmOwnCalls().publish({
      kind: 'data',
      parts: [{ bytes }],
      deferred: false,
      history: { type: 'data', name: 'Text' },
    });
    return publishedOnCore(result);
  } catch (err) {
    rethrowRowInsert(err);
    log.error('[PublishService] Failed to publish data:', err.message);
    return publishFailure(err);
  }
}

/** `swarm:publish-file` on the core's backend, for the picked `filePath`. */
async function publishFileOnCore(filePath, name) {
  let size;
  try {
    ({ size } = fs.statSync(filePath));
  } catch (err) {
    log.error('[PublishService] Failed to publish file:', err.message);
    const message = describePickedPathError(err, filePath);
    await unsentRowOnCore('file', name, message);
    return publishFailure(err, message);
  }
  try {
    const result = await coreCalls().swarmOwnCalls().publish({
      kind: 'file',
      parts: [{ file: filePath, size }],
      name,
      deferred: true,
      history: { type: 'file', name },
    });
    return publishedOnCore(result);
  } catch (err) {
    rethrowRowInsert(err);
    log.error('[PublishService] Failed to publish file:', err.message);
    return publishFailure(err, describePickedPathError(err, filePath));
  }
}

/** `swarm:publish-directory` on the core's backend, for the picked `dirPath`. */
async function publishDirectoryOnCore(dirPath, name) {
  let files;
  try {
    files = await coreCalls().walkDirectory(dirPath);
  } catch (err) {
    log.error('[PublishService] Failed to publish directory:', err.message);
    const message = describePickedPathError(err, dirPath);
    await unsentRowOnCore('directory', name, message);
    return publishFailure(err, message);
  }
  const spec = {
    kind: 'collection',
    parts: files.map(({ path: entry, file, size }) => ({ path: entry, file, size })),
    deferred: true,
    history: { type: 'directory', name },
  };
  // Its params name every file: past one request frame it is refused
  // here, unsent, its row failed as the other unsent failures' are.
  if (!coreCalls().publishFits(spec)) {
    log.error('[PublishService] Failed to publish directory:', FOLDER_TOO_LARGE_MESSAGE);
    await unsentRowOnCore('directory', name, FOLDER_TOO_LARGE_MESSAGE);
    return { success: false, error: FOLDER_TOO_LARGE_MESSAGE };
  }
  try {
    const result = await coreCalls().swarmOwnCalls().publish(spec);
    return publishedOnCore(result);
  } catch (err) {
    rethrowRowInsert(err);
    log.error('[PublishService] Failed to publish directory:', err.message);
    return publishFailure(err, describePickedPathError(err, dirPath));
  }
}

/**
 * Register IPC handlers for publish operations.
 *
 * SECURITY INVARIANT — INTERNAL CALLERS ONLY
 * ==========================================
 * These handlers (swarm:publish-data/file/directory, swarm:pick-file/directory,
 * swarm:get-upload-status, swarm:get-stamps, swarm:get-publish-history,
 * swarm:clear-publish-history) publish the user's own files and bypass the
 * per-origin permission model that guards window.swarm.* for arbitrary pages.
 *
 * swarm:publish-file / swarm:publish-directory never take a filesystem path:
 * they take only a pick token minted by swarm:pick-file / swarm:pick-directory
 * for the same sender (see publish-pick-tokens.js), so even a script injected
 * into an internal page can publish nothing the user did not just choose in a
 * native dialog.
 *
 * They MUST only be reachable from trusted internal contexts:
 *
 *   - The shell renderer (Freedom's own UI) via src/main/preload.js, which
 *     is not injected into webviews.
 *   - Internal app pages opened in a webview: webview-preload.js wraps
 *     freedomAPI.swarm.* in guardInternal(), which calls isInternalPage().
 *     That allows only bundled pages loaded as file: URLs whose pathname ends
 *     with /pages/<file> for a whitelisted file from internal-pages.json
 *     (e.g. publish.html for freedom://publish in the address bar). Arbitrary
 *     https://, bzz://, etc. in the webview does not pass the guard.
 *
 * Arbitrary web content MUST NOT be able to reach these handlers — it must
 * go through page/page-swarm.js (window.swarm.*), which enforces origin
 * permissions, size limits, and pre-flight checks.
 *
 * If you add a new handler here, preserve this invariant: never expose it
 * to webview-preload.js without guardInternal(), and never to arbitrary
 * pages at all.
 */
function registerPublishIpc() {
  // PRIVATE MODE GUARD (publish history): publishing is unavailable from
  // private windows — every publish writes a publish-history row (and mints
  // durable network state tied to the profile identity), which contradicts
  // the private-window promise of leaving no local trace.
  const PRIVATE_PUBLISH_ERROR = {
    success: false,
    error: 'Publishing is unavailable in private windows',
  };
  const isPrivateSender = (event) => isPrivateWebContents(event?.sender);

  // One-time, short-lived, sender-bound pick tokens (S-7, #660).
  const pickTokens = createPickTokenStore();
  const trackedSenders = new WeakSet();
  const revokeOnDestroy = (sender) => {
    if (trackedSenders.has(sender) || typeof sender?.once !== 'function') return;
    trackedSenders.add(sender);
    const senderId = sender.id;
    sender.once('destroyed', () => pickTokens.revokeSender(senderId));
  };
  const PICK_EXPIRED_ERROR = 'That selection is no longer valid. Choose the file or folder again.';
  const redeemPick = (event, token, kind) => {
    if (!token || typeof token !== 'string') {
      return { error: kind === 'file' ? 'Choose a file to publish' : 'Choose a folder to publish' };
    }
    const result = pickTokens.redeem(token, { kind, senderId: event?.sender?.id });
    return result.error ? { error: PICK_EXPIRED_ERROR } : result;
  };

  ipcMain.handle('swarm:publish-data', async (event, data) => {
    if (isPrivateSender(event)) return PRIVATE_PUBLISH_ERROR;
    if (!data && data !== '') {
      return { success: false, error: 'Data is required' };
    }
    return publishDataOnCore(data);
  });

  ipcMain.handle('swarm:publish-file', async (event, token) => {
    if (isPrivateSender(event)) return PRIVATE_PUBLISH_ERROR;
    const redeemed = redeemPick(event, token, 'file');
    if (redeemed.error) return { success: false, error: redeemed.error };
    const filePath = redeemed.path;
    if (!fs.existsSync(filePath)) {
      return { success: false, error: `File not found: ${path.basename(filePath)}` };
    }
    const name = path.basename(filePath);
    return publishFileOnCore(filePath, name);
  });

  ipcMain.handle('swarm:publish-directory', async (event, token) => {
    if (isPrivateSender(event)) return PRIVATE_PUBLISH_ERROR;
    const redeemed = redeemPick(event, token, 'directory');
    if (redeemed.error) return { success: false, error: redeemed.error };
    const dirPath = redeemed.path;
    // statSync can still throw if the folder vanishes after existsSync; a
    // thrown error would reject the invoke with the absolute path in it.
    let isDir;
    try {
      isDir = fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      return { success: false, error: `Directory not found: ${path.basename(dirPath)}` };
    }
    const name = path.basename(dirPath);
    return publishDirectoryOnCore(dirPath, name);
  });

  ipcMain.handle('swarm:get-upload-status', async (_event, tagUid) => {
    try {
      if (!tagUid || typeof tagUid !== 'number') {
        return { success: false, error: 'Tag UID is required' };
      }
      const status = await coreCalls().swarmOwnCalls().uploadStatus(tagUid, {
        signal: AbortSignal.timeout(UPLOAD_STATUS_MS),
      });
      return { success: true, ...status };
    } catch (err) {
      log.error('[PublishService] Failed to get upload status:', err.message);
      return { success: false, error: err.message };
    }
  });

  // The pickers answer with a token, never the chosen path: the path stays
  // here until the same sender spends the token on a publish.
  const pickHandler = (kind) => async (event) => {
    try {
      const senderId = event?.sender?.id;
      if (!Number.isInteger(senderId)) {
        return { success: false, error: 'Unknown sender' };
      }
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
      const result = await dialog.showOpenDialog(win, {
        properties: [kind === 'file' ? 'openFile' : 'openDirectory'],
        title: kind === 'file' ? 'Select a file to publish' : 'Select a folder to publish',
      });
      if (result.canceled || !result.filePaths?.length) {
        return { success: true, token: null };
      }
      const pickedPath = result.filePaths[0];
      revokeOnDestroy(event.sender);
      const token = pickTokens.mint({ path: pickedPath, kind, senderId });
      return { success: true, token, name: path.basename(pickedPath) };
    } catch (err) {
      log.error(`[PublishService] ${kind === 'file' ? 'File' : 'Directory'} picker failed:`, err.message);
      return { success: false, error: err.message };
    }
  };

  ipcMain.handle('swarm:pick-file', pickHandler('file'));
  ipcMain.handle('swarm:pick-directory', pickHandler('directory'));

  log.info('[PublishService] IPC handlers registered');
}

module.exports = {
  registerPublishIpc,
  FOLDER_TOO_LARGE_MESSAGE,
  USER_ORIGIN,
};
