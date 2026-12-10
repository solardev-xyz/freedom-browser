/**
 * Remote-signer bridge: main's relay of every phone job to the window's
 * phone panel (freedom-core design 0012, "The phone panel (PHN-3)").
 *
 * The openlv session runs in the phone panel, a view main owns in each
 * chrome window (./phone-panel.js), never in the chrome. Every phone
 * signature and payment is a job of the identity core (design 0012,
 * PHN-1/PHN-2): the core opens it (`phone.job`, or a Safe step's
 * `safe.sign_owner` / `safe.message_sign`) for a checked authorization and
 * the panel's webContents as `target`; this bridge relays the core's request
 * to the panel under the core's job id, reports `phone.sent`, and hands the
 * phone's answer to the core (`phone.result`), which checks it against what
 * the job bound. Main has two jobs of its own beside them, with no core
 * job: its account check (#1078, ./account-proof.js, `requestAccountCheck`)
 * and the chrome's connect call (`remote-signer:connect`, the phone's
 * `eth_requestAccounts`).
 *
 * The panel's channels (phone-panel.js `CHANNELS`):
 *   main -> panel  'phone:job'   { jobId, kind, method, params, chain?, purpose?, relays }
 *   main -> panel  'phone:abort' { jobId }: main ended the job
 *   main -> panel  'phone:show'  { jobId, theme }: the job the panel shows
 *   panel -> main  'phone:request-sent' { jobId } -> { allowed }, before the
 *                  request goes to the phone
 *   panel -> main  'phone:response' { jobId, attempt, result | error }
 *   panel -> main  'phone:qr' { jobId, uri } -> { dataUrl, bridgeUrl } | { error }
 * Each is taken only from the panel the job went to: the IPC sender policy
 * admits only the panel's document, phone-panel.js `senderOf` only the
 * exact view main made, and `jobOf` only that job's panel. The core's
 * `sender` is the panel's webContents id, from `event.sender.id`, never the
 * message's, and the core refuses any other (`wrong_sender`).
 *
 * The chrome's channels: `remote-signer:connect` (-> `{ accounts }` |
 * `{ error }`) and `remote-signer:connect-cancel`, for its own window only.
 * The chrome never holds a signing job's, a payment's or a Safe owner's
 * job's request or answer, nor any session's URI; it gets a connect job's
 * answer, the phone's accounts, by design.
 *
 * **The connect answer main keeps** (design 0012, "One scan"): the accounts
 * the phone answered to a window's latest connect job, for 10 minutes, are
 * the only addresses `wallet:add-remote-wallet` adds for that window
 * (`addFromConnectAnswer`, identity-manager.js `addRemoteWallet`). Main
 * heard them in its own panel, so the chrome can't plant an address the
 * phone didn't answer, and adding opens no phone job. The answer goes once
 * it has added an account (the core's write succeeded: a failed write
 * leaves it for a retry, within its 10 minutes), when a new connect job
 * starts in the window, and when the window's panel goes (its window
 * closed, or its renderer went).
 *
 * **Which job the panel shows** (design 0012, "Which job shows"): three
 * tiers, first in, first out within each: (1) the core's jobs, (2) main's
 * account checks, (3) connect jobs. A job shows only while no job of a
 * higher tier is open; starting, replacing, refusing or ending a lower
 * tier's job never hides, settles or reorders a higher one, and a new job
 * never moves an older one of its tier. Per window: one account check
 * (another is refused REMOTE_BUSY at once, nothing started), one connect job
 * (a second call ends the first), and one Safe owner's phone step that the
 * chrome started (`withChromeSafeStep`; another is refused REMOTE_BUSY at
 * once, nothing opened and no Safe held).
 *
 * A payment that reached the phone may have been sent: the phone signs and
 * broadcasts it itself. Once its request was allowed, its lost answer
 * (main's timeout, a dropped session, the user closing the panel) is
 * REMOTE_OUTCOME_UNKNOWN, never a failure (freedom-core design 0005,
 * "Retrying an intent"). So is any error the phone answers with, except the
 * explicit refusals that mean the wallet didn't run the request (EIP-1193
 * 4001 rejected, 4100 unauthorized, 4200 unsupported).
 *
 * Every rejection also says whether the request reached the phone
 * (`requestDelivered`) and whether another attempt of the job may have
 * (`otherAttemptDelivered`), for callers that journal an irreversible send
 * (`isRemoteSendProvablyUnsent` in ./errors.js).
 *
 * The job goes to the panel of the window that asked, with the approvals
 * document on (getTargetWindow); otherwise to the focused window's.
 *
 * **Lifecycle:** when a panel's window closes or its renderer goes, main
 * ends each of its jobs at once (`endPanelJobs`): a core job through
 * `endCoreJob` with REMOTE_NO_UI (the core's reply decides; a payment that
 * may have left is REMOTE_OUTCOME_UNKNOWN), main's account check and a
 * connect call with REMOTE_NO_UI. Main's backstop, min(5 minutes,
 * `expires_in_ms`), ends a job that waits too long.
 *
 * A Safe owner's job (freedom-core design 0016, "Phone owners") is opened by
 * the Safe's own step with the `target` main names (`phoneTarget`), and
 * relayed with `relayPhoneJob`, under the same IPC, sender checks and
 * backstop. The core answers such a job's `phone.result` with the board's
 * or session's state, `{ state }`, and refuses it with the Safe's own codes,
 * which the caller reads (`refusalOf`). `endPhoneRelay` ends main's relay of
 * a job early (a page's Safe message cancelled while its phone waits).
 */

