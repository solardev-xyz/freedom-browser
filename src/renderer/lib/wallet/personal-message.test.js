/**
 * Cross-process parity for personal_sign validation.
 *
 * The renderer cannot require() the CommonJS src/shared module, so it keeps
 * an ESM mirror. Both must agree or a message can pass the dialog and be
 * refused by the signer (or the other way round).
 */

import * as renderer from './personal-message.js';
const shared = require('../../../shared/personal-message');

const INPUTS = [
  'hello freedom',
  '0x',
  '0x0',
  '0xabc',
  '0xdeadbeef',
  '0xdeadZZbeef',
  '0xhello',
  '0x',
  '',
  null,
  undefined,
  new Uint8Array([1, 2, 3]),
  new Uint8Array(0),
  42,
  true,
  {},
  ['hello'],
];

function outcome(fn, input) {
  try {
    return { ok: true, value: fn(input) };
  } catch (err) {
    return { ok: false, message: err.message, code: err.code };
  }
}

test.each(INPUTS)('renderer and shared validation agree on %p', (input) => {
  expect(outcome(renderer.assertSignableMessage, input)).toEqual(
    outcome(shared.assertSignableMessage, input)
  );
  expect(renderer.isHexMessage(input)).toBe(shared.isHexMessage(input));
});

test.each([
  ['0xdeadZZbeef', 'Invalid hex message: expected 0x followed by an even number of hex digits'],
  ['0xhello', 'Invalid hex message: expected 0x followed by an even number of hex digits'],
  ['0xabc', 'Invalid hex message: expected 0x followed by an even number of hex digits'],
  ['0x', 'Empty messages cannot be signed'],
  ['', 'Empty messages cannot be signed'],
])('refuses %s with the shared error', (message, expected) => {
  expect(() => renderer.assertSignableMessage(message)).toThrow(expected);
  expect(() => shared.assertSignableMessage(message)).toThrow(expected);
  // invalid params, not an internal error: the refusal is the caller's input
  expect(outcome(renderer.assertSignableMessage, message).code).toBe(-32602);
  expect(outcome(shared.assertSignableMessage, message).code).toBe(-32602);
});

// #1585: a value with no bytes to sign is the caller's mistake (-32602),
// not an internal error further down.
test.each([42, true, {}, ['hello']])('refuses non-text %p as invalid params', (message) => {
  for (const fn of [renderer.assertSignableMessage, shared.assertSignableMessage]) {
    expect(outcome(fn, message)).toEqual({
      ok: false,
      message: 'Message must be text or 0x-prefixed hex',
      code: -32602,
    });
  }
});

test('a page message must be a string, though main still signs bytes', () => {
  const bytes = new Uint8Array([1, 2, 3]);
  expect(shared.assertSignableMessage(bytes)).toBe(bytes);
  expect(outcome(renderer.assertPageSignableMessage, bytes)).toEqual({
    ok: false,
    message: 'Message must be text or 0x-prefixed hex',
    code: -32602,
  });
  expect(renderer.assertPageSignableMessage('hello')).toBe('hello');
  expect(outcome(renderer.assertPageSignableMessage, '0xabc').code).toBe(-32602);
  expect(outcome(renderer.assertPageSignableMessage, undefined).message).toBe(
    'Message is required'
  );
});
