import { swapCheckPending } from './swap-check.js';

const op = (overrides = {}) => ({
  phase: 'failed',
  uncertain: true,
  check: 'wallet',
  checkUntil: 1000,
  ...overrides,
});

test('a swap that may still land holds only within its check time, and only for the wallet check', () => {
  expect(swapCheckPending(op(), 999)).toBe(true);
  expect(swapCheckPending(op(), 1000)).toBe(false);
  expect(swapCheckPending(op({ check: null }), 0)).toBe(false);
  expect(swapCheckPending(op({ uncertain: false }), 0)).toBe(false);
  expect(swapCheckPending(op({ phase: 'done' }), 0)).toBe(false);
  expect(swapCheckPending(op({ checkUntil: null }), 0)).toBe(false);
  expect(swapCheckPending(null, 0)).toBe(false);
});