const { randomUUID } = require('crypto');

const { ipcMain, BrowserWindow } = require('electron');

const { REMOTE_ERROR_CODES, UNREADABLE_ANSWER, createRemoteError, mapRemoteRpcError } = require('./errors');
const { requestWindowId } = require('../../windows/request-window');
const { isApprovalsDocumentEnabled } = require('../../approvals/approvals-document');
const { CHANNELS, relaysFrom } = require('./phone-panel');

// Scanning a QR and confirming on a phone is slow; the panel's session
// enforces its own (shorter) protocol timeouts — this is the backstop.
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

// The bridge page's origin: the dual-purpose QR sends phones without an
// openlv-native wallet there (solardev-xyz/freedom-bridge). The session
// secret rides in the URL's fragment, which browsers never send to a server.
const BRIDGE_ORIGIN = 'https://bridge.freedom.baby';

// A session URI the panel may have drawn: `openlv://`, printable ASCII, at
// most 2,048 characters.
const MAX_URI_LENGTH = 2048;
const SESSION_URI = /^openlv:\/\/[\x21-\x7e]+$/;

// What a phone answers a connect job with: 1 to 20 addresses.
const MAX_CONNECT_ACCOUNTS = 20;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// How long a window's connect answer may add an account: enough to name it
// (design 0012, "One scan").
const CONNECT_ANSWER_MS = 10 * 60 * 1000;

// The panel's tiers (design 0012, "Which job shows").
const TIER = Object.freeze({ CORE: 1, CHECK: 2, CONNECT: 3 });

/**
 * jobId -> { kind: 'core' | 'check' | 'connect', tier, seq, panel, windowId,
 * resolve, reject, timer, method, requestSent }, and for the core's jobs
 * `core: true` and `answering` (an answer is with the core).
 */
const pendingJobs = new Map();
let lastSeq = 0;

// Window ids with a Safe owner's phone step the chrome started.
const chromeSafeSteps = new Set();

/**
 * windowId -> { accounts, at, adding }: the phone's answer to the window's
 * latest connect job, `accounts` mapping each address in lower case to its
 * checksummed form, `at` the wall clock when main took it, `adding` while
 * an add from it waits for the core's write.
 */
const connectAnswers = new Map();
// windowId -> the id of its latest connect job, whose answer alone is kept.
const latestConnects = new Map();

// The phone signs and broadcasts this method's payment itself.
const PAYMENT_METHOD = 'eth_sendTransaction';

/** A payment the phone may have sent: its request was allowed to go. */
function paymentMayHaveLeft(job) {
  return job.method === PAYMENT_METHOD && job.requestSent;
}

// The phone wallet's answers that say it didn't run the request (EIP-1193):
// rejected by the user, unauthorized account, unsupported method.
const PHONE_REFUSALS = new Set([4001, 4100, 4200]);

function phonePanels() {
  return require('./phone-panel').getPhonePanels();
}

/**
 * The job `jobId` if `event` came from the panel it went to, else null
 * (unknown, settled, another panel's, or not a panel at all).
 */
function jobOf(event, jobId) {
  const { record } = phonePanels().senderOf(event);
  if (!record) return null;
  const job = typeof jobId === 'string' ? pendingJobs.get(jobId) : null;
  if (!job) return null; // already settled (timeout) or forged jobId
  if (job.panel !== record) {
    console.warn('[RemoteSigner] Ignoring a message from another panel', record.contentsId);
    return null;
  }
  return job;
}

/**
 * Record on a rejection whether the request ever reached the phone. A phone
 * that never saw an eth_sendTransaction cannot have broadcast it, so callers
 * journaling an irreversible send can tell "provably unsent" from "the phone
 * may still have broadcast it". Another attempt can have reached the phone
 * only for a request that isn't a payment (a payment gets no new code once
 * its request went), so that is the fail-closed answer for those.
 */
function markDelivery(err, job) {
  const delivered = Boolean(job?.requestSent);
  err.requestDelivered = delivered;
  err.otherAttemptDelivered = delivered && job.method !== PAYMENT_METHOD;
  return err;
}

/**
 * The window whose panel gets the job. With the approvals document on
 * (freedom-core design 0011, APS-4), the window that asked
 * (`windows/request-window.js`): its panel shows beside that window's
 * approvals panel. A window that asked and has closed gets none, and the
 * job fails with REMOTE_NO_UI. Without an asking window, or with the
 * document off, the focused window, as before.
 */
