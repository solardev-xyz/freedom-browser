import { identityViewFor, isUsableAddress, queuesPageRequest, refreshesOnOpen } from './identity-gate.js';

const ADDRESS = '0x' + '12'.repeat(20);

// Codex round 17, B4 (#1571): a profile from before the public addresses
// were kept has a vault but no `addresses`: a cold start offers its unlock,
// not a new identity's setup.
describe('the sidebar view for an identity status', () => {
  test.each([
    ['no vault', { hasVault: false }, 'setup'],
    ['a vault with its addresses', { hasVault: true, isUnlocked: false, addresses: { userWallet: ADDRESS } }, 'identity'],
    ['a locked legacy vault with no addresses at all', { hasVault: true, isUnlocked: false, addresses: { userWallet: null, beeWallet: null } }, 'unlock'],
    ['a locked vault whose stored address is unusable', { hasVault: true, isUnlocked: false, addresses: { userWallet: 'not-an-address' } }, 'unlock'],
    ['an unlocked vault the core gave no address', { hasVault: true, isUnlocked: true, addresses: { userWallet: null } }, 'setup'],
    ['no status', null, 'setup'],
  ])('%s: %s', (_label, status, view) => {
    expect(identityViewFor(status)).toBe(view);
  });

  test('only a 20-byte hex address is usable', () => {
    expect(isUsableAddress(ADDRESS)).toBe(true);
    expect(isUsableAddress(ADDRESS.slice(0, -2))).toBe(false);
    expect(isUsableAddress(null)).toBe(false);
  });
});

// Codex round 18, B4: a page's request made on the unlock waits for it, as
// on the setup.
test.each([
  ['setup', true],
  ['unlock', true],
  ['identity', false],
  ['private', false],
])("a page's publishing request made on the %s view waits for the identity: %s", (view, queued) => {
  expect(queuesPageRequest(view)).toBe(queued);
});

// Codex round 19: a new visit to the legacy unlock reads the identity, and
// Touch ID's availability, afresh.
test.each([
  ['unlock', true],
  ['identity', false],
  ['setup', false],
])('opening the sidebar on the %s view reads the identity again: %s', (view, refreshed) => {
  expect(refreshesOnOpen(view)).toBe(refreshed);
});
