/**
 * The Safe's exclusion in main (safe-approvals.js; the SAFE-3 plan's point
 * 5): one live step per Safe, one send reservation per Safe, and a
 * deletion that waits for neither but is refused while either runs, and
 * then lets neither start until it ends. The Safe approvals themselves are
 * the core's: main holds none.
 */

const approvals = require('./safe-approvals');

const codeOf = (fn) => {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
};

beforeEach(() => {
  approvals._reset();
});

test('one step per Safe', () => {
  approvals.beginStep(5);
  expect(codeOf(() => approvals.beginStep(5))).toBe('SAFE_BUSY');
  expect(approvals.stepRunning(5)).toBe(true);
  approvals.beginStep(6);
  approvals.endStep(5);
  approvals.endStep(6);
  expect(approvals.stepRunning(5)).toBe(false);
  approvals.beginStep(5);
  approvals.endStep(5);
});

test('a reservation per Safe, given up by its own release only', () => {
  const first = approvals.reserveSend(5);
  expect(codeOf(() => approvals.reserveSend(5))).toBe('SAFE_PENDING_EXISTS');
  // Another Safe's is its own.
  approvals.reserveSend(6).release();
  first.release();
  const next = approvals.reserveSend(5);
  // The first's release, again, never gives up the next one's.
  first.release();
  expect(codeOf(() => approvals.reserveSend(5))).toBe('SAFE_PENDING_EXISTS');
  next.release();
  approvals.reserveSend(5).release();
});

test('a deletion is refused while a step runs or a send holds the Safe', () => {
  approvals.beginStep(5);
  expect(codeOf(() => approvals.beginDeletion(5))).toBe('SAFE_BUSY');
  approvals.endStep(5);
  const reservation = approvals.reserveSend(5);
  expect(codeOf(() => approvals.beginDeletion(5))).toBe('SAFE_BUSY');
  reservation.release();
  const deletion = approvals.beginDeletion(5);
  expect(codeOf(() => approvals.beginDeletion(5))).toBe('SAFE_BUSY');
  deletion.release();
});

test('while a deletion runs, no step or reservation for the Safe; released, both again', () => {
  const deletion = approvals.beginDeletion(5);
  expect(codeOf(() => approvals.beginStep(5))).toBe('SAFE_BUSY');
  expect(codeOf(() => approvals.reserveSend(5))).toBe('SAFE_BUSY');
  // Another Safe's are its own.
  approvals.beginStep(6);
  approvals.endStep(6);
  deletion.release();
  deletion.release();
  approvals.beginStep(5);
  approvals.endStep(5);
  approvals.reserveSend(5).release();
});

test('main holds no Safe approval: nothing to hold, end or forget', () => {
  for (const gone of ['hold', 'held', 'end', 'release', 'forget', 'endSafe', 'forgetSafe', 'isApproval']) {
    expect([gone, approvals[gone]]).toEqual([gone, undefined]);
  }
});