function getTargetWindow() {
  if (isApprovalsDocumentEnabled()) {
    const asked = requestWindowId();
    if (asked !== null) {
      const win = BrowserWindow.fromId(asked);
      return win && !win.isDestroyed() ? win : null;
    }
  }
  return BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || null;
}

/** `win`'s phone panel (made now if it has none), or REMOTE_NO_UI, nothing delivered. */
function panelOf(win) {
  const panel = win && !win.isDestroyed?.() ? phonePanels().panelFor(win) : null;
  if (!panel || panel.gone || panel.contents?.isDestroyed?.()) {
    throw markDelivery(createRemoteError(REMOTE_ERROR_CODES.NO_UI));
  }
  return panel;
}

/**
 * The phone panel that gets a core job now, of the window `getTargetWindow`
 * names, or REMOTE_NO_UI, nothing delivered: its webContents' id
 * (`contentsId`) is the job's `target`, which a caller whose step opens the
 * job names to the core before `relayPhoneJob` relays it there.
 */
function phoneTarget() {
  return panelOf(getTargetWindow());
}

// ---- the panel's order ----

const inOrder = (a, b) => a.tier - b.tier || a.seq - b.seq;

/** The job panel `panel` shows: its first open job by tier, then age. */
function headOf(panel) {
  let head = null;
  for (const [jobId, job] of pendingJobs) {
    if (job.panel !== panel) continue;
    if (!head || inOrder(job, head.job) < 0) head = { jobId, job };
  }
  return head ? head.jobId : null;
}

/** Tells the panel which job shows, when that changed. */
function refreshShown(panel) {
  if (!panel || panel.gone) return;
  const head = headOf(panel);
  if (panel.shown === head) return;
  phonePanels().setShown(panel, head);
}

/** Registers `job` and sends it to its panel, in its place in the order. */
function openJob(jobId, job, payload) {
  lastSeq += 1;
  job.seq = lastSeq;
  pendingJobs.set(jobId, job);
  phonePanels().send(job.panel, CHANNELS.JOB, { jobId, kind: job.kind === 'connect' ? 'connect' : 'signing', ...payload, relays: relaysFrom() });
  refreshShown(job.panel);
}

function settleJob(jobId, settle) {
  const job = pendingJobs.get(jobId);
  if (!job) return;
  pendingJobs.delete(jobId);
  clearTimeout(job.timer);
  settle(job);
  refreshShown(job.panel);
}

function abortInPanel(jobId, job) {
  phonePanels().send(job.panel, CHANNELS.ABORT, { jobId });
}

// ---- main's own jobs: the account check and the connect call ----

/**
 * Main's own job in `win`'s panel (no core job): `kind` 'check' or
 * 'connect'. Resolves the phone's answer, unchecked; rejects with the
 * REMOTE_* error. Main's backstop aborts it after `timeoutMs`.
 */
function mainJob(panel, windowId, kind, request, timeoutMs) {
  const jobId = randomUUID();
  const promise = new Promise((resolve, reject) => {
    const job = {
      kind,
      tier: kind === 'connect' ? TIER.CONNECT : TIER.CHECK,
      panel,
      windowId,
      resolve,
      reject,
      method: request.method,
      requestSent: false,
    };
    job.timer = setTimeout(() => {
      settleJob(jobId, (settled) => {
        abortInPanel(jobId, settled);
        reject(
          markDelivery(
            createRemoteError(
              paymentMayHaveLeft(settled) ? REMOTE_ERROR_CODES.OUTCOME_UNKNOWN : REMOTE_ERROR_CODES.TIMEOUT
            ),
            settled
          )
        );
      });
    }, timeoutMs);
    openJob(jobId, job, request);
  });
  return { jobId, promise };
}

/**
 * Main's account check (#1078, ./account-proof.js): `job` is `{ walletIndex,
 * address, method, params, purpose }`, sent to the panel of the window that
 * asked, in the second tier. One per window: another while it is open is
 * refused at once, REMOTE_BUSY, with no job started.
 *
 * @returns {Promise<unknown>} The JSON-RPC result from the phone (unverified).
 */
function requestAccountCheck(job, timeoutMs = DEFAULT_TIMEOUT_MS) {
  let panel;
  let win;
  try {
    win = getTargetWindow();
    panel = panelOf(win);
  } catch (err) {
    return Promise.reject(err);
  }
  const open = [...pendingJobs.values()].some((other) => other.kind === 'check' && other.windowId === win.id);
  if (open) return Promise.reject(markDelivery(createRemoteError(REMOTE_ERROR_CODES.BUSY)));
  return mainJob(panel, win.id, 'check', job, timeoutMs).promise;
}

