/**
 * Settings → Swarm publishing status line (settings-publishing.js): only a
 * figure main asks for now is a wait for the user's payment (Codex round 17
 * on #1571).
 */

const { describePublishingStatus, publishingOperationFirst } = require('./settings-publishing.js');

const quote = { walletAddress: '0x' + '2'.repeat(40), sufficientFunds: false, xdaiToSendWei: '1', send: { display: '0.1' } };

describe('the Swarm publishing status line', () => {
  test('a payable figure is a wait for the payment', () => {
    expect(describePublishingStatus({ operation: { phase: 'awaiting-funds', payable: true, quote } })).toBe('Waiting for your payment to the Swarm node.');
  });

  test('a figure main does not ask for (payable false, the full quote still there) is no wait for a payment', () => {
    const line = describePublishingStatus({ readiness: { message: 'Publishing is not set up.' }, operation: { phase: 'awaiting-funds', payable: false, quote } });
    expect(line).not.toMatch(/payment/);
  });

  // Round 26 on #1571: the action under way by its kind, and a purchase
  // that may have paid outranks readiness.
  test('an extension or a top-up under way is named as that; a purchase that may have paid is said first', () => {
    expect(describePublishingStatus({ operation: { phase: 'executing', request: { kind: 'deposit' } } })).toBe('Topping up the deposit…');
    expect(describePublishingStatus({ operation: { phase: 'executing', request: { kind: 'extend' } } })).toBe('Extending storage…');
    expect(describePublishingStatus({ operation: { phase: 'executing', request: { kind: 'buy' } } })).toBe('Buying storage…');
    const paid = { readiness: { ok: true, message: 'Ready to publish.' }, operation: { phase: 'failed', outcome: 'may-have-gone-out' } };
    expect(publishingOperationFirst(paid)).toBe(true);
    expect(describePublishingStatus(paid)).toBe('A payment of the last purchase may have gone out. Publishing setup says where to check.');
    expect(publishingOperationFirst({ ...paid, operation: { phase: 'failed', outcome: 'nothing-sent' } })).toBe(false);
    expect(publishingOperationFirst({ ...paid, operation: { phase: 'executing', request: { kind: 'deposit' } } })).toBe(true);
    expect(publishingOperationFirst({ ...paid, operation: null })).toBe(false);
  });

  test('a held payment says why', () => {
    expect(describePublishingStatus({ operation: { phase: 'quoting', withheld: 'locked', notice: 'Unlock your wallet…' } })).toBe('Unlock your wallet…');
    expect(describePublishingStatus({ operation: { phase: 'quoting', withheld: 'setting-up' } })).toBe("Freedom is still setting up this node's wallet.");
  });
});
