/**
 * The Safe's exclusion in main (freedom-core design 0016, SAFE-3; the SAFE-3
 * plan's point 5): one live step per Safe (a board step, an execution
 * through its broadcast, intent-ipc.js's held execution, a session's
 * opening), across sends and message sessions; the send a Safe has
 * reserved while its proposal runs; its activations in flight, from the
 * panel's prompt through the broadcast (core-accounts.js), any number of
 * them; and a Safe's deletion, which waits for none of these but is
 * refused while any runs, and then lets no step start, no send reserve it
 * and no activation begin until it ends.
 *
 * The Safe approvals themselves are the core's: a Safe's proposal or its
 * message session authorizes its owners there, and main holds none. Main's
 * record of the user's decision on a Safe send is approval-records.js.
 *
 * In memory only: a main-process crash clears it, the correct reset.
 * Dependency-light, so a Safe's deletion (identity-manager) can take its
 * exclusion without loading the Safe stack.
 */

const { codedError, SAFE_BUSY, SAFE_PENDING_EXISTS } = require('./errors');

// The Safes with a live step (`beginStep`).
const steps = new Set();
// The send each Safe has reserved (`reserveSend`), by index.
const sendReservations = new Map();
// The activations in flight of each Safe (`beginActivation`), counted.
const activations = new Map();
// The Safes being deleted (`beginDeletion`), and their addresses: a held
// execution, found by the address it calls, is excluded through the whole
// deletion, its record's removal included.
const deleting = new Set();
const deletingAddresses = new Set();

function deletionUnderWay() {
  return codedError('This account is being deleted', SAFE_BUSY);
}

/**
 * A step of the Safe's begins (a board step, an execution through its
 * broadcast, a session's opening): refused (SAFE_BUSY) while another runs,
 * since a device can't serve two at once, or while the Safe is being
 * deleted. `endStep` ends it.
 */
function beginStep(safeIndex) {
  if (deleting.has(safeIndex)) throw deletionUnderWay();
  if (steps.has(safeIndex))
    throw codedError('Another step of this transaction is still running', SAFE_BUSY);
  steps.add(safeIndex);
}

function endStep(safeIndex) {
  steps.delete(safeIndex);
}

function stepRunning(safeIndex) {
  return steps.has(safeIndex);
}

/**
 * Reserves the Safe's next SafeTx for a send while its proposal runs
 * (`core-sends.js`): refused (SAFE_PENDING_EXISTS) while another send holds
 * it, and (SAFE_BUSY) while the Safe is being deleted. `release()`
 * (idempotent) gives it up, never a later send's.
 *
 * @returns {{ safeIndex: number, release: () => void }}
 */
function reserveSend(safeIndex) {
  if (deleting.has(safeIndex)) throw deletionUnderWay();
  if (sendReservations.has(safeIndex)) {
    throw codedError(
      'Another transaction for this account is being set up — finish or discard it first',
      SAFE_PENDING_EXISTS
    );
  }
  const reservation = Object.freeze({
    safeIndex,
    release: () => {
      if (sendReservations.get(safeIndex) === reservation) sendReservations.delete(safeIndex);
    },
  });
  sendReservations.set(safeIndex, reservation);
  return reservation;
}

/**
 * An activation of the Safe begins (core-accounts.js `activateSafe`), held
 * from before its panel prompt through its broadcast: refused (SAFE_BUSY)
 * while the Safe is being deleted, and its deletion refused while it runs.
 * Two windows may each activate: the journal's key lock decides between
 * them. `release()` (idempotent) ends this one.
 *
 * @returns {{ release: () => void }}
 */
function beginActivation(safeIndex) {
  if (deleting.has(safeIndex)) throw deletionUnderWay();
  activations.set(safeIndex, (activations.get(safeIndex) ?? 0) + 1);
  let open = true;
  return {
    release: () => {
      if (!open) return;
      open = false;
      const left = (activations.get(safeIndex) ?? 1) - 1;
      if (left > 0) activations.set(safeIndex, left);
      else activations.delete(safeIndex);
    },
  };
}

/**
 * A Safe's deletion begins: refused (SAFE_BUSY) while a step of it runs, a
 * send holds its reservation or an activation is in flight, so nothing of
 * it is cut short (an execution past its executor's signature included, up
 * to its broadcast). From then on no step starts, no send reserves it and
 * no activation begins, until `release()`: the deletion calls it once it
 * has failed, or once the Safe's state and record are gone.
 *
 * @returns {{ release: () => void }}
 */
function beginDeletion(safeIndex, address = null) {
  if (deleting.has(safeIndex) || steps.has(safeIndex) || sendReservations.has(safeIndex) || activations.has(safeIndex)) {
    throw codedError('Wait for the current step of this account to finish first', SAFE_BUSY);
  }
  deleting.add(safeIndex);
  const at = typeof address === 'string' ? address.toLowerCase() : null;
  if (at) deletingAddresses.add(at);
  let open = true;
  return {
    release: () => {
      if (open) {
        deleting.delete(safeIndex);
        if (at) deletingAddresses.delete(at);
      }
      open = false;
    },
  };
}

/** Refused (SAFE_BUSY) while the Safe at `address` is being deleted. */
function refuseWhileDeleting(address) {
  if (typeof address === 'string' && deletingAddresses.has(address.toLowerCase())) throw deletionUnderWay();
}

function _reset() {
  steps.clear();
  sendReservations.clear();
  activations.clear();
  deleting.clear();
  deletingAddresses.clear();
}

module.exports = {
  beginStep,
  endStep,
  stepRunning,
  reserveSend,
  beginActivation,
  beginDeletion,
  refuseWhileDeleting,
  _reset,
};