/** The connect job open in window `windowId`, or null. */
function connectJobOf(windowId) {
  for (const [jobId, job] of pendingJobs) {
    if (job.kind === 'connect' && job.windowId === windowId) return jobId;
  }
  return null;
}

/** Ends main's own job `jobId` as `code`: its panel told, its caller rejected. */
function endMainJob(jobId, code) {
  settleJob(jobId, (job) => {
    abortInPanel(jobId, job);
    job.reject(markDelivery(createRemoteError(code), job));
  });
}

/**
 * The phone's answer to a connect job: 1 to 20 addresses of 20 bytes in hex,
 * checksummed, without repeats; anything else REMOTE_BAD_RESPONSE.
 */
function connectAccounts(answer) {
  const bad = () => createRemoteError(REMOTE_ERROR_CODES.BAD_RESPONSE);
  if (!Array.isArray(answer) || answer.length === 0 || answer.length > MAX_CONNECT_ACCOUNTS) throw bad();
  const { getAddress } = require('ethers');
  const seen = new Set();
  const accounts = [];
  for (const entry of answer) {
    if (typeof entry !== 'string' || !ADDRESS.test(entry)) throw bad();
    const address = getAddress(entry.toLowerCase());
    if (seen.has(address)) continue;
    seen.add(address);
    accounts.push(address);
  }
  return accounts;
}

/**
 * The chrome's connect call: the phone's `eth_requestAccounts` in the panel
 * of window `win`, the third tier. A second call from the window ends the
 * first (REMOTE_USER_CANCELLED). Resolves the checked accounts, which main
 * keeps as the window's connect answer (`addFromConnectAnswer`); the
 * window's earlier answer goes as the job starts.
 */
async function requestConnect(win, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const panel = panelOf(win);
  const open = connectJobOf(win.id);
  if (open) endMainJob(open, REMOTE_ERROR_CODES.USER_CANCELLED);
  connectAnswers.delete(win.id);
  const { jobId, promise } = mainJob(panel, win.id, 'connect', { method: 'eth_requestAccounts', params: [] }, timeoutMs);
  latestConnects.set(win.id, jobId);
  const accounts = connectAccounts(await promise);
  if (latestConnects.get(win.id) === jobId) {
    latestConnects.delete(win.id);
    connectAnswers.set(win.id, {
      accounts: new Map(accounts.map((address) => [address.toLowerCase(), address])),
      at: Date.now(),
    });
  }
  return accounts;
}

/**
 * Adds an account from window `windowId`'s connect answer: runs `add` with
 * the address `address` names (compared in lower case), as the phone
 * answered it to the window's latest connect job less than 10 minutes ago.
 * `address` only picks one of the answer's addresses; `add` gets the
 * answer's own copy, never the caller's.
 *
 * The answer is used up once `add` resolves: it adds one account. If `add`
 * fails (the core's write refused or lost), the answer stays as it was, so
 * the add can be tried again without a new connect job, until the answer's
 * 10 minutes from the phone's answer are up; a newer connect job or the
 * panel's going still drops it meanwhile, and nothing restores it. While
 * `add` runs, the answer adds nothing else. An expired answer goes (as does
 * one whose time is ahead of the clock), and one that names nothing else
 * stays.
 *
 * @template T
 * @param {number|null} windowId - The window whose chrome asked
 * @param {unknown} address - The chrome's pick
 * @param {(answered: string) => Promise<T>} add - The write, given the phone's checksummed address
 * @returns {Promise<T>} what `add` resolved
 * @throws REMOTE_ADDRESS_UNPROVEN, `add` not run, when the answer doesn't
 *   name `address` (none, expired, another window's, or adding already);
 *   else `add`'s own error
 */
async function addFromConnectAnswer(windowId, address, add) {
  const answer = Number.isInteger(windowId) ? connectAnswers.get(windowId) : undefined;
  const answered = answer && liveAnswer(windowId, answer) && !answer.adding && typeof address === 'string'
    ? answer.accounts.get(address.toLowerCase())
    : undefined;
  if (!answered) throw createRemoteError(REMOTE_ERROR_CODES.ADDRESS_UNPROVEN);
  answer.adding = true;
  try {
    const added = await add(answered);
    if (connectAnswers.get(windowId) === answer) connectAnswers.delete(windowId);
    return added;
  } finally {
    answer.adding = false;
  }
}

/** Whether window `windowId`'s connect answer `answer` is within its 10 minutes; it goes if not. */
function liveAnswer(windowId, answer) {
  const age = Date.now() - answer.at;
  if (age >= 0 && age < CONNECT_ANSWER_MS) return true;
  connectAnswers.delete(windowId);
  return false;
}

/** The chrome's cancel: ends window `windowId`'s connect job, if any. */
function cancelConnect(windowId) {
  const open = connectJobOf(windowId);
  if (!open) return false;
  endMainJob(open, REMOTE_ERROR_CODES.USER_CANCELLED);
  return true;
}

