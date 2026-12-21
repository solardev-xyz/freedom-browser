// The account a token was approved for (Codex's ninth look at #1566): kept
// with the token, checked right before the token's flow signs, and the one
// place main builds the core's `expect` from.
const approved = require('./approved-accounts');

const A = '0x1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a';
const B = '0x2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b';
const checksummed = (address) => require('ethers').getAddress(address);

const vault = (fields) => ({ index: 3, kind: 'vault', can_sign: true, reason: null, address: A, recorded_address: A, ...fields });

afterEach(() => {
  for (const token of ['t1', 't2', 't3']) approved.forget(token);
});

test('a token keeps the account shown, checksummed; `expect` names it as the core does', () => {
  approved.bind('t1', { index: 3, address: A.toLowerCase(), type: 'mnemonic' });
  expect(approved.approvedFor('t1')).toEqual({ index: 3, address: checksummed(A), type: 'mnemonic' });
  expect(approved.expectFor('t1')).toEqual({ address: checksummed(A), kind: 'vault' });
  expect(approved.expectOf({ address: B, type: 'ledger' })).toEqual({ address: checksummed(B), kind: 'ledger' });
  expect(approved.expectOf({ address: B, type: 'remote' })).toEqual({ address: checksummed(B), kind: 'phone' });
  // No address shown, or no token kept: nothing to expect.
  expect(approved.expectOf({ address: null, type: 'mnemonic' })).toBeNull();
  expect(approved.expectFor('unknown')).toBeNull();
});

test('the account still signs as the one approved: goes on; another address or kind: ACCOUNT_CHANGED', () => {
  approved.bind('t1', { index: 3, address: A, type: 'mnemonic' });
  expect(() => approved.stillApproved('t1', vault({}))).not.toThrow();
  // Unlocked to another key.
  expect(() => approved.stillApproved('t1', vault({ address: B }))).toThrow(expect.objectContaining({ code: 'ACCOUNT_CHANGED' }));
  // Another kind at the index, at the same address.
  expect(() => approved.stillApproved('t1', { index: 3, kind: 'ledger', can_sign: true, address: A, recorded_address: A })).toThrow(
    expect.objectContaining({ code: 'ACCOUNT_CHANGED' })
  );
  // Another index.
  expect(() => approved.stillApproved('t1', vault({ index: 4 }))).toThrow(expect.objectContaining({ code: 'ACCOUNT_CHANGED' }));
  // Locked: the core refuses the signature itself, and the flow offers the unlock.
  expect(() => approved.stillApproved('t1', vault({ can_sign: false, reason: 'locked', address: A }))).not.toThrow();
  // A token main kept no account for is the core's to check alone.
  expect(() => approved.stillApproved('t2', vault({ address: B }))).not.toThrow();
});

test('an account approved with no address shown signs as none other once its key is known', () => {
  approved.bind('t3', { index: 3, address: null, type: 'mnemonic' });
  expect(() => approved.stillApproved('t3', vault({ address: B }))).toThrow(expect.objectContaining({ code: 'ACCOUNT_CHANGED' }));
});

test('a forgotten token keeps nothing', () => {
  approved.bind('t1', { index: 3, address: A, type: 'mnemonic' });
  approved.forget('t1');
  expect(approved.approvedFor('t1')).toBeNull();
});

// freedom-core #702's wire shape: exactly `{ address, kind }`, the address
// 0x and 40 hex digits, the kind one of four; anything else the core
// refuses. A Safe's own steps name the Safe.
test("`expect` is exactly the core's shape, for every kind and for a Safe", () => {
  const shapes = [
    approved.expectOf({ address: A.slice(2), type: 'mnemonic' }),
    approved.expectOf({ address: A, type: 'ledger' }),
    approved.expectOf({ address: require('ethers').getIcapAddress(checksummed(A)), type: 'remote' }),
    approved.expectSafe(B),
  ];
  expect(shapes.map((shape) => shape.kind)).toEqual(['vault', 'ledger', 'phone', 'safe']);
  for (const shape of shapes) {
    expect(Object.keys(shape).sort()).toEqual(['address', 'kind']);
    expect(shape.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  }
  // Nothing the core couldn't read: no address, `0X`, or a kind it doesn't name.
  expect(approved.expectOf({ address: `0X${A.slice(2)}`, type: 'mnemonic' })).toBeNull();
  expect(approved.expectOf({ address: A, type: 'unknown' })).toBeNull();
  expect(approved.expectSafe(null)).toBeNull();
});
