/**
 * The Safe's exclusion in main (freedom-core design 0016, SAFE-3; the SAFE-3
 * plan's point 5): one live step per Safe (a board step, an execution
 * through its broadcast, intent-ipc.js's held execution, a session's
 * opening), across sends and message sessions; the send a Safe has
 * reserved while its proposal runs; and a Safe's deletion, which waits for
 * neither but is refused while either runs, and then lets no step start
 * and no send reserve it until it ends.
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
// The Safes being deleted (`beginDeletion`).
const deleting = new Set();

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
 * A Safe's deletion begins: refused (SAFE_BUSY) while a step of it runs or
 * a send holds its reservation, so nothing of it is cut short (an execution
 * past its executor's signature included, up to its broadcast). From then
 * on no step starts and no send reserves it, until `release()`: the
 * deletion calls it once it has failed, or once the Safe's state and record
 * are gone.
 *
 * @returns {{ release: () => void }}
 */
function beginDeletion(safeIndex) {
  if (deleting.has(safeIndex) || steps.has(safeIndex) || sendReservations.has(safeIndex)) {
    throw codedError('Wait for the current step of this account to finish first', SAFE_BUSY);
  }
  deleting.add(safeIndex);
  let open = true;
  return {
    release: () => {
      if (open) deleting.delete(safeIndex);
      open = false;
    },
  };
}

function _reset() {
  steps.clear();
  sendReservations.clear();
  deleting.clear();
}

module.exports = {
  beginStep,
  endStep,
  stepRunning,
  reserveSend,
  beginDeletion,
  _reset,
};