/** The chrome's own window: its BrowserWindow, when `sender` is its chrome. */
function chromeWindowOf(sender) {
  try {
    const win = BrowserWindow.fromWebContents(sender);
    return win && !win.isDestroyed() && win.webContents === sender ? win : null;
  } catch {
    return null;
  }
}

/**
 * A Safe owner's phone step the chrome started (`wallet:safe-sign`,
 * `wallet:safe-message-sign`; design 0012, tier 1's "One per window"): at
 * most one open per window, across its Safes and both calls. Another while
 * it runs is refused at once, REMOTE_BUSY, before `fn` runs, so nothing is
 * opened and no Safe held.
 */
async function withChromeSafeStep(windowId, fn) {
  const key = Number.isInteger(windowId) ? windowId : 'none';
  if (chromeSafeSteps.has(key)) throw markDelivery(createRemoteError(REMOTE_ERROR_CODES.BUSY));
  chromeSafeSteps.add(key);
  try {
    return await fn();
  } finally {
    chromeSafeSteps.delete(key);
  }
}

/**
 * The error a panel-reported failure stands for. rpcCode = a JSON-RPC error
 * object straight from the phone wallet (EIP-1193 codes); plain code = a
 * REMOTE_* the panel minted (a dropped session, the user cancelling). For a
 * payment that may have left, only the phone's explicit refusals
 * (PHONE_REFUSALS) say it wasn't sent; anything else leaves its outcome
 * unknown.
 */
function errorOf(job, error) {
  const answered = error.rpcCode !== undefined;
  if (paymentMayHaveLeft(job) && !(answered && PHONE_REFUSALS.has(error.rpcCode))) {
    console.warn(
      '[RemoteSigner] No definite answer to a payment request that reached the phone:',
      answered ? `rpc ${error.rpcCode}` : error.code || REMOTE_ERROR_CODES.UNKNOWN,
      error.message || ''
    );
    return createRemoteError(REMOTE_ERROR_CODES.OUTCOME_UNKNOWN);
  }
  if (answered) {
    return mapRemoteRpcError({ code: error.rpcCode, message: error.message });
  }
  return createRemoteError(error.code || REMOTE_ERROR_CODES.UNKNOWN, error.message);
}

/** `phone:qr`: the session URI of an open job of the sender's panel, drawn by main. */
async function drawQr(event, payload) {
  const job = jobOf(event, payload?.jobId);
  if (!job) return { error: 'not-open' };
  const uri = payload?.uri;
  if (typeof uri !== 'string' || uri.length > MAX_URI_LENGTH || !SESSION_URI.test(uri)) return { error: 'bad-uri' };
  const bridgeUrl = `${BRIDGE_ORIGIN}/#${uri}`;
  try {
    const dataUrl = await require('qrcode').toDataURL(bridgeUrl, {
      width: 200,
      margin: 2,
      color: { dark: '#000000', light: '#ffffff' },
      errorCorrectionLevel: 'M',
    });
    return { dataUrl, bridgeUrl };
  } catch {
    return { error: 'not-drawn' };
  }
}

function registerRemoteSignerIpc() {
  ipcMain.on(CHANNELS.RESPONSE, (event, payload) => {
    const { jobId, result, error } = payload || {};
    const job = jobOf(event, jobId);
    if (!job) return;
    if (job.core) {
      answerCoreJob(jobId, job, event.sender.id, { result, error });
      return;
    }
    settleJob(jobId, ({ resolve, reject }) => {
      if (error) {
        reject(markDelivery(errorOf(job, error), job));
      } else {
        resolve(result);
      }
    });
  });

  // Asked before the request itself goes over the session. A live job is
  // marked possibly sent and allowed, in this one turn, so main's timeout
  // can't fall between the two; a settled job (timed out) is refused, and
  // the panel then sends nothing. Once allowed, a payment's lost answer is
  // unknown. A core job is marked in main first, so a timeout during the
  // core's turn reads it possibly sent, then marked by the core
  // (`phone.sent`), which refuses a settled or expired one.
  ipcMain.handle(CHANNELS.REQUEST_SENT, async (event, payload) => {
    const job = jobOf(event, payload?.jobId);
    if (!job) return { allowed: false };
    job.requestSent = true;
    if (!job.core) return { allowed: true };
    try {
      await coreBackend().phone.sent({ job: payload.jobId, sender: event.sender.id });
    } catch (err) {
      console.warn('[RemoteSigner] The identity core refused to mark the job sent:', reasonOf(err) || err?.code);
      return { allowed: false };
    }
    return { allowed: pendingJobs.get(payload.jobId) === job };
  });

  ipcMain.handle(CHANNELS.QR, (event, payload) => drawQr(event, payload));

  // The chrome's connect call and its cancel, for its own window's panel.
  ipcMain.handle('remote-signer:connect', async (event) => {
    const win = chromeWindowOf(event?.sender);
    if (!win) return { error: { code: REMOTE_ERROR_CODES.NO_UI, message: createRemoteError(REMOTE_ERROR_CODES.NO_UI).message } };
    try {
      return { accounts: await requestConnect(win) };
    } catch (err) {
      const code = typeof err?.code === 'string' ? err.code : REMOTE_ERROR_CODES.UNKNOWN;
      return { error: { code, message: err?.message || createRemoteError(code).message } };
    }
  });
  ipcMain.on('remote-signer:connect-cancel', (event) => {
    const win = chromeWindowOf(event?.sender);
    if (win) cancelConnect(win.id);
  });
}

// ---- the identity core's jobs (design 0012, PHN-2) ----

function coreBackend() {
  return require('../../core/vault-backend').vaultBackend;
}

const reasonOf = (err) => (typeof err?.data?.reason === 'string' ? err.data.reason : null);

/** The core's refusal of `phone.job`: nothing went to the phone. */
function jobRefusal(err) {
  if (err?.code === 'busy') return createRemoteError(REMOTE_ERROR_CODES.BUSY);
  if (err?.code === 'not_authorized' || err?.code === 'forbidden') {
    return require('../signing-confirmation').confirmationError(err);
  }
  return err;
}

/**
 * `phone.result`'s `error`, as the core takes it: `{ rpc_code?, code?,
 * message? }`, each only in its own JSON type, so a malformed panel report
 * is still the phone's answer (unknown, for a payment that may have gone),
 * never a refusal of the request.
 */
function coreErrorOf(error) {
  const out = {};
  if (Number.isSafeInteger(error?.rpcCode)) out.rpc_code = error.rpcCode;
  if (typeof error?.code === 'string') out.code = error.code;
  if (typeof error?.message === 'string') out.message = error.message;
  return out;
}

/**
 * The rejection a core refusal of an answer stands for. A payment's hash
 * the core saw and refused (another sender, recipient, amount, data or
 * chain) says the phone sent something (`phoneSent`), with what it sent
 * (`transaction`), never the confirmed payment.
 */
function answerRefusal(job, err) {
  // The caller's own reading of the core's refusal (a Safe owner's job:
  // the Safe's codes, freedom-core design 0016, "Phone owners").
  const own = job.refusalOf ? job.refusalOf(err) : null;
  if (own) return markDelivery(own, job);
  const reason = reasonOf(err);
  const payment = job.method === PAYMENT_METHOD;
  let refused;
  if (reason === 'wrong_account' || reason === 'wrong_transaction') {
    refused = createRemoteError(
      reason === 'wrong_account' ? REMOTE_ERROR_CODES.WRONG_ACCOUNT : REMOTE_ERROR_CODES.WRONG_TRANSACTION
    );
    if (payment) refused.phoneSent = true;
    if (err.data?.transaction && typeof err.data.transaction === 'object') refused.transaction = err.data.transaction;
  } else if (reason === 'bad_response') {
    refused = createRemoteError(REMOTE_ERROR_CODES.BAD_RESPONSE);
  } else if (reason === 'expired') {
    refused = createRemoteError(
      err.data?.outcome === 'unknown' || paymentMayHaveLeft(job)
        ? REMOTE_ERROR_CODES.OUTCOME_UNKNOWN
        : REMOTE_ERROR_CODES.TIMEOUT
    );
  } else {
    // A settled or unknown job, the core gone, a malformed request: no
    // answer the core took. A payment that may have left stays unknown.
    console.warn('[RemoteSigner] The identity core took no answer for the job:', reason || err?.code);
    refused = createRemoteError(
      paymentMayHaveLeft(job) ? REMOTE_ERROR_CODES.OUTCOME_UNKNOWN : REMOTE_ERROR_CODES.UNKNOWN
    );
  }
  return markDelivery(refused, job);
}

/**
 * What the core's `phone.result` reply resolves or rejects: a signature
 * (`{ signature }`); a payment's hash with its outcome (`verified`, with
 * `rule` when a flagged send's "Always allow" was written; `unverified`,
 * its record saved; `unknown` with `durable: false`, its record not saved)
 * and the job's id, for the payment's later `phone.checked`; or the
 * phone's refusal (`failed`), or an answer that shows nothing (`unknown`).
 * A Safe owner's job (freedom-core design 0016, "Phone owners") resolves
 * `{ state }`: the signature checked and added to the pending entry or the
 * message session, and the board's or session's state, with no signature.
 */
function settleCoreReply(jobId, job, reply, { resolve, reject }) {
  if (typeof reply?.signature === 'string') {
    resolve(reply.signature);
    return;
  }
  if (reply?.state !== null && typeof reply?.state === 'object' && !Array.isArray(reply.state)) {
    resolve({ state: reply.state });
    return;
  }
  const outcome = reply?.outcome;
  if ((outcome === 'verified' || outcome === 'unverified' || outcome === 'unknown') && typeof reply.hash === 'string') {
    resolve({
      hash: reply.hash,
      outcome,
      job: jobId,
      ...(reply.rule && typeof reply.rule === 'object' ? { rule: reply.rule } : {}),
      ...(reply.durable === false ? { durable: false } : {}),
    });
    return;
  }
  if (outcome === 'failed') {
    reject(markDelivery(createRemoteError(reply.code, typeof reply.message === 'string' ? reply.message : undefined), job));
    return;
  }
  // `unknown` with no hash: an error after the request went, or an answer
  // that isn't a hash. The payment may have been sent.
  reject(markDelivery(createRemoteError(REMOTE_ERROR_CODES.OUTCOME_UNKNOWN, UNREADABLE_ANSWER), job));
}

/**
 * The panel's answer to a core job, from `sender` (main checked it is the
 * job's panel): sent to the core, which checks it again and judges it.
 * Main's job is settled by the core's reply, so a second answer while the
 * first is with the core is ignored; a `wrong_sender` refusal leaves the
 * job open for its own panel, as the core leaves it.
 */
function answerCoreJob(jobId, job, sender, { result, error }) {
  if (job.answering) return;
  job.answering = true;
  const params = { job: jobId, sender };
  if (error) params.error = coreErrorOf(error);
  else params.result = result === undefined ? null : result;
  coreBackend()
    .phone.result(params)
    .then(
      (reply) => settleJob(jobId, (settled) => settleCoreReply(jobId, settled, reply, settled)),
      (err) => {
        if (reasonOf(err) === 'wrong_sender') {
          job.answering = false;
          return;
        }
        settleJob(jobId, ({ reject }) => reject(answerRefusal(job, err)));
      }
    );
}

/**
 * Main's own end of a core job (its timeout, a panel gone, the caller's
 * last check refusing before the relay): told to the core as main's own
 * (`shell`), whose reply decides the rejection; main's own mapping if the
 * core can't be asked.
 */
async function endCoreJob(jobId, job, code) {
  let reply;
  try {
    reply = await coreBackend().phone.result({ job: jobId, sender: job.panel.contentsId, error: { code } }, null);
  } catch (err) {
    return answerRefusal(job, err);
  }
  if (reply?.outcome === 'failed') {
    return markDelivery(createRemoteError(reply.code, typeof reply.message === 'string' ? reply.message : undefined), job);
  }
  return markDelivery(
    createRemoteError(paymentMayHaveLeft(job) || reply?.outcome === 'unknown' ? REMOTE_ERROR_CODES.OUTCOME_UNKNOWN : code),
    job
  );
}

/**
 * A phone account's signature or payment, as an identity core job: the
 * core checks `authorization` (or takes main's own on its word, with none)
 * and opens the job for the target window's panel (`phone.job`); main
 * relays the core's request and returns the core's judgement of the answer
 * (`relayPhoneJob`).
 *
 * @param {{walletIndex: number, address: string, method: 'message'|'typed_data'|'transaction',
 *   payload: object, authorization?: object, page?: object|null, chain?: object, purpose?: string,
 *   beforeRelay?: (request: object) => Promise<void>}} request - `payload` is the `sign.*`
 *   method's params without the key; `beforeRelay`, the caller's last check, awaited after the
 *   core opened the job, right before the request goes to the panel
 * @param {number} [timeoutMs] - main's backstop; the core's own life is the bound
 * @returns {Promise<string|{hash: string, outcome: string, job: string, rule?: object, durable?: false}>}
 *   a signature, or a payment's hash and outcome
 */
async function requestPhoneJob(request, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const panel = phoneTarget();
  const { walletIndex, address, method, payload, authorization, page = null, chain, purpose, beforeRelay } = request;
  const params = { account: walletIndex, address, method, payload, target: panel.contentsId };
  if (authorization) params.authorization = authorization;
  let opened;
  try {
    opened = await coreBackend().phone.job(params, page);
  } catch (err) {
    throw markDelivery(jobRefusal(err));
  }
  return relayPhoneJob(opened, { panel, walletIndex, address, chain, purpose, beforeRelay }, timeoutMs);
}

/**
 * A job the core opened, relayed to `panel`, the phone panel whose
 * webContents was the job's `target` (`phoneTarget`): `opened` is
 * `phone.job`'s reply, or a Safe step's `phone` (freedom-core design 0016,
 * "Phone owners"), `{ job, expires_in_ms, request }`. `beforeRelay(request)`,
 * the caller's last check of the core's request, is awaited before
 * anything goes to the panel; its refusal ends the job as main's own
 * (REMOTE_USER_CANCELLED) and is the caller's error. Then the request goes
 * as the core gave it, under the core's job id, with `chain` (an EIP-3085
 * descriptor the session switches the phone's wallet to first) and
 * `purpose`, in the first tier. Main's backstop is the smaller of
 * `timeoutMs` and the job's `expires_in_ms`. `refusalOf(err)`, the caller's
 * reading of the core's refusal of an answer (a Safe step's codes), or null
 * for the bridge's.
 *
 * @returns {Promise<string|object>} a signature, a payment's hash and
 *   outcome, or a Safe owner's job's `{ state }`
 */
async function relayPhoneJob(
  opened,
  { panel, walletIndex, address, chain, purpose, beforeRelay, refusalOf } = {},
  timeoutMs = DEFAULT_TIMEOUT_MS
) {
  const jobId = opened?.job;
  if (typeof jobId !== 'string' || jobId.length === 0 || !panel) {
    throw markDelivery(createRemoteError(REMOTE_ERROR_CODES.UNKNOWN, 'The identity core opened no phone job'));
  }
  const request = opened.request;
  const job = {
    kind: 'core',
    tier: TIER.CORE,
    core: true,
    answering: false,
    panel,
    windowId: panel.windowId,
    method: request?.method,
    requestSent: false,
    ...(refusalOf ? { refusalOf } : {}),
  };
  const ended = async (code, cause = null) => {
    const err = await endCoreJob(jobId, job, code);
    throw cause || err;
  };
  if (beforeRelay) {
    try {
      await beforeRelay(request);
    } catch (err) {
      return ended(REMOTE_ERROR_CODES.USER_CANCELLED, err);
    }
  }
  if (panel.gone || panel.contents?.isDestroyed?.()) return ended(REMOTE_ERROR_CODES.NO_UI);
  const life = Number(opened.expires_in_ms);
  const wait = Number.isFinite(life) && life > 0 ? Math.min(timeoutMs, life) : timeoutMs;
  return new Promise((resolve, reject) => {
    job.resolve = resolve;
    job.reject = reject;
    job.timer = setTimeout(() => endRelay(jobId, REMOTE_ERROR_CODES.TIMEOUT), wait);
    openJob(jobId, job, {
      walletIndex,
      address,
      method: request?.method,
      params: request?.params,
      ...(chain ? { chain } : {}),
      ...(purpose ? { purpose } : {}),
    });
  });
}

/**
 * Main's own end of its relay of core job `jobId` (`code`): its panel told
 * (`phone:abort`), the core told (`endCoreJob`), and the relay rejected
 * with the core's answer. An answer already with the core decides instead.
 * Resolves once the core was told, or null when main's relay had already
 * ended (or an answer is with the core).
 */
function endRelay(jobId, code) {
  const job = pendingJobs.get(jobId);
  if (!job?.core || job.answering) return null;
  pendingJobs.delete(jobId);
  clearTimeout(job.timer);
  abortInPanel(jobId, job);
  refreshShown(job.panel);
  return endCoreJob(jobId, job, code).then((err) => job.reject(err));
}

/**
 * Ends main's relay of core job `jobId` now, as main's own
 * (REMOTE_USER_CANCELLED unless `code`): a page's Safe message cancelled
 * while its phone owner's job waits (freedom-core design 0016, "Phone
 * owners": main ends its relay first, then sends the cancel). Resolves,
 * once the core was told, whether it ended a relay main still held.
 */
async function endPhoneRelay(jobId, code = REMOTE_ERROR_CODES.USER_CANCELLED) {
  const told = endRelay(jobId, code);
  if (!told) return false;
  await told;
  return true;
}

/**
 * Every job of `panel`, ended at once as main's own: its window closed or
 * its renderer went (phone-panel.js `onGone`). A core job through
 * `endCoreJob` with REMOTE_NO_UI (the core decides; a payment that may have
 * left is unknown); main's account check and a connect call with
 * REMOTE_NO_UI. The window's connect answer goes with them. Resolves once
 * the core was told of each.
 */
function endPanelJobs(panel) {
  connectAnswers.delete(panel.windowId);
  latestConnects.delete(panel.windowId);
  const told = [];
  for (const [jobId, job] of [...pendingJobs]) {
    if (job.panel !== panel) continue;
    if (job.core) {
      const ending = endRelay(jobId, REMOTE_ERROR_CODES.NO_UI);
      if (ending) told.push(ending);
    } else {
      settleJob(jobId, (settled) => settled.reject(markDelivery(createRemoteError(REMOTE_ERROR_CODES.NO_UI), settled)));
    }
  }
  return Promise.all(told);
}

/** Test only: main's open jobs, by id, with their tier and panel. */
function openJobsForTests() {
  return [...pendingJobs].map(([jobId, job]) => ({ jobId, kind: job.kind, tier: job.tier, seq: job.seq, panel: job.panel, windowId: job.windowId }));
}

module.exports = {
  BRIDGE_ORIGIN,
  addFromConnectAnswer,
  DEFAULT_TIMEOUT_MS,
  TIER,
  cancelConnect,
  connectAccounts,
  endPanelJobs,
  endPhoneRelay,
  openJobsForTests,
  phoneTarget,
  registerRemoteSignerIpc,
  relayPhoneJob,
  requestAccountCheck,
  requestConnect,
  requestPhoneJob,
  withChromeSafeStep,
};
